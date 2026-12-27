export type JobStatus = 'active' | 'paused' | 'running' | 'failed';
export type MisfirePolicy = 'skip' | 'run_once' | 'catch_up';

export type JobSchedule =
  | { type: 'interval'; ms: number }
  | { type: 'cron'; expr: string; timezone?: string };

export interface EncryptedBlob {
  alg: 'AES-GCM';
  iv: Uint8Array;
  ciphertext: ArrayBuffer;
}

export interface JobDefinition<TPayload = unknown> {
  id: string;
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
  runId: string;
  jobId: string;
  startedAt: number;
  finishedAt?: number;
  status: JobRunStatus;
  attempt: number;
  error?: string;
}

export interface CheckpointRecord {
  jobId: string;
  updatedAt: number;
  encrypted: boolean;
  state: unknown | EncryptedBlob;
}

export interface LeaderElectionOptions {
  /** Namespace used to scope the origin-wide leader lock. Defaults to "default". */
  namespace?: string;
  /** Optional custom LockManager implementation (useful for testing). */
  lockManager?: Pick<LockManager, 'request' | 'query'>;
  /** Called immediately after this tab/worker acquires the leader lock. */
  onBecomeLeader: (signal: AbortSignal) => void | Promise<void>;
  /** Called when leadership is released or aborted. */
  onLoseLeader?: () => void;
}

export type TabCronEvent =
  | { type: 'leader:acquired'; namespace: string; timestamp: number }
  | { type: 'leader:lost'; namespace: string; timestamp: number }
  | { type: 'job:started'; jobId: string; runId: string; attempt: number; timestamp: number }
  | { type: 'job:completed'; jobId: string; runId: string; attempt: number; durationMs: number; timestamp: number }
  | { type: 'job:failed'; jobId: string; runId: string; attempt: number; status: Exclude<JobRunStatus, 'success'>; error: string; willRetry: boolean; timestamp: number }
  | { type: 'job:recovered'; jobId: string; timestamp: number }
  | { type: 'job:updated'; jobId: string; status: JobStatus; timestamp: number }
  | { type: 'job:removed'; jobId: string; timestamp: number };
