export type JobStatus = 'active' | 'paused' | 'running' | 'failed';
export type MisfirePolicy = 'skip' | 'run_once' | 'catch_up';

export type JobSchedule =
  | { type: 'interval'; ms: number }
  | { type: 'cron'; expr: string; timezone?: string };

export interface EncryptedBlob {
  alg: 'AES-GCM';
  keyId?: string;
  iv: Uint8Array;
  ciphertext: ArrayBuffer;
}

export interface UnlockPassphraseOptions {
  /** Logical key identifier stored in EncryptedBlob.keyId. Defaults to "passphrase". */
  keyId?: string;
  /** PBKDF2 iteration count. Defaults to 600000 (OWASP PBKDF2-HMAC-SHA256 recommendation). */
  iterations?: number;
  /** Whether to make this key the active encryption key for new writes. Defaults to true. */
  makeActive?: boolean;
}

export interface RotateKeyOptions {
  /**
   * Allows leaving a passphrase or caller-supplied key for a generated key stored in IndexedDB.
   * Defaults to false. Has no effect when `passphrase` is provided.
   */
  allowDeviceKey?: boolean;
  /** Custom key identifier for the newly rotated key. Defaults to an auto-generated ID. */
  newKeyId?: string;
  /** Optional passphrase/SSO secret to derive the rotated key in memory instead of persisting in IndexedDB. */
  passphrase?: string;
  /** PBKDF2 iteration count when `passphrase` is provided. Defaults to 600000. */
  iterations?: number;
}

export interface JobDefinition<TPayload = unknown> {
  id: string;
  /** Isolation namespace that owns this job. Defaults to "default". */
  namespace?: string;
  name: string;
  handler: string;
  schedule: JobSchedule;
  misfirePolicy: MisfirePolicy;
  maxRetries: number;
  retryDelayMs?: number;
  timeoutMs: number;
  encryptPayload?: boolean;
  encryptCheckpoints?: boolean;
  payload?: TPayload;
  nextRunAt: number;
  lastRunAt?: number;
  consecutiveFailures?: number;
  /** Consecutive runs interrupted by a closed or crashed tab. Reset when a run finishes. */
  crashCount?: number;
  /** The scheduled time a pending retry is for. `nextRunAt` is then when the retry is due. */
  retryFor?: number;
  /** Currently executing runId, used to fence stale/timed-out checkpoint and status writes. */
  activeRunId?: string;
  /** Status prior to entering "running", used to restore paused/failed jobs on recovery or clean stop. */
  previousStatus?: JobStatus;
  status: JobStatus;
  createdAt: number;
  updatedAt: number;
}

/**
 * Persisted shape in IndexedDB where `payload` may be an `EncryptedBlob`
 * when `encryptPayload` is true.
 */
export interface StoredJobRecord extends Omit<JobDefinition<unknown>, 'payload'> {
  payload?: unknown | EncryptedBlob;
}

export interface JobInput<TPayload = unknown> {
  id: string;
  name: string;
  handler: string;
  schedule: JobSchedule;
  misfirePolicy?: MisfirePolicy;
  maxRetries?: number;
  retryDelayMs?: number;
  timeoutMs?: number;
  encryptPayload?: boolean;
  encryptCheckpoints?: boolean;
  payload?: TPayload;
  status?: Extract<JobStatus, 'active' | 'paused'>;
  /**
   * When false (default), calling `addJob()` for an existing job ID preserves its live `status`,
   * `nextRunAt` (if schedule is unchanged), `lastRunAt`, and `consecutiveFailures` across page reloads.
   * Set `overwrite: true` to force-reset schedule timing and status.
   */
  overwrite?: boolean;
}

export interface JobContext<TPayload = unknown, TState = unknown> {
  jobId: string;
  runId: string;
  attempt: number;
  signal: AbortSignal;
  payload: TPayload;
  getCheckpoint: () => Promise<TState | null>;
  saveCheckpoint: (state: TState) => Promise<void>;
  clearCheckpoint: () => Promise<void>;
}

export type JobHandler<TPayload = unknown, TState = unknown> = (
  ctx: JobContext<TPayload, TState>
) => void | Promise<void>;

export type JobRunStatus = 'success' | 'error' | 'timeout' | 'aborted';

export interface JobRunRecord {
  /** Namespace that owns the job. Set by the engine. */
  namespace?: string;
  runId: string;
  jobId: string;
  startedAt: number;
  finishedAt?: number;
  status: JobRunStatus;
  attempt: number;
  error?: string;
}

export interface CheckpointRecord {
  /** Namespace that owns the job. Set by the engine. */
  namespace?: string;
  jobId: string;
  updatedAt: number;
  encrypted: boolean;
  state: unknown | EncryptedBlob;
}

export interface TabCronLogger {
  debug?: (message: string, context?: Record<string, unknown>) => void;
  info?: (message: string, context?: Record<string, unknown>) => void;
  warn: (message: string, context?: Record<string, unknown>) => void;
  error: (message: string, context?: Record<string, unknown>) => void;
}

export interface DeadLetterInfo {
  jobId: string;
  runId: string;
  attempts: number;
  status: Exclude<JobRunStatus, 'success'>;
  error: string;
  timestamp: number;
}

export interface StorageQuotaEstimate {
  usage: number;
  quota: number;
  usageRatio: number;
}

export interface LeaderElectionOptions {
  /** Namespace used to scope the origin-wide leader lock. Defaults to "default". */
  namespace?: string;
  /** Optional custom LockManager implementation (useful for testing). */
  lockManager?: Pick<LockManager, 'request' | 'query'>;
  /** Optional structured logger for internal diagnostics. */
  logger?: TabCronLogger;
  /** Called immediately after this tab/worker acquires the leader lock. */
  onBecomeLeader: (signal: AbortSignal) => void | Promise<void>;
  /** Called when leadership is released or aborted. */
  onLoseLeader?: () => void;
}

export type TabCronEvent =
  | { type: 'leader:acquired'; namespace: string; timestamp: number }
  | { type: 'leader:lost'; namespace: string; timestamp: number }
  | { type: 'scheduler:woke'; namespace: string; driftMs: number; timestamp: number }
  | { type: 'job:started'; jobId: string; runId: string; attempt: number; timestamp: number }
  | { type: 'job:completed'; jobId: string; runId: string; attempt: number; durationMs: number; timestamp: number }
  | { type: 'job:failed'; jobId: string; runId: string; attempt: number; status: Exclude<JobRunStatus, 'success'>; error: string; willRetry: boolean; timestamp: number }
  | { type: 'job:dead_letter'; jobId: string; runId: string; attempts: number; status: Exclude<JobRunStatus, 'success'>; error: string; timestamp: number }
  | { type: 'job:recovered'; jobId: string; timestamp: number }
  | { type: 'job:updated'; jobId: string; status: JobStatus; timestamp: number }
  | { type: 'job:removed'; jobId: string; timestamp: number }
  | { type: 'crypto:key_rotated'; namespace: string; keyId: string; timestamp: number }
  | { type: 'storage:quota_recovered'; namespace: string; prunedRuns: number; timestamp: number };
