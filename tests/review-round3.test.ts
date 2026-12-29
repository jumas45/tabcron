import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { SchedulerEngine, type SchedulerEngineOptions } from '../src/core/scheduler';
import { LeaderElection } from '../src/core/leader-election';
import { TabCronCrypto } from '../src/core/crypto';
import { TabCronStorage } from '../src/storage/db';
import { FakeLockManager } from './helpers/fake-locks';
import type { JobInput, StoredJobRecord } from '../src/types';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const IT = { iterations: 1_000 };

/**
 * Regression tests for the independent review by Gemini. J01 to J16 match its findings F-G01 to
 * F-G16. FakeLockManager always runs the lock callback one microtask after the request, which
 * makes start/stop races repeatable. Real browsers only hit those windows occasionally.
 */
describe('Independent review (v2.0.0)', () => {
  let storage: TabCronStorage;
  let locks: FakeLockManager;
  let t: number;
  let engines: SchedulerEngine[];

  const make = (o: SchedulerEngineOptions = {}) => {
    const e = new SchedulerEngine({
      namespace: 'r3', storage, lockManager: locks, now: () => t, tickIntervalMs: 60_000,
      logger: { warn: () => {}, error: () => {} }, ...o,
    });
    engines.push(e);
    return e;
  };
  const job = (id: string, over: Partial<JobInput> = {}): JobInput => ({
    id, name: id, handler: id, schedule: { type: 'interval', ms: 1_000 }, ...over,
  });
  const tick = async (e: SchedulerEngine) => { await e.tick(); await e.waitForIdle(); };
  const held = async (name: string) => (await locks.query()).held!.some((l) => l.name === name);

  beforeEach(() => {
    storage = new TabCronStorage(`r3_${Math.random().toString(36).slice(2)}`);
    locks = new FakeLockManager();
    t = 1_700_000_000_000;
    engines = [];
  });
  afterEach(async () => {
    for (const e of engines) await e.dispose();
    await sleep(20);
    await storage.close();
  });

  // --- Starting and stopping ---

  it('J01 stop() right after start() does not leak the leader lock', async () => {
    const a = make();
    void a.start();
    await a.stop();
    await sleep(20);
    expect(await held('tabcron:leader:r3')).toBe(false);
    const b = make();
    void b.start();
    await sleep(20);
    expect(b.isLeader).toBe(true);
  });

  it('J02 an engine stopped while being promoted never acts as leader', async () => {
    const e = make();
    const events: string[] = [];
    e.onEvent((ev) => events.push(ev.type));
    let ran = false;
    e.registerHandler('x', () => { ran = true; });
    await e.addJob(job('x'));
    t += 1_000;
    // Stop in the microtask between the lock being granted and onBecomeLeader running.
    const request = locks.request.bind(locks) as (...a: unknown[]) => Promise<unknown>;
    locks.request = ((name: string, options: LockOptions, cb: LockGrantedCallback<unknown>) =>
      request(name, options, (lock: Lock | null) => {
        const result = cb(lock);
        if (name.startsWith('tabcron:leader:')) void e.stop();
        return result;
      })) as typeof locks.request;
    void e.start();
    await sleep(30);
    await tick(e);
    expect({ events: events.filter((n) => n.startsWith('leader:')), ran }).toEqual({ events: [], ran: false });
  });

  it('J03 LeaderElection can be restarted in the same turn it is stopped', async () => {
    let promotions = 0;
    const election = new LeaderElection({ namespace: 'j3', lockManager: locks, onBecomeLeader: () => { promotions += 1; } });
    void election.start();
    await sleep(10);
    election.stop();
    void election.start();
    await sleep(20);
    expect({ promotions, isLeader: election.isLeader }).toEqual({ promotions: 2, isLeader: true });
    election.stop();
    await sleep(10);
    expect(await held('tabcron:leader:j3')).toBe(false);
  });

  it('J04 a stopped engine does not time out, fail or dead-letter a run', async () => {
    const dead: string[] = [];
    const e = make({ onDeadLetter: (d) => { dead.push(d.jobId); } });
    e.registerHandler('x', () => sleep(120)); // ignores the abort signal
    await e.addJob(job('x', { maxRetries: 0, timeoutMs: 40 }));
    t += 1_000;
    void e.start();
    await sleep(20);
    await e.stop();
    await sleep(60);
    const after = (await e.getJob('x'))!;
    expect({ dead, status: after.status, runs: (await e.getRuns('x')).length }).toEqual({ dead: [], status: 'active', runs: 0 });
  });

  it('J05 a handler that returns early because of stop() runs again', async () => {
    const a = make();
    let finished = 0;
    const handler = async (ctx: { signal: AbortSignal }) => {
      await sleep(30);
      if (ctx.signal.aborted) return;
      finished += 1;
    };
    a.registerHandler('x', handler);
    await a.addJob(job('x', { schedule: { type: 'interval', ms: 3_600_000 } }));
    t += 3_600_000;
    void a.start();
    await sleep(15);
    await a.stop();
    await sleep(40);
    expect(await a.getRuns('x')).toEqual([]);
    const b = make();
    b.registerHandler('x', handler);
    await tick(b);
    expect(finished).toBe(1);
  });

  it('J06 a stopped engine does not move the schedule of a skipped job', async () => {
    const e = make();
    await e.addJob(job('x', { misfirePolicy: 'skip' }));
    const due = (await e.getJob('x'))!.nextRunAt;
    t += 60_000;
    await e.tick(); // queued and dispatched, still reading the job
    await e.stop();
    await e.waitForIdle();
    await sleep(10);
    expect((await e.getJob('x'))!.nextRunAt).toBe(due);
  });

  it('J16 the first scan after stop() and start() is not swallowed by an older one', async () => {
    const e = make();
    let runs = 0;
    e.registerHandler('x', () => { runs += 1; });
    await e.addJob(job('x'));
    t += 1_000;
    const real = storage.getDueJobs.bind(storage);
    let first = true;
    storage.getDueJobs = async (...args) => {
      if (first) { first = false; await sleep(60); }
      return real(...args);
    };
    void e.start();
    await sleep(15);
    await e.stop();
    void e.start();
    await sleep(100);
    expect(runs).toBe(1);
  });

  // --- Keys ---

  it('J07 a tab adding an encrypted job cannot undo another tab switching to a passphrase', async () => {
    const a = make();
    const b = make();
    // Tab B has decided to generate a device key and is slow to store it.
    const real = storage.getKey.bind(storage);
    let slow = true;
    storage.getKey = async (id) => {
      const key = await real(id);
      if (slow) { slow = false; await sleep(60); }
      return key;
    };
    const adding = b.addJob(job('x', { encryptPayload: true, payload: 1 })).catch(() => {});
    await sleep(20);
    await a.unlockWithPassphrase('pw', IT);
    await adding;
    expect(await storage.getMeta('tabcron:keymode:r3')).toBe('passphrase');
    expect(await storage.getMeta('tabcron:active-key:r3')).toBe('passphrase');
  });

  it('J08 two tabs rotating to the same key id cannot both succeed with different keys', async () => {
    const results = await Promise.allSettled([
      make().rotateKey({ newKeyId: 'k', passphrase: 'pw', ...IT }),
      make().rotateKey({ newKeyId: 'k', allowDeviceKey: true }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled').length).toBe(1);
    const onDisk = Boolean(await storage.getKey('tabcron:key:r3:k'));
    const inVault = Boolean(await storage.getMeta('tabcron:passphrase-meta:r3:k'));
    expect(onDisk && inVault).toBe(false);
  });

  it.each([1, 2, 3])('J09 a storage failure at write %i of a rotation leaves the old key in use', async (failAt) => {
    const a = make();
    await a.unlockWithPassphrase('pw', IT);
    await a.addJob(job('x', { encryptPayload: true, payload: { v: 1 } }));
    let writes = 0;
    const patched = storage as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    for (const name of ['putKey', 'putMeta', 'putKeyState']) {
      const real = patched[name]?.bind(storage);
      if (real) patched[name] = async (...args) => {
        writes += 1;
        if (writes === failAt) throw new Error('tab died');
        return real(...args);
      };
    }
    await a.rotateKey({ newKeyId: 'k2', allowDeviceKey: true }).catch(() => {});
    for (const name of ['putKey', 'putMeta', 'putKeyState']) delete patched[name];

    const b = make(); // reload
    await b.addJob(job('y', { encryptPayload: true, payload: 2 })).catch(() => {});
    expect(await storage.getKey('tabcron:key:r3:passphrase')).toBeUndefined();
    await b.unlockWithPassphrase('pw', { makeActive: false, ...IT });
    let got: unknown;
    b.registerHandler('x', (ctx) => { got = ctx.payload; });
    await b.triggerJob('x');
    expect(got).toEqual({ v: 1 });
  });

  it('J12 a locked checkpoint defers the job even after encryptCheckpoints is turned off', async () => {
    const a = make();
    await a.unlockWithPassphrase('pw', IT);
    a.registerHandler('x', (ctx) => ctx.saveCheckpoint({ step: 1 }));
    await a.addJob(job('x', { encryptCheckpoints: true, maxRetries: 0 }));
    await a.triggerJob('x');
    const b = make(); // reload, not unlocked yet
    let step: unknown;
    b.registerHandler('x', async (ctx) => { step = await ctx.getCheckpoint(); });
    await b.addJob(job('x', { maxRetries: 0 }));
    t += 5_000;
    await tick(b);
    expect((await b.getJob('x'))!.status).toBe('active');
    await b.unlockWithPassphrase('pw', IT);
    await tick(b);
    expect(step).toEqual({ step: 1 });
  });

  it('J15 a passphrase rotation refuses the id of a key the app supplied', async () => {
    const e = make();
    e.setEncryptionKey(await TabCronCrypto.generateKey(), 'mine');
    await e.addJob(job('x', { encryptPayload: true, payload: { v: 1 } }));
    await expect(e.rotateKey({ newKeyId: 'mine', passphrase: 'pw', ...IT })).rejects.toThrow(/already/i);
    let got: unknown;
    e.registerHandler('x', (ctx) => { got = ctx.payload; });
    await e.triggerJob('x');
    expect(got).toEqual({ v: 1 });
  });

  // --- Storage and manual runs ---

  it('J10 running out of space in one namespace keeps the history of others', async () => {
    const a = make({ namespace: 'app-a' });
    const b = make({ namespace: 'app-b' });
    for (const e of [a, b]) {
      e.registerHandler('x', () => {});
      await e.addJob(job('x'));
      await e.triggerJob('x');
      t += 1_000;
    }
    const real = storage.putRun.bind(storage);
    let full = true;
    storage.putRun = async (run) => {
      if (full) { full = false; throw new DOMException('full', 'QuotaExceededError'); }
      return real(run);
    };
    await b.triggerJob('x');
    expect({ a: (await a.getRuns('x')).length, b: (await b.getRuns('x')).length }).toEqual({ a: 1, b: 1 });
  });

  it('J11 a failed job that crashes during a manual run stays failed', async () => {
    const e = make();
    await e.addJob(job('x'));
    const rec = (await storage.getJob('x'))!;
    await storage.putJob({ ...rec, status: 'running', previousStatus: 'failed' });
    t += 5_000;
    await e.recoverOrphanedJobs();
    expect(await e.getJob('x')).toMatchObject({ status: 'failed', crashCount: 0 });
  });

  it('J13 records without a namespace belong to "default" in every query', async () => {
    const rec: StoredJobRecord = {
      id: 'x', name: 'x', handler: 'x', schedule: { type: 'interval', ms: 1_000 }, misfirePolicy: 'run_once',
      maxRetries: 0, timeoutMs: 1_000, nextRunAt: t, status: 'active', createdAt: t, updatedAt: t,
    };
    await storage.putJob(rec);
    expect((await storage.getDueJobs(t, 'default')).map((j) => j.id)).toEqual(['x']);
    expect((await storage.getJobsByStatus('active', 'default')).map((j) => j.id)).toEqual(['x']);
  });

  it.each([0, 3])('J14 a manual run that fails keeps a paused job paused (maxRetries %i)', async (maxRetries) => {
    const e = make();
    e.registerHandler('x', () => { throw new Error('nope'); });
    await e.addJob(job('x', { status: 'paused', maxRetries }));
    const willRetry: boolean[] = [];
    e.onEvent((ev) => { if (ev.type === 'job:failed') willRetry.push(ev.willRetry); });
    await e.triggerJob('x');
    expect({ status: (await e.getJob('x'))!.status, willRetry }).toEqual({ status: 'paused', willRetry: [false] });
  });

  // --- Same kinds of bug, found while fixing the ones above ---

  it('J17 a failed manual run does not put a crash-dead-lettered job back on schedule', async () => {
    const e = make();
    e.registerHandler('x', () => { throw new Error('still broken'); });
    await e.addJob(job('x'));
    const rec = (await storage.getJob('x'))!;
    await storage.putJob({ ...rec, status: 'failed', consecutiveFailures: 0 }); // failed by crashes, not errors
    await e.triggerJob('x');
    expect((await e.getJob('x'))!.status).toBe('failed');
  });

  it('J18 a skip job interrupted by stop() still finishes that occurrence later', async () => {
    const a = make();
    a.registerHandler('x', (ctx) => new Promise<void>((_, reject) => {
      ctx.signal.addEventListener('abort', () => reject(new Error('aborted')));
    }));
    await a.addJob(job('x', { misfirePolicy: 'skip', schedule: { type: 'interval', ms: 3_600_000 } }));
    t += 3_600_000;
    void a.start();
    await sleep(20);
    await a.stop();
    await sleep(10);
    t += 60_000;
    const b = make();
    let ran = false;
    b.registerHandler('x', () => { ran = true; });
    await tick(b);
    expect(ran).toBe(true);
  });

  it('J19 disposing an engine does not let another tab overlap a handler that is still running', async () => {
    const a = make();
    let live = 0;
    let peak = 0;
    const handler = async () => { live += 1; peak = Math.max(peak, live); await sleep(80); live -= 1; };
    a.registerHandler('x', handler);
    await a.addJob(job('x', { timeoutMs: 10, retryDelayMs: 1 }));
    t += 1_000;
    await tick(a); // timed out, handler still running
    await a.dispose();
    const b = make();
    b.registerHandler('x', handler);
    t += 10;
    await b.tick();
    await sleep(30);
    expect(peak).toBe(1);
    await sleep(80);
  });

  it('J20 a run that finished just before stop() still counts as done', async () => {
    const e = make();
    e.registerHandler('x', () => {});
    await e.addJob(job('x', { schedule: { type: 'interval', ms: 3_600_000 } }));
    t += 3_600_000;
    const real = storage.putJob.bind(storage);
    storage.putJob = async (rec) => {
      // The completion write is the first one back to 'active' with a lastRunAt.
      if (rec.status === 'active' && rec.lastRunAt) { storage.putJob = real; void e.stop(); }
      return real(rec);
    };
    await tick(e);
    expect((await e.getRuns('x')).map((r) => r.status)).toEqual(['success']);
  });

  it('J21 dispose() waits until an interrupted run has saved its state', async () => {
    const e = make();
    e.registerHandler('x', () => new Promise(() => {})); // never settles
    await e.addJob(job('x'));
    const run = e.triggerJob('x');
    await sleep(20);
    let pending = 0;
    const real = storage.putJob.bind(storage);
    storage.putJob = async (rec) => { pending += 1; await sleep(20); await real(rec); pending -= 1; };
    await e.dispose();
    expect(pending).toBe(0);
    const rec = await storage.getJob('x');
    expect({ status: rec!.status, activeRunId: rec!.activeRunId }).toEqual({ status: 'active', activeRunId: undefined });
    await run;
  });

  it('J22 calling dispose() from onDeadLetter does not deadlock', async () => {
    let disposed = false;
    const e: SchedulerEngine = make({ onDeadLetter: async () => { await e.dispose(); disposed = true; } });
    e.registerHandler('x', () => { throw new Error('nope'); });
    await e.addJob(job('x', { maxRetries: 0 }));
    await e.triggerJob('x');
    await sleep(20);
    expect(disposed).toBe(true);
  });

  it('J23 a key change that fails on a later write saves nothing', async () => {
    const value = await TabCronCrypto.generateKey();
    await expect(
      storage.putKeyState({ key: { id: 'k', value }, meta: { ok: 1, broken: () => {} } }) // functions cannot be stored
    ).rejects.toThrow();
    await sleep(20);
    expect(await storage.getKey('k')).toBeUndefined();
    expect(await storage.getMeta('ok')).toBeUndefined();
  });

  // --- Same kinds of bug as the second Gemini review (tests/review-gemini-2.test.ts) ---

  it('J24 dispose() waits for a scan that is still running', async () => {
    const e = make();
    await e.addJob(job('x'));
    t += 1_000;
    let scanning = false;
    const real = storage.getDueJobs.bind(storage);
    storage.getDueJobs = async (...args) => {
      scanning = true;
      await sleep(40);
      try { return await real(...args); } finally { scanning = false; }
    };
    void e.tick();
    await sleep(5);
    expect(scanning).toBe(true);
    await e.dispose();
    expect(scanning).toBe(false);
  });

  it('J25 a disposed engine refuses manual runs', async () => {
    const e = make();
    e.registerHandler('x', () => {});
    await e.addJob(job('x'));
    await e.dispose();
    await expect(e.triggerJob('x')).rejects.toThrow(/disposed/i);
  });

  it('J26 a supplied key that shares an id with the device key is not used in its place', async () => {
    const a = make();
    await a.addJob(job('a', { encryptPayload: true, payload: 1 })); // stores the device key as "default"
    const b = make();
    b.setEncryptionKey(await TabCronCrypto.generateKey(), 'default', false);
    await b.addJob(job('b', { encryptPayload: true, payload: { v: 2 } }));
    const c = make(); // holds only what is on disk
    let got: unknown;
    c.registerHandler('b', (ctx) => { got = ctx.payload; });
    await c.triggerJob('b');
    expect(got).toEqual({ v: 2 });
  });

  it('J27 reading several meta values never mixes two versions', async () => {
    await storage.putKeyState({ meta: { mode: 0, active: 0 } });
    let writing = true;
    const writer = (async () => { for (let i = 1; i <= 60; i++) await storage.putKeyState({ meta: { mode: i, active: i } }); writing = false; })();
    while (writing) {
      const [mode, active] = await storage.getMetas(['mode', 'active']);
      expect(mode).toBe(active);
    }
    await writer;
  });

  it('J28 another tab never sees a clean stop as a crash', async () => {
    const other = new TabCronStorage(storage.name); // the other tab has its own connection
    const a = make();
    const b = make({ storage: other });
    a.registerHandler('x', (ctx) => new Promise<void>((resolve) => {
      ctx.signal.addEventListener('abort', () => resolve());
    }));
    await a.addJob(job('x', { schedule: { type: 'interval', ms: 3_600_000 } }));
    t += 3_600_000;
    void a.tick();
    await sleep(15);
    const real = storage.getJob.bind(storage);
    storage.getJob = async (...args) => { await sleep(30); return real(...args); }; // slow disk in the stopping tab
    void a.stop();
    for (let n = 0; n < 10; n++) { await b.recoverOrphanedJobs(); await sleep(5); }
    await a.waitForIdle();
    expect(await b.getJob('x')).toMatchObject({ status: 'active', crashCount: 0 });
    await other.close();
  });
});
