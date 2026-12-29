import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SchedulerEngine } from '../src/core/scheduler';
import { TabCronStorage } from '../src/storage/db';
import { isEncryptedBlob } from '../src/core/crypto';
import { LeaderElection } from '../src/core/leader-election';
import { FakeLockManager } from './helpers/fake-locks';
import type { TabCronEvent } from '../src/types';

describe('SchedulerEngine', () => {
  let dbName: string;
  let namespace: string;
  let storage: TabCronStorage;
  let locks: FakeLockManager;
  let currentTime: number;
  let engine: SchedulerEngine;

  beforeEach(() => {
    dbName = `tabcron_sched_${Math.random().toString(36).slice(2)}`;
    namespace = `ns-${Math.random().toString(36).slice(2)}`;
    storage = new TabCronStorage(dbName);
    locks = new FakeLockManager();
    currentTime = 1_700_000_000_000;
    engine = new SchedulerEngine({
      namespace,
      storage,
      lockManager: locks,
      now: () => currentTime,
      tickIntervalMs: 60_000,
      maxRunsPerJob: 5,
    });
  });

  afterEach(async () => {
    await engine.dispose();
    await storage.close();
  });

  it('registers a job and executes its handler when wall-clock passes nextRunAt', async () => {
    const received: unknown[] = [];
    engine.registerHandler('ping', async (ctx) => {
      received.push({ jobId: ctx.jobId, payload: ctx.payload });
    });

    await engine.addJob({
      id: 'ping-1',
      name: 'Ping',
      handler: 'ping',
      schedule: { type: 'interval', ms: 10_000 },
      payload: { url: '/health' },
    });

    // Not due yet
    await engine.tick();
    expect(received).toHaveLength(0);

    // Advance past nextRunAt
    currentTime += 10_000;
    await engine.tick();
    await engine.waitForIdle();

    expect(received).toEqual([{ jobId: 'ping-1', payload: { url: '/health' } }]);
    const runs = await engine.getRuns('ping-1');
    expect(runs).toHaveLength(1);
    expect(runs[0]?.status).toBe('success');
  });

  it('encrypts job payloads at rest in IndexedDB and decrypts them for handler execution', async () => {
    let decryptedPayload: unknown = null;
    engine.registerHandler('secret-sync', async (ctx) => {
      decryptedPayload = ctx.payload;
    });

    await engine.addJob({
      id: 'sec-1',
      name: 'Secret Sync',
      handler: 'secret-sync',
      schedule: { type: 'interval', ms: 1_000 },
      encryptPayload: true,
      payload: { apiKey: 'sk-live-secret' },
    });

    const rawRecord = await storage.getJob('sec-1');
    expect(isEncryptedBlob(rawRecord?.payload)).toBe(true);

    currentTime += 1_000;
    await engine.tick();
    await engine.waitForIdle();

    expect(decryptedPayload).toEqual({ apiKey: 'sk-live-secret' });
  });

  it('persists encrypted agent checkpoints across runs and resumes from saved state', async () => {
    const seenSteps: number[] = [];

    engine.registerHandler<undefined, { step: number }>('agent-loop', async (ctx) => {
      const cp = (await ctx.getCheckpoint()) ?? { step: 0 };
      const nextStep = cp.step + 1;
      seenSteps.push(nextStep);
      await ctx.saveCheckpoint({ step: nextStep });
    });

    await engine.addJob({
      id: 'agent-1',
      name: 'Research Agent',
      handler: 'agent-loop',
      schedule: { type: 'interval', ms: 1_000 },
      encryptCheckpoints: true,
    });

    currentTime += 1_000;
    await engine.tick();
    await engine.waitForIdle();

    const storedCp = await storage.getCheckpoint('agent-1');
    expect(storedCp?.encrypted).toBe(true);
    expect(isEncryptedBlob(storedCp?.state)).toBe(true);

    currentTime += 1_000;
    await engine.tick();
    await engine.waitForIdle();

    expect(seenSteps).toEqual([1, 2]);
  });

  it('enforces per-job timeout via AbortController and records a timeout run', async () => {
    let abortedObserved = false;

    engine.registerHandler('slow-job', async (ctx) => {
      await new Promise<void>((_, reject) => {
        ctx.signal.addEventListener('abort', () => {
          abortedObserved = true;
          reject(new Error('timed out'));
        });
      });
    });

    await engine.addJob({
      id: 'timeout-1',
      name: 'Slow Job',
      handler: 'slow-job',
      schedule: { type: 'interval', ms: 1_000 },
      timeoutMs: 30,
      maxRetries: 0,
    });

    currentTime += 1_000;
    await engine.tick();
    await engine.waitForIdle();

    expect(abortedObserved).toBe(true);
    const runs = await engine.getRuns('timeout-1');
    expect(runs[0]?.status).toBe('timeout');
    const job = await storage.getJob('timeout-1');
    expect(job?.status).toBe('failed');
  });

  it('retries failed jobs with exponential backoff and marks failed after maxRetries', async () => {
    let attempts = 0;
    engine.registerHandler('flaky', async () => {
      attempts += 1;
      throw new Error(`fail #${attempts}`);
    });

    await engine.addJob({
      id: 'flaky-1',
      name: 'Flaky Job',
      handler: 'flaky',
      schedule: { type: 'interval', ms: 60_000 },
      maxRetries: 2,
      retryDelayMs: 1_000,
    });

    // Attempt 1 (initial failure -> retry 1 in 1000ms)
    currentTime += 60_000;
    await engine.tick();
    await engine.waitForIdle();
    let job = await storage.getJob('flaky-1');
    expect(attempts).toBe(1);
    expect(job?.status).toBe('active');
    expect(job?.nextRunAt).toBe(currentTime + 1_000);

    // Attempt 2 (retry 1 failure -> retry 2 in 2000ms)
    currentTime += 1_000;
    await engine.tick();
    await engine.waitForIdle();
    job = await storage.getJob('flaky-1');
    expect(attempts).toBe(2);
    expect(job?.status).toBe('active');
    expect(job?.nextRunAt).toBe(currentTime + 2_000);

    // Attempt 3 (retry 2 failure -> exhausted -> status failed)
    currentTime += 2_000;
    await engine.tick();
    await engine.waitForIdle();
    job = await storage.getJob('flaky-1');
    expect(attempts).toBe(3);
    expect(job?.status).toBe('failed');
  });

  it('skips dispatch when another tab/worker already holds the per-job Web Lock', async () => {
    const handler = vi.fn();
    engine.registerHandler('exclusive', handler);

    await engine.addJob({
      id: 'locked-job',
      name: 'Locked Job',
      handler: 'exclusive',
      schedule: { type: 'interval', ms: 1_000 },
    });

    let releaseLock!: () => void;
    const held = LeaderElection.withJobLock(
      'locked-job',
      () =>
        new Promise<void>((r) => {
          releaseLock = r;
        }),
      locks,
      namespace
    );
    await new Promise((r) => setTimeout(r, 10));

    currentTime += 1_000;
    await engine.tick();
    await engine.waitForIdle();
    expect(handler).not.toHaveBeenCalled();

    releaseLock();
    await held;
  });

  it('recovers orphaned running jobs on leader promotion when no job lock is held', async () => {
    const events: TabCronEvent[] = [];
    engine.onEvent((e) => events.push(e));

    // Simulate a job left stuck in `running` after a leader tab crashed
    await storage.putJob({
      id: 'orphan-1',
      namespace,
      name: 'Orphaned',
      handler: 'noop',
      schedule: { type: 'interval', ms: 5_000 },
      misfirePolicy: 'run_once',
      maxRetries: 3,
      timeoutMs: 10_000,
      nextRunAt: currentTime - 1_000,
      status: 'running',
      createdAt: currentTime - 10_000,
      updatedAt: currentTime - 1_000,
    });

    const recoveredIds = await engine.recoverOrphanedJobs();
    expect(recoveredIds).toEqual(['orphan-1']);

    const job = await storage.getJob('orphan-1');
    expect(job?.status).toBe('active');
    const runs = await engine.getRuns('orphan-1');
    expect(runs[0]?.status).toBe('aborted');
    expect(events.some((e) => e.type === 'job:recovered' && e.jobId === 'orphan-1')).toBe(true);
  });

  it('supports pauseJob, resumeJob, triggerJob, and removeJob lifecycle operations', async () => {
    const calls: string[] = [];
    engine.registerHandler('life', async (ctx) => {
      calls.push(ctx.runId);
    });

    await engine.addJob({
      id: 'life-1',
      name: 'Lifecycle',
      handler: 'life',
      schedule: { type: 'interval', ms: 1_000 },
    });

    await engine.pauseJob('life-1');
    currentTime += 5_000;
    await engine.tick();
    await engine.waitForIdle();
    expect(calls).toHaveLength(0);

    // Manual trigger works even when paused
    await engine.triggerJob('life-1');
    expect(calls).toHaveLength(1);

    await engine.resumeJob('life-1');
    const resumed = await storage.getJob('life-1');
    expect(resumed?.status).toBe('active');
    expect(resumed?.nextRunAt).toBeGreaterThan(currentTime);

    await engine.removeJob('life-1');
    expect(await storage.getJob('life-1')).toBeUndefined();
  });

  it('broadcasts job lifecycle events across BroadcastChannel and prunes run history', async () => {
    const ns = `bc-${Math.random().toString(36).slice(2)}`;
    const bcEngine = new SchedulerEngine({
      namespace: ns,
      storage,
      lockManager: locks,
      now: () => currentTime,
      maxRunsPerJob: 2,
    });

    const observed: TabCronEvent[] = [];
    const listener = new BroadcastChannel(`tabcron:events:${ns}`);
    listener.onmessage = (ev) => observed.push(ev.data as TabCronEvent);

    bcEngine.registerHandler('quick', async () => {});
    await bcEngine.addJob({
      id: 'quick-1',
      name: 'Quick',
      handler: 'quick',
      schedule: { type: 'interval', ms: 1_000 },
    });

    for (let i = 0; i < 3; i++) {
      currentTime += 1_000;
      await bcEngine.tick();
      await bcEngine.waitForIdle();
    }

    await new Promise((r) => setTimeout(r, 20));
    listener.close();
    await bcEngine.stop();

    const runs = await bcEngine.getRuns('quick-1');
    expect(runs).toHaveLength(2); // pruned to maxRunsPerJob=2
    expect(observed.some((e) => e.type === 'job:started' && e.jobId === 'quick-1')).toBe(true);
    expect(observed.some((e) => e.type === 'job:completed' && e.jobId === 'quick-1')).toBe(true);
  });

  it('never clobbers pauseJob when pause races with tick()/executeJob() start or finish transitions', async () => {
    let runCount = 0;
    engine.registerHandler('fast-loop', async () => {
      runCount += 1;
      await new Promise((r) => setTimeout(r, 2));
    });

    await engine.addJob({
      id: 'race-pause-1',
      name: 'Race Pause Job',
      handler: 'fast-loop',
      schedule: { type: 'interval', ms: 1_000 },
    });

    // Repeat across 20 concurrent tick + pause interleavings to catch microtask races
    for (let i = 0; i < 20; i++) {
      if (i > 0) {
        await engine.resumeJob('race-pause-1');
      }
      currentTime += 1_000;

      const tickPromise = engine.tick();
      // Yield 0..2 microtasks to hit different windows between getJob -> withJobLock -> putJob('running')
      for (let m = 0; m < i % 4; m++) {
        await Promise.resolve();
      }
      const pausePromise = engine.pauseJob('race-pause-1');

      await Promise.all([tickPromise, pausePromise]);

      const after = await storage.getJob('race-pause-1');
      expect(after?.status).toBe('paused');
    }
    expect(runCount).toBeGreaterThanOrEqual(0);
  });
});
