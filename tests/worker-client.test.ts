import 'fake-indexeddb/auto';
import { describe, it, expect, afterEach } from 'vitest';
import { TabCronClient } from '../src/client';
import { createSchedulerWorkerHost } from '../src/worker/scheduler-worker';
import { TabCronStorage } from '../src/storage/db';
import { FakeLockManager } from './helpers/fake-locks';
import type { TabCronEvent } from '../src/types';

describe('Worker RPC & TabCronClient', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  function createWorkerPair(opts: {
    namespace: string;
    dbName: string;
    locks: FakeLockManager;
  }) {
    const channel = new MessageChannel();
    channel.port1.start();
    channel.port2.start();

    const storage = new TabCronStorage(opts.dbName);
    const host = createSchedulerWorkerHost(channel.port2, {
      namespace: opts.namespace,
      storage,
      lockManager: opts.locks,
      tickIntervalMs: 50,
    });

    const client = new TabCronClient({
      namespace: opts.namespace,
      worker: channel.port1,
    });

    cleanups.push(async () => {
      await client.stop();
      await host.dispose();
      await storage.close();
      channel.port1.close();
      channel.port2.close();
    });

    return { host, client, storage };
  }

  it('executes job lifecycle RPC commands across a Worker MessageChannel', async () => {
    const locks = new FakeLockManager();
    const ns = `rpc-${Math.random().toString(36).slice(2)}`;
    const dbName = `tabcron_rpc_${Math.random().toString(36).slice(2)}`;
    const { host, client } = createWorkerPair({ namespace: ns, dbName, locks });

    const seen: unknown[] = [];
    host.registerHandler('greet', async (ctx) => {
      seen.push(ctx.payload);
    });

    await client.addJob({
      id: 'greet-1',
      name: 'Greet',
      handler: 'greet',
      schedule: { type: 'interval', ms: 60_000 },
      payload: { hello: 'worker' },
    });

    const jobs = await client.listJobs();
    expect(jobs.map((j) => j.id)).toEqual(['greet-1']);

    await client.triggerJob('greet-1');
    expect(seen).toEqual([{ hello: 'worker' }]);

    const runs = await client.getRuns('greet-1');
    expect(runs).toHaveLength(1);
    expect(runs[0]?.status).toBe('success');
  });

  it('propagates RPC errors from the worker host back to the client', async () => {
    const locks = new FakeLockManager();
    const ns = `rpc-err-${Math.random().toString(36).slice(2)}`;
    const dbName = `tabcron_rpc_err_${Math.random().toString(36).slice(2)}`;
    const { client } = createWorkerPair({ namespace: ns, dbName, locks });

    await expect(client.pauseJob('does-not-exist')).rejects.toThrow(/not found/i);
  });

  it('streams live job and leader events from the worker host to client subscribers', async () => {
    const locks = new FakeLockManager();
    const ns = `rpc-ev-${Math.random().toString(36).slice(2)}`;
    const dbName = `tabcron_rpc_ev_${Math.random().toString(36).slice(2)}`;
    const { host, client } = createWorkerPair({ namespace: ns, dbName, locks });

    const events: TabCronEvent[] = [];
    const unsubscribe = client.subscribe((ev) => events.push(ev));

    host.registerHandler('ping', async () => {});
    await client.addJob({
      id: 'ev-1',
      name: 'Event Job',
      handler: 'ping',
      schedule: { type: 'interval', ms: 60_000 },
    });

    await client.triggerJob('ev-1');
    await new Promise((r) => setTimeout(r, 20));
    unsubscribe();

    expect(events.some((e) => e.type === 'job:started' && e.jobId === 'ev-1')).toBe(true);
    expect(events.some((e) => e.type === 'job:completed' && e.jobId === 'ev-1')).toBe(true);
  });

  it('elects a single leader across two worker-backed tabs and fails over on stop()', async () => {
    const locks = new FakeLockManager();
    const ns = `failover-${Math.random().toString(36).slice(2)}`;
    const dbName = `tabcron_failover_${Math.random().toString(36).slice(2)}`;

    const tab1 = createWorkerPair({ namespace: ns, dbName, locks });
    const tab2 = createWorkerPair({ namespace: ns, dbName, locks });

    await tab1.client.start();
    await new Promise((r) => setTimeout(r, 20));
    await tab2.client.start();
    await new Promise((r) => setTimeout(r, 20));

    expect((await tab1.client.getStatus()).isLeader).toBe(true);
    expect((await tab2.client.getStatus()).isLeader).toBe(false);

    await tab1.client.stop();
    await new Promise((r) => setTimeout(r, 30));

    expect((await tab1.client.getStatus()).isLeader).toBe(false);
    expect((await tab2.client.getStatus()).isLeader).toBe(true);
  });

  it('works in direct mode without a separate worker', async () => {
    const locks = new FakeLockManager();
    const storage = new TabCronStorage(`tabcron_direct_${Math.random().toString(36).slice(2)}`);
    const client = new TabCronClient({
      namespace: `direct-${Math.random().toString(36).slice(2)}`,
      storage,
      lockManager: locks,
    });
    cleanups.push(async () => {
      await client.stop();
      await storage.close();
    });

    let ran = 0;
    client.registerHandler('direct-task', async () => {
      ran += 1;
    });

    await client.addJob({
      id: 'd-1',
      name: 'Direct',
      handler: 'direct-task',
      schedule: { type: 'interval', ms: 60_000 },
    });
    await client.triggerJob('d-1');

    expect(ran).toBe(1);
    expect((await client.getJob('d-1'))?.id).toBe('d-1');
  });

  it('handles requestPersistentStorage cleanly with custom or missing StorageManager', async () => {
    expect(
      await TabCronClient.requestPersistentStorage({ persist: async () => true })
    ).toBe(true);
    expect(
      await TabCronClient.requestPersistentStorage({ persist: async () => false })
    ).toBe(false);
    expect(await TabCronClient.requestPersistentStorage(undefined)).toBe(false);
  });

  it('re-exports TabCronStorage and OWASP 600k PBKDF2 default from the tabcron/worker entry point', async () => {
    const workerEntry = await import('../src/worker/scheduler-worker');
    expect(workerEntry.TabCronStorage).toBe(TabCronStorage);
    expect(workerEntry.DEFAULT_PBKDF2_ITERATIONS).toBe(600_000);
  });
});
