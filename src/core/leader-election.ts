import { scopedName } from './names';
import type { LeaderElectionOptions } from '../types';

export type LockManagerLike = Pick<LockManager, 'request' | 'query'>;

function resolveLockManager(override?: LockManagerLike, hasOverride = false): LockManagerLike | undefined {
  if (hasOverride) {
    return override;
  }
  if (typeof navigator !== 'undefined' && 'locks' in navigator && navigator.locks) {
    return navigator.locks;
  }
  return undefined;
}

export class LeaderElection {
  private readonly lockName: string;
  private readonly lockManager?: LockManagerLike;
  private readonly hasLockManagerOverride: boolean;
  private readonly logger?: LeaderElectionOptions['logger'];
  private readonly onBecomeLeader: LeaderElectionOptions['onBecomeLeader'];
  private readonly onLoseLeader?: LeaderElectionOptions['onLoseLeader'];

  private abortController: AbortController | null = null;
  private leaderStatus = false;

  constructor(options: LeaderElectionOptions) {
    const namespace = options.namespace ?? 'default';
    this.lockName = scopedName('leader', namespace);
    this.lockManager = options.lockManager;
    this.hasLockManagerOverride = 'lockManager' in options;
    this.logger = options.logger;
    this.onBecomeLeader = options.onBecomeLeader;
    this.onLoseLeader = options.onLoseLeader;
  }

  public get isLeader(): boolean {
    return this.leaderStatus;
  }

  /**
   * Checks whether the Web Locks API is available in the current runtime.
   */
  public static isSupported(...args: [lockManager?: LockManagerLike]): boolean {
    const manager = resolveLockManager(args[0], args.length > 0);
    return typeof manager?.request === 'function';
  }

  /**
   * Enters the origin-wide leader election queue.
   * Resolves once leadership is voluntarily released or aborted via `stop()`.
   */
  public start(): Promise<void> {
    const manager = resolveLockManager(this.lockManager, this.hasLockManagerOverride);
    if (!manager || typeof manager.request !== 'function') {
      return Promise.reject(
        new Error('TabCron: Web Locks API (navigator.locks) is not supported in this environment.')
      );
    }

    if (this.abortController) {
      return Promise.resolve();
    }

    const controller = new AbortController();
    this.abortController = controller;
    const { signal } = controller;
    let promoted = false;

    return manager
      .request(this.lockName, { mode: 'exclusive', signal }, async () => {
        // Browsers can still grant the lock after stop(). The abort event has already fired by
        // then, so waiting for it would hold the lock until the tab closes.
        if (signal.aborted) return;

        this.leaderStatus = true;
        try {
          await new Promise<void>((resolve) => {
            const onAbort = () => resolve();
            signal.addEventListener('abort', onAbort, { once: true });

            Promise.resolve()
              .then(() => {
                if (signal.aborted) return;
                promoted = true;
                return this.onBecomeLeader(signal);
              })
              .catch((err) => {
                if (this.logger) {
                  this.logger.error('TabCron: Leader execution failed, releasing lock.', {
                    error: err instanceof Error ? err.message : String(err),
                  });
                } else {
                  console.error('TabCron: Leader execution failed, releasing lock.', err);
                }
                controller.abort();
                resolve();
              });
          });
        } finally {
          this.leaderStatus = false;
          if (promoted) this.onLoseLeader?.();
        }
      })
      .catch((err: unknown) => {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return;
        }
        throw err;
      })
      .then(() => undefined)
      .finally(() => {
        // A newer start() may already own this field.
        if (this.abortController === controller) this.abortController = null;
      });
  }

  /**
   * Releases leadership (if held) or withdraws from the waiting queue.
   */
  public stop(): void {
    this.abortController?.abort();
    this.abortController = null; // lets start() queue again straight away
  }

  /**
   * Runs `fn` while holding an exclusive Web Lock named `lockName`.
   * Waits in FIFO order if another tab/worker currently holds the lock.
   */
  public static async withExclusiveLock<T>(
    lockName: string,
    fn: () => Promise<T>,
    lockManager?: LockManagerLike
  ): Promise<T> {
    const manager = resolveLockManager(lockManager, lockManager !== undefined);
    if (!manager || typeof manager.request !== 'function') {
      return fn();
    }

    return manager.request(lockName, { mode: 'exclusive' }, async () => fn());
  }

  /**
   * Acquires a non-blocking exclusive per-job lock scoped to `namespace` and returns
   * a `release()` handle so callers can hold the lock until an underlying async handler settles.
   */
  public static acquireJobLock(
    jobId: string,
    lockManager?: LockManagerLike,
    namespace = 'default'
  ): Promise<{ acquired: true; release: () => Promise<void> } | { acquired: false }> {
    const manager = resolveLockManager(lockManager, lockManager !== undefined);
    if (!manager || typeof manager.request !== 'function') {
      return Promise.reject(
        new Error('TabCron: Web Locks API is not supported in this environment.')
      );
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      const lockDone = manager
        .request(
          scopedName('job', namespace, jobId),
          { mode: 'exclusive', ifAvailable: true },
          (lock) => {
            if (!lock) {
              settled = true;
              resolve({ acquired: false });
              return;
            }
            return new Promise<void>((releaseLock) => {
              let released = false;
              const release = (): Promise<void> => {
                if (!released) {
                  released = true;
                  releaseLock();
                }
                return lockDone;
              };
              settled = true;
              resolve({ acquired: true, release });
            });
          }
        )
        .then(() => undefined)
        .catch((err) => {
          if (!settled) {
            settled = true;
            reject(err);
          }
        });
    });
  }

  /**
   * Acquires a non-blocking exclusive per-job lock scoped to `namespace`.
   * Returns `{ executed: false }` if another tab/worker is already running this job.
   */
  public static async withJobLock<T>(
    jobId: string,
    fn: () => Promise<T>,
    lockManager?: LockManagerLike,
    namespace = 'default'
  ): Promise<{ executed: true; value: T } | { executed: false }> {
    const acquired = await LeaderElection.acquireJobLock(jobId, lockManager, namespace);
    if (!acquired.acquired) {
      return { executed: false };
    }
    try {
      const value = await fn();
      return { executed: true, value };
    } finally {
      await acquired.release();
    }
  }

  /**
   * Checks whether a specific job currently has an active lock held anywhere on this origin
   * within the given `namespace`. Useful for crash-recovery sweeps on leader promotion.
   */
  public static async isJobLocked(
    jobId: string,
    lockManager?: LockManagerLike,
    namespace = 'default'
  ): Promise<boolean> {
    const manager = resolveLockManager(lockManager, lockManager !== undefined);
    if (!manager || typeof manager.query !== 'function') return false;

    const snapshot = await manager.query();
    const target = scopedName('job', namespace, jobId);
    return snapshot.held?.some((lock) => lock.name === target) ?? false;
  }
}
