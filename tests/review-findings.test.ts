import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SchedulerEngine } from '../src/core/scheduler';
import { TabCronStorage } from '../src/storage/db';
import { TabCronClient } from '../src/client';
import { createSchedulerWorkerHost } from '../src/worker/scheduler-worker';
import { FakeLockManager } from './helpers/fake-locks';
import type { MessagePortLike } from '../src/worker/protocol';
import type { TabCronEvent } from '../src/types';

function createMemoryPortPair(): { clientPort: MessagePortLike; workerPort: MessagePortLike } {
  const clientListeners = new Set<(event: MessageEvent) => void>();
  const workerListeners = new Set<(event: MessageEvent) => void>();

  const clientPort: MessagePortLike = {
    postMessage(message: unknown) {
      queueMicrotask(() => {
        for (const fn of workerListeners) {
          fn({ data: message } as MessageEvent);
        }
      });
    },
    addEventListener(_type, listener) {
      clientListeners.add(listener);
    },
    removeEventListener(_type, listener) {
      clientListeners.delete(listener);
    },
  };

  const workerPort: MessagePortLike = {
    postMessage(message: unknown) {
      queueMicrotask(() => {
        for (const fn of clientListeners) {
          fn({ data: message } as MessageEvent);
        }
      });
    },
    addEventListener(_type, listener) {
      workerListeners.add(listener);
    },
    removeEventListener(_type, listener) {
      workerListeners.delete(listener);
    },
  };

  return { clientPort, workerPort };
}

