import { scopedName } from './names';
import { DEFAULT_PBKDF2_ITERATIONS, TabCronCrypto, isEncryptedBlob } from './crypto';
import { LeaderElection, type LockManagerLike } from './leader-election';
import { computeNextRunAt, evaluateDueSchedule, validateSchedule } from './schedule';
import { TabCronStorage, defaultDbNameForNamespace } from '../storage/db';
import type {
  DeadLetterInfo,
  EncryptedBlob,
  JobContext,
  JobDefinition,
  JobHandler,
  JobInput,
  JobRunRecord,
  JobRunStatus,
  JobSchedule,
  JobStatus,
  RotateKeyOptions,
  StoredJobRecord,
  TabCronEvent,
  TabCronLogger,
  UnlockPassphraseOptions,
} from '../types';

export interface SchedulerEngineOptions {
  namespace?: string;
  storage?: TabCronStorage;
  lockManager?: LockManagerLike;
  cryptoKey?: CryptoKey;
  logger?: TabCronLogger;
  onDeadLetter?: (info: DeadLetterInfo) => void | Promise<void>;
  now?: () => number;
  random?: () => number;
  tickIntervalMs?: number;
  maxConcurrentJobs?: number;
  misfireGraceMs?: number;
  maxCatchUpRuns?: number;
  /**
   * Consecutive tab closures or crashes tolerated mid-run before a job is dead-lettered.
   * Defaults to the job's `maxRetries`, with a minimum of 1.
   */
  maxCrashRecoveries?: number;
  maxRunsPerJob?: number;
  runRetentionMs?: number;
  maxRetryDelayMs?: number;
  retryJitterRatio?: number;
  quotaPruneBatchSize?: number;
}

type EventListener = (event: TabCronEvent) => void;

interface PassphraseMetaRecord {
  salt: Uint8Array;
  iterations: number;
  verifier: EncryptedBlob;
}

interface PassphraseVerifierPayload {
  kind: 'tabcron-verifier';
  namespace: string;
  keyId: string;
}

interface RunOptions {
  isManual: boolean;
  /** Scheduled runs only: the engine generation that dispatched this run. */
  generation?: number;
  /** Scheduled runs only: `nextRunAt` as last read. The run is dropped if it has changed. */
  expectedNextRunAt?: number;
  /** Scheduled runs only: the scheduled time this run is for. */
  occurrence?: number;
  /** Scheduled runs only: when the job is due next if this run succeeds. */
  nextRunAtAfterSuccess?: number;
}

interface ActiveRunControl {
  controller: AbortController;
  markCleanAbort: () => void;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_RETRY_DELAY_MS = 5_000;
const DEFAULT_MAX_RETRY_DELAY_MS = 60_000;
const DEFAULT_TICK_INTERVAL_MS = 1_000;
const DEFAULT_MAX_CONCURRENT_JOBS = 4;
const DEFAULT_MAX_RUNS_PER_JOB = 100;
const DEFAULT_QUOTA_PRUNE_BATCH_SIZE = 50;
/** How often a running leader looks for jobs whose tab died mid-run. */
const ORPHAN_SWEEP_INTERVAL_MS = 30_000;
const MAX_SET_TIMEOUT_MS = 2_147_483_647;

class KeyLockedError extends Error {
  public readonly keyId: string;

