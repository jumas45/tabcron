import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { TabCronStorage } from '../src/storage/db';
import { TabCronCrypto } from '../src/core/crypto';
import type { StoredJobRecord, JobRunRecord } from '../src/types';

function makeJob(overrides: Partial<StoredJobRecord> = {}): StoredJobRecord {
  const now = 1_700_000_000_000;
  return {
    id: 'job-1',
    name: 'Sync CRM',
    handler: 'sync',
    schedule: { type: 'interval', ms: 60_000 },
    misfirePolicy: 'run_once',
    maxRetries: 3,
    timeoutMs: 30_000,
    nextRunAt: now + 60_000,
    status: 'active',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('TabCronStorage', () => {
  let dbName: string;
  let storage: TabCronStorage;

  beforeEach(() => {
    dbName = `tabcron_test_${Math.random().toString(36).slice(2)}`;
    storage = new TabCronStorage(dbName);
  });

  afterEach(async () => {
    await storage.close();
  });

  it('persists and retrieves a job record by id', async () => {
    const job = makeJob({ id: 'sync-1', payload: { cursor: 'c1' } });
    await storage.putJob(job);

    const fetched = await storage.getJob('sync-1');
    expect(fetched).toEqual(job);
  });

  it('lists all jobs and filters jobs by status', async () => {
    await storage.putJob(makeJob({ id: 'a', status: 'active' }));
    await storage.putJob(makeJob({ id: 'b', status: 'paused' }));
    await storage.putJob(makeJob({ id: 'c', status: 'running' }));
    await storage.putJob(makeJob({ id: 'd', status: 'active' }));

    const all = await storage.getAllJobs();
    expect(all.map((j) => j.id).sort()).toEqual(['a', 'b', 'c', 'd']);

    const running = await storage.getJobsByStatus('running');
    expect(running.map((j) => j.id)).toEqual(['c']);
  });

  it('returns only active due jobs ordered by nextRunAt', async () => {
    await storage.putJob(makeJob({ id: 'later', nextRunAt: 5000, status: 'active' }));
    await storage.putJob(makeJob({ id: 'due-second', nextRunAt: 2000, status: 'active' }));
    await storage.putJob(makeJob({ id: 'due-first', nextRunAt: 1000, status: 'active' }));
    await storage.putJob(makeJob({ id: 'paused-due', nextRunAt: 500, status: 'paused' }));
    await storage.putJob(makeJob({ id: 'running-due', nextRunAt: 400, status: 'running' }));

    const due = await storage.getDueJobs(3000);
    expect(due.map((j) => j.id)).toEqual(['due-first', 'due-second']);
  });

  it('deletes a job and removes its associated checkpoint', async () => {
    await storage.putJob(makeJob({ id: 'del-1' }));
    await storage.putCheckpoint({
      jobId: 'del-1',
      updatedAt: 1000,
      encrypted: false,
      state: { step: 2 },
    });

    await storage.deleteJob('del-1');

    expect(await storage.getJob('del-1')).toBeUndefined();
    expect(await storage.getCheckpoint('del-1')).toBeUndefined();
  });

  it('stores job run records and lists runs for a job newest-first', async () => {
    const runs: JobRunRecord[] = [
      { runId: 'r1', jobId: 'j1', startedAt: 1000, finishedAt: 1100, status: 'success', attempt: 1 },
      { runId: 'r2', jobId: 'j1', startedAt: 3000, finishedAt: 3100, status: 'error', attempt: 1, error: 'boom' },
      { runId: 'r3', jobId: 'j1', startedAt: 2000, finishedAt: 2100, status: 'success', attempt: 1 },
      { runId: 'r4', jobId: 'j2', startedAt: 4000, finishedAt: 4100, status: 'success', attempt: 1 },
    ];

    for (const run of runs) {
      await storage.putRun(run);
    }

    const j1Runs = await storage.getRunsForJob('j1');
    expect(j1Runs.map((r) => r.runId)).toEqual(['r2', 'r3', 'r1']);
  });

  it('prunes old run records by maxPerJob and cutoff timestamp', async () => {
    await storage.putRun({ runId: 'r1', jobId: 'j1', startedAt: 100, status: 'success', attempt: 1 });
    await storage.putRun({ runId: 'r2', jobId: 'j1', startedAt: 200, status: 'success', attempt: 1 });
    await storage.putRun({ runId: 'r3', jobId: 'j1', startedAt: 500, status: 'success', attempt: 1 });
    await storage.putRun({ runId: 'r4', jobId: 'j1', startedAt: 600, status: 'success', attempt: 1 });

    await storage.pruneRuns('j1', { maxRunsPerJob: 2 });
    let remaining = await storage.getRunsForJob('j1');
    expect(remaining.map((r) => r.runId)).toEqual(['r4', 'r3']);

    await storage.pruneRuns('j1', { olderThanTimestamp: 550 });
    remaining = await storage.getRunsForJob('j1');
    expect(remaining.map((r) => r.runId)).toEqual(['r4']);
  });

  it('persists, retrieves, and clears encrypted binary checkpoints', async () => {
    const cryptoHelper = new TabCronCrypto();
    const key = await TabCronCrypto.generateKey();
    const blob = await cryptoHelper.encryptJSON(key, { step: 7, draft: 'hello' });

    await storage.putCheckpoint({
      jobId: 'agent-1',
      updatedAt: 9999,
      encrypted: true,
      state: blob,
    });

    const loaded = await storage.getCheckpoint('agent-1');
    expect(loaded).toBeDefined();
    expect(loaded!.encrypted).toBe(true);
    const decrypted = await cryptoHelper.decryptJSON<{ step: number; draft: string }>(
      key,
      loaded!.state as typeof blob
    );
    expect(decrypted).toEqual({ step: 7, draft: 'hello' });

    await storage.deleteCheckpoint('agent-1');
    expect(await storage.getCheckpoint('agent-1')).toBeUndefined();
  });

  it('stores and retrieves a persistent encryption key in the keys store', async () => {
    const key = await TabCronCrypto.generateKey();
    await storage.putKey('default', key);

    const fetched = await storage.getKey('default');
    expect(fetched).toBeDefined();
    expect(fetched!.algorithm).toMatchObject({ name: 'AES-GCM', length: 256 });
    expect(fetched!.extractable).toBe(false);
  });

  it('reopens transparently after close()', async () => {
    await storage.putJob(makeJob({ id: 'persist-1' }));
    await storage.close();

    const reloaded = await storage.getJob('persist-1');
    expect(reloaded?.id).toBe('persist-1');
  });
});
