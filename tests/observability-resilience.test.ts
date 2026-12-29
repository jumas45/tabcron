import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SchedulerEngine } from '../src/core/scheduler';
import { TabCronStorage } from '../src/storage/db';
import { TabCronClient } from '../src/client';
import { FakeLockManager } from './helpers/fake-locks';
import type { DeadLetterInfo, TabCronEvent, TabCronLogger } from '../src/types';

describe('Enterprise observability, dead-letter handling & quota resilience', () => {
  let dbName: string;
  let storage: TabCronStorage;
  let locks: FakeLockManager;
  let currentTime: number;

  beforeEach(() => {
    dbName = `tabcron_obs_${Math.random().toString(36).slice(2)}`;
    storage = new TabCronStorage(dbName);
    locks = new FakeLockManager();
    currentTime = 1_700_000_000_000;
  });

  afterEach(async () => {
    await storage.close();
  });

  it('routes internal errors to an injected structured logger instead of console.error', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const logger: TabCronLogger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };

    const engine = new SchedulerEngine({
      namespace: `log-${Math.random().toString(36).slice(2)}`,
      storage,
      lockManager: locks,
      now: () => currentTime,
      logger,
    });

    engine.onEvent(() => {
      throw new Error('subscriber crashed');
    });

    await engine.addJob({
      id: 'log-job',
      name: 'Log Job',
      handler: 'noop',
      schedule: { type: 'interval', ms: 1_000 },
    });

    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(consoleSpy).not.toHaveBeenCalled();

    consoleSpy.mockRestore();
    await engine.dispose();
  });

  it('invokes onDeadLetter and emits job:dead_letter when a job exhausts maxRetries', async () => {
    const deadLetters: DeadLetterInfo[] = [];
    const events: TabCronEvent[] = [];

    const engine = new SchedulerEngine({
      namespace: `dlq-${Math.random().toString(36).slice(2)}`,
      storage,
      lockManager: locks,
      now: () => currentTime,
      onDeadLetter: (info) => {
        deadLetters.push(info);
      },
    });
    engine.onEvent((e) => events.push(e));
    engine.registerHandler('broken', async () => {
      throw new Error('permanent 400');
    });

    await engine.addJob({
      id: 'dlq-1',
      name: 'Broken Job',
      handler: 'broken',
      schedule: { type: 'interval', ms: 1_000 },
      maxRetries: 1,
      retryDelayMs: 500,
    });

    // Attempt 1 fails -> schedules retry (not dead-lettered yet)
    currentTime += 1_000;
    await engine.tick();
    await engine.waitForIdle();
    expect(deadLetters).toHaveLength(0);

    // Attempt 2 fails -> retries exhausted -> dead-lettered
    currentTime += 500;
    await engine.tick();
    await engine.waitForIdle();

    expect(deadLetters).toHaveLength(1);
    expect(deadLetters[0]).toMatchObject({
      jobId: 'dlq-1',
      attempts: 2,
      status: 'error',
      error: 'permanent 400',
    });
    expect(events.some((e) => e.type === 'job:dead_letter' && e.jobId === 'dlq-1')).toBe(true);

    await engine.dispose();
  });

  it('emits scheduler:woke telemetry when wall-clock jump exceeds 5x tickIntervalMs', async () => {
    const events: TabCronEvent[] = [];
    const engine = new SchedulerEngine({
      namespace: `wake-${Math.random().toString(36).slice(2)}`,
      storage,
      lockManager: locks,
      now: () => currentTime,
      tickIntervalMs: 1_000,
    });
    engine.onEvent((e) => events.push(e));

    await engine.tick();
    // Normal tick (+1s): should NOT emit scheduler:woke
    currentTime += 1_000;
    await engine.tick();
    expect(events.some((e) => e.type === 'scheduler:woke')).toBe(false);

    // Simulated tab sleep / freeze (+30s > 5 * 1s): MUST emit scheduler:woke
    currentTime += 30_000;
    await engine.tick();
    const wokeEvent = events.find((e) => e.type === 'scheduler:woke');
    expect(wokeEvent).toBeDefined();
    expect(wokeEvent && 'driftMs' in wokeEvent ? wokeEvent.driftMs : 0).toBe(30_000);

    await engine.dispose();
  });

  it('prunes the oldest run records across all jobs via TabCronStorage.pruneOldestRuns', async () => {
    await storage.putRun({ runId: 'r1', jobId: 'a', startedAt: 100, status: 'success', attempt: 1 });
    await storage.putRun({ runId: 'r2', jobId: 'b', startedAt: 200, status: 'success', attempt: 1 });
    await storage.putRun({ runId: 'r3', jobId: 'a', startedAt: 300, status: 'success', attempt: 1 });
    await storage.putRun({ runId: 'r4', jobId: 'b', startedAt: 400, status: 'success', attempt: 1 });

    const deleted = await storage.pruneOldestRuns(2);
    expect(deleted).toBe(2);

    expect((await storage.getRunsForJob('a')).map((r) => r.runId)).toEqual(['r3']);
    expect((await storage.getRunsForJob('b')).map((r) => r.runId)).toEqual(['r4']);
  });

  it('recovers from QuotaExceededError during run persistence by pruning oldest runs and retrying', async () => {
    const logger: TabCronLogger = {
      warn: vi.fn(),
      error: vi.fn(),
    };
    const events: TabCronEvent[] = [];

    // Pre-populate old run records to prune
    await storage.putRun({ runId: 'old-1', jobId: 'other', startedAt: 10, status: 'success', attempt: 1 });
    await storage.putRun({ runId: 'old-2', jobId: 'other', startedAt: 20, status: 'success', attempt: 1 });

    const originalPutRun = storage.putRun.bind(storage);
    let failedOnce = false;
    vi.spyOn(storage, 'putRun').mockImplementation(async (run) => {
      if (!failedOnce) {
        failedOnce = true;
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      }
      return originalPutRun(run);
    });

    const engine = new SchedulerEngine({
      namespace: `quota-${Math.random().toString(36).slice(2)}`,
      storage,
      lockManager: locks,
      now: () => currentTime,
      logger,
    });
    engine.onEvent((e) => events.push(e));
    engine.registerHandler('ok', async () => {});

    await engine.addJob({
      id: 'q-1',
      name: 'Quota Test',
      handler: 'ok',
      schedule: { type: 'interval', ms: 1_000 },
    });

    currentTime += 1_000;
    await engine.tick();
    await engine.waitForIdle();

    expect((await engine.getRuns('q-1')).length).toBe(1);
    expect(events.some((e) => e.type === 'storage:quota_recovered')).toBe(true);
    expect(logger.warn).toHaveBeenCalled();

    await engine.dispose();
  });

  it('exposes storage usage ratio safely via TabCronClient.getStorageEstimate', async () => {
    const est = await TabCronClient.getStorageEstimate({
      estimate: async () => ({ usage: 250, quota: 1000 }),
    });
    expect(est).toEqual({ usage: 250, quota: 1000, usageRatio: 0.25 });

    const missing = await TabCronClient.getStorageEstimate(undefined);
    expect(missing).toBeNull();
  });
});