  constructor(keyId: string) {
    super(
      `TabCron: Encryption key "${keyId}" is locked or not loaded. Unlock it with unlockWithPassphrase() or setEncryptionKey().`
    );
    this.name = 'KeyLockedError';
    this.keyId = keyId;
  }
}

/** Whether a job is one the scheduler leaves alone until the user acts. */
function isOffSchedule(status: JobStatus | undefined): status is 'paused' | 'failed' {
  return status === 'paused' || status === 'failed';
}

function isQuotaExceededError(err: unknown): boolean {
  if (err instanceof DOMException) {
    return (
      err.name === 'QuotaExceededError' ||
      err.name === 'NS_ERROR_DOM_QUOTA_REACHED'
    );
  }
  if (typeof err === 'object' && err !== null && 'name' in err) {
    const name = (err as { name: unknown }).name;
    return name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED';
  }
  return false;
}

function newDeviceKeyId(now: number): string {
  return `k_${now}_${Math.random().toString(36).slice(2, 8)}`;
}

function generateRunId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `run_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

function schedulesEqual(a: JobSchedule, b: JobSchedule): boolean {
  if (a.type !== b.type) return false;
  if (a.type === 'interval' && b.type === 'interval') {
    return a.ms === b.ms;
  }
  if (a.type === 'cron' && b.type === 'cron') {
    return a.expr === b.expr && (a.timezone ?? '') === (b.timezone ?? '');
  }
  return false;
}

/**
 * Schedules a timeout that safely supports delays exceeding the 32-bit signed integer
 * `setTimeout` limit (~24.8 days) without overflowing to immediate execution.
 */
function scheduleSafeTimeout(callback: () => void, delayMs: number): () => void {
  if (!Number.isFinite(delayMs)) {
    return () => {};
  }

  let timer: ReturnType<typeof setTimeout> | null = null;
  let cancelled = false;
  let remaining = Math.max(0, delayMs);

  const arm = () => {
    if (cancelled) return;
    const step = Math.min(remaining, MAX_SET_TIMEOUT_MS);
    remaining -= step;
    timer = setTimeout(() => {
      timer = null;
      if (cancelled) return;
      if (remaining > 0) {
        arm();
      } else {
        callback();
      }
    }, step);
  };

  arm();

  return () => {
    cancelled = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
}

export class SchedulerEngine {
  private readonly namespace: string;
  private readonly storage: TabCronStorage;
  private readonly lockManager?: LockManagerLike;
  private readonly hasLockManagerOverride: boolean;
  private readonly logger: TabCronLogger;
  private readonly onDeadLetter?: (info: DeadLetterInfo) => void | Promise<void>;
  private readonly cryptoHelper = new TabCronCrypto();
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly tickIntervalMs: number;
  private readonly maxConcurrentJobs: number;
  private readonly misfireGraceMs: number;
  private readonly maxCatchUpRuns: number;
  private readonly maxCrashRecoveries?: number;
  private readonly maxRunsPerJob: number;
  private readonly runRetentionMs?: number;
  private readonly maxRetryDelayMs: number;
  private readonly retryJitterRatio: number;
  private readonly quotaPruneBatchSize: number;

  private readonly handlers = new Map<string, JobHandler<any, any>>();
  private readonly listeners = new Set<EventListener>();
  private readonly activeRunControls = new Set<ActiveRunControl>();
  /** Runs, scans and recoveries in progress, which dispose() waits for. */
  private readonly activeWork = new Set<Promise<unknown>>();
  private readonly activeJobDispatches = new Map<string, Promise<void>>();
  /** Due jobs waiting for a free slot, mapped to the wall-clock time a scan first saw them due. */
  private readonly queuedJobs = new Map<string, number>();
  private readonly lockedJobsReported = new Set<string>();
  /** Keys that exist only in memory (passphrase or caller-supplied), never read from disk. */
  private readonly memoryOnlyKeys = new Map<string, 'passphrase' | 'supplied'>();
  private readonly keyring = new Map<string, CryptoKey>();

  private activeKeyId: string | null = null;
  /** Set while the app supplies its own key. That choice outranks anything in storage. */
  private suppliedKeyId: string | null = null;
  private providedCryptoKey?: CryptoKey;
  private channel: BroadcastChannel | null = null;
  private disposed = false;
  private stopped = false;
  private runGeneration = 0;
  private election: LeaderElection | null = null;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  /** Generation of the scan in progress, so one left over from before stop() cannot block a new one. */
  private scanningGeneration: number | null = null;
  private lastTickAt: number | null = null;
  private lastOrphanSweepAt: number | null = null;
  private leaderAbortSignal: AbortSignal | null = null;

  constructor(options: SchedulerEngineOptions = {}) {
    this.namespace = options.namespace ?? 'default';
    this.storage =
      options.storage ?? new TabCronStorage(defaultDbNameForNamespace(this.namespace));
    this.lockManager = options.lockManager;
    this.hasLockManagerOverride = 'lockManager' in options;
    this.logger = options.logger ?? {
      warn: (msg, ctx) => console.warn(msg, ctx ?? ''),
      error: (msg, ctx) => console.error(msg, ctx ?? ''),
    };
    this.onDeadLetter = options.onDeadLetter;
    this.providedCryptoKey = options.cryptoKey;
    if (options.cryptoKey) {
      this.keyring.set('default', options.cryptoKey);
      this.memoryOnlyKeys.set('default', 'supplied');
      this.activeKeyId = 'default';
      this.suppliedKeyId = 'default';
    }
    this.now = options.now ?? (() => Date.now());
    this.random = options.random ?? (() => Math.random());
    this.tickIntervalMs = options.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS;
    this.maxConcurrentJobs = Math.max(
      1,
      options.maxConcurrentJobs ?? DEFAULT_MAX_CONCURRENT_JOBS
    );
    this.misfireGraceMs = options.misfireGraceMs ?? 1_000;
    this.maxCatchUpRuns = options.maxCatchUpRuns ?? 10;
    this.maxCrashRecoveries = options.maxCrashRecoveries;
    this.maxRunsPerJob = options.maxRunsPerJob ?? DEFAULT_MAX_RUNS_PER_JOB;
    this.runRetentionMs = options.runRetentionMs;
    this.maxRetryDelayMs = Math.max(1, options.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS);
    this.retryJitterRatio = Math.min(1, Math.max(0, options.retryJitterRatio ?? 0));
    this.quotaPruneBatchSize = Math.max(
      1,
      options.quotaPruneBatchSize ?? DEFAULT_QUOTA_PRUNE_BATCH_SIZE
    );

    this.ensureChannel();
  }

  public get isLeader(): boolean {
    return this.election?.isLeader ?? false;
  }

  public registerHandler<TPayload = unknown, TState = unknown>(
    name: string,
    handler: JobHandler<TPayload, TState>
  ): void {
    this.handlers.set(name, handler as JobHandler<any, any>);
  }

  public unregisterHandler(name: string): void {
    this.handlers.delete(name);
  }

  public onEvent(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Resolves once every queued and in-flight job execution finishes. A handler that ignores its
   * abort signal can outlive this: its run is over, but its job lock is held until it returns.
   */
  public async waitForIdle(): Promise<void> {
    while (this.activeJobDispatches.size > 0) {
      await Promise.allSettled([...this.activeJobDispatches.values()]);
    }
  }

  public start(): Promise<void> {
    if (this.disposed) {
      return Promise.reject(new Error('TabCron: Cannot start a disposed SchedulerEngine.'));
    }
    if (this.election) {
      return Promise.resolve();
    }

    this.stopped = false;
    this.ensureChannel();

    const electionOptions = {
      namespace: this.namespace,
      logger: this.logger,
      ...(this.hasLockManagerOverride ? { lockManager: this.lockManager } : {}),
      onBecomeLeader: async (signal: AbortSignal) => {
        this.leaderAbortSignal = signal;
        this.emit({
          type: 'leader:acquired',
          namespace: this.namespace,
          timestamp: this.now(),
        });

        this.lastOrphanSweepAt = this.now();
        try {
          await this.recoverOrphanedJobs();
        } catch (err) {
          this.logger.error('TabCron: Orphan recovery failed during leader promotion; continuing.', {
            namespace: this.namespace,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        if (signal.aborted || this.stopped) return;

        // Start periodic tick loop before/alongside initial scan so a transient storage
        // hiccup or slow job never permanently halts scheduling on this leader.
        this.tickTimer = setInterval(() => {
          void this.tick().catch((err) => {
            this.logger.error('TabCron: Scheduled tick failed.', {
              namespace: this.namespace,
              error: err instanceof Error ? err.message : String(err),
            });
          });
        }, this.tickIntervalMs);

        try {
          await this.tick();
        } catch (err) {
          this.logger.error('TabCron: Initial leader tick failed; periodic loop remains active.', {
            namespace: this.namespace,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      },
      onLoseLeader: () => {
        this.runGeneration += 1;
        this.queuedJobs.clear();
        this.stopTickLoop();
        this.abortActiveRuns();
        this.leaderAbortSignal = null;
        this.emit({
          type: 'leader:lost',
          namespace: this.namespace,
          timestamp: this.now(),
        });
      },
    };

    const currentElection = new LeaderElection(electionOptions);
    this.election = currentElection;

    return currentElection.start().finally(() => {
      // Only clear `this.election` if no newer `start()` has replaced it after `stop()`.
      if (this.election === currentElection) {
        this.election = null;
      }
    });
  }

  /**
   * Stops leadership contention, clears timers, and cleanly aborts active runs while keeping
   * the instance and its BroadcastChannel reusable for a subsequent `start()`.
   */
  public async stop(): Promise<void> {
    this.stopped = true;
    this.runGeneration += 1;
    this.queuedJobs.clear();
    this.stopTickLoop();
    this.abortActiveRuns();
    const prevElection = this.election;
    this.election = null;
    this.leaderAbortSignal = null;
    prevElection?.stop();
  }

  /**
   * Permanently tears down the scheduler engine, closing its BroadcastChannel and listeners.
   * Resolves once interrupted runs and scans are done with storage, so it can then be closed.
   */
  public async dispose(): Promise<void> {
    this.disposed = true;
    await this.stop();
    await this.waitForIdle();
    while (this.activeWork.size > 0) {
      await Promise.allSettled([...this.activeWork]);
    }
    this.listeners.clear();
    if (this.channel) {
      this.channel.close();
      this.channel = null;
    }
  }

  /**
   * Registers an in-memory CryptoKey for encrypting/decrypting jobs and checkpoints.
   */
  public setEncryptionKey(key: CryptoKey, keyId = 'default', makeActive = true): void {
    this.keyring.set(keyId, key);
    this.memoryOnlyKeys.set(keyId, 'supplied');
    if (keyId === 'default') {
      this.providedCryptoKey = key;
    }
    if (makeActive) {
      this.activeKeyId = keyId;
      this.suppliedKeyId = keyId;
    }
  }

  /**
   * Derives and verifies a non-extractable AES-256-GCM key from `passphrase` purely in memory
   * (never persisting the passphrase or derived key to IndexedDB). Persists a random salt,
   * iteration count, passphrase-mode flag, and AES-GCM verifier blob in `meta` so wrong
   * passphrases are rejected immediately and reloads never fall back to an on-disk key.
   */
  public async unlockWithPassphrase(
    passphrase: string,
    options: UnlockPassphraseOptions = {}
  ): Promise<{ keyId: string }> {
    const keyId = options.keyId ?? 'passphrase';
    const metaKey = this.passphraseMetaName(keyId);

    // One lock for every change to the namespace's keys, so switching to a passphrase, rotating,
    // and creating the first device key can never interleave across tabs.
    const derivedKey = await LeaderElection.withExclusiveLock(
      scopedName('keyinit', this.namespace),
      async () => {
        if (this.memoryOnlyKeys.get(keyId) === 'supplied') {
          throw new Error(
            `TabCron: Key id "${keyId}" already names a key supplied by the app. Choose another keyId.`
          );
        }
        const existingMeta = await this.storage.getMeta<PassphraseMetaRecord>(metaKey);

        if (
          existingMeta &&
          existingMeta.salt instanceof Uint8Array &&
          existingMeta.salt.byteLength > 0 &&
          isEncryptedBlob(existingMeta.verifier)
        ) {
          const candidateKey = await TabCronCrypto.deriveKeyFromPassphrase(
            passphrase,
            existingMeta.salt,
            existingMeta.iterations
          );

          try {
            const proof = await this.cryptoHelper.decryptJSON<PassphraseVerifierPayload>(
              candidateKey,
              existingMeta.verifier
            );
            if (
              proof.kind !== 'tabcron-verifier' ||
              proof.namespace !== this.namespace ||
              proof.keyId !== keyId
            ) {
              throw new Error('Verifier payload mismatch');
            }
          } catch {
            throw new Error(`TabCron: Invalid passphrase for key "${keyId}".`);
          }

          if (options.makeActive !== false) {
            await this.storage.putKeyState({ meta: this.activeKeyMeta('passphrase', keyId) });
          }
          return candidateKey;
        }

        if (await this.storage.getKey(this.storageKeyName(keyId))) {
          throw new Error(
            `TabCron: Key id "${keyId}" already names a key stored on this device. Choose another keyId.`
          );
        }
        const salt = TabCronCrypto.generateSalt();
        const iterations = options.iterations ?? DEFAULT_PBKDF2_ITERATIONS;
        const key = await TabCronCrypto.deriveKeyFromPassphrase(passphrase, salt, iterations);
        const verifier = await this.cryptoHelper.encryptJSON<PassphraseVerifierPayload>(
          key,
          { kind: 'tabcron-verifier', namespace: this.namespace, keyId },
          keyId
        );

        await this.storage.putKeyState({
          meta: {
            [metaKey]: { salt, iterations, verifier } satisfies PassphraseMetaRecord,
            ...(options.makeActive !== false ? this.activeKeyMeta('passphrase', keyId) : {}),
          },
        });
        return key;
      },
      this.hasLockManagerOverride ? this.lockManager : undefined
    );

    this.keyring.set(keyId, derivedKey);
    this.memoryOnlyKeys.set(keyId, 'passphrase');
    if (options.makeActive !== false) {
      this.activeKeyId = keyId;
      this.suppliedKeyId = null;
    }

    return { keyId };
  }

  /**
   * Rotates the active encryption key while keeping previous keys accessible for decrypting
   * existing jobs and checkpoints, and notifies peer tabs over BroadcastChannel.
   *
   * Without a passphrase the new key is stored on this device, so that is refused while a
   * memory-only key is active unless `allowDeviceKey` is set.
   */
  public async rotateKey(options: RotateKeyOptions = {}): Promise<{ keyId: string }> {
    const now = this.now();
    const newKeyId =
      options.newKeyId ?? newDeviceKeyId(now);

    if (options.passphrase !== undefined) {
      await this.unlockWithPassphrase(options.passphrase, {
        keyId: newKeyId,
        iterations: options.iterations,
        makeActive: true,
      });
    } else {
      await LeaderElection.withExclusiveLock(
        scopedName('keyinit', this.namespace),
        async () => {
          const keyMode = await this.storage.getMeta<string>(this.keyModeMetaName());
          if ((keyMode === 'passphrase' || this.suppliedKeyId) && !options.allowDeviceKey) {
            throw new Error(
              'TabCron: rotateKey() without a passphrase would store the new key on this device. Pass a passphrase, or set allowDeviceKey to accept that.'
            );
          }
          // Overwriting a key would make everything encrypted with it unreadable.
          if (
            this.keyring.has(newKeyId) ||
            (await this.storage.getKey(this.storageKeyName(newKeyId))) ||
            (await this.storage.getMeta(this.passphraseMetaName(newKeyId)))
          ) {
            throw new Error(`TabCron: Key id "${newKeyId}" already exists. Choose a new one.`);
          }
          const generated = await TabCronCrypto.generateKey();
          await this.storage.putKeyState({
            key: { id: this.storageKeyName(newKeyId), value: generated },
            meta: this.activeKeyMeta('idb', newKeyId),
          });
          this.keyring.set(newKeyId, generated);
          this.activeKeyId = newKeyId;
          this.suppliedKeyId = null;
        },
        this.hasLockManagerOverride ? this.lockManager : undefined
      );
    }

    this.emit({
      type: 'crypto:key_rotated',
      namespace: this.namespace,
      keyId: newKeyId,
      timestamp: now,
    });

    return { keyId: newKeyId };
  }

  public async addJob<TPayload = unknown>(
    input: JobInput<TPayload>
  ): Promise<JobDefinition<TPayload>> {
    if (!input.id?.trim()) {
      throw new Error('TabCron: Job id must be a non-empty string.');
    }
    if (!input.handler?.trim()) {
      throw new Error('TabCron: Job handler name must be a non-empty string.');
    }
    validateSchedule(input.schedule);

    let storedPayload: unknown = input.payload;
    if (input.encryptPayload && input.payload !== undefined) {
      const { keyId, key } = await this.getActiveEncryptionKey();
      storedPayload = await this.cryptoHelper.encryptJSON(key, input.payload, keyId);
    }

    const record = await this.withJobStateLock(input.id, async () => {
      const now = this.now();
      const existing = await this.getJob(input.id);
      const preserveLiveState = existing !== undefined && !input.overwrite;

      const scheduleUnchanged =
        preserveLiveState && schedulesEqual(existing!.schedule, input.schedule);

      const nextRunAt = scheduleUnchanged
        ? existing!.nextRunAt
        : computeNextRunAt(input.schedule, now);

      const nextRecord: StoredJobRecord = {
        id: input.id,
        namespace: this.namespace,
        name: input.name,
        handler: input.handler,
        schedule: input.schedule,
        misfirePolicy: input.misfirePolicy ?? 'run_once',
        maxRetries: input.maxRetries ?? DEFAULT_MAX_RETRIES,
        retryDelayMs: input.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS,
        timeoutMs: input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        encryptPayload: input.encryptPayload ?? false,
        encryptCheckpoints: input.encryptCheckpoints ?? false,
        payload: storedPayload,
        nextRunAt,
        lastRunAt: preserveLiveState ? existing!.lastRunAt : undefined,
        consecutiveFailures: preserveLiveState ? (existing!.consecutiveFailures ?? 0) : 0,
        activeRunId: preserveLiveState ? existing!.activeRunId : undefined,
        previousStatus: preserveLiveState ? existing!.previousStatus : undefined,
        retryFor: scheduleUnchanged ? existing!.retryFor : undefined,
        crashCount: preserveLiveState ? (existing!.crashCount ?? 0) : 0,
        status: preserveLiveState ? existing!.status : (input.status ?? 'active'),
        createdAt: preserveLiveState ? existing!.createdAt : now,
        updatedAt: now,
      };

      await this.withQuotaRecovery(() => this.storage.putJob(nextRecord));
      return nextRecord;
    });

    this.emit({
      type: 'job:updated',
      jobId: record.id,
      status: record.status,
      timestamp: record.updatedAt,
    });

    return {
      ...record,
      payload: input.payload,
    };
  }

  public async listJobs(): Promise<StoredJobRecord[]> {
    return this.storage.getAllJobs(this.namespace);
  }

  public async getJob(jobId: string): Promise<StoredJobRecord | undefined> {
    return this.storage.getJob(jobId, this.namespace);
  }

  public async getRuns(jobId: string, limit?: number): Promise<JobRunRecord[]> {
    return this.storage.getRunsForJob(jobId, limit, this.namespace);
  }

  public async pauseJob(jobId: string): Promise<void> {
    await this.withJobStateLock(jobId, async () => {
      const job = await this.getJob(jobId);
      if (!job) throw new Error(`TabCron: Job "${jobId}" not found.`);
      const now = this.now();
      job.status = 'paused';
      job.updatedAt = now;
      await this.storage.putJob(job);
      this.emit({ type: 'job:updated', jobId, status: 'paused', timestamp: now });
    });
  }

  public async resumeJob(jobId: string): Promise<void> {
    await this.withJobStateLock(jobId, async () => {
      const job = await this.getJob(jobId);
      if (!job) throw new Error(`TabCron: Job "${jobId}" not found.`);
      const now = this.now();
      job.status = 'active';
      job.consecutiveFailures = 0;
      job.crashCount = 0;
      job.retryFor = undefined;
      job.nextRunAt = computeNextRunAt(job.schedule, now);
      job.updatedAt = now;
      await this.storage.putJob(job);
      this.emit({ type: 'job:updated', jobId, status: 'active', timestamp: now });
    });
  }

  public async removeJob(jobId: string): Promise<void> {
    await this.withJobStateLock(jobId, async () => {
      const existing = await this.getJob(jobId);
      if (!existing) {
        return;
      }
      await this.storage.deleteJob(jobId, this.namespace);
      this.emit({ type: 'job:removed', jobId, timestamp: this.now() });
    });
  }

  public async triggerJob(jobId: string): Promise<void> {
    if (this.disposed) {
      throw new Error('TabCron: Cannot trigger a job on a disposed SchedulerEngine.');
    }
    await this.executeJob(jobId, { isManual: true });
  }

  /**
   * Crash-recovery sweep: resets `running` jobs in this namespace whose Web Lock is no longer held.
   * Restores `paused` manual runs back to `paused`. A closed tab is not a handler failure, so
   * crashes use their own counter and only repeated ones dead-letter the job.
   */
  public recoverOrphanedJobs(): Promise<string[]> {
    return this.track(this.recoverAll());
  }

  private async recoverAll(): Promise<string[]> {
    const runningJobs = await this.storage.getJobsByStatus('running', this.namespace);
    const recovered: string[] = [];

    for (const job of runningJobs) {
      if (this.disposed) break;
      // Holding the job lock, not just querying it, stops a new run starting mid-recovery.
      const lock = await LeaderElection.acquireJobLock(
        job.id,
        this.hasLockManagerOverride ? this.lockManager : undefined,
        this.namespace
      );
      if (!lock.acquired) {
        continue;
      }
      try {
        if (await this.recoverOrphanedJob(job.id)) {
          recovered.push(job.id);
        }
      } finally {
        await lock.release();
      }
    }

    return recovered;
  }

  private async recoverOrphanedJob(jobId: string): Promise<boolean> {
    const now = this.now();
    const result = await this.withJobStateLock(jobId, async () => {
      const fresh = await this.getJob(jobId);
      if (!fresh || fresh.status !== 'running') {
        return null;
      }

      const runId = fresh.activeRunId ?? generateRunId();
      const startedAt = fresh.updatedAt;
      // Only a manual run starts from 'paused' or 'failed'. It must not put the job on schedule.
      const offSchedule = isOffSchedule(fresh.previousStatus) ? fresh.previousStatus : null;
      const crashes = (fresh.crashCount ?? 0) + (offSchedule ? 0 : 1);
      const maxCrashes = this.maxCrashRecoveries ?? Math.max(1, fresh.maxRetries);
      const deadLettered = !offSchedule && crashes > maxCrashes;

      fresh.activeRunId = undefined;
      fresh.previousStatus = undefined;
      fresh.crashCount = crashes;
      fresh.updatedAt = now;

      if (offSchedule) {
        fresh.status = offSchedule;
      } else if (deadLettered) {
        fresh.status = 'failed';
      } else {
        // Run the interrupted occurrence again, whatever the misfire policy says about lateness.
        fresh.status = 'active';
        if (fresh.nextRunAt <= now) {
          fresh.retryFor ??= fresh.nextRunAt;
        }
      }

      await this.withQuotaRecovery(() => this.storage.putJob(fresh));
      return {
        runId,
        startedAt,
        attempt: (fresh.consecutiveFailures ?? 0) + 1,
        crashes,
        deadLettered,
      };
    });

    if (!result) {
      return false;
    }

    try {
      await this.withQuotaRecovery(() =>
        this.storage.putRun({
          namespace: this.namespace,
          runId: result.runId,
          jobId,
          startedAt: result.startedAt,
          finishedAt: now,
          status: 'aborted',
          attempt: result.attempt,
          error: 'Recovered orphaned running job after leader interruption.',
        })
      );
    } catch (err) {
      this.logger.error('TabCron: Failed to persist orphan recovery run history.', {
        jobId,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    this.emit({ type: 'job:recovered', jobId, timestamp: now });

    if (result.deadLettered) {
      const deadLetter: DeadLetterInfo = {
        jobId,
        runId: result.runId,
        attempts: result.crashes,
        status: 'aborted',
        error: 'Job was interrupted by too many consecutive tab closures or crashes.',
        timestamp: now,
      };
      this.emit({ type: 'job:dead_letter', ...deadLetter });
      // Not awaited: recovery runs inside the scan, which a slow callback must not stall.
      void this.notifyDeadLetter(deadLetter);
    }

    return true;
  }

  private async notifyDeadLetter(deadLetter: DeadLetterInfo): Promise<void> {
    if (!this.onDeadLetter) return;
    try {
      await this.onDeadLetter(deadLetter);
    } catch (err) {
      this.logger.error('TabCron: onDeadLetter callback failed.', {
        jobId: deadLetter.jobId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Non-blocking wall-clock scan: checks wake drift, finds due jobs in this namespace,
   * and queues them. The queue drains as slots free up, so at most `maxConcurrentJobs` run at
   * once and jobs that cannot run right now never hold up the ones behind them.
   */
  public tick(): Promise<void> {
    return this.track(this.scan());
  }

  private async scan(): Promise<void> {
    const myGen = this.runGeneration;
    if (
      this.scanningGeneration === myGen ||
      this.stopped ||
      this.disposed ||
      this.leaderAbortSignal?.aborted
    ) {
      return;
    }

    this.scanningGeneration = myGen;

    try {
      const now = this.now();
      if (this.lastTickAt !== null) {
        const driftMs = now - this.lastTickAt;
        if (driftMs > this.tickIntervalMs * 5) {
          this.emit({
            type: 'scheduler:woke',
            namespace: this.namespace,
            driftMs,
            timestamp: now,
          });
        }
      }
      this.lastTickAt = now;

      if (
        this.isLeader &&
        (this.lastOrphanSweepAt === null ||
          Math.abs(now - this.lastOrphanSweepAt) >= ORPHAN_SWEEP_INTERVAL_MS)
      ) {
        this.lastOrphanSweepAt = now;
        try {
          await this.recoverOrphanedJobs();
        } catch (err) {
          this.logger.error('TabCron: Periodic orphan recovery failed; continuing.', {
            namespace: this.namespace,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      const dueJobs = await this.storage.getDueJobs(now, this.namespace);
      if (this.stopped || this.disposed || this.runGeneration !== myGen) {
        return;
      }

      for (const job of dueJobs) {
        if (!this.activeJobDispatches.has(job.id) && !this.queuedJobs.has(job.id)) {
          this.queuedJobs.set(job.id, now);
        }
      }
      this.drainQueue();
    } finally {
      if (this.scanningGeneration === myGen) this.scanningGeneration = null;
    }
  }

  private drainQueue(): void {
    if (this.stopped || this.disposed) return;

    for (const [jobId, seenDueAt] of this.queuedJobs) {
      if (this.activeJobDispatches.size >= this.maxConcurrentJobs) return;
      this.queuedJobs.delete(jobId);

      const dispatch = this.dispatchJobPlan(jobId, seenDueAt, this.runGeneration)
        .catch((err) => {
          this.logger.error('TabCron: Unexpected error during job dispatch.', {
            jobId,
            error: err instanceof Error ? err.message : String(err),
          });
        })
        .finally(() => {
          this.activeJobDispatches.delete(jobId);
          this.drainQueue();
        });
      this.activeJobDispatches.set(jobId, dispatch);
    }
  }

  /**
   * Runs one due job according to its misfire policy. Lateness is judged at `seenDueAt`, when a
   * scan first saw the job, so time spent waiting for a free slot is never treated as a misfire.
   */
  private async dispatchJobPlan(
    jobId: string,
    seenDueAt: number,
    generation: number
  ): Promise<void> {
    const job = await this.getJob(jobId);
    if (!job || job.status !== 'active' || job.nextRunAt > seenDueAt) {
      return;
    }

    // A retry belongs to an occurrence that already started, so `skip` must not drop it, and
    // catch_up counts from that occurrence rather than from when the retry became due.
    const isRetry = job.retryFor !== undefined;
    const policy = isRetry && job.misfirePolicy === 'skip' ? 'run_once' : job.misfirePolicy;
    const firstOccurrence = job.retryFor ?? job.nextRunAt;
    const plan = evaluateDueSchedule(job.schedule, firstOccurrence, seenDueAt, policy, {
      misfireGraceMs: this.misfireGraceMs,
      maxCatchUpRuns: this.maxCatchUpRuns,
    });

    if (plan.runsToExecute === 0) {
      await this.withJobStateLock(jobId, async () => {
        const latest = await this.getJob(jobId);
        if (this.runGeneration !== generation) return;
        if (!latest || latest.status !== 'active' || latest.nextRunAt !== job.nextRunAt) {
          return;
        }
        latest.nextRunAt = plan.nextRunAt;
        latest.updatedAt = this.now();
        await this.withQuotaRecovery(() => this.storage.putJob(latest));
      });
      return;
    }

    let occurrence = firstOccurrence;
    let storedNextRunAt = job.nextRunAt;
    for (let remaining = plan.runsToExecute; remaining > 0; remaining--) {
      let nextRunAt: number;
      if (remaining > 1) {
        // Commit progress one occurrence at a time so an interrupted catch-up never repeats one.
        nextRunAt = computeNextRunAt(job.schedule, occurrence);
      } else if (job.misfirePolicy === 'catch_up') {
        nextRunAt = plan.nextRunAt;
      } else {
        nextRunAt = computeNextRunAt(job.schedule, Math.max(seenDueAt, this.now()));
      }

      const succeeded = await this.executeJob(jobId, {
        isManual: false,
        generation,
        expectedNextRunAt: storedNextRunAt,
        occurrence,
        nextRunAtAfterSuccess: nextRunAt,
      });

      // Stop catch-up on failure, lock contention, stop, or a locked key so retries keep backoff.
      if (!succeeded) {
        return;
      }
      occurrence = nextRunAt;
      storedNextRunAt = nextRunAt;
    }
  }

  private withJobStateLock<T>(jobId: string, fn: () => Promise<T>): Promise<T> {
    return LeaderElection.withExclusiveLock(
      scopedName('jobstate', this.namespace, jobId),
      fn,
      this.hasLockManagerOverride ? this.lockManager : undefined
    );
  }

  /**
   * Loads every key a run needs before it starts. Throws `KeyLockedError` when one is locked, so
   * a job is only ever deferred before its handler has had any side effects.
   */
  private async loadRunKeys(
    job: StoredJobRecord
  ): Promise<{ keyId: string; key: CryptoKey } | null> {
    if (isEncryptedBlob(job.payload)) {
      await this.resolveDecryptionKey(job.payload.keyId);
    }
    // Checked even when new checkpoints are plain text: the stored one may predate that setting.
    const checkpoint = await this.storage.getCheckpoint(job.id, this.namespace);
    if (checkpoint?.encrypted && isEncryptedBlob(checkpoint.state)) {
      await this.resolveDecryptionKey(checkpoint.state.keyId);
    }
    return job.encryptCheckpoints ? this.getActiveEncryptionKey() : null;
  }

  private track<T>(work: Promise<T>): Promise<T> {
    const tracked = work.finally(() => this.activeWork.delete(tracked));
    this.activeWork.add(tracked);
    return tracked;
  }

  private executeJob(jobId: string, opts: RunOptions): Promise<boolean> {
    return this.track(this.runJob(jobId, opts));
  }

  private async runJob(
    jobId: string,
    opts: RunOptions
  ): Promise<boolean> {
    if (opts.generation !== undefined && opts.generation !== this.runGeneration) {
      return false;
    }

    // Registered before the first await so stop() can cancel a run that is still starting.
    const controller = new AbortController();
    let cleanAbort = false;
    const runControl: ActiveRunControl = {
      controller,
      markCleanAbort: () => {
        cleanAbort = true;
      },
    };
    this.activeRunControls.add(runControl);

    let releaseJobLock: () => Promise<void> = async () => {};
    let lingeringHandler: Promise<void> | null = null;
    let handlerSettled = false;

    try {
      const acquired = await LeaderElection.acquireJobLock(
        jobId,
        this.hasLockManagerOverride ? this.lockManager : undefined,
        this.namespace
      );
      if (!acquired.acquired) {
        if (opts.isManual) {
          throw new Error(`TabCron: Job "${jobId}" is already running.`);
        }
        return false;
      }
      releaseJobLock = (): Promise<void> => {
        return acquired.release();
      };

      const candidate = await this.getJob(jobId);
      if (!candidate) {
        if (opts.isManual) throw new Error(`TabCron: Job "${jobId}" not found.`);
        return false;
      }

      let checkpointKey: { keyId: string; key: CryptoKey } | null;
      try {
        checkpointKey = await this.loadRunKeys(candidate);
        this.lockedJobsReported.delete(jobId);
      } catch (err) {
        if (!(err instanceof KeyLockedError) || opts.isManual) {
          throw err;
        }
        if (!this.lockedJobsReported.has(jobId)) {
          this.lockedJobsReported.add(jobId);
          this.logger.warn('TabCron: Deferred encrypted job until its key is unlocked.', {
            jobId,
            keyId: err.keyId,
          });
        }
        return false;
      }

      const startedAt = this.now();
      const runId = generateRunId();

      // Atomically verify status and occurrence, and claim activeRunId under the state lock.
      const startState = await this.withJobStateLock(jobId, async () => {
        const fresh = await this.getJob(jobId);
        if (!fresh || controller.signal.aborted) return null;
        if (!opts.isManual) {
          if (fresh.status !== 'active') return null;
          if (fresh.nextRunAt !== opts.expectedNextRunAt) return null;
        }

        const prevStatus = fresh.status;
        const nextAttempt = (fresh.consecutiveFailures ?? 0) + 1;
        fresh.status = 'running';
        fresh.activeRunId = runId;
        fresh.previousStatus = prevStatus;
        fresh.updatedAt = startedAt;
        await this.withQuotaRecovery(() => this.storage.putJob(fresh));
        return { job: fresh, previousStatus: prevStatus, attempt: nextAttempt };
      });

      if (!startState) {
        return false;
      }

      const { job, previousStatus, attempt } = startState;
      const nextRunAtAfterSuccess =
        opts.nextRunAtAfterSuccess ??
        (previousStatus === 'active' ? computeNextRunAt(job.schedule, startedAt) : job.nextRunAt);

      let timedOut = false;
      let cancelTimeout: () => void = () => {};
      // True once stop() has cut this run short, as opposed to arriving after the handler finished.
      let interrupted = false;

      const timeoutPromise = new Promise<never>((_, reject) => {
        cancelTimeout = scheduleSafeTimeout(() => {
          timedOut = true;
          const timeoutError = new Error(
            `Job "${job.id}" timed out after ${job.timeoutMs}ms`
          );
          controller.abort(timeoutError);
          reject(timeoutError);
        }, job.timeoutMs);
      });

      const onLeaderAbort = () => {
        cleanAbort = true;
        controller.abort(new Error('Leadership lost'));
      };
      this.leaderAbortSignal?.addEventListener('abort', onLeaderAbort, { once: true });

      let handlerPromise: Promise<void> | null = null;

      try {
        if (controller.signal.aborted) {
          throw new Error('Stopped before the handler started');
        }
        this.emit({
          type: 'job:started',
          jobId: job.id,
          runId,
          attempt,
          timestamp: startedAt,
        });

        const handler = this.handlers.get(job.handler);
        if (!handler) {
          throw new Error(`TabCron: No handler registered for "${job.handler}".`);
        }

        let payload: unknown = job.payload;
        if (isEncryptedBlob(job.payload)) {
          const key = await this.resolveDecryptionKey(job.payload.keyId);
          payload = await this.cryptoHelper.decryptJSON(key, job.payload);
        }

        const assertActiveRunFenced = async (): Promise<void> => {
          if (timedOut || controller.signal.aborted) {
            throw new Error(
              `TabCron: Run "${runId}" for job "${job.id}" is no longer active (aborted/timed out).`
            );
          }
          const current = await this.getJob(job.id);
          if (!current || current.activeRunId !== runId) {
            throw new Error(
              `TabCron: Run "${runId}" for job "${job.id}" is stale/fenced and cannot modify checkpoints.`
            );
          }
        };

        const ctx: JobContext = {
          jobId: job.id,
          runId,
          attempt,
          signal: controller.signal,
          payload,
          getCheckpoint: async <TState = unknown>(): Promise<TState | null> => {
            const cp = await this.storage.getCheckpoint(job.id, this.namespace);
            if (!cp) return null;
            if (cp.encrypted && isEncryptedBlob(cp.state)) {
              const key = await this.resolveDecryptionKey(cp.state.keyId);
              return this.cryptoHelper.decryptJSON<TState>(key, cp.state as EncryptedBlob);
            }
            return cp.state as TState;
          },
          saveCheckpoint: async <TState = unknown>(state: TState): Promise<void> => {
            const encrypted = Boolean(job.encryptCheckpoints);
            let storedState: unknown = state;
            if (encrypted) {
              const { keyId, key } = await this.getCheckpointKey(checkpointKey);
              storedState = await this.cryptoHelper.encryptJSON(key, state, keyId);
            }

            await this.withJobStateLock(job.id, async () => {
              await assertActiveRunFenced();
              await this.withQuotaRecovery(() =>
                this.storage.putCheckpoint({
                  namespace: this.namespace,
                  jobId: job.id,
                  updatedAt: this.now(),
                  encrypted,
                  state: storedState,
                })
              );
            });
          },
          clearCheckpoint: async (): Promise<void> => {
            await this.withJobStateLock(job.id, async () => {
              await assertActiveRunFenced();
              await this.storage.deleteCheckpoint(job.id, this.namespace);
            });
          },
        };

        if (controller.signal.aborted) {
          throw new Error('Stopped before the handler started');
        }
        handlerPromise = Promise.resolve()
          .then(() => handler(ctx))
          .then(
            () => {
              handlerSettled = true;
            },
            (handlerErr) => {
              handlerSettled = true;
              throw handlerErr;
            }
          );
        // Prevent unhandled rejection warnings if handler rejects after timeout preemption.
        handlerPromise.catch(() => {});

        // A clean stop ends the run at once: the timeout must not fire on a stopped engine, and a
        // handler that returns early because of the signal has not done its work. A handler that
        // had already returned when stop() was called still counts.
        const stoppedPromise = new Promise<never>((_, reject) => {
          controller.signal.addEventListener(
            'abort',
            () => {
              if (cleanAbort && !handlerSettled) {
                interrupted = true;
                reject(new Error('Scheduler stopped'));
              }
            },
            { once: true }
          );
        });
        stoppedPromise.catch(() => {});

        await Promise.race([handlerPromise, timeoutPromise, stoppedPromise]);
        cancelTimeout();

        const finishedAt = this.now();
        const committed = await this.withJobStateLock(job.id, async () => {
          const current = await this.getJob(job.id);
          if (!current || current.activeRunId !== runId) {
            return false;
          }

          const pausedDuringRun = current.status === 'paused';
          const offSchedule = opts.isManual && isOffSchedule(previousStatus) ? previousStatus : null;

          current.status = pausedDuringRun ? 'paused' : (offSchedule ?? 'active');
          current.activeRunId = undefined;
          current.previousStatus = undefined;
          current.lastRunAt = finishedAt;
          current.consecutiveFailures = 0;
          current.crashCount = 0;
          current.retryFor = undefined;
          // Keep timing that addJob() or resumeJob() changed while this run was in progress.
          if (current.nextRunAt === job.nextRunAt && schedulesEqual(current.schedule, job.schedule)) {
            current.nextRunAt = nextRunAtAfterSuccess;
          }
          current.updatedAt = finishedAt;
          await this.withQuotaRecovery(() => this.storage.putJob(current));
          return true;
        });

        if (!committed) {
          return false;
        }

        // Run-history persistence is best-effort after job state commit so a transient
        // history write error never marks a succeeded job failed or triggers duplicate runs.
        try {
          await this.withQuotaRecovery(() =>
            this.storage.putRun({
              namespace: this.namespace,
              runId,
              jobId: job.id,
              startedAt,
              finishedAt,
              status: 'success',
              attempt,
            })
          );
          await this.pruneJobRuns(job.id, finishedAt);
        } catch (historyErr) {
          this.logger.error('TabCron: Failed to persist run history for succeeded job.', {
            jobId: job.id,
            runId,
            error: historyErr instanceof Error ? historyErr.message : String(historyErr),
          });
        }

        this.emit({
          type: 'job:completed',
          jobId: job.id,
          runId,
          attempt,
          durationMs: Math.max(0, finishedAt - startedAt),
          timestamp: finishedAt,
        });

        return true;
      } catch (err) {
        cancelTimeout();
        const finishedAt = this.now();

        // Stopped before the handler was even called.
        if (cleanAbort && !handlerPromise) interrupted = true;

        // If the run is over but its handler is still going, keep the per-job Web Lock held until
        // the handler settles so no other run can overlap it (F08). The state below is always
        // saved first, so no tab can take the lock while the job still says 'running'.
        if ((timedOut || interrupted) && handlerPromise && !handlerSettled) {
          lingeringHandler = handlerPromise;
        }

        // Case A: Clean stop() or leadership handover — restore status without counting a failure (F11).
        if (interrupted && !timedOut) {
          await this.withJobStateLock(job.id, async () => {
            const current = await this.getJob(job.id);
            if (!current || current.activeRunId !== runId) return;
            const pausedDuringRun = current.status === 'paused';
            current.status = pausedDuringRun ? 'paused' : previousStatus;
            current.activeRunId = undefined;
            current.previousStatus = undefined;
            // This occurrence had started, so `skip` must not treat it as missed later.
            if (current.nextRunAt === job.nextRunAt) {
              current.retryFor ??= opts.occurrence;
            }
            current.updatedAt = finishedAt;
            await this.withQuotaRecovery(() => this.storage.putJob(current));
          });
          return false;
        }

        // Case B: Real handler failure or timeout.
        const errorMessage = err instanceof Error ? err.message : String(err);
        const runStatus: Exclude<JobRunStatus, 'success'> = timedOut ? 'timeout' : 'error';

        const errorCommit = await this.withJobStateLock(job.id, async () => {
          const current = await this.getJob(job.id);
          if (!current || current.activeRunId !== runId) {
            return null;
          }

          const failures = (current.consecutiveFailures ?? 0) + 1;
          const exhausted = failures > current.maxRetries;
          const pausedDuringRun = current.status === 'paused';
          // A manual run of a paused or failed job never puts it back on schedule.
          const offSchedule = opts.isManual && isOffSchedule(previousStatus) ? previousStatus : null;
          const willRetry = !exhausted && !pausedDuringRun && !offSchedule;

          current.activeRunId = undefined;
          current.previousStatus = undefined;
          current.consecutiveFailures = failures;
          current.crashCount = 0;
          current.lastRunAt = finishedAt;
          current.updatedAt = finishedAt;

          if (willRetry) {
            const backoffMs = this.computeRetryDelayMs(
              current.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS,
              failures
            );
            current.status = 'active';
            current.nextRunAt = finishedAt + backoffMs;
            current.retryFor = opts.occurrence ?? current.retryFor ?? finishedAt;
          } else {
            current.status = pausedDuringRun ? 'paused' : (offSchedule ?? 'failed');
            current.retryFor = undefined;
          }

          await this.withQuotaRecovery(() => this.storage.putJob(current));
          return { failures, willRetry, exhausted };
        });

        if (!errorCommit) {
          return false;
        }

        const { failures, willRetry, exhausted } = errorCommit;

        try {
          await this.withQuotaRecovery(() =>
            this.storage.putRun({
              namespace: this.namespace,
              runId,
              jobId: job.id,
              startedAt,
              finishedAt,
              status: runStatus,
              attempt,
              error: errorMessage,
            })
          );
          await this.pruneJobRuns(job.id, finishedAt);
        } catch (historyErr) {
          this.logger.error('TabCron: Failed to persist run history for failed job.', {
            jobId: job.id,
            runId,
            error: historyErr instanceof Error ? historyErr.message : String(historyErr),
          });
        }

        this.emit({
          type: 'job:failed',
          jobId: job.id,
          runId,
          attempt,
          status: runStatus,
          error: errorMessage,
          willRetry,
          timestamp: finishedAt,
        });

        if (exhausted) {
          const deadLetter: DeadLetterInfo = {
            jobId: job.id,
            runId,
            attempts: failures,
            status: runStatus,
            error: errorMessage,
            timestamp: finishedAt,
          };
          this.emit({
            type: 'job:dead_letter',
            ...deadLetter,
          });
          // Not awaited: the run is over, and the callback may itself call dispose().
          void this.notifyDeadLetter(deadLetter);
        }

        return false;
      } finally {
        cancelTimeout?.();
        this.leaderAbortSignal?.removeEventListener('abort', onLeaderAbort);
      }
    } finally {
      this.activeRunControls.delete(runControl);
      // Most handlers have reacted to the signal by now. Wait for the release then, so the job can
      // be started again as soon as this run is reported as over.
      if (lingeringHandler && !handlerSettled) {
        void lingeringHandler.then(releaseJobLock, releaseJobLock);
      } else {
        await releaseJobLock();
      }
    }
  }

  private computeRetryDelayMs(baseDelayMs: number, failureCount: number): number {
    const exponential = baseDelayMs * 2 ** (failureCount - 1);
    const capped = Math.min(exponential, this.maxRetryDelayMs);
    if (this.retryJitterRatio === 0) {
      return capped;
    }
    const jitterMultiplier = 1 + (this.random() * 2 - 1) * this.retryJitterRatio;
    return Math.max(0, Math.round(capped * jitterMultiplier));
  }

  private storageKeyName(keyId: string): string {
    return keyId === 'default'
      ? scopedName('key', this.namespace)
      : scopedName('key', this.namespace, keyId);
  }

  private activeKeyMetaName(): string {
    return scopedName('active-key', this.namespace);
  }

  private keyModeMetaName(): string {
    return scopedName('keymode', this.namespace);
  }

  private activeKeyMeta(mode: 'passphrase' | 'idb', keyId: string): Record<string, unknown> {
    return { [this.keyModeMetaName()]: mode, [this.activeKeyMetaName()]: keyId };
  }

  private passphraseMetaName(keyId: string): string {
    return scopedName('passphrase-meta', this.namespace, keyId);
  }

  private async getActiveEncryptionKey(): Promise<{ keyId: string; key: CryptoKey }> {
    const supplied = this.suppliedKeyId ? this.keyring.get(this.suppliedKeyId) : undefined;
    if (this.suppliedKeyId && supplied) {
      return { keyId: this.suppliedKeyId, key: supplied };
    }

    const { keyMode, activeId } = await this.readActiveKeyState();
    // In passphrase mode, NEVER fall back to generating or storing a key on disk (F18).
    if (keyMode === 'passphrase') {
      return this.getMemoryOnlyKey(activeId);
    }
    const current = activeId ? await this.getDeviceKey(activeId) : null;
    if (current) {
      return current;
    }

    return LeaderElection.withExclusiveLock(
      scopedName('keyinit', this.namespace),
      async () => {
        const latest = await this.readActiveKeyState();
        if (latest.keyMode === 'passphrase') {
          return this.getMemoryOnlyKey(latest.activeId);
        }
        let keyId = latest.activeId ?? 'default';
        const existing = await this.getDeviceKey(keyId);
        if (existing) {
          return existing;
        }

        // The id may already belong to a passphrase or supplied key. Never put a second key on it.
        if (
          this.memoryOnlyKeys.has(keyId) ||
          (await this.storage.getMeta(this.passphraseMetaName(keyId)))
        ) {
          keyId = newDeviceKeyId(this.now());
        }
        const generated = await TabCronCrypto.generateKey();
        await this.storage.putKeyState({
          key: { id: this.storageKeyName(keyId), value: generated },
          meta: this.activeKeyMeta('idb', keyId),
        });
        this.keyring.set(keyId, generated);
        this.activeKeyId = keyId;
        return { keyId, key: generated };
      },
      this.hasLockManagerOverride ? this.lockManager : undefined
    );
  }

  /** Mode and key id change together, so they must also be read together. */
  private async readActiveKeyState(): Promise<{ keyMode?: string; activeId?: string }> {
    const [keyMode, activeId] = (await this.storage.getMetas([
      this.keyModeMetaName(),
      this.activeKeyMetaName(),
    ])) as [string | undefined, string | undefined];
    return { keyMode, activeId };
  }

  /** Returns a key stored on this device, never a memory-only key that shares its id. */
  private async getDeviceKey(keyId: string): Promise<{ keyId: string; key: CryptoKey } | null> {
    if (this.memoryOnlyKeys.has(keyId)) {
      return null;
    }
    const key = this.keyring.get(keyId) ?? (await this.storage.getKey(this.storageKeyName(keyId)));
    if (!key) {
      return null;
    }
    this.keyring.set(keyId, key);
    this.activeKeyId = keyId;
    return { keyId, key };
  }

  /**
   * Picks the write key in passphrase mode. After another tab rotates the passphrase, this tab
   * keeps writing with the passphrase key it already holds until the new one is unlocked here.
   */
  private getMemoryOnlyKey(storedActiveId?: string): { keyId: string; key: CryptoKey } {
    for (const keyId of [storedActiveId, this.activeKeyId]) {
      const key = keyId ? this.keyring.get(keyId) : undefined;
      if (keyId && key && this.memoryOnlyKeys.has(keyId)) {
        this.activeKeyId = keyId;
        return { keyId, key };
      }
    }
    throw new KeyLockedError(storedActiveId ?? this.activeKeyId ?? 'passphrase');
  }

  private async getCheckpointKey(
    runKey: { keyId: string; key: CryptoKey } | null
  ): Promise<{ keyId: string; key: CryptoKey }> {
    try {
      return await this.getActiveEncryptionKey();
    } catch (err) {
      // The key changed mid-run to one this tab cannot open: finish with the key we started with.
      if (err instanceof KeyLockedError && runKey) return runKey;
      throw err;
    }
  }

  private async resolveDecryptionKey(blobKeyId?: string): Promise<CryptoKey> {
    const keyId = blobKeyId ?? 'default';
    const inMemory = this.keyring.get(keyId);
    if (inMemory) {
      return inMemory;
    }
    if (keyId === 'default' && this.providedCryptoKey) {
      return this.providedCryptoKey;
    }

    const stored = await this.storage.getKey(this.storageKeyName(keyId));
    if (stored) {
      this.keyring.set(keyId, stored);
      return stored;
    }

    throw new KeyLockedError(keyId);
  }

  private async withQuotaRecovery<T>(write: () => Promise<T>): Promise<T> {
    try {
      return await write();
    } catch (err) {
      if (!isQuotaExceededError(err)) {
        throw err;
      }
      const prunedRuns = await this.storage.pruneOldestRuns(
        this.quotaPruneBatchSize,
        this.namespace
      );
      this.logger.warn(
        'TabCron: QuotaExceededError encountered; pruned oldest run history and retrying write.',
        { namespace: this.namespace, prunedRuns }
      );
      this.emit({
        type: 'storage:quota_recovered',
        namespace: this.namespace,
        prunedRuns,
        timestamp: this.now(),
      });
      return write();
    }
  }

  private async pruneJobRuns(jobId: string, now: number): Promise<void> {
    await this.storage.pruneRuns(
      jobId,
      {
        maxRunsPerJob: this.maxRunsPerJob,
        olderThanTimestamp:
          this.runRetentionMs !== undefined ? now - this.runRetentionMs : undefined,
      },
      this.namespace
    );
  }

  private ensureChannel(): void {
    if (!this.channel && !this.disposed && typeof BroadcastChannel !== 'undefined') {
      this.channel = new BroadcastChannel(scopedName('events', this.namespace));
      this.channel.onmessage = (msg) => {
        const ev = msg.data as TabCronEvent | undefined;
        if (!ev || typeof ev.type !== 'string') return;
        if (ev.type === 'crypto:key_rotated' && ev.namespace === this.namespace) {
          // Only switch when this tab holds the new key; otherwise keep writing with the current one.
          if (this.keyring.has(ev.keyId)) {
            this.activeKeyId = ev.keyId;
          }
        }
      };
    }
  }

  private stopTickLoop(): void {
    if (this.tickTimer !== null) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }

  private abortActiveRuns(): void {
    for (const control of this.activeRunControls) {
      control.markCleanAbort();
      control.controller.abort(new Error('Scheduler stopped'));
    }
    this.activeRunControls.clear();
  }

  private emit(event: TabCronEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (err) {
        this.logger.error('TabCron: Event listener error.', {
          eventType: event.type,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (this.channel) {
      try {
        this.channel.postMessage(event);
      } catch {
        // Ignore BroadcastChannel postMessage errors if channel is closing.
      }
    }
  }
}
