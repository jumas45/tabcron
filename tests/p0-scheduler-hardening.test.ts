import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { SchedulerEngine } from '../src/core/scheduler';
import { TabCronStorage } from '../src/storage/db';
import { FakeLockManager } from './helpers/fake-locks';
import type { TabCronEvent } from '../src/types';

describe('P0 hardening: SchedulerEngine concurrency, isolation, locks & resilience', () => {
  let dbName: string;
  let storage: TabCronStorage;
  let locks: FakeLockManager;
  let currentTime: number;

  beforeEach(() => {
    dbName = `tabcron_p0_sched_${Math.random().toString(36).slice(2)}`;
    storage = new TabCronStorage(dbName);
    locks = new FakeLockManager();
    currentTime = 1_700_000_000_000;
  });

  afterEach(async () => {
    await storage.close();
  });

  it('dispatches due jobs concurrently up to maxConcurrentJobs without head-of-line blocking', async () => {
    const engine = new SchedulerEngine({
      namespace: `conc-${Math.random().toString(36).slice(2)}`,
      storage,
      lockManager: locks,
      now: () => currentTime,
      maxConcurrentJobs: 2,
    });

    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((r) => {
      releaseSlow = r;
    });

    let slowStarted = false;
    let fastFinished = false;

    engine.registerHandler('slow', async () => {
      slowStarted = true;
      await slowGate;
    });
    engine.registerHandler('fast', async () => {
      fastFinished = true;
    });

    await engine.addJob({
      id: 'slow-1',
      name: 'Slow',
      handler: 'slow',
      schedule: { type: 'interval', ms: 500 },
    });
    await engine.addJob({
      id: 'fast-1',
      name: 'Fast',
      handler: 'fast',
      schedule: { type: 'interval', ms: 1_000 },
    });

    currentTime += 1_000;
    const tickPromise = engine.tick();

    // Give microtasks/timers a moment: fast-1 MUST finish even while slow-1 is still blocked!
    await new Promise((r) => setTimeout(r, 40));
    expect(slowStarted).toBe(true);
    expect(fastFinished).toBe(true);

    releaseSlow();
    await tickPromise;
    await engine.dispose();
  });

  it('isolates missing-handler jobs so remaining due jobs in the same tick still execute', async () => {
    const engine = new SchedulerEngine({
      namespace: `iso-${Math.random().toString(36).slice(2)}`,
      storage,
      lockManager: locks,
      now: () => currentTime,
    });

    const events: TabCronEvent[] = [];
    engine.onEvent((e) => events.push(e));

    let healthyRan = false;
    engine.registerHandler('healthy', async () => {
      healthyRan = true;
    });

    await engine.addJob({
      id: 'a-missing',
      name: 'Missing Handler Job',
      handler: 'removed-in-deploy',
      schedule: { type: 'interval', ms: 1_000 },
      maxRetries: 0,
    });
    await engine.addJob({
      id: 'b-healthy',
      name: 'Healthy Job',
      handler: 'healthy',
      schedule: { type: 'interval', ms: 1_000 },
    });

    currentTime += 1_000;
    await expect(engine.tick()).resolves.toBeUndefined();
    await engine.waitForIdle();

    expect(healthyRan).toBe(true);
    expect((await storage.getJob('a-missing'))?.status).toBe('failed');
    expect(events.some((e) => e.type === 'job:failed' && e.jobId === 'a-missing')).toBe(true);

    await engine.dispose();
  });

  it('preserves paused status if pauseJob is called while the job is mid-execution', async () => {
    const engine = new SchedulerEngine({
      namespace: `pause-race-${Math.random().toString(36).slice(2)}`,
      storage,
      lockManager: locks,
      now: () => currentTime,
    });

    let releaseHandler!: () => void;
    let enteredHandler!: () => void;
    const entered = new Promise<void>((r) => {
      enteredHandler = r;
    });

    engine.registerHandler('in-flight', async () => {
      enteredHandler();
      await new Promise<void>((r) => {
        releaseHandler = r;
      });
    });

    await engine.addJob({
      id: 'p-1',
      name: 'Pausable',
      handler: 'in-flight',
      schedule: { type: 'interval', ms: 1_000 },
    });

    currentTime += 1_000;
    const tickPromise = engine.tick();
    await entered;

    // Pause while the handler is actively running
    await engine.pauseJob('p-1');

    releaseHandler();
    await tickPromise;

    const finalJob = await storage.getJob('p-1');
    expect(finalJob?.status).toBe('paused');

    await engine.dispose();
  });

  it('does not resurrect a job that was removed while mid-execution', async () => {
    const engine = new SchedulerEngine({
      namespace: `del-race-${Math.random().toString(36).slice(2)}`,
      storage,
      lockManager: locks,
      now: () => currentTime,
    });

    let releaseHandler!: () => void;
    let enteredHandler!: () => void;
    const entered = new Promise<void>((r) => {
      enteredHandler = r;
    });

    engine.registerHandler('removable', async () => {
      enteredHandler();
      await new Promise<void>((r) => {
        releaseHandler = r;
      });
    });

    await engine.addJob({
      id: 'd-1',
      name: 'Removable',
      handler: 'removable',
      schedule: { type: 'interval', ms: 1_000 },
    });

    currentTime += 1_000;
    const tickPromise = engine.tick();
    await entered;

    // Delete while the handler is actively running
    await engine.removeJob('d-1');

    releaseHandler();
    await tickPromise;

    expect(await storage.getJob('d-1')).toBeUndefined();
    await engine.dispose();
  });

  it('serializes cold-start AES-GCM key creation across tabs so concurrent encrypted jobs share one key', async () => {
    const ns = `keyinit-${Math.random().toString(36).slice(2)}`;
    const engineA = new SchedulerEngine({
      namespace: ns,
      storage,
      lockManager: locks,
      now: () => currentTime,
    });
    const engineB = new SchedulerEngine({
      namespace: ns,
      storage,
      lockManager: locks,
      now: () => currentTime,
    });

    // Both engines concurrently add encrypted jobs on a completely empty keys store
    await Promise.all([
      engineA.addJob({
        id: 'enc-a',
        name: 'Enc A',
        handler: 'echo',
        schedule: { type: 'interval', ms: 1_000 },
        encryptPayload: true,
        payload: { secret: 'from-A' },
      }),
      engineB.addJob({
        id: 'enc-b',
        name: 'Enc B',
        handler: 'echo',
        schedule: { type: 'interval', ms: 1_000 },
        encryptPayload: true,
        payload: { secret: 'from-B' },
      }),
    ]);

    // A fresh third engine reading from the same IndexedDB must decrypt BOTH payloads cleanly
    const reader = new SchedulerEngine({
      namespace: ns,
      storage,
      lockManager: locks,
      now: () => currentTime,
    });
    const decrypted: Record<string, unknown> = {};
    reader.registerHandler('echo', async (ctx) => {
      decrypted[ctx.jobId] = ctx.payload;
    });

    await reader.triggerJob('enc-a');
    await reader.triggerJob('enc-b');

    expect(decrypted).toEqual({
      'enc-a': { secret: 'from-A' },
      'enc-b': { secret: 'from-B' },
    });

    await Promise.all([engineA.dispose(), engineB.dispose(), reader.dispose()]);
  });

  it('keeps per-job locks isolated across distinct SchedulerEngine namespaces', async () => {
    const storageA = new TabCronStorage(`tabcron_nsa_${Math.random().toString(36).slice(2)}`);
    const storageB = new TabCronStorage(`tabcron_nsb_${Math.random().toString(36).slice(2)}`);

    const engineA = new SchedulerEngine({
      namespace: 'ns-alpha',
      storage: storageA,
      lockManager: locks,
      now: () => currentTime,
    });
    const engineB = new SchedulerEngine({
      namespace: 'ns-beta',
      storage: storageB,
      lockManager: locks,
      now: () => currentTime,
    });

    let releaseA!: () => void;
    let enteredA!: () => void;
    const aEntered = new Promise<void>((r) => {
      enteredA = r;
    });
    let bRan = false;

    engineA.registerHandler('work', async () => {
      enteredA();
      await new Promise<void>((r) => {
        releaseA = r;
      });
    });
    engineB.registerHandler('work', async () => {
      bRan = true;
    });

    await engineA.addJob({
      id: 'same-id',
      name: 'Alpha Job',
      handler: 'work',
      schedule: { type: 'interval', ms: 1_000 },
    });
    await engineB.addJob({
      id: 'same-id',
      name: 'Beta Job',
      handler: 'work',
      schedule: { type: 'interval', ms: 1_000 },
    });

    const pA = engineA.triggerJob('same-id');
    await aEntered;

    // Engine B in ns-beta must NOT be blocked by Engine A holding same-id in ns-alpha
    await engineB.triggerJob('same-id');
    expect(bRan).toBe(true);

    releaseA();
    await pA;

    await Promise.all([engineA.dispose(), engineB.dispose(), storageA.close(), storageB.close()]);
  });

  it('preserves BroadcastChannel event delivery after stop() followed by start()', async () => {
    const ns = `restart-bc-${Math.random().toString(36).slice(2)}`;
    const engine = new SchedulerEngine({
      namespace: ns,
      storage,
      lockManager: locks,
      now: () => currentTime,
      tickIntervalMs: 60_000,
    });

    const received: TabCronEvent[] = [];
    const listener = new BroadcastChannel(`tabcron:events:${ns}`);
    listener.onmessage = (ev) => received.push(ev.data as TabCronEvent);

    engine.registerHandler('ping', async () => {});
    await engine.addJob({
      id: 'bc-restart-1',
      name: 'Restart Ping',
      handler: 'ping',
      schedule: { type: 'interval', ms: 60_000 },
    });

    // Stop then restart
    await engine.stop();
    const runPromise = engine.start();
    await new Promise((r) => setTimeout(r, 20));

    await engine.triggerJob('bc-restart-1');
    await new Promise((r) => setTimeout(r, 20));

    expect(received.some((e) => e.type === 'job:completed' && e.jobId === 'bc-restart-1')).toBe(
      true
    );

    listener.close();
    await engine.dispose();
    await runPromise;
  });

  it('preempts a hung handler that ignores AbortSignal via Promise.race timeout', async () => {
    const engine = new SchedulerEngine({
      namespace: `hung-${Math.random().toString(36).slice(2)}`,
      storage,
      lockManager: locks,
      now: () => currentTime,
    });

    engine.registerHandler('hung-ignores-signal', async () => {
      // Deliberately ignores ctx.signal and never resolves
      await new Promise<void>(() => {});
    });

    await engine.addJob({
      id: 'hung-1',
      name: 'Hung Job',
      handler: 'hung-ignores-signal',
      schedule: { type: 'interval', ms: 1_000 },
      timeoutMs: 30,
      maxRetries: 0,
    });

    currentTime += 1_000;
    await engine.tick();
    await engine.waitForIdle();

    const runs = await engine.getRuns('hung-1');
    expect(runs[0]?.status).toBe('timeout');
    expect((await storage.getJob('hung-1'))?.status).toBe('failed');

    await engine.dispose();
  });

  it('caps exponential retry backoff at maxRetryDelayMs and applies configured jitter', async () => {
    const engine = new SchedulerEngine({
      namespace: `backoff-${Math.random().toString(36).slice(2)}`,
      storage,
      lockManager: locks,
      now: () => currentTime,
      maxRetryDelayMs: 2_500,
      retryJitterRatio: 0.2,
      random: () => 1.0, // upper edge of +20% jitter
    });

    engine.registerHandler('always-fails', async () => {
      throw new Error('upstream 503');
    });

    await engine.addJob({
      id: 'cap-1',
      name: 'Capped Backoff',
      handler: 'always-fails',
      schedule: { type: 'interval', ms: 60_000 },
      maxRetries: 5,
      retryDelayMs: 2_000,
    });

    // Attempt 1 -> base 2000, capped 2000, +20% jitter (random=1 -> +0.2) => 2400ms
    currentTime += 60_000;
    await engine.tick();
    await engine.waitForIdle();
    expect((await storage.getJob('cap-1'))?.nextRunAt).toBe(currentTime + 2_400);

    // Attempt 2 -> base 4000, capped at 2500, +20% jitter => 3000ms
    currentTime += 2_400;
    await engine.tick();
    await engine.waitForIdle();
    expect((await storage.getJob('cap-1'))?.nextRunAt).toBe(currentTime + 3_000);

    await engine.dispose();
  });
});
