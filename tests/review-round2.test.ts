import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { SchedulerEngine, type SchedulerEngineOptions } from '../src/core/scheduler';
import { openDB } from 'idb';
import { TabCronCrypto } from '../src/core/crypto';
import { DEFAULT_DB_NAME, TabCronStorage, defaultDbNameForNamespace } from '../src/storage/db';
import { FakeLockManager } from './helpers/fake-locks';
import type { JobInput } from '../src/types';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const IT = { iterations: 1_000 };

/** Regression tests for the second review. Every G-numbered test failed against v2.0.0. */
describe('Code review round 2 (v2.0.0)', () => {
  let storage: TabCronStorage;
  let locks: FakeLockManager;
  let t: number;
  let engines: SchedulerEngine[];

  const make = (o: SchedulerEngineOptions = {}) => {
    const e = new SchedulerEngine({
      namespace: 'r2', storage, lockManager: locks, now: () => t,
      logger: { warn: () => {}, error: () => {} }, ...o,
    });
    engines.push(e);
    return e;
  };
  const job = (id: string, over: Partial<JobInput> = {}): JobInput => ({
    id, name: id, handler: id, schedule: { type: 'interval', ms: 1_000 }, ...over,
  });
  const tick = async (e: SchedulerEngine) => { await e.tick(); await e.waitForIdle(); };

  beforeEach(() => {
    storage = new TabCronStorage(`r2_${Math.random().toString(36).slice(2)}`);
    locks = new FakeLockManager();
    t = 1_700_000_000_000;
    engines = [];
  });
  afterEach(async () => {
    for (const e of engines) await e.dispose();
    await sleep(20);
    await storage.close();
  });

  it('G01 a locked key does not re-run the handler side effects on every tick', async () => {
    const a = make();
    await a.unlockWithPassphrase('pw', IT);
    await a.addJob(job('x', { encryptCheckpoints: true, maxRetries: 0 }));
    const b = make(); // page reloaded, passphrase not entered yet
    let sideEffects = 0;
    b.registerHandler('x', async (ctx) => {
      sideEffects += 1; // e.g. a paid LLM call
      await ctx.saveCheckpoint({ step: 1 });
    });
    for (let i = 0; i < 10; i++) { t += 1_000; await tick(b); }
    expect(sideEffects).toBeLessThanOrEqual(1);
  });

  it('G02 passphrase rotation in one tab does not put the leader into a re-run loop', async () => {
    const leader = make();
    const standby = make();
    await leader.unlockWithPassphrase('pw', IT);
    await standby.unlockWithPassphrase('pw', IT);
    let sideEffects = 0;
    leader.registerHandler('x', async (ctx) => {
      sideEffects += 1;
      await ctx.saveCheckpoint({ step: sideEffects });
    });
    await leader.addJob(job('x', { encryptCheckpoints: true, schedule: { type: 'interval', ms: 3_600_000 } }));
    await standby.rotateKey({ newKeyId: 'q1', passphrase: 'next', ...IT });
    await sleep(40);
    t += 3_600_000;
    for (let i = 0; i < 5; i++) { await tick(leader); t += 1_000; }
    expect(sideEffects).toBe(1);
  });

  it('G03 locked jobs do not starve healthy jobs', async () => {
    const a = make();
    await a.unlockWithPassphrase('pw', IT);
    for (let i = 0; i < 4; i++) {
      await a.addJob(job(`locked${i}`, { encryptPayload: true, payload: { i }, schedule: { type: 'interval', ms: 500 } }));
    }
    const b = make(); // default maxConcurrentJobs: 4
    let healthy = 0;
    for (let i = 0; i < 4; i++) b.registerHandler(`locked${i}`, () => {});
    b.registerHandler('healthy', () => { healthy += 1; });
    await b.addJob(job('healthy'));
    for (let i = 0; i < 20; i++) { t += 1_000; await tick(b); }
    expect(healthy).toBeGreaterThan(0);
  });

  it('G04 timed-out handlers that never settle do not starve healthy jobs', async () => {
    const e = make();
    let healthy = 0;
    for (let i = 0; i < 4; i++) {
      e.registerHandler(`hung${i}`, () => new Promise(() => {}));
      await e.addJob(job(`hung${i}`, { timeoutMs: 10, retryDelayMs: 1, schedule: { type: 'interval', ms: 500 } }));
    }
    e.registerHandler('healthy', () => { healthy += 1; });
    await e.addJob(job('healthy', { schedule: { type: 'interval', ms: 5_000 } }));
    for (let i = 0; i < 20; i++) { t += 1_000; await tick(e); }
    expect(healthy).toBeGreaterThan(0);
  });

  it('G05 skip-policy jobs due together all run even when there are more than maxConcurrentJobs', async () => {
    const e = make();
    const ran = new Set<string>();
    for (let i = 0; i < 12; i++) {
      e.registerHandler(`s${i}`, () => { ran.add(`s${i}`); });
      await e.addJob(job(`s${i}`, { misfirePolicy: 'skip', schedule: { type: 'interval', ms: 3_600_000 } }));
    }
    t += 3_600_000;
    for (let i = 0; i < 10; i++) { await tick(e); t += 1_000; }
    expect(ran.size).toBe(12);
  });

  it('G06 stopping during catch_up does not repeat occurrences that already ran', async () => {
    const a = make();
    let runs = 0;
    a.registerHandler('x', async () => {
      runs += 1;
      if (runs === 3) await a.stop();
    });
    await a.addJob(job('x', { misfirePolicy: 'catch_up' }));
    t += 5_000; // 5 occurrences due
    await tick(a);
    expect(runs).toBe(3);
    const b = make();
    b.registerHandler('x', () => { runs += 1; });
    await tick(b);
    expect(runs).toBe(5);
  });

  it('G17 closing the tab once mid-run does not dead-letter a maxRetries:0 job', async () => {
    const e = make();
    await e.addJob(job('x', { maxRetries: 0 }));
    const rec = (await storage.getJob('x'))!;
    rec.status = 'running'; // what a closed tab leaves behind
    await storage.putJob(rec);
    t += 1_000;
    await e.recoverOrphanedJobs();
    expect((await storage.getJob('x'))!.status).toBe('active');
  });

  it('G18 a job orphaned while a leader is already running is recovered', async () => {
    const e = make({ tickIntervalMs: 10 });
    e.registerHandler('x', () => {});
    await e.addJob(job('x'));
    void e.start();
    await sleep(30);
    const rec = (await storage.getJob('x'))!;
    rec.status = 'running'; // a standby tab ran triggerJob() and was closed
    await storage.putJob(rec);
    for (let i = 0; i < 10; i++) { t += 60_000; await sleep(15); }
    expect((await storage.getJob('x'))!.status).toBe('active');
  });

  it('G19 stop() right after a dispatch does not leave an un-aborted handler running', async () => {
    const e = make();
    let startedLive = false;
    e.registerHandler('x', (ctx) => { startedLive = !ctx.signal.aborted; });
    await e.addJob(job('x'));
    t += 1_000;
    await e.tick();
    await e.stop();
    await e.waitForIdle();
    expect(startedLive).toBe(false);
  });

  it('G21 a schedule changed during a run is kept when the run finishes', async () => {
    const e = make();
    e.registerHandler('x', async () => {
      await e.addJob(job('x', { schedule: { type: 'interval', ms: 60_000 } }));
    });
    await e.addJob(job('x', { schedule: { type: 'interval', ms: 3_600_000 } }));
    t += 3_600_000;
    await tick(e);
    expect((await storage.getJob('x'))!.nextRunAt).toBe(t + 60_000);
  });

  // --- Edge cases of the fixes themselves ---

  it('retries with backoff, and gives up, when a key goes missing after the handler started', async () => {
    const e = make();
    await e.unlockWithPassphrase('pw', IT);
    let calls = 0;
    e.registerHandler('x', async (ctx) => {
      calls += 1;
      // The handler overwrites its own checkpoint with one sealed by a key nobody holds.
      await storage.putCheckpoint({
        namespace: 'r2', jobId: 'x', updatedAt: t, encrypted: true,
        state: { alg: 'AES-GCM', keyId: 'lost', iv: new Uint8Array(12), ciphertext: new ArrayBuffer(16) },
      });
      await ctx.getCheckpoint();
    });
    await e.addJob(job('x', { maxRetries: 1, retryDelayMs: 5_000 }));
    for (let i = 0; i < 20; i++) { t += 1_000; await tick(e); }
    expect(calls).toBe(2);
    expect((await e.getJob('x'))!.status).toBe('failed');
  });

  it('rejects a manual trigger while the key is locked instead of resolving silently', async () => {
    const a = make();
    await a.unlockWithPassphrase('pw', IT);
    await a.addJob(job('x', { encryptPayload: true, payload: 1 }));
    const b = make();
    b.registerHandler('x', () => {});
    await expect(b.triggerJob('x')).rejects.toThrow(/locked/i);
    expect((await b.getJob('x'))!.status).toBe('active');
  });

  it('never falls back to a key stored on disk when another tab moves to a passphrase', async () => {
    const leader = make();
    await leader.addJob(job('a', { encryptPayload: true, payload: 1 })); // device key cached
    await make().unlockWithPassphrase('pw', IT); // another tab switches to a passphrase
    await sleep(20);
    await expect(leader.addJob(job('b', { encryptPayload: true, payload: 2 }))).rejects.toThrow(/locked/i);
  });

  it('never exceeds maxConcurrentJobs while draining the queue', async () => {
    const e = make({ maxConcurrentJobs: 3 });
    let live = 0;
    let peak = 0;
    let done = 0;
    for (let i = 0; i < 10; i++) {
      e.registerHandler(`c${i}`, async () => {
        live += 1; peak = Math.max(peak, live);
        await sleep(5);
        live -= 1; done += 1;
      });
      await e.addJob(job(`c${i}`));
    }
    t += 1_000;
    await tick(e);
    expect({ peak, done }).toEqual({ peak: 3, done: 10 });
  });

  it('runs each cron occurrence once when catch_up is interrupted', async () => {
    t = Date.UTC(2026, 0, 1, 0, 0, 30);
    const e = make();
    let runs = 0;
    e.registerHandler('x', async () => { runs += 1; if (runs === 2) await e.stop(); });
    await e.addJob(job('x', { misfirePolicy: 'catch_up', schedule: { type: 'cron', expr: '* * * * *' } }));
    t += 4 * 60_000; // 00:01, 00:02, 00:03, 00:04 are due
    await tick(e);
    const b = make();
    b.registerHandler('x', () => { runs += 1; });
    await tick(b);
    expect(runs).toBe(4);
    expect((await b.getJob('x'))!.nextRunAt).toBe(Date.UTC(2026, 0, 1, 0, 5, 0));
  });

  it('counts crashes separately from handler failures and clears the count on success', async () => {
    const e = make({ maxCrashRecoveries: 2 });
    e.registerHandler('x', () => {});
    await e.addJob(job('x'));
    const crash = async () => {
      const rec = (await storage.getJob('x'))!;
      rec.status = 'running';
      await storage.putJob(rec);
      t += 1_000;
      await e.recoverOrphanedJobs();
    };
    await crash(); await crash();
    expect(await e.getJob('x')).toMatchObject({ status: 'active', consecutiveFailures: 0, crashCount: 2 });
    await tick(e);
    expect((await e.getJob('x'))!.crashCount).toBe(0);
    await crash(); await crash(); await crash();
    expect((await e.getJob('x'))!.status).toBe('failed');
  });

  it('leaves a live run alone during the periodic orphan sweep', async () => {
    const e = make({ tickIntervalMs: 10 });
    let release!: () => void;
    let runs = 0;
    e.registerHandler('x', () => { runs += 1; return new Promise<void>((r) => { release = r; }); });
    await e.addJob(job('x', { schedule: { type: 'interval', ms: 3_600_000 } }));
    t += 3_600_000;
    void e.start();
    await sleep(30);
    for (let i = 0; i < 5; i++) { t += 60_000; await sleep(15); }
    expect((await e.getJob('x'))!.status).toBe('running');
    release();
    await e.waitForIdle();
    expect(runs).toBe(1);
    expect((await e.getJob('x'))!.status).toBe('active');
  });

  it('keeps the new timing when a job is resumed during a run', async () => {
    const e = make();
    e.registerHandler('x', async () => { t += 10_000; await e.pauseJob('x'); await e.resumeJob('x'); });
    await e.addJob(job('x', { schedule: { type: 'interval', ms: 60_000 } }));
    t += 60_000;
    await tick(e);
    expect((await e.getJob('x'))!.nextRunAt).toBe(t + 60_000);
  });

  it('G07 the same job id in two namespaces sharing one storage does not overwrite', async () => {
    const a = make({ namespace: 'app-a' });
    const b = make({ namespace: 'app-b' });
    await a.addJob(job('sync', { payload: 'A' }));
    await b.addJob(job('sync', { payload: 'B' })).catch(() => {});
    expect((await a.getJob('sync'))?.payload).toBe('A');
  });

  it('G08 checkpoints and run history do not leak across namespaces', async () => {
    const a = make({ namespace: 'app-a' });
    const b = make({ namespace: 'app-b' });
    a.registerHandler('sync', (ctx) => ctx.saveCheckpoint({ secret: 'A' }));
    let seen: unknown = null;
    b.registerHandler('sync', async (ctx) => { seen = await ctx.getCheckpoint(); });
    await a.addJob(job('sync'));
    await a.triggerJob('sync');
    const runsVisibleToB = (await b.getRuns('sync')).length;
    await b.addJob(job('sync')).catch(() => {});
    await b.triggerJob('sync').catch(() => {});
    expect({ seen, runsVisibleToB }).toEqual({ seen: null, runsVisibleToB: 0 });
  });

  it('G09 different namespaces never map to the same default database', () => {
    expect(defaultDbNameForNamespace('team/a')).not.toBe(defaultDbNameForNamespace('team_a'));
  });

  it('G10 jobs stored by v1 under a custom namespace are still visible after upgrade', async () => {
    const e = make({ namespace: 'enterprise-home' });
    await storage.putJob({ // record shape written by v1.0.1: no namespace field
      id: 'old', name: 'old', handler: 'old', schedule: { type: 'interval', ms: 1_000 },
      misfirePolicy: 'run_once', maxRetries: 3, timeoutMs: 1_000, nextRunAt: t,
      status: 'active', createdAt: t, updatedAt: t,
    });
    expect((await e.listJobs()).map((j) => j.id)).toEqual(['old']);
  });

  it('G11 data encrypted with a v1 passphrase key still decrypts after upgrade', async () => {
    const salt = TabCronCrypto.generateSalt();
    const v1Key = await TabCronCrypto.deriveKeyFromPassphrase('pw', salt, 310_000); // v1 default
    await storage.putMeta('tabcron:salt:r2:passphrase', salt);
    const e = make();
    let got: unknown;
    e.registerHandler('x', (ctx) => { got = ctx.payload; });
    await e.addJob(job('x'));
    const rec = (await storage.getJob('x'))!;
    rec.payload = await new TabCronCrypto().encryptJSON(v1Key, { ok: 1 }, 'passphrase');
    await storage.putJob(rec);
    await e.unlockWithPassphrase('pw');
    await e.triggerJob('x');
    expect(got).toEqual({ ok: 1 });
  });

  it('G12 a wrong passphrase on the first unlock after upgrade does not lock out the right one', async () => {
    await storage.putMeta('tabcron:salt:r2:passphrase', TabCronCrypto.generateSalt());
    await make().unlockWithPassphrase('typo', IT).catch(() => {});
    await expect(make().unlockWithPassphrase('correct', IT)).resolves.toBeDefined();
  });

  // --- Upgrade paths ---

  const v1Job = (id: string, over: object = {}) => ({
    id, name: id, handler: id, schedule: { type: 'interval', ms: 60_000 }, misfirePolicy: 'run_once',
    maxRetries: 3, timeoutMs: 1_000, nextRunAt: t + 5_000, status: 'paused', createdAt: t, updatedAt: t,
    ...over,
  });
  /** Builds a database exactly as v1 (3) or v2.0.0 (4) laid it out. */
  const legacyDb = async (name: string, version: 3 | 4) =>
    openDB(name, version, {
      upgrade(db) {
        const jobs = db.createObjectStore('jobs', { keyPath: 'id' });
        jobs.createIndex('nextRunAt', 'nextRunAt');
        jobs.createIndex('status', 'status');
        if (version === 4) jobs.createIndex('namespace', 'namespace');
        const runs = db.createObjectStore('runs', { keyPath: 'runId' });
        runs.createIndex('jobId', 'jobId');
        runs.createIndex('startedAt', 'startedAt');
        runs.createIndex('byJobStartedAt', ['jobId', 'startedAt']);
        db.createObjectStore('checkpoints', { keyPath: 'jobId' }).createIndex('updatedAt', 'updatedAt');
        db.createObjectStore('keys');
        db.createObjectStore('meta');
      },
    });
  const fill = async (db: Awaited<ReturnType<typeof legacyDb>>, rec: { id: string }) => {
    await db.put('jobs', rec);
    await db.put('checkpoints', { jobId: rec.id, updatedAt: t, encrypted: false, state: { step: 7 } });
    await db.put('runs', { runId: `run-${rec.id}`, jobId: rec.id, startedAt: t, status: 'success', attempt: 1 });
  };

  it.each([3, 4] as const)('upgrades a version %i database without losing jobs, checkpoints or runs', async (version) => {
    const name = `up_${Math.random().toString(36).slice(2)}`;
    const old = await legacyDb(name, version);
    await fill(old, v1Job('x', version === 4 ? { namespace: 'r2' } : {}));
    old.close();
    const upgraded = new TabCronStorage(name);
    const e = make({ storage: upgraded });
    expect(await e.getJob('x')).toMatchObject({ status: 'paused', nextRunAt: t + 5_000 });
    expect((await upgraded.getCheckpoint('x', 'r2'))?.state).toEqual({ step: 7 });
    expect((await e.getRuns('x')).map((r) => r.runId)).toEqual(['run-x']);
    await upgraded.close();
  });

  it('adopts a v1 job from the old shared database when its owner registers it again', async () => {
    const ns = `adopt_${Math.random().toString(36).slice(2)}`;
    const old = await legacyDb(DEFAULT_DB_NAME, 3);
    await fill(old, v1Job('mine'));
    await fill(old, v1Job('theirs'));
    old.close();
    const e = new SchedulerEngine({ namespace: ns, lockManager: locks, now: () => t });
    engines.push(e);
    await e.addJob(job('mine', { schedule: { type: 'interval', ms: 60_000 } }));
    expect(await e.getJob('mine')).toMatchObject({ status: 'paused', nextRunAt: t + 5_000 });
    expect((await e.getRuns('mine')).length).toBe(1);
    // Jobs this app never registers may belong to another app, so they stay where they were.
    expect((await e.listJobs()).map((j) => j.id)).toEqual(['mine']);
    const raw = await openDB(DEFAULT_DB_NAME);
    expect(raw.version).toBe(3); // an app still running the old library can open it
    expect(await raw.getAllKeys('jobs')).toEqual(['theirs']);
    raw.close();
    await new Promise((r) => { indexedDB.deleteDatabase(DEFAULT_DB_NAME).onsuccess = r; });
  });

  it('moves jobs and keys out of the ambiguous v2.0.0 database name', async () => {
    const id = Math.random().toString(36).slice(2);
    const old = await legacyDb(`tabcron_db_team_${id}_v4`, 4);
    await fill(old, v1Job('x', { namespace: `team/${id}` }));
    await fill(old, v1Job('y', { namespace: `team_${id}` }));
    const key = await TabCronCrypto.generateKey();
    await old.put('keys', key, `tabcron:key:team/${id}`);
    await old.put('meta', 'default', `tabcron:active-key:team/${id}`);
    await old.put('meta', 'idb', `tabcron:keymode:team/${id}`);
    old.close();
    const slash = new SchedulerEngine({ namespace: `team/${id}`, lockManager: locks, now: () => t });
    const under = new SchedulerEngine({ namespace: `team_${id}`, lockManager: locks, now: () => t });
    engines.push(slash, under);
    expect((await slash.listJobs()).map((j) => j.id)).toEqual(['x']);
    expect((await under.listJobs()).map((j) => j.id)).toEqual(['y']);
    await slash.addJob(job('z', { encryptPayload: true, payload: 1 }));
    const blob = (await slash.getJob('z'))!.payload as Parameters<TabCronCrypto['decryptJSON']>[1];
    expect(await new TabCronCrypto().decryptJSON(key, blob)).toBe(1);
  });

  it('does not leave an empty legacy database behind', async () => {
    const e = new SchedulerEngine({ namespace: `clean_${Math.random()}`, lockManager: locks, now: () => t });
    engines.push(e);
    await e.addJob(job('x'));
    expect((await indexedDB.databases()).map((d) => d.name)).not.toContain(DEFAULT_DB_NAME);
  });

  it('removing a job in one namespace leaves the same id in another alone', async () => {
    const a = make({ namespace: 'app-a' });
    const b = make({ namespace: 'app-b' });
    a.registerHandler('sync', (ctx) => ctx.saveCheckpoint({ from: 'A' }));
    await a.addJob(job('sync'));
    await b.addJob(job('sync'));
    await a.triggerJob('sync');
    await b.removeJob('sync');
    expect(await b.getJob('sync')).toBeUndefined();
    expect(await a.getJob('sync')).toBeDefined();
    expect((await storage.getCheckpoint('sync', 'app-a'))?.state).toEqual({ from: 'A' });
    expect((await a.getRuns('sync')).length).toBe(1);
  });

  it('refuses an unscoped storage lookup that matches two namespaces', async () => {
    await make({ namespace: 'app-a' }).addJob(job('sync'));
    await make({ namespace: 'app-b' }).addJob(job('sync'));
    await expect(storage.getJob('sync')).rejects.toThrow(/more than one namespace/i);
    await expect(storage.deleteJob('sync')).rejects.toThrow(/more than one namespace/i);
  });

  it('rejects a wrong passphrase after upgrade when v1 data can prove it wrong', async () => {
    const salt = TabCronCrypto.generateSalt();
    const v1Key = await TabCronCrypto.deriveKeyFromPassphrase('pw', salt, 1_000);
    await storage.putMeta('tabcron:salt:r2:passphrase', salt);
    const e = make();
    await e.addJob(job('x'));
    const rec = (await storage.getJob('x'))!;
    rec.payload = await new TabCronCrypto().encryptJSON(v1Key, { ok: 1 }, 'passphrase');
    await storage.putJob(rec);
    await expect(e.unlockWithPassphrase('typo', IT)).rejects.toThrow(/invalid passphrase/i);
    await expect(e.unlockWithPassphrase('pw', IT)).resolves.toBeDefined();
  });

  it('never creates a key on disk for a v1 passphrase user who has not unlocked yet', async () => {
    await storage.putMeta('tabcron:salt:r2:passphrase', TabCronCrypto.generateSalt());
    const e = make();
    await expect(e.addJob(job('x', { encryptPayload: true, payload: 1 }))).rejects.toThrow(/locked/i);
    expect(await storage.getKey('tabcron:key:r2')).toBeUndefined();
  });
});
