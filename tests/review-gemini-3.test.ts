import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { SchedulerEngine } from '../src/core/scheduler';
import { TabCronStorage } from '../src/storage/db';
import type { LockManagerLike } from '../src/core/leader-election';
import { FakeLockManager } from './helpers/fake-locks';

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * Spec-faithful wrapper around FakeLockManager that queues a task before releasing a held lock,
 * matching the W3C Web Locks API (Section 5.3) and real browser `navigator.locks` IPC where the
 * lock is released asynchronously and `request()`'s returned promise resolves once release finishes.
 */
class AsyncReleaseLockManager implements LockManagerLike {
  private readonly inner = new FakeLockManager();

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

    return this.inner.request<T>(name, options, (async (lock: Lock | null) => {
      try {
        return await callback(lock);
      } finally {
        if (lock) {
          // Real browsers release Web Locks on a subsequent lock task, not in the same microtask.
          await new Promise<void>((r) => setTimeout(r, 0));
        }
      }
    }) as LockGrantedCallback<T>);
  }

  public query(): Promise<LockManagerSnapshot> {
    return this.inner.query();
  }
}

describe('Independent review 3 (eea968e..39ccedd)', () => {
  let dbName: string;
  let namespace: string;
  let storage: TabCronStorage;
  let locks: AsyncReleaseLockManager;
  let currentTime: number;
  const enginesToDispose: SchedulerEngine[] = [];

  function makeEngine(
    overrides: ConstructorParameters<typeof SchedulerEngine>[0] = {}
  ): SchedulerEngine {
    const eng = new SchedulerEngine({
      namespace,
      storage,
      lockManager: locks,
      now: () => currentTime,
      tickIntervalMs: 60_000,
      logger: { warn: () => {}, error: () => {} },
      ...overrides,
    });
    enginesToDispose.push(eng);
    return eng;
  }

  beforeEach(() => {
    dbName = `tabcron_rev_g3_${Math.random().toString(36).slice(2)}`;
    namespace = `ns-${Math.random().toString(36).slice(2)}`;
    storage = new TabCronStorage(dbName);
    locks = new AsyncReleaseLockManager();
    currentTime = 1_700_000_000_000;
    enginesToDispose.length = 0;
  });

  afterEach(async () => {
    for (const eng of enginesToDispose) {
      await eng.dispose();
    }
    await new Promise<void>((r) => setTimeout(r, 5));
    await storage.close();
  });

  it('B1a: immediate manual retry after a timeout with a signal-respecting handler succeeds instead of throwing "already running"', async () => {
    const engine = makeEngine();
    let attemptCalls = 0;
    let firstHandlerExited = false;

    // Control: on a normal error (where finally awaits releaseJobLock), immediate re-trigger works.
    let normalCalls = 0;
    engine.registerHandler('normal-err', async () => {
      normalCalls += 1;
      if (normalCalls === 1) throw new Error('transient error');
    });
    await engine.addJob({
      id: 'control-normal-err',
      name: 'Control Normal Error',
      handler: 'normal-err',
      schedule: { type: 'interval', ms: 60_000 },
      maxRetries: 2,
    });
    await engine.triggerJob('control-normal-err');
    await expect(engine.triggerJob('control-normal-err')).resolves.toBeUndefined();
    expect(normalCalls).toBe(2);

    // Regression: on a timeout with a polite, signal-respecting handler that exits immediately
    // on ctx.signal abort (before Case B finishes committing to IndexedDB), finally still takes
    // the un-awaited `void lingeringHandler.then(releaseJobLock, releaseJobLock)` branch instead
    // of awaiting releaseJobLock().
    engine.registerHandler('polite-timeout', async (ctx) => {
      attemptCalls += 1;
      if (attemptCalls === 1) {
        try {
          await new Promise<void>((_, reject) => {
            ctx.signal.addEventListener(
              'abort',
              () => reject(new DOMException('Aborted', 'AbortError')),
              { once: true }
            );
          });
        } finally {
          firstHandlerExited = true;
        }
      }
    });

    await engine.addJob({
      id: 'retry-after-timeout',
      name: 'Retry After Timeout',
      handler: 'polite-timeout',
      schedule: { type: 'interval', ms: 60_000 },
      timeoutMs: 25,
      maxRetries: 2,
    });

    await engine.triggerJob('retry-after-timeout');
    // The handler already exited cleanly before triggerJob() resolved.
    expect(firstHandlerExited).toBe(true);

    // User immediately triggers a manual retry after timeout; must succeed instead of rejecting
    // with `TabCron: Job "retry-after-timeout" is already running.`.
    await expect(engine.triggerJob('retry-after-timeout')).resolves.toBeUndefined();
    expect(attemptCalls).toBe(2);
    const job = await engine.getJob('retry-after-timeout');
    expect(job?.status).toBe('active');
    expect(job?.consecutiveFailures).toBe(0);
  });

  it('B1b: immediate triggerJob() after stop() + waitForIdle() on a signal-respecting handler succeeds instead of throwing "already running"', async () => {
    const tab1 = makeEngine();
    const tab2 = makeEngine();
    const started = createDeferred<void>();
    let tab1HandlerExited = false;
    let tab2Ran = false;

    tab1.registerHandler('polite-stop', async (ctx) => {
      started.resolve();
      try {
        await new Promise<void>((resolve) => {
          ctx.signal.addEventListener('abort', () => resolve(), { once: true });
        });
      } finally {
        tab1HandlerExited = true;
      }
    });

    tab2.registerHandler('polite-stop', async () => {
      tab2Ran = true;
    });

    await tab1.addJob({
      id: 'handover-job',
      name: 'Handover Job',
      handler: 'polite-stop',
      schedule: { type: 'interval', ms: 10_000 },
    });

    currentTime += 10_000;
    const tick1 = tab1.tick();
    await started.promise;

    await tab1.stop();
    await tick1;
    await tab1.waitForIdle();
    // Tab 1's handler already exited cleanly before waitForIdle() resolved.
    expect(tab1HandlerExited).toBe(true);

    // Peer tab (or restarted UI) immediately runs the job right after Tab 1 became idle;
    // must succeed instead of throwing `TabCron: Job "handover-job" is already running.`.
    await expect(tab2.triggerJob('handover-job')).resolves.toBeUndefined();
    expect(tab2Ran).toBe(true);
  });

  it('B1c: immediate triggerJob() on a peer tab right after dispose() succeeds when the interrupted handler respected ctx.signal', async () => {
    const tab1 = makeEngine();
    const tab2 = makeEngine();
    const started = createDeferred<void>();
    let tab1HandlerExited = false;
    let tab2Ran = false;

    tab1.registerHandler('polite-dispose', async (ctx) => {
      started.resolve();
      try {
        await new Promise<void>((resolve) => {
          ctx.signal.addEventListener('abort', () => resolve(), { once: true });
        });
      } finally {
        tab1HandlerExited = true;
      }
    });

    tab2.registerHandler('polite-dispose', async () => {
      tab2Ran = true;
    });

    await tab1.addJob({
      id: 'dispose-handover',
      name: 'Dispose Handover',
      handler: 'polite-dispose',
      schedule: { type: 'interval', ms: 60_000 },
    });

    const run1 = tab1.triggerJob('dispose-handover');
    await started.promise;

    await tab1.dispose();
    await run1;
    // Tab 1's handler already exited cleanly before dispose() resolved.
    expect(tab1HandlerExited).toBe(true);

    // Peer tab immediately triggers the job after Tab 1 disposed; must succeed instead of
    // throwing `TabCron: Job "dispose-handover" is already running.`.
    await expect(tab2.triggerJob('dispose-handover')).resolves.toBeUndefined();
    expect(tab2Ran).toBe(true);
  });
});
