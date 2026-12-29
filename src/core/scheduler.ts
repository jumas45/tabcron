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
  private readonly maxRunsPerJob: number;
  private readonly runRetentionMs?: number;
  private readonly maxRetryDelayMs: number;
  private readonly retryJitterRatio: number;
  private readonly quotaPruneBatchSize: number;

  private readonly handlers = new Map<string, JobHandler<any, any>>();
  private readonly listeners = new Set<EventListener>();
  private readonly activeRunControls = new Set<ActiveRunControl>();
  private readonly activeJobDispatches = new Map<string, Promise<void>>();
  private readonly lingeringLockReleases = new Set<() => void>();
  private readonly keyring = new Map<string, CryptoKey>();

  private activeKeyId: string | null = null;
  private providedCryptoKey?: CryptoKey;
  private channel: BroadcastChannel | null = null;
  private disposed = false;
  private stopped = false;
  private runGeneration = 0;
  private election: LeaderElection | null = null;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private scanning = false;
  private lastTickAt: number | null = null;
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
      this.activeKeyId = 'default';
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
   * Resolves once all currently dispatched in-flight job executions finish.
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
        this.stopped = false;
        this.emit({
          type: 'leader:acquired',
          namespace: this.namespace,
          timestamp: this.now(),
        });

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
    this.stopTickLoop();
    this.abortActiveRuns();
    const prevElection = this.election;
    this.election = null;
    this.leaderAbortSignal = null;
    prevElection?.stop();
  }

  /**
   * Permanently tears down the scheduler engine, closing its BroadcastChannel and listeners.
   */
  public async dispose(): Promise<void> {
    this.disposed = true;
    await this.stop();
    for (const release of this.lingeringLockReleases) {
      release();
    }
    this.lingeringLockReleases.clear();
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
    if (keyId === 'default') {
      this.providedCryptoKey = key;
    }
    if (makeActive) {
      this.activeKeyId = keyId;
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
    const legacySaltKey = `tabcron:salt:${this.namespace}:${keyId}`;

    const derivedKey = await LeaderElection.withExclusiveLock(
      `tabcron:saltinit:${this.namespace}:${keyId}`,
      async () => {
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
            const verified = await this.cryptoHelper.decryptJSON<PassphraseVerifierPayload>(
              candidateKey,
              existingMeta.verifier
            );
            if (
              verified.kind !== 'tabcron-verifier' ||
              verified.namespace !== this.namespace ||
              verified.keyId !== keyId
            ) {
              throw new Error('Verifier payload mismatch');
            }
          } catch {
            throw new Error(`TabCron: Invalid passphrase for key "${keyId}".`);
          }

          await this.storage.putMeta(this.keyModeMetaName(), 'passphrase');
          if (options.makeActive !== false) {
            await this.storage.putMeta(this.activeKeyMetaName(), keyId);
          }
          return candidateKey;
        }

        // First-time initialization (or upgrade from legacy salt-only record)
        const legacySalt = await this.storage.getMeta<Uint8Array>(legacySaltKey);
        const salt =
          legacySalt instanceof Uint8Array && legacySalt.byteLength > 0
            ? legacySalt
            : TabCronCrypto.generateSalt();
        const iterations = options.iterations ?? DEFAULT_PBKDF2_ITERATIONS;

        const key = await TabCronCrypto.deriveKeyFromPassphrase(passphrase, salt, iterations);
        const verifier = await this.cryptoHelper.encryptJSON<PassphraseVerifierPayload>(
          key,
          { kind: 'tabcron-verifier', namespace: this.namespace, keyId },
          keyId
        );

        await this.storage.putMeta(metaKey, {
          salt,
          iterations,
          verifier,
        } satisfies PassphraseMetaRecord);
        await this.storage.putMeta(this.keyModeMetaName(), 'passphrase');
        if (options.makeActive !== false) {
          await this.storage.putMeta(this.activeKeyMetaName(), keyId);
        }
        return key;
      },
      this.hasLockManagerOverride ? this.lockManager : undefined
    );

    this.keyring.set(keyId, derivedKey);
    if (options.makeActive !== false) {
      this.activeKeyId = keyId;
    }

    return { keyId };
  }

  /**
   * Rotates the active encryption key while keeping previous keys accessible for decrypting
   * existing jobs and checkpoints, and notifies peer tabs over BroadcastChannel.
   */
  public async rotateKey(options: RotateKeyOptions = {}): Promise<{ keyId: string }> {
    const now = this.now();
    const newKeyId =
      options.newKeyId ?? `k_${now}_${Math.random().toString(36).slice(2, 8)}`;

    if (options.passphrase !== undefined) {
      await this.unlockWithPassphrase(options.passphrase, {
        keyId: newKeyId,
        iterations: options.iterations,
        makeActive: true,
      });
    } else {
      await LeaderElection.withExclusiveLock(
        `tabcron:keyinit:${this.namespace}`,
        async () => {
          const generated = await TabCronCrypto.generateKey();
          await this.storage.putKey(this.storageKeyName(newKeyId), generated);
          await this.storage.putMeta(this.keyModeMetaName(), 'idb');
          await this.storage.putMeta(this.activeKeyMetaName(), newKeyId);
          this.keyring.set(newKeyId, generated);
          this.activeKeyId = newKeyId;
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
      const existing = await this.storage.getJob(input.id);
      const isSameNamespaceExisting =
        existing !== undefined && (existing.namespace ?? 'default') === this.namespace;
      const preserveLiveState = isSameNamespaceExisting && !input.overwrite;

      const scheduleUnchanged =
        preserveLiveState && schedulesEqual(existing.schedule, input.schedule);

      const nextRunAt = scheduleUnchanged
        ? existing.nextRunAt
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
        lastRunAt: preserveLiveState ? existing.lastRunAt : undefined,
        consecutiveFailures: preserveLiveState ? (existing.consecutiveFailures ?? 0) : 0,
        activeRunId: preserveLiveState ? existing.activeRunId : undefined,
        previousStatus: preserveLiveState ? existing.previousStatus : undefined,
        status: preserveLiveState ? existing.status : (input.status ?? 'active'),
        createdAt: preserveLiveState ? existing.createdAt : now,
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
    const job = await this.storage.getJob(jobId);
    if (!job || (job.namespace ?? 'default') !== this.namespace) {
      return undefined;
    }
    return job;
  }

  public async getRuns(jobId: string, limit?: number): Promise<JobRunRecord[]> {
    return this.storage.getRunsForJob(jobId, limit);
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
      await this.storage.deleteJob(jobId);
      this.emit({ type: 'job:removed', jobId, timestamp: this.now() });
    });
  }

  public async triggerJob(jobId: string): Promise<void> {
    const job = await this.getJob(jobId);
    if (!job) throw new Error(`TabCron: Job "${jobId}" not found.`);
    await this.executeJob(job, {
      isManual: true,
      scheduledAt: this.now(),
      nextRunAtAfterSuccess:
        job.status === 'active'
          ? computeNextRunAt(job.schedule, this.now())
          : job.nextRunAt,
    });
  }

  /**
   * Crash-recovery sweep: resets `running` jobs in this namespace whose Web Lock is no longer held.
   * Restores `paused` manual runs back to `paused` and bounds repeated crash loops via `maxRetries`.
   */
  public async recoverOrphanedJobs(): Promise<string[]> {
    const runningJobs = await this.storage.getJobsByStatus('running', this.namespace);
    const recovered: string[] = [];
    const now = this.now();

    for (const job of runningJobs) {
      const stillLocked = await LeaderElection.isJobLocked(
        job.id,
        this.hasLockManagerOverride ? this.lockManager : undefined,
        this.namespace
      );
      if (stillLocked) {
        continue;
      }

      const recoveryResult = await this.withJobStateLock(job.id, async () => {
        const fresh = await this.getJob(job.id);
        if (!fresh || fresh.status !== 'running') {
          return null;
        }

        const runId = fresh.activeRunId ?? generateRunId();
        const wasPaused = fresh.previousStatus === 'paused';
        const failures = wasPaused
          ? (fresh.consecutiveFailures ?? 0)
          : (fresh.consecutiveFailures ?? 0) + 1;
        const deadLettered = !wasPaused && failures > fresh.maxRetries;

        fresh.activeRunId = undefined;
        fresh.previousStatus = undefined;
        fresh.consecutiveFailures = failures;
        fresh.updatedAt = now;

        if (wasPaused) {
          fresh.status = 'paused';
        } else if (deadLettered) {
          fresh.status = 'failed';
        } else {
          const evaluation = evaluateDueSchedule(
            fresh.schedule,
            fresh.nextRunAt,
            now,
            fresh.misfirePolicy,
            { misfireGraceMs: this.misfireGraceMs, maxCatchUpRuns: this.maxCatchUpRuns }
          );
          fresh.status = 'active';
          fresh.nextRunAt = evaluation.runsToExecute > 0 ? now : evaluation.nextRunAt;
        }

        await this.withQuotaRecovery(() => this.storage.putJob(fresh));
        return { runId, attempt: Math.max(1, failures), deadLettered, failures };
      });

      if (!recoveryResult) {
        continue;
      }

      try {
        await this.withQuotaRecovery(() =>
          this.storage.putRun({
            runId: recoveryResult.runId,
            jobId: job.id,
            startedAt: job.updatedAt,
            finishedAt: now,
            status: 'aborted',
            attempt: recoveryResult.attempt,
            error: 'Recovered orphaned running job after leader interruption.',
          })
        );
      } catch (err) {
        this.logger.error('TabCron: Failed to persist orphan recovery run history.', {
          jobId: job.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }

      recovered.push(job.id);
      this.emit({ type: 'job:recovered', jobId: job.id, timestamp: now });

      if (recoveryResult.deadLettered) {
        const deadLetter: DeadLetterInfo = {
          jobId: job.id,
          runId: recoveryResult.runId,
          attempts: recoveryResult.failures,
          status: 'aborted',
          error: 'Job exceeded maxRetries across repeated leader crash recoveries.',
          timestamp: now,
        };
        this.emit({ type: 'job:dead_letter', ...deadLetter });
        if (this.onDeadLetter) {
          try {
            await this.onDeadLetter(deadLetter);
          } catch (dlqErr) {
            this.logger.error('TabCron: onDeadLetter callback failed.', {
              jobId: job.id,
              error: dlqErr instanceof Error ? dlqErr.message : String(dlqErr),
            });
          }
        }
      }
    }

    return recovered;
  }

  /**
   * Non-blocking wall-clock scan: checks wake drift, finds due jobs in this namespace,
   * and dispatches each eligible job independently up to `maxConcurrentJobs` without
   * waiting for slow handlers to finish.
   */
  public async tick(): Promise<void> {
    if (this.scanning || this.stopped || this.disposed || this.leaderAbortSignal?.aborted) {
      return;
    }

    this.scanning = true;
    const myGen = this.runGeneration;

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

      const dueJobs = await this.storage.getDueJobs(now, this.namespace);
      if (this.stopped || this.disposed || this.runGeneration !== myGen) {
        return;
      }

      for (const job of dueJobs) {
        if (this.stopped || this.disposed || this.runGeneration !== myGen) {
          break;
        }
        if (this.activeJobDispatches.has(job.id)) {
          continue;
        }
        if (this.activeJobDispatches.size >= this.maxConcurrentJobs) {
          break;
        }

        const dispatchPromise = this.dispatchJobPlan(job, now, myGen)
          .catch((err) => {
            this.logger.error('TabCron: Unexpected error during job dispatch.', {
              jobId: job.id,
              error: err instanceof Error ? err.message : String(err),
            });
          })
          .finally(() => {
            this.activeJobDispatches.delete(job.id);
          });

        this.activeJobDispatches.set(job.id, dispatchPromise);
      }
    } finally {
      this.scanning = false;
    }
  }

  private async dispatchJobPlan(
    job: StoredJobRecord,
    scheduledNow: number,
    generation: number
  ): Promise<void> {
    if (this.stopped || this.disposed || this.runGeneration !== generation) {
      return;
    }

    const plan = evaluateDueSchedule(
      job.schedule,
      job.nextRunAt,
      scheduledNow,
      job.misfirePolicy,
      { misfireGraceMs: this.misfireGraceMs, maxCatchUpRuns: this.maxCatchUpRuns }
    );

    if (plan.runsToExecute === 0) {
      await this.withJobStateLock(job.id, async () => {
        const latest = await this.getJob(job.id);
        if (!latest || latest.status !== 'active' || latest.nextRunAt > scheduledNow) {
          return;
        }
        latest.nextRunAt = plan.nextRunAt;
        latest.updatedAt = scheduledNow;
        await this.withQuotaRecovery(() => this.storage.putJob(latest));
      });
      return;
    }

    for (let i = 0; i < plan.runsToExecute; i++) {
      if (this.stopped || this.disposed || this.runGeneration !== generation) {
        break;
      }
      const latest = await this.getJob(job.id);
      if (!latest || latest.status !== 'active') {
        break;
      }
      if (i === 0 && latest.nextRunAt > scheduledNow) {
        break;
      }

      const isFinalCatchUpRun = i === plan.runsToExecute - 1;
      const succeeded = await this.executeJob(latest, {
        isManual: false,
        scheduledAt: scheduledNow,
        bypassNextRunCheck: i > 0,
        nextRunAtAfterSuccess: isFinalCatchUpRun ? plan.nextRunAt : latest.nextRunAt,
      });

      // Stop catch-up immediately on failure, lock contention, clean stop, or locked passphrase
      // so retries always honor backoff instead of burning all attempts in a tight loop.
      if (!succeeded) {
        break;
      }
    }
  }

  private withJobStateLock<T>(jobId: string, fn: () => Promise<T>): Promise<T> {
    return LeaderElection.withExclusiveLock(
      `tabcron:jobstate:${this.namespace}:${jobId}`,
      fn,
      this.hasLockManagerOverride ? this.lockManager : undefined
    );
  }

  private async executeJob(
    initialJob: StoredJobRecord,
    opts: {
      isManual: boolean;
      scheduledAt: number;
      bypassNextRunCheck?: boolean;
      nextRunAtAfterSuccess: number;
    }
  ): Promise<boolean> {
    const acquired = await LeaderElection.acquireJobLock(
      initialJob.id,
      this.hasLockManagerOverride ? this.lockManager : undefined,
      this.namespace
    );

    if (!acquired.acquired) {
      return false;
    }

    let deferLockRelease = false;
    const releaseJobLock = (): Promise<void> => {
      this.lingeringLockReleases.delete(releaseJobLock);
      return acquired.release();
    };

    try {
      const startedAt = this.now();
      const runId = generateRunId();

      // Atomically verify status, nextRunAt, and claim activeRunId under the state lock.
      const startState = await this.withJobStateLock(initialJob.id, async () => {
        const fresh = await this.getJob(initialJob.id);
        if (!fresh) return null;
        if (!opts.isManual) {
          if (fresh.status !== 'active') return null;
          if (!opts.bypassNextRunCheck && fresh.nextRunAt > opts.scheduledAt) return null;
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

      this.emit({
        type: 'job:started',
        jobId: job.id,
        runId,
        attempt,
        timestamp: startedAt,
      });

      const controller = new AbortController();
      let cleanAbort = false;
      const runControl: ActiveRunControl = {
        controller,
        markCleanAbort: () => {
          cleanAbort = true;
        },
      };
      this.activeRunControls.add(runControl);

      let timedOut = false;
      let cancelTimeout: () => void = () => {};
      let handlerSettled = false;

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
            const cp = await this.storage.getCheckpoint(job.id);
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
              const { keyId, key } = await this.getActiveEncryptionKey();
              storedState = await this.cryptoHelper.encryptJSON(key, state, keyId);
            }

            await this.withJobStateLock(job.id, async () => {
              await assertActiveRunFenced();
              await this.withQuotaRecovery(() =>
                this.storage.putCheckpoint({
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
              await this.storage.deleteCheckpoint(job.id);
            });
          },
        };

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

        await Promise.race([handlerPromise, timeoutPromise]);

        const finishedAt = this.now();
        const committed = await this.withJobStateLock(job.id, async () => {
          const current = await this.getJob(job.id);
          if (!current || current.activeRunId !== runId) {
            return false;
          }

          const pausedDuringRun = current.status === 'paused';
          const preserveManualTerminalState =
            opts.isManual && (previousStatus === 'paused' || previousStatus === 'failed');

          current.status = pausedDuringRun
            ? 'paused'
            : preserveManualTerminalState
              ? previousStatus
              : 'active';
          current.activeRunId = undefined;
          current.previousStatus = undefined;
          current.lastRunAt = finishedAt;
          current.consecutiveFailures = 0;
          current.nextRunAt = opts.nextRunAtAfterSuccess;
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
        const finishedAt = this.now();

        // If timed out while an unresponsive handler is still running, keep the per-job
        // Web Lock held until the handler settles so its own retry cannot overlap it (F08).
        if (timedOut && handlerPromise && !handlerSettled) {
          deferLockRelease = true;
          this.lingeringLockReleases.add(releaseJobLock);
          void handlerPromise.then(
            () => releaseJobLock(),
            () => releaseJobLock()
          );
        }

        // Case A: Passphrase vault not unlocked yet — defer cleanly without burning retries (F17).
        if (err instanceof KeyLockedError) {
          await this.withJobStateLock(job.id, async () => {
            const current = await this.getJob(job.id);
            if (!current || current.activeRunId !== runId) return;
            const pausedDuringRun = current.status === 'paused';
            current.status = pausedDuringRun ? 'paused' : previousStatus;
            current.activeRunId = undefined;
            current.previousStatus = undefined;
            current.updatedAt = finishedAt;
            await this.withQuotaRecovery(() => this.storage.putJob(current));
          });
          this.logger.warn(
            'TabCron: Deferred encrypted job until passphrase key is unlocked.',
            { jobId: job.id, keyId: err.keyId }
          );
          return false;
        }

        // Case B: Clean stop() or leadership handover — restore status without counting a failure (F11).
        if (cleanAbort && !timedOut) {
          await this.withJobStateLock(job.id, async () => {
            const current = await this.getJob(job.id);
            if (!current || current.activeRunId !== runId) return;
            const pausedDuringRun = current.status === 'paused';
            current.status = pausedDuringRun ? 'paused' : previousStatus;
            current.activeRunId = undefined;
            current.previousStatus = undefined;
            current.updatedAt = finishedAt;
            await this.withQuotaRecovery(() => this.storage.putJob(current));
          });
          return false;
        }

        // Case C: Real handler failure or timeout.
        const errorMessage = err instanceof Error ? err.message : String(err);
        const runStatus: Exclude<JobRunStatus, 'success'> = timedOut
          ? 'timeout'
          : controller.signal.aborted
            ? 'aborted'
            : 'error';

        const errorCommit = await this.withJobStateLock(job.id, async () => {
          const current = await this.getJob(job.id);
          if (!current || current.activeRunId !== runId) {
            return null;
          }

          const failures = (current.consecutiveFailures ?? 0) + 1;
          const willRetry = failures <= current.maxRetries;
          const pausedDuringRun = current.status === 'paused';

          current.activeRunId = undefined;
          current.previousStatus = undefined;
          current.consecutiveFailures = failures;
          current.lastRunAt = finishedAt;
          current.updatedAt = finishedAt;

          if (willRetry) {
            const backoffMs = this.computeRetryDelayMs(
              current.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS,
              failures
            );
            current.status =
              pausedDuringRun || (opts.isManual && previousStatus === 'paused')
                ? 'paused'
                : 'active';
            current.nextRunAt = finishedAt + backoffMs;
          } else {
            current.status = pausedDuringRun ? 'paused' : 'failed';
          }

          await this.withQuotaRecovery(() => this.storage.putJob(current));
          return { failures, willRetry };
        });

        if (!errorCommit) {
          return false;
        }

        const { failures, willRetry } = errorCommit;

        try {
          await this.withQuotaRecovery(() =>
            this.storage.putRun({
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

        if (!willRetry) {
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
          if (this.onDeadLetter) {
            try {
              await this.onDeadLetter(deadLetter);
            } catch (dlqErr) {
              this.logger.error('TabCron: onDeadLetter callback failed.', {
                jobId: job.id,
                error: dlqErr instanceof Error ? dlqErr.message : String(dlqErr),
              });
            }
          }
        }

        return false;
      } finally {
        cancelTimeout?.();
        this.leaderAbortSignal?.removeEventListener('abort', onLeaderAbort);
        this.activeRunControls.delete(runControl);
      }
    } finally {
      if (!deferLockRelease) {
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
      ? `tabcron:key:${this.namespace}`
      : `tabcron:key:${this.namespace}:${keyId}`;
  }

  private activeKeyMetaName(): string {
    return `tabcron:active-key:${this.namespace}`;
  }

  private keyModeMetaName(): string {
    return `tabcron:keymode:${this.namespace}`;
  }

  private passphraseMetaName(keyId: string): string {
    return `tabcron:passphrase-meta:${this.namespace}:${keyId}`;
  }

  private async getActiveEncryptionKey(): Promise<{ keyId: string; key: CryptoKey }> {
    const [keyMode, storedActiveId] = await Promise.all([
      this.storage.getMeta<string>(this.keyModeMetaName()),
      this.storage.getMeta<string>(this.activeKeyMetaName()),
    ]);

    // In passphrase mode, NEVER fall back to generating or storing a key on disk (F18).
    if (keyMode === 'passphrase') {
      const targetKeyId = this.activeKeyId ?? storedActiveId ?? 'passphrase';
      const memKey = this.keyring.get(targetKeyId);
      if (memKey) {
        this.activeKeyId = targetKeyId;
        return { keyId: targetKeyId, key: memKey };
      }
      throw new KeyLockedError(targetKeyId);
    }

    // Sync cross-tab key rotation immediately if another tab updated activeKeyMetaName (F19).
    if (storedActiveId && storedActiveId !== this.activeKeyId) {
      const cached = this.keyring.get(storedActiveId);
      if (cached) {
        this.activeKeyId = storedActiveId;
        return { keyId: storedActiveId, key: cached };
      }
      const rotated = await this.storage.getKey(this.storageKeyName(storedActiveId));
      if (rotated) {
        this.keyring.set(storedActiveId, rotated);
        this.activeKeyId = storedActiveId;
        return { keyId: storedActiveId, key: rotated };
      }
    }

    if (this.activeKeyId) {
      const memKey = this.keyring.get(this.activeKeyId);
      if (memKey) {
        return { keyId: this.activeKeyId, key: memKey };
      }
    }

    return LeaderElection.withExclusiveLock(
      `tabcron:keyinit:${this.namespace}`,
      async () => {
        const latestKeyMode = await this.storage.getMeta<string>(this.keyModeMetaName());
        const latestActiveId =
          (await this.storage.getMeta<string>(this.activeKeyMetaName())) ?? 'default';

        if (latestKeyMode === 'passphrase') {
          const targetId = this.activeKeyId ?? latestActiveId;
          const memKey = this.keyring.get(targetId);
          if (memKey) {
            this.activeKeyId = targetId;
            return { keyId: targetId, key: memKey };
          }
          throw new KeyLockedError(targetId);
        }

        const storageName = this.storageKeyName(latestActiveId);
        const existing = await this.storage.getKey(storageName);
        if (existing) {
          this.keyring.set(latestActiveId, existing);
          this.activeKeyId = latestActiveId;
          return { keyId: latestActiveId, key: existing };
        }

        const generated = await TabCronCrypto.generateKey();
        await this.storage.putKey(storageName, generated);
        await this.storage.putMeta(this.keyModeMetaName(), 'idb');
        await this.storage.putMeta(this.activeKeyMetaName(), latestActiveId);
        this.keyring.set(latestActiveId, generated);
        this.activeKeyId = latestActiveId;
        return { keyId: latestActiveId, key: generated };
      },
      this.hasLockManagerOverride ? this.lockManager : undefined
    );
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
      const prunedRuns = await this.storage.pruneOldestRuns(this.quotaPruneBatchSize);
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
    await this.storage.pruneRuns(jobId, {
      maxRunsPerJob: this.maxRunsPerJob,
      olderThanTimestamp:
        this.runRetentionMs !== undefined ? now - this.runRetentionMs : undefined,
    });
  }

  private ensureChannel(): void {
    if (!this.channel && !this.disposed && typeof BroadcastChannel !== 'undefined') {
      this.channel = new BroadcastChannel(`tabcron:events:${this.namespace}`);
      this.channel.onmessage = (msg) => {
        const ev = msg.data as TabCronEvent | undefined;
        if (!ev || typeof ev.type !== 'string') return;
        if (ev.type === 'crypto:key_rotated' && ev.namespace === this.namespace) {
          this.activeKeyId = ev.keyId;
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
