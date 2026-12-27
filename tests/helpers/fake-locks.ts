type QueuedRequest = {
  name: string;
  mode: LockMode;
  callback: LockGrantedCallback<any>;
  resolve: (value: any) => void;
  reject: (reason?: any) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
};

/**
 * Spec-faithful in-memory LockManager test double supporting exclusive locks,
 * FIFO wait queues, `ifAvailable`, `signal` abort while queued, and `query()`.
 */
export class FakeLockManager implements Pick<LockManager, 'request' | 'query'> {
  private readonly held = new Map<string, { name: string; mode: LockMode }>();
  private readonly queues = new Map<string, QueuedRequest[]>();

  public request<T>(name: string, callback: LockGrantedCallback<T>): Promise<T>;
  public request<T>(
    name: string,
    options: LockOptions,
    callback: LockGrantedCallback<T>
  ): Promise<T>;
  public request<T>(
    name: string,
    optionsOrCallback: LockOptions | LockGrantedCallback<T>,
    maybeCallback?: LockGrantedCallback<T>
  ): Promise<T> {
    const options: LockOptions =
      typeof optionsOrCallback === 'function' ? {} : optionsOrCallback;
    const callback: LockGrantedCallback<T> =
      typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback!;

    const mode: LockMode = options.mode ?? 'exclusive';

    if (options.signal?.aborted) {
      return Promise.reject(new DOMException('The lock request was aborted.', 'AbortError'));
    }

    if (options.ifAvailable) {
      if (this.held.has(name)) {
        return Promise.resolve().then(() => callback(null));
      }
      return this.grantLock(name, mode, callback);
    }

    if (!this.held.has(name)) {
      return this.grantLock(name, mode, callback);
    }

    return new Promise<T>((resolve, reject) => {
      const queue = this.queues.get(name) ?? [];
      const entry: QueuedRequest = {
        name,
        mode,
        callback,
        resolve,
        reject,
        signal: options.signal,
      };

      if (options.signal) {
        const onAbort = () => {
          const currentQueue = this.queues.get(name);
          if (currentQueue) {
            const idx = currentQueue.indexOf(entry);
            if (idx !== -1) {
              currentQueue.splice(idx, 1);
            }
          }
          reject(new DOMException('The lock request was aborted.', 'AbortError'));
        };
        entry.onAbort = onAbort;
        options.signal.addEventListener('abort', onAbort, { once: true });
      }

      queue.push(entry);
      this.queues.set(name, queue);
    });
  }

  public async query(): Promise<LockManagerSnapshot> {
    const held: LockInfo[] = Array.from(this.held.values()).map((l) => ({
      name: l.name,
      mode: l.mode,
    }));
    const pending: LockInfo[] = [];
    for (const queue of this.queues.values()) {
      for (const req of queue) {
        pending.push({ name: req.name, mode: req.mode });
      }
    }
    return { held, pending };
  }

  private grantLock<T>(
    name: string,
    mode: LockMode,
    callback: LockGrantedCallback<T>
  ): Promise<T> {
    const lock: Lock = { name, mode };
    this.held.set(name, { name, mode });

    return Promise.resolve()
      .then(() => callback(lock))
      .finally(() => {
        this.held.delete(name);
        this.pumpQueue(name);
      });
  }

  private pumpQueue(name: string): void {
    const queue = this.queues.get(name);
    if (!queue || queue.length === 0) return;

    while (queue.length > 0) {
      const next = queue.shift()!;
      if (next.signal && next.onAbort) {
        next.signal.removeEventListener('abort', next.onAbort);
      }
      if (next.signal?.aborted) {
        continue;
      }
      this.grantLock(next.name, next.mode, next.callback).then(next.resolve, next.reject);
      return;
    }
  }
}
