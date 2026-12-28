import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { LeaderElection } from '../src/core/leader-election';
import { TabCronStorage } from '../src/storage/db';
import { FakeLockManager } from './helpers/fake-locks';
import type { StoredJobRecord } from '../src/types';

function makeJob(overrides: Partial<StoredJobRecord> = {}): StoredJobRecord {
  const now = 1_700_000_000_000;
  return {
    id: 'job-1',
    name: 'Job 1',
    handler: 'noop',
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

describe('P0 hardening: namespaced job locks & IndexedDB v2 storage', () => {
  let dbName: string;
  let storage: TabCronStorage;

  beforeEach(() => {
    dbName = `tabcron_p0_storage_${Math.random().toString(36).slice(2)}`;
    storage = new TabCronStorage(dbName);
  });

  afterEach(async () => {
    await storage.close();
  });

  it('scopes per-job Web Locks by namespace so identical jobIds in different namespaces do not collide', async () => {
    const locks = new FakeLockManager();
    let releaseNsA!: () => void;
    const gateA = new Promise<void>((r) => {
      releaseNsA = r;
    });

    const runA = LeaderElection.withJobLock('sync', () => gateA, locks, 'ns-a');
    await new Promise((r) => setTimeout(r, 10));

    // Same jobId in ns-b must NOT be blocked by ns-a
    const runB = await LeaderElection.withJobLock('sync', async () => 'ok-b', locks, 'ns-b');
    expect(runB).toEqual({ executed: true, value: 'ok-b' });

    // isJobLocked must distinguish ns-a vs ns-b
    expect(await LeaderElection.isJobLocked('sync', locks, 'ns-a')).toBe(true);
    expect(await LeaderElection.isJobLocked('sync', locks, 'ns-b')).toBe(false);

    releaseNsA();
    await runA;
  });

  it('deletes all associated run history records atomically when deleteJob is called', async () => {
    await storage.putJob(makeJob({ id: 'job-a' }));
    await storage.putJob(makeJob({ id: 'job-b' }));
    await storage.putCheckpoint({
      jobId: 'job-a',
      updatedAt: 100,
      encrypted: false,
      state: { step: 1 },
    });
    await storage.putRun({
      runId: 'ra-1',
      jobId: 'job-a',
      startedAt: 100,
      status: 'success',
      attempt: 1,
    });
    await storage.putRun({
      runId: 'ra-2',
      jobId: 'job-a',
      startedAt: 200,
      status: 'success',
      attempt: 1,
    });
    await storage.putRun({
      runId: 'rb-1',
      jobId: 'job-b',
      startedAt: 150,
      status: 'success',
      attempt: 1,
    });

    await storage.deleteJob('job-a');

    expect(await storage.getJob('job-a')).toBeUndefined();
    expect(await storage.getCheckpoint('job-a')).toBeUndefined();
    expect(await storage.getRunsForJob('job-a')).toEqual([]);
    // Unrelated job runs remain intact
    expect((await storage.getRunsForJob('job-b')).map((r) => r.runId)).toEqual(['rb-1']);
  });

  it('uses compound index cursor in getRunsForJob to return bounded newest-first slices', async () => {
    for (let i = 1; i <= 10; i++) {
      await storage.putRun({
        runId: `r-${i}`,
        jobId: 'cursor-job',
        startedAt: i * 1_000,
        status: 'success',
        attempt: 1,
      });
    }

    const latest3 = await storage.getRunsForJob('cursor-job', 3);
    expect(latest3.map((r) => r.runId)).toEqual(['r-10', 'r-9', 'r-8']);

    // Verify the v2 compound index actually exists on the runs object store
    const hasCompoundIndex = await new Promise<boolean>((resolve, reject) => {
      const req = indexedDB.open(dbName);
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction('runs', 'readonly');
        const exists = tx.objectStore('runs').indexNames.contains('byJobStartedAt');
        db.close();
        resolve(exists);
      };
      req.onerror = () => reject(req.error);
    });
    expect(hasCompoundIndex).toBe(true);
  });
});
