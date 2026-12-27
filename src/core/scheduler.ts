import { TabCronCrypto, isEncryptedBlob } from './crypto';
import { LeaderElection, type LockManagerLike } from './leader-election';
import { computeNextRunAt, evaluateDueSchedule, validateSchedule } from './schedule';
import { TabCronStorage } from '../storage/db';
import type {
  EncryptedBlob,
  JobContext,
  JobDefinition,
  JobHandler,
  JobInput,
  JobRunRecord,
  JobRunStatus,
  StoredJobRecord,
  TabCronEvent,
} from '../types';

export interface SchedulerEngineOptions {
  namespace?: string;
  storage?: TabCronStorage;
  lockManager?: LockManagerLike;
  cryptoKey?: CryptoKey;
  now?: () => number;
  tickIntervalMs?: number;
  misfireGraceMs?: number;
  maxCatchUpRuns?: number;
  maxRunsPerJob?: number;
  runRetentionMs?: number;
}

type EventListener = (event: TabCronEvent) => void;

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_RETRY_DELAY_MS = 5_000;
const DEFAULT_TICK_INTERVAL_MS = 1_000;
const DEFAULT_MAX_RUNS_PER_JOB = 100;

function generateRunId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `run_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export class SchedulerEngine {
  private readonly namespace: string;
  private readonly storage: TabCronStorage;
  private readonly lockManager?: LockManagerLike;
  private readonly hasLockManagerOverride: boolean;
  private readonly cryptoHelper = new TabCronCrypto();
  private readonly now: () => number;
  private readonly tickIntervalMs: number;
  private readonly misfireGraceMs: number;
  private readonly maxCatchUpRuns: number;
  private readonly maxRunsPerJob: number;
  private readonly runRetentionMs?: number;

  private readonly handlers = new Map<string, JobHandler<any, any>>();
  private readonly listeners = new Set<EventListener>();
  private readonly activeControllers = new Set<AbortController>();

  private providedCryptoKey?: CryptoKey;
  private cachedCryptoKey?: CryptoKey;
  private channel: BroadcastChannel | null = null;
  private election: LeaderElection | null = null;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;
  private leaderAbortSignal: AbortSignal | null = null;

  constructor(options: SchedulerEngineOptions = {}) {
    this.namespace = options.namespace ?? 'default';
    this.storage = options.storage ?? new TabCronStorage();
    this.lockManager = options.lockManager;
    this.hasLockManagerOverride = 'lockManager' in options;
    this.providedCryptoKey = options.cryptoKey;
    this.now = options.now ?? (() => Date.now());
    this.tickIntervalMs = options.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS;
    this.misfireGraceMs = options.misfireGraceMs ?? 1_000;
    this.maxCatchUpRuns = options.maxCatchUpRuns ?? 10;
    this.maxRunsPerJob = options.maxRunsPerJob ?? DEFAULT_MAX_RUNS_PER_JOB;
    this.runRetentionMs = options.runRetentionMs;

    if (typeof BroadcastChannel !== 'undefined') {
      this.channel = new BroadcastChannel(`tabcron:events:${this.namespace}`);
    }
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

  public start(): Promise<void> {
    if (this.election) {
      return Promise.resolve();
    }

    const electionOptions = {
      namespace: this.namespace,
      ...(this.hasLockManagerOverride ? { lockManager: this.lockManager } : {}),
      onBecomeLeader: async (signal: AbortSignal) => {
        this.leaderAbortSignal = signal;
        this.emit({
          type: 'leader:acquired',
          namespace: this.namespace,
          timestamp: this.now(),
        });

        await this.recoverOrphanedJobs();
        if (signal.aborted) return;

        await this.tick();
        if (signal.aborted) return;

        this.tickTimer = setInterval(() => {
          void this.tick();
        }, this.tickIntervalMs);
      },
      onLoseLeader: () => {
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

    this.election = new LeaderElection(electionOptions);
    return this.election.start().finally(() => {
      this.election = null;
    });
  }

  public async stop(): Promise<void> {
    this.stopTickLoop();
    this.abortActiveRuns();
    this.election?.stop();
    this.election = null;
    this.leaderAbortSignal = null;
    if (this.channel) {
      this.channel.close();
      this.channel = null;
    }
  }

  public async addJob<TPayload = unknown>(
    input: JobInput<TPayload>
  ): Promise<JobDefinition<TPayload>> {
    validateSchedule(input.schedule);
    const now = this.now();
    const nextRunAt = computeNextRunAt(input.schedule, now);

    let storedPayload: unknown = input.payload;
    if (input.encryptPayload && input.payload !== undefined) {
      const key = await this.getOrCreateCryptoKey();
      storedPayload = await this.cryptoHelper.encryptJSON(key, input.payload);
    }

    const record: StoredJobRecord = {
      id: input.id,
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
      consecutiveFailures: 0,
      status: input.status ?? 'active',
      createdAt: now,
      updatedAt: now,
    };

    await this.storage.putJob(record);
    this.emit({
      type: 'job:updated',
      jobId: record.id,
      status: record.status,
      timestamp: now,
    });

    return {
      ...record,
      payload: input.payload,
    };
  }

  public async listJobs(): Promise<StoredJobRecord[]> {
    return this.storage.getAllJobs();
  }

  public async getJob(jobId: string): Promise<StoredJobRecord | undefined> {
    return this.storage.getJob(jobId);
  }

  public async getRuns(jobId: string, limit?: number): Promise<JobRunRecord[]> {
    return this.storage.getRunsForJob(jobId, limit);
  }

  public async pauseJob(jobId: string): Promise<void> {
    const job = await this.storage.getJob(jobId);
    if (!job) throw new Error(`TabCron: Job "${jobId}" not found.`);
    const now = this.now();
    job.status = 'paused';
    job.updatedAt = now;
    await this.storage.putJob(job);
    this.emit({ type: 'job:updated', jobId, status: 'paused', timestamp: now });
  }

  public async resumeJob(jobId: string): Promise<void> {
    const job = await this.storage.getJob(jobId);
    if (!job) throw new Error(`TabCron: Job "${jobId}" not found.`);
    const now = this.now();
    job.status = 'active';
    job.consecutiveFailures = 0;
    job.nextRunAt = computeNextRunAt(job.schedule, now);
    job.updatedAt = now;
    await this.storage.putJob(job);
    this.emit({ type: 'job:updated', jobId, status: 'active', timestamp: now });
  }

  public async removeJob(jobId: string): Promise<void> {
    await this.storage.deleteJob(jobId);
    this.emit({ type: 'job:removed', jobId, timestamp: this.now() });
  }

  public async triggerJob(jobId: string): Promise<void> {
    const job = await this.storage.getJob(jobId);
    if (!job) throw new Error(`TabCron: Job "${jobId}" not found.`);
    await this.executeJob(job, {
      isManual: true,
      nextRunAtAfterSuccess:
        job.status === 'active'
          ? computeNextRunAt(job.schedule, this.now())
          : job.nextRunAt,
    });
  }

  /**
   * Crash-recovery sweep: resets `running` jobs whose Web Lock is no longer held.
   */
  public async recoverOrphanedJobs(): Promise<string[]> {
    const runningJobs = await this.storage.getJobsByStatus('running');
    const recovered: string[] = [];
    const now = this.now();

    for (const job of runningJobs) {
      const stillLocked = await LeaderElection.isJobLocked(
        job.id,
        this.hasLockManagerOverride ? this.lockManager : undefined
      );
      if (stillLocked) {
        continue;
      }

      await this.storage.putRun({
        runId: generateRunId(),
        jobId: job.id,
        startedAt: job.updatedAt,
        finishedAt: now,
        status: 'aborted',
        attempt: (job.consecutiveFailures ?? 0) + 1,
        error: 'Recovered orphaned running job after leader interruption.',
      });

      const evaluation = evaluateDueSchedule(
        job.schedule,
        job.nextRunAt,
        now,
        job.misfirePolicy,
        { misfireGraceMs: this.misfireGraceMs, maxCatchUpRuns: this.maxCatchUpRuns }
      );

      job.status = 'active';
      job.nextRunAt = evaluation.runsToExecute > 0 ? now : evaluation.nextRunAt;
      job.updatedAt = now;
      await this.storage.putJob(job);

      recovered.push(job.id);
      this.emit({ type: 'job:recovered', jobId: job.id, timestamp: now });
    }

    return recovered;
  }

  /**
   * Evaluates wall-clock due jobs and dispatches them according to misfire rules.
   */
  public async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const now = this.now();
      const dueJobs = await this.storage.getDueJobs(now);

      for (const job of dueJobs) {
        if (this.leaderAbortSignal?.aborted) break;

        const plan = evaluateDueSchedule(
          job.schedule,
          job.nextRunAt,
          now,
          job.misfirePolicy,
          { misfireGraceMs: this.misfireGraceMs, maxCatchUpRuns: this.maxCatchUpRuns }
        );

        if (plan.runsToExecute === 0) {
          job.nextRunAt = plan.nextRunAt;
          job.updatedAt = now;
          await this.storage.putJob(job);
          continue;
        }

        for (let i = 0; i < plan.runsToExecute; i++) {
          const latest = await this.storage.getJob(job.id);
          if (!latest || latest.status !== 'active') break;
          await this.executeJob(latest, {
            isManual: false,
            nextRunAtAfterSuccess: plan.nextRunAt,
          });
        }
      }
    } finally {
      this.ticking = false;
    }
  }

  private async executeJob(
    job: StoredJobRecord,
    opts: { isManual: boolean; nextRunAtAfterSuccess: number }
  ): Promise<void> {
    const handler = this.handlers.get(job.handler);
    if (!handler) {
      throw new Error(`TabCron: No handler registered for "${job.handler}".`);
    }

    const previousStatus = job.status;
    const lockResult = await LeaderElection.withJobLock(
      job.id,
      async () => {
        const startedAt = this.now();
        const runId = generateRunId();
        const attempt = (job.consecutiveFailures ?? 0) + 1;

        job.status = 'running';
        job.updatedAt = startedAt;
        await this.storage.putJob(job);

        this.emit({
          type: 'job:started',
          jobId: job.id,
          runId,
          attempt,
          timestamp: startedAt,
        });

        let payload: unknown = job.payload;
        if (isEncryptedBlob(job.payload)) {
          const key = await this.getOrCreateCryptoKey();
          payload = await this.cryptoHelper.decryptJSON(key, job.payload);
        }

        const controller = new AbortController();
        this.activeControllers.add(controller);

        let timedOut = false;
        const timeoutHandle = setTimeout(() => {
          timedOut = true;
          controller.abort(new Error(`Job "${job.id}" timed out after ${job.timeoutMs}ms`));
        }, job.timeoutMs);

        const onLeaderAbort = () => controller.abort(new Error('Leadership lost'));
        this.leaderAbortSignal?.addEventListener('abort', onLeaderAbort, { once: true });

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
              const key = await this.getOrCreateCryptoKey();
              return this.cryptoHelper.decryptJSON<TState>(key, cp.state as EncryptedBlob);
            }
            return cp.state as TState;
          },
          saveCheckpoint: async <TState = unknown>(state: TState): Promise<void> => {
            const encrypted = Boolean(job.encryptCheckpoints);
            let storedState: unknown = state;
            if (encrypted) {
              const key = await this.getOrCreateCryptoKey();
              storedState = await this.cryptoHelper.encryptJSON(key, state);
            }
            await this.storage.putCheckpoint({
              jobId: job.id,
              updatedAt: this.now(),
              encrypted,
              state: storedState,
            });
          },
          clearCheckpoint: async (): Promise<void> => {
            await this.storage.deleteCheckpoint(job.id);
          },
        };

        try {
          await handler(ctx);
          const finishedAt = this.now();

          job.status = opts.isManual && previousStatus === 'paused' ? 'paused' : 'active';
          job.lastRunAt = finishedAt;
          job.consecutiveFailures = 0;
          job.nextRunAt = opts.nextRunAtAfterSuccess;
          job.updatedAt = finishedAt;
          await this.storage.putJob(job);

          await this.storage.putRun({
            runId,
            jobId: job.id,
            startedAt,
            finishedAt,
            status: 'success',
            attempt,
          });
          await this.pruneJobRuns(job.id, finishedAt);

          this.emit({
            type: 'job:completed',
            jobId: job.id,
            runId,
            attempt,
            durationMs: Math.max(0, finishedAt - startedAt),
            timestamp: finishedAt,
          });
        } catch (err) {
          const finishedAt = this.now();
          const errorMessage = err instanceof Error ? err.message : String(err);
          const runStatus: Exclude<JobRunStatus, 'success'> = timedOut
            ? 'timeout'
            : controller.signal.aborted
              ? 'aborted'
              : 'error';

          const failures = (job.consecutiveFailures ?? 0) + 1;
          const willRetry = failures <= job.maxRetries;

          job.consecutiveFailures = failures;
          job.lastRunAt = finishedAt;
          job.updatedAt = finishedAt;

          if (willRetry) {
            const baseDelay = job.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
            const backoffMs = baseDelay * 2 ** (failures - 1);
            job.status = opts.isManual && previousStatus === 'paused' ? 'paused' : 'active';
            job.nextRunAt = finishedAt + backoffMs;
          } else {
            job.status = 'failed';
          }

          await this.storage.putJob(job);
          await this.storage.putRun({
            runId,
            jobId: job.id,
            startedAt,
            finishedAt,
            status: runStatus,
            attempt,
            error: errorMessage,
          });
          await this.pruneJobRuns(job.id, finishedAt);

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
        } finally {
          clearTimeout(timeoutHandle);
          this.leaderAbortSignal?.removeEventListener('abort', onLeaderAbort);
          this.activeControllers.delete(controller);
        }
      },
      this.hasLockManagerOverride ? this.lockManager : undefined
    );

    if (!lockResult.executed) {
      return;
    }
  }

  private async getOrCreateCryptoKey(): Promise<CryptoKey> {
    if (this.providedCryptoKey) {
      return this.providedCryptoKey;
    }
    if (this.cachedCryptoKey) {
      return this.cachedCryptoKey;
    }
    const keyId = `tabcron:key:${this.namespace}`;
    const existing = await this.storage.getKey(keyId);
    if (existing) {
      this.cachedCryptoKey = existing;
      return existing;
    }
    const generated = await TabCronCrypto.generateKey();
    await this.storage.putKey(keyId, generated);
    this.cachedCryptoKey = generated;
    return generated;
  }

  private async pruneJobRuns(jobId: string, now: number): Promise<void> {
    await this.storage.pruneRuns(jobId, {
      maxRunsPerJob: this.maxRunsPerJob,
      olderThanTimestamp:
        this.runRetentionMs !== undefined ? now - this.runRetentionMs : undefined,
    });
  }

  private stopTickLoop(): void {
    if (this.tickTimer !== null) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }

  private abortActiveRuns(): void {
    for (const controller of this.activeControllers) {
      controller.abort(new Error('Scheduler stopped'));
    }
    this.activeControllers.clear();
  }

  private emit(event: TabCronEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (err) {
        console.error('TabCron: Event listener error.', err);
      }
    }
    try {
      this.channel?.postMessage(event);
    } catch {
      // Ignore closed channel errors during teardown.
    }
  }
}