describe('Comprehensive Review Findings (F01–F26)', () => {
  let storage: TabCronStorage;
  let locks: FakeLockManager;
  let currentTime: number;
  let engines: SchedulerEngine[];

  function makeDbName(tag: string): string {
    return `tabcron_review_${tag}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  }

  function track(engine: SchedulerEngine): SchedulerEngine {
    engines.push(engine);
    return engine;
  }

  beforeEach(() => {
    currentTime = Date.UTC(2026, 5, 1, 12, 0, 0);
    storage = new TabCronStorage(makeDbName('shared'));
    locks = new FakeLockManager();
    engines = [];
  });

  afterEach(async () => {
    for (const e of engines) {
      await e.dispose();
    }
    await storage.close();
  });

  // --- Fix first: wrong or duplicate execution ---

  it('F01: one slow job does not stall subsequent ticks for fast jobs', async () => {
    const engine = track(
      new SchedulerEngine({
        namespace: 'f01',
        storage,
        lockManager: locks,
        now: () => currentTime,
        maxConcurrentJobs: 2,
      })
    );

    let releaseSlow!: () => void;
    const slowStarted = new Promise<void>((r) => {
      engine.registerHandler('slow', async () => {
        r();
        await new Promise<void>((done) => {
          releaseSlow = done;
        });
      });
    });

    let fastRuns = 0;
    engine.registerHandler('fast', async () => {
      fastRuns += 1;
    });

    await engine.addJob({
      id: 'slow-job',
      name: 'Slow Agent',
      handler: 'slow',
      schedule: { type: 'interval', ms: 1_000 },
    });
    await engine.addJob({
      id: 'fast-job',
      name: 'Fast Heartbeat',
      handler: 'fast',
      schedule: { type: 'interval', ms: 1_500 },
    });

    // Tick 1: slow job becomes due and starts running
    currentTime += 1_000;
    await engine.tick();
    await slowStarted;

    // Tick 2 while slow job is STILL running: fast job becomes due and MUST execute
    currentTime += 500;
    await engine.tick();
    await new Promise((r) => setTimeout(r, 20));

    expect(fastRuns).toBe(1);
    releaseSlow();
  });

  it('F02: stop() prevents queued jobs from starting after stop is called', async () => {
    const engine = track(
      new SchedulerEngine({
        namespace: 'f02',
        storage,
        lockManager: locks,
        now: () => currentTime,
        maxConcurrentJobs: 1,
        tickIntervalMs: 50,
      })
    );

    const started: string[] = [];
    let releaseFirst!: () => void;
    const firstStarted = new Promise<void>((r) => {
      engine.registerHandler('work', async (ctx) => {
        started.push(ctx.jobId);
        if (ctx.jobId === 'job-1') {
          r();
          await new Promise<void>((done) => {
            releaseFirst = done;
            ctx.signal.addEventListener('abort', () => done(), { once: true });
          });
        }
      });
    });

    await engine.addJob({
      id: 'job-1',
      name: 'Job 1',
      handler: 'work',
      schedule: { type: 'interval', ms: 1_000 },
    });
    await engine.addJob({
      id: 'job-2',
      name: 'Job 2',
      handler: 'work',
      schedule: { type: 'interval', ms: 1_000 },
    });

    currentTime += 1_000;
    void engine.start();
    await firstStarted;

    await engine.stop();
    releaseFirst?.();
    await new Promise((r) => setTimeout(r, 30));

    expect(started).toEqual(['job-1']);
  });

  it('F03: executeJob rechecks nextRunAt under state lock so two engines never double-run a due job', async () => {
    const e1 = track(
      new SchedulerEngine({
        namespace: 'f03',
        storage,
        lockManager: locks,
        now: () => currentTime,
      })
    );
    const e2 = track(
      new SchedulerEngine({
        namespace: 'f03',
        storage,
        lockManager: locks,
        now: () => currentTime,
      })
    );

    let runs = 0;
    let releaseE1!: () => void;
    const e1Running = new Promise<void>((r) => {
      e1.registerHandler('once', async () => {
        runs += 1;
        r();
        await new Promise<void>((done) => {
          releaseE1 = done;
        });
      });
    });
    e2.registerHandler('once', async () => {
      runs += 1;
    });

    await e1.addJob({
      id: 'single-fire',
      name: 'Single Fire',
      handler: 'once',
      schedule: { type: 'interval', ms: 10_000 },
    });

    currentTime += 10_000;
    // Both engines read the same due job before either finishes
    const origGetDue = storage.getDueJobs.bind(storage);
    const snapshot = await origGetDue(currentTime);
    vi.spyOn(storage, 'getDueJobs').mockResolvedValueOnce(snapshot).mockResolvedValueOnce(snapshot);

    const t1 = e1.tick();
    await e1Running;
    // E1 completes and advances nextRunAt into the future
    releaseE1();
    await t1;
    await new Promise((r) => setTimeout(r, 20));

    // E2 now runs tick() using the stale due snapshot
    await e2.tick();
    await new Promise((r) => setTimeout(r, 20));

    expect(runs).toBe(1);
  });

  it('F04: stop() followed immediately by start() keeps isLeader accurate', async () => {
    const engine = track(
      new SchedulerEngine({
        namespace: 'f04',
        storage,
        lockManager: locks,
        now: () => currentTime,
        tickIntervalMs: 50,
      })
    );

    void engine.start();
    await new Promise((r) => setTimeout(r, 20));
    expect(engine.isLeader).toBe(true);

    // Call stop() then start() immediately in the same turn
    await engine.stop();
    void engine.start();
    await new Promise((r) => setTimeout(r, 40));

    expect(engine.isLeader).toBe(true);
  });

  it('F05: different namespaces on default storage do not share or run each other jobs', async () => {
    const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const appA = track(
      new SchedulerEngine({
        namespace: `app_a_${suffix}`,
        lockManager: locks,
        now: () => currentTime,
      })
    );
    const appB = track(
      new SchedulerEngine({
        namespace: `app_b_${suffix}`,
        lockManager: locks,
        now: () => currentTime,
      })
    );

    let ranInB = 0;
    appA.registerHandler('h', async () => {});
    appB.registerHandler('h', async () => {
      ranInB += 1;
    });

    await appA.addJob({
      id: 'only-in-a',
      name: 'Only in A',
      handler: 'h',
      schedule: { type: 'interval', ms: 1_000 },
    });

    currentTime += 1_000;
    await appB.tick();
    await new Promise((r) => setTimeout(r, 20));

    expect(await appB.listJobs()).toEqual([]);
    expect(ranInB).toBe(0);
  });

  it('F06: different namespaces sharing one TabCronStorage do not run or recover each other jobs', async () => {
    const appA = track(
      new SchedulerEngine({
        namespace: 'ns-alpha',
        storage,
        lockManager: locks,
        now: () => currentTime,
      })
    );
    const appB = track(
      new SchedulerEngine({
        namespace: 'ns-beta',
        storage,
        lockManager: locks,
        now: () => currentTime,
      })
    );

    let ranInB = 0;
    appA.registerHandler('h', async () => {});
    appB.registerHandler('h', async () => {
      ranInB += 1;
    });

    await appA.addJob({
      id: 'alpha-job',
      name: 'Alpha Job',
      handler: 'h',
      schedule: { type: 'interval', ms: 1_000 },
    });

    // Simulate alpha-job stuck in running
    const raw = (await appA.getJob('alpha-job'))!;
    raw.status = 'running';
    await storage.putJob(raw);

    const recoveredByB = await appB.recoverOrphanedJobs();
    expect(recoveredByB).toEqual([]);

    raw.status = 'active';
    await storage.putJob(raw);
    currentTime += 1_000;
    await appB.tick();
    await new Promise((r) => setTimeout(r, 20));

    expect(await appB.listJobs()).toEqual([]);
    expect(ranInB).toBe(0);
  });

  it('F07: addJob() on page reload preserves paused status and nextRunAt when schedule is unchanged', async () => {
    const engine = track(
      new SchedulerEngine({
        namespace: 'f07',
        storage,
        lockManager: locks,
        now: () => currentTime,
      })
    );

    const created = await engine.addJob({
      id: 'daily-job',
      name: 'Daily Job',
      handler: 'noop',
      schedule: { type: 'interval', ms: 60_000 },
    });
    const originalNextRunAt = created.nextRunAt;

    await engine.pauseJob('daily-job');

    // Simulate page reload 30 seconds later calling addJob() with the same definition
    currentTime += 30_000;
    const reloaded = await engine.addJob({
      id: 'daily-job',
      name: 'Daily Job',
      handler: 'noop',
      schedule: { type: 'interval', ms: 60_000 },
    });

    expect(reloaded.status).toBe('paused');
    expect(reloaded.nextRunAt).toBe(originalNextRunAt);
  });

  it('F08: timed-out handler that ignores AbortSignal cannot overlap with its own retry', async () => {
    const engine = track(
      new SchedulerEngine({
        namespace: 'f08',
        storage,
        lockManager: locks,
        now: () => currentTime,
      })
    );

    let activeCount = 0;
    let maxObservedOverlap = 0;
    let releaseStuck!: () => void;

    engine.registerHandler('unresponsive', async (ctx) => {
      activeCount += 1;
      maxObservedOverlap = Math.max(maxObservedOverlap, activeCount);
      if (ctx.attempt === 1) {
        // Deliberately ignore ctx.signal
        await new Promise<void>((resolve) => {
          releaseStuck = resolve;
        });
      }
      activeCount -= 1;
    });

    await engine.addJob({
      id: 'stuck-job',
      name: 'Stuck Job',
      handler: 'unresponsive',
      schedule: { type: 'interval', ms: 1_000 },
      timeoutMs: 20,
      maxRetries: 1,
      retryDelayMs: 5,
    });

    currentTime += 1_000;
    await engine.tick();
    await new Promise((r) => setTimeout(r, 40)); // attempt 1 timed out, still running in background

    // Advance time past retryDelayMs and tick while attempt 1 is STILL running
    currentTime += 100;
    await engine.tick();
    await new Promise((r) => setTimeout(r, 30));

    expect(maxObservedOverlap).toBe(1);
    releaseStuck();
  });

  it('F09: timed-out zombie handler cannot overwrite a checkpoint written by a later run', async () => {
    const engine = track(
      new SchedulerEngine({
        namespace: 'f09',
        storage,
        lockManager: locks,
        now: () => currentTime,
      })
    );

    let zombieWrite!: () => Promise<void>;
    let releaseZombie!: () => void;

    engine.registerHandler<undefined, { owner: string }>('zombie-cp', async (ctx) => {
      if (ctx.attempt === 1) {
        zombieWrite = () => ctx.saveCheckpoint({ owner: 'stale-attempt-1' });
        await new Promise<void>((r) => {
          releaseZombie = r;
        });
      } else {
        await ctx.saveCheckpoint({ owner: 'fresh-attempt-2' });
      }
    });

    await engine.addJob({
      id: 'cp-fence',
      name: 'Checkpoint Fence',
      handler: 'zombie-cp',
      schedule: { type: 'interval', ms: 1_000 },
      timeoutMs: 20,
      maxRetries: 1,
      retryDelayMs: 10,
    });

    currentTime += 1_000;
    await engine.tick();
    await new Promise((r) => setTimeout(r, 40));

    // Attempt 1 timed out; attempting to write a stale checkpoint must be rejected/fenced
    await expect(zombieWrite()).rejects.toThrow(/stale|fenced|expired|aborted|active/i);

    releaseZombie();
    await new Promise((r) => setTimeout(r, 20));
    const cp = await storage.getCheckpoint('cp-fence');
    expect(cp).toBeUndefined();
  });

  it('F10: timed-out zombie handler cannot recreate a checkpoint after removeJob()', async () => {
    const engine = track(
      new SchedulerEngine({
        namespace: 'f10',
        storage,
        lockManager: locks,
        now: () => currentTime,
      })
    );

    let zombieWrite!: () => Promise<void>;
    let releaseZombie!: () => void;
    const started = new Promise<void>((r) => {
      engine.registerHandler<undefined, { step: number }>('delete-fence', async (ctx) => {
        zombieWrite = () => ctx.saveCheckpoint({ step: 99 });
        r();
        await new Promise<void>((done) => {
          releaseZombie = done;
        });
      });
    });

    await engine.addJob({
      id: 'deleted-job',
      name: 'Deleted Job',
      handler: 'delete-fence',
      schedule: { type: 'interval', ms: 1_000 },
      timeoutMs: 20,
    });

    currentTime += 1_000;
    await engine.tick();
    await started;
    await engine.removeJob('deleted-job');

    await expect(zombieWrite()).rejects.toThrow();
    releaseZombie();
    expect(await storage.getCheckpoint('deleted-job')).toBeUndefined();
  });

  // --- Fix next: retries and encryption ---

  it('F11: clean stop() does not count as a failure or dead-letter a job', async () => {
    const deadLetters: string[] = [];
    const engine = track(
      new SchedulerEngine({
        namespace: 'f11',
        storage,
        lockManager: locks,
        now: () => currentTime,
        tickIntervalMs: 50,
        onDeadLetter: (d) => {
          deadLetters.push(d.jobId);
        },
      })
    );

    const started = new Promise<void>((r) => {
      engine.registerHandler('cancellable', async (ctx) => {
        r();
        await new Promise<void>((_, reject) => {
          ctx.signal.addEventListener('abort', () => reject(new Error('Aborted by stop')), {
            once: true,
          });
        });
      });
    });

    await engine.addJob({
      id: 'stop-safe',
      name: 'Stop Safe',
      handler: 'cancellable',
      schedule: { type: 'interval', ms: 1_000 },
      maxRetries: 0,
    });

    currentTime += 1_000;
    void engine.start();
    await started;

    await engine.stop();
    await new Promise((r) => setTimeout(r, 30));

    const job = await engine.getJob('stop-safe');
    expect(job?.status).toBe('active');
    expect(job?.consecutiveFailures ?? 0).toBe(0);
    expect(deadLetters).toEqual([]);
  });

  it('F12: catch_up stops after the first failure instead of burning all retries without backoff', async () => {
    const engine = track(
      new SchedulerEngine({
        namespace: 'f12',
        storage,
        lockManager: locks,
        now: () => currentTime,
      })
    );

    let attempts = 0;
    engine.registerHandler('always-fail', async () => {
      attempts += 1;
      throw new Error('Upstream 503');
    });

    await engine.addJob({
      id: 'catchup-fail',
      name: 'Catch-Up Fail',
      handler: 'always-fail',
      schedule: { type: 'interval', ms: 1_000 },
      misfirePolicy: 'catch_up',
      maxRetries: 3,
      retryDelayMs: 5_000,
    });

    // 5 intervals overdue -> catch_up plans 5 runs, but must stop after first failure and wait for backoff
    currentTime += 5_000;
    await engine.tick();
    await new Promise((r) => setTimeout(r, 30));

    expect(attempts).toBe(1);
    const job = await engine.getJob('catchup-fail');
    expect(job?.status).toBe('active');
    expect(job?.consecutiveFailures).toBe(1);
    expect(job?.nextRunAt).toBe(currentTime + 5_000);
  });

  it('F13: a run-history write failure does not mark a succeeded job failed or re-run it', async () => {
    const engine = track(
      new SchedulerEngine({
        namespace: 'f13',
        storage,
        lockManager: locks,
        now: () => currentTime,
      })
    );

    let runs = 0;
    engine.registerHandler('succeeds', async () => {
      runs += 1;
    });

    await engine.addJob({
      id: 'history-err',
      name: 'History Error',
      handler: 'succeeds',
      schedule: { type: 'interval', ms: 10_000 },
      maxRetries: 2,
      retryDelayMs: 1_000,
    });

    vi.spyOn(storage, 'putRun').mockRejectedValueOnce(new Error('Transient IDB history failure'));

    currentTime += 10_000;
    await engine.tick();
    await new Promise((r) => setTimeout(r, 30));

    const job = await engine.getJob('history-err');
    expect(runs).toBe(1);
    expect(job?.status).toBe('active');
    expect(job?.consecutiveFailures).toBe(0);
    expect(job?.nextRunAt).toBe(currentTime + 10_000);
  });

  it('F14: a job that repeatedly crashes the tab is bounded by maxRetries and dead-lettered', async () => {
    const deadLetters: string[] = [];
    const engine = track(
      new SchedulerEngine({
        namespace: 'f14',
        storage,
        lockManager: locks,
        now: () => currentTime,
        onDeadLetter: (d) => {
          deadLetters.push(d.jobId);
        },
      })
    );

    await engine.addJob({
      id: 'crash-loop',
      name: 'Crash Loop',
      handler: 'noop',
      schedule: { type: 'interval', ms: 1_000 },
      maxRetries: 1,
    });

    // Simulate 2 tab crashes while job is marked running with no held lock
    for (let i = 0; i < 2; i++) {
      const raw = (await engine.getJob('crash-loop'))!;
      raw.status = 'running';
      await storage.putJob(raw);
      currentTime += 1_000;
      await engine.recoverOrphanedJobs();
    }

    const finalJob = await engine.getJob('crash-loop');
    expect(finalJob?.status).toBe('failed');
    expect(deadLetters).toEqual(['crash-loop']);
  });

  it('F15: a paused job that crashes during a manual trigger recovers back to paused', async () => {
    const engine = track(
      new SchedulerEngine({
        namespace: 'f15',
        storage,
        lockManager: locks,
        now: () => currentTime,
      })
    );

    const started = new Promise<void>((r) => {
      engine.registerHandler('hang', async () => {
        r();
        await new Promise(() => {}); // simulates abrupt tab death while running
      });
    });

    await engine.addJob({
      id: 'paused-crash',
      name: 'Paused Crash',
      handler: 'hang',
      schedule: { type: 'interval', ms: 1_000 },
      status: 'paused',
    });

    void engine.triggerJob('paused-crash');
    await started;

    // Simulate a fresh tab after crash (fresh LockManager = lock released by dead tab)
    const freshLocks = new FakeLockManager();
    const peer = track(
      new SchedulerEngine({
        namespace: 'f15',
        storage,
        lockManager: freshLocks,
        now: () => currentTime + 500,
      })
    );

    await peer.recoverOrphanedJobs();
    const recovered = await peer.getJob('paused-crash');
    expect(recovered?.status).toBe('paused');
  });

  it('F16: unlockWithPassphrase rejects when given a wrong passphrase', async () => {
    const engine1 = track(
      new SchedulerEngine({
        namespace: 'f16',
        storage,
        lockManager: locks,
        now: () => currentTime,
      })
    );

    await engine1.unlockWithPassphrase('correct-horse-battery', {
      keyId: 'sso',
      iterations: 10_000,
    });

    const engine2 = track(
      new SchedulerEngine({
        namespace: 'f16',
        storage,
        lockManager: locks,
        now: () => currentTime,
      })
    );

    await expect(
      engine2.unlockWithPassphrase('wrong-passphrase', {
        keyId: 'sso',
        iterations: 10_000,
      })
    ).rejects.toThrow(/passphrase|invalid|decrypt|unlock/i);
  });

  it('F17: due encrypted jobs before passphrase unlock are deferred without burning retries', async () => {
    const engine1 = track(
      new SchedulerEngine({
        namespace: 'f17',
        storage,
        lockManager: locks,
        now: () => currentTime,
      })
    );

    await engine1.unlockWithPassphrase('secret-pass', { keyId: 'sso', iterations: 10_000 });
    await engine1.addJob({
      id: 'enc-job',
      name: 'Encrypted Job',
      handler: 'work',
      schedule: { type: 'interval', ms: 1_000 },
      encryptPayload: true,
      maxRetries: 0,
      payload: { token: 'abc' },
    });

    // Reload: new engine without calling unlockWithPassphrase yet
    const engine2 = track(
      new SchedulerEngine({
        namespace: 'f17',
        storage,
        lockManager: locks,
        now: () => currentTime,
      })
    );
    let ran = 0;
    engine2.registerHandler('work', async () => {
      ran += 1;
    });

    currentTime += 1_000;
    await engine2.tick();
    await new Promise((r) => setTimeout(r, 20));

    // Must NOT be marked failed or burn retries while locked
    const lockedJob = await engine2.getJob('enc-job');
    expect(lockedJob?.status).toBe('active');
    expect(lockedJob?.consecutiveFailures ?? 0).toBe(0);
    expect(ran).toBe(0);

    // Once unlocked, the deferred job runs cleanly
    await engine2.unlockWithPassphrase('secret-pass', { keyId: 'sso', iterations: 10_000 });
    await engine2.tick();
    await new Promise((r) => setTimeout(r, 20));
    expect(ran).toBe(1);
  });

  it('F18: after reload in passphrase mode, new encrypted writes fail instead of silently storing a key on disk', async () => {
    const engine1 = track(
      new SchedulerEngine({
        namespace: 'f18',
        storage,
        lockManager: locks,
        now: () => currentTime,
      })
    );

    await engine1.unlockWithPassphrase('vault-pass', { keyId: 'sso', iterations: 10_000 });

    // Simulate reload: fresh engine on same namespace & storage before unlock
    const engine2 = track(
      new SchedulerEngine({
        namespace: 'f18',
        storage,
        lockManager: locks,
        now: () => currentTime,
      })
    );

    await expect(
      engine2.addJob({
        id: 'after-reload',
        name: 'After Reload',
        handler: 'noop',
        schedule: { type: 'interval', ms: 1_000 },
        encryptPayload: true,
        payload: { secret: 'must-not-use-disk-key' },
      })
    ).rejects.toThrow(/unlock|passphrase|locked/i);

    // Must NOT have generated or persisted an on-disk key
    expect(await storage.getKey('tabcron:key:f18')).toBeUndefined();
    expect(await storage.getKey('tabcron:key:f18:sso')).toBeUndefined();
  });

  it('F19: rotateKey() in a standby tab causes the leader tab to encrypt subsequent writes with the new keyId', async () => {
    const leader = track(
      new SchedulerEngine({
        namespace: 'f19',
        storage,
        lockManager: locks,
        now: () => currentTime,
      })
    );
    const standby = track(
      new SchedulerEngine({
        namespace: 'f19',
        storage,
        lockManager: locks,
        now: () => currentTime,
      })
    );

    leader.registerHandler('cp', async (ctx) => {
      await ctx.saveCheckpoint({ step: 1 });
    });

    await leader.addJob({
      id: 'rot-sync',
      name: 'Rotation Sync',
      handler: 'cp',
      schedule: { type: 'interval', ms: 1_000 },
      encryptPayload: true,
      encryptCheckpoints: true,
      payload: { v: 1 },
    });

    // Standby rotates key
    const { keyId: rotatedKeyId } = await standby.rotateKey({ newKeyId: 'k-rotated-peer' });
    await new Promise((r) => setTimeout(r, 30));

    // Leader runs job and saves checkpoint -> must use rotatedKeyId
    await leader.triggerJob('rot-sync');
    const rawCp = await storage.getCheckpoint('rot-sync');
    expect((rawCp?.state as { keyId?: string })?.keyId).toBe(rotatedKeyId);
  });

  // --- Smaller bugs ---

  it('F20: subscribe() on a standby TabCronClient receives leader events via BroadcastChannel', async () => {
    const ns = `f20_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const p1 = createMemoryPortPair();
    const p2 = createMemoryPortPair();

    const host1 = createSchedulerWorkerHost(p1.workerPort, {
      namespace: ns,
      storage,
      lockManager: locks,
      now: () => currentTime,
      tickIntervalMs: 100,
    });
    const host2 = createSchedulerWorkerHost(p2.workerPort, {
      namespace: ns,
      storage,
      lockManager: locks,
      now: () => currentTime,
      tickIntervalMs: 100,
    });

    host1.registerHandler('ping', async () => {});
    host2.registerHandler('ping', async () => {});

    const client1 = new TabCronClient({ namespace: ns, worker: p1.clientPort });
    const client2 = new TabCronClient({ namespace: ns, worker: p2.clientPort });

    const standbyEvents: TabCronEvent[] = [];
    client2.subscribe((ev) => standbyEvents.push(ev));

    try {
      await client1.start();
      await new Promise((r) => setTimeout(r, 25));
      await client2.start();
      await new Promise((r) => setTimeout(r, 25));

      await client1.addJob({
        id: 'standby-ev-job',
        name: 'Standby Ev',
        handler: 'ping',
        schedule: { type: 'interval', ms: 60_000 },
      });
      await client1.triggerJob('standby-ev-job');
      await new Promise((r) => setTimeout(r, 40));

      expect(
        standbyEvents.some((e) => e.type === 'job:completed' && e.jobId === 'standby-ev-job')
      ).toBe(true);
    } finally {
      await client1.dispose();
      await client2.dispose();
      await host1.dispose();
      await host2.dispose();
    }
  });

  it('F21: manually triggering a failed job runs it once without tick() immediately running it a second time', async () => {
    const engine = track(
      new SchedulerEngine({
        namespace: 'f21',
        storage,
        lockManager: locks,
        now: () => currentTime,
      })
    );

    let shouldFail = true;
    let runs = 0;
    engine.registerHandler('flaky', async () => {
      runs += 1;
      if (shouldFail) throw new Error('boom');
    });

    await engine.addJob({
      id: 'failed-manual',
      name: 'Failed Manual',
      handler: 'flaky',
      schedule: { type: 'interval', ms: 10_000 },
      maxRetries: 0,
    });

    currentTime += 10_000;
    await engine.tick();
    await new Promise((r) => setTimeout(r, 20));
    expect((await engine.getJob('failed-manual'))?.status).toBe('failed');
    expect(runs).toBe(1);

    // Fix handler, manually trigger once, then immediately tick
    shouldFail = false;
    await engine.triggerJob('failed-manual');
    await engine.tick();
    await new Promise((r) => setTimeout(r, 20));

    expect(runs).toBe(2); // 1 initial failed run + 1 manual trigger (NOT 3!)
  });

  it('F22: long-running jobs do not trigger false scheduler:woke alerts', async () => {
    const engine = track(
      new SchedulerEngine({
        namespace: 'f22',
        storage,
        lockManager: locks,
        now: () => currentTime,
        tickIntervalMs: 100,
      })
    );

    const wokeEvents: TabCronEvent[] = [];
    engine.onEvent((ev) => {
      if (ev.type === 'scheduler:woke') wokeEvents.push(ev);
    });

    let releaseLong!: () => void;
    engine.registerHandler('long', async () => {
      await new Promise<void>((r) => {
        releaseLong = r;
      });
    });

    await engine.addJob({
      id: 'long-job',
      name: 'Long Job',
      handler: 'long',
      schedule: { type: 'interval', ms: 100 },
    });

    // Simulate ticks advancing normally at 100ms intervals while the long job stays running for 700ms
    for (let i = 0; i < 8; i++) {
      currentTime += 100;
      await engine.tick();
    }

    releaseLong();
    expect(wokeEvents).toHaveLength(0);
  });

  it('F23: saveCheckpoint() recovers from QuotaExceededError by pruning oldest runs and retrying', async () => {
    const engine = track(
      new SchedulerEngine({
        namespace: 'f23',
        storage,
        lockManager: locks,
        now: () => currentTime,
        quotaPruneBatchSize: 5,
      })
    );

    // Seed old runs to be pruned
    for (let i = 0; i < 5; i++) {
      await storage.putRun({
        runId: `old-${i}`,
        jobId: 'other-job',
        startedAt: currentTime - 10_000 + i * 100,
        finishedAt: currentTime - 9_900 + i * 100,
        status: 'success',
        attempt: 1,
      });
    }

    const origPutCp = storage.putCheckpoint.bind(storage);
    let failedOnce = false;
    vi.spyOn(storage, 'putCheckpoint').mockImplementation(async (cp) => {
      if (!failedOnce) {
        failedOnce = true;
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      }
      return origPutCp(cp);
    });

    engine.registerHandler<undefined, { saved: boolean }>('cp-quota', async (ctx) => {
      await ctx.saveCheckpoint({ saved: true });
    });

    await engine.addJob({
      id: 'cp-quota-job',
      name: 'CP Quota',
      handler: 'cp-quota',
      schedule: { type: 'interval', ms: 60_000 },
    });

    await engine.triggerJob('cp-quota-job');
    const cp = await storage.getCheckpoint('cp-quota-job');
    expect(cp?.state).toEqual({ saved: true });
  });

  it('F24: a transient storage error during leader promotion does not permanently end scheduling', async () => {
    const engine = track(
      new SchedulerEngine({
        namespace: 'f24',
        storage,
        lockManager: locks,
        now: () => currentTime,
        tickIntervalMs: 30,
      })
    );

    let runs = 0;
    engine.registerHandler('resilient', async () => {
      runs += 1;
    });

    await engine.addJob({
      id: 'resilient-job',
      name: 'Resilient',
      handler: 'resilient',
      schedule: { type: 'interval', ms: 1_000 },
    });

    // Inject transient error on initial recovery sweep during leader promotion
    vi.spyOn(storage, 'getJobsByStatus').mockRejectedValueOnce(new Error('Transient IDB hiccup'));

    currentTime += 1_000;
    void engine.start();
    await new Promise((r) => setTimeout(r, 120));

    expect(engine.isLeader).toBe(true);
    expect(runs).toBeGreaterThanOrEqual(1);
  });

  it('F25: timeoutMs above 2^31-1 ms (~24.8 days) does not overflow setTimeout and time out immediately', async () => {
    const engine = track(
      new SchedulerEngine({
        namespace: 'f25',
        storage,
        lockManager: locks,
        now: () => currentTime,
      })
    );

    let completed = false;
    engine.registerHandler('quick-huge-timeout', async () => {
      await new Promise((r) => setTimeout(r, 15));
      completed = true;
    });

    await engine.addJob({
      id: 'huge-timeout',
      name: 'Huge Timeout',
      handler: 'quick-huge-timeout',
      schedule: { type: 'interval', ms: 60_000 },
      timeoutMs: 30 * 24 * 60 * 60 * 1_000, // 30 days > 2_147_483_647 ms
    });

    await engine.triggerJob('huge-timeout');
    const runs = await engine.getRuns('huge-timeout');
    expect(completed).toBe(true);
    expect(runs[0]?.status).toBe('success');
  });

  it('F26: triggerJob() in worker mode does not reject with rpcTimeoutMs when a healthy job runs longer than rpcTimeoutMs', async () => {
    const { clientPort, workerPort } = createMemoryPortPair();
    const host = createSchedulerWorkerHost(workerPort, {
      namespace: 'f26',
      storage,
      lockManager: locks,
      now: () => currentTime,
    });

    let finished = false;
    host.registerHandler('slow-trigger', async () => {
      await new Promise((r) => setTimeout(r, 90));
      finished = true;
    });

    const client = new TabCronClient({
      namespace: 'f26',
      worker: clientPort,
      rpcTimeoutMs: 30, // shorter than the 90ms healthy job!
    });

    try {
      await client.addJob({
        id: 'slow-manual',
        name: 'Slow Manual',
        handler: 'slow-trigger',
        schedule: { type: 'interval', ms: 60_000 },
        timeoutMs: 5_000,
      });

      await expect(client.triggerJob('slow-manual')).resolves.toBeUndefined();
      expect(finished).toBe(true);
    } finally {
      await client.dispose();
      await host.dispose();
    }
  });
});
