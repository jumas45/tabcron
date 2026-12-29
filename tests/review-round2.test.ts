import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { SchedulerEngine, type SchedulerEngineOptions } from '../src/core/scheduler';
import { openDB } from 'idb';
import { TabCronClient } from '../src/client';
import { TabCronCrypto } from '../src/core/crypto';
import { TabCronStorage, defaultDbNameForNamespace } from '../src/storage/db';
import { FakeLockManager } from './helpers/fake-locks';
import type { JobInput, TabCronEvent } from '../src/types';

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
  const keyIdOf = async (id: string) =>
    ((await storage.getJob(id))!.payload as { keyId?: string }).keyId;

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
    a.registerHandler('x', () => { runs += 1; });
    // Stop once the third run has finished. Stopping inside it would interrupt that run instead.
    a.onEvent((ev) => { if (ev.type === 'job:completed' && runs === 3) void a.stop(); });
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
      // Removed again, or the next attempt would be deferred before it starts.
      await ctx.getCheckpoint().finally(() => storage.deleteCheckpoint('x', 'r2'));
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
    e.registerHandler('x', () => { runs += 1; });
    e.onEvent((ev) => { if (ev.type === 'job:completed' && runs === 2) void e.stop(); });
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

  // --- Namespace edge cases ---

  it('replaces a database left by an earlier development version', async () => {
    const name = `old_${Math.random().toString(36).slice(2)}`;
    const old = await openDB(name, 4, {
      upgrade(db) {
        db.createObjectStore('jobs', { keyPath: 'id' });
        db.createObjectStore('runs', { keyPath: 'runId' });
      },
    });
    old.close();
    const fresh = new TabCronStorage(name);
    const e = make({ storage: fresh });
    e.registerHandler('x', (ctx) => ctx.saveCheckpoint({ ok: true }));
    await e.addJob(job('x'));
    await e.triggerJob('x');
    expect((await e.getRuns('x'))[0]!.status).toBe('success');
    await fresh.close();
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

  it('G13 rotateKey() without a passphrase never moves a passphrase vault to a key on disk', async () => {
    const e = make();
    await e.unlockWithPassphrase('pw', IT);
    const r = await e.rotateKey({ newKeyId: 'k2' }).catch(() => null);
    expect({ r, onDisk: Boolean(await storage.getKey('tabcron:key:r2:k2')) }).toEqual({ r: null, onDisk: false });
  });

  it('G14 setEncryptionKey() is used for new writes even when a stored key exists', async () => {
    const e = make();
    await e.addJob(job('a', { encryptPayload: true, payload: 1 })); // creates the on-disk default key
    e.setEncryptionKey(await TabCronCrypto.generateKey(), 'mine');
    await e.addJob(job('b', { encryptPayload: true, payload: 2 }));
    expect(await keyIdOf('b')).toBe('mine');
  });

  it('G15 unlocking an old key with makeActive:false leaves the active key usable', async () => {
    const a = make();
    await a.addJob(job('a', { encryptPayload: true, payload: 1 }));
    const b = make();
    await b.unlockWithPassphrase('archive', { keyId: 'old', makeActive: false, ...IT });
    await expect(b.addJob(job('b', { encryptPayload: true, payload: 2 }))).resolves.toBeDefined();
  });

  it('G16 rotateKey() refuses to overwrite an existing key id', async () => {
    const a = make();
    await a.addJob(job('x', { encryptPayload: true, payload: { v: 1 } }));
    await a.rotateKey({ newKeyId: 'default' }).catch(() => {});
    const b = make();
    let got: unknown;
    b.registerHandler('x', (ctx) => { got = ctx.payload; });
    await b.triggerJob('x');
    expect(got).toEqual({ v: 1 });
  });

  it('G20 an event is delivered once even if the broadcast copy arrives first', async () => {
    const ls = new Set<(e: MessageEvent) => void>();
    const client = new TabCronClient({
      namespace: 'dup',
      rpcTimeoutMs: 20,
      worker: {
        postMessage: () => {},
        addEventListener: (_: 'message', l: (e: MessageEvent) => void) => { ls.add(l); },
        removeEventListener: (_: 'message', l: (e: MessageEvent) => void) => { ls.delete(l); },
      },
    });
    const seen: TabCronEvent[] = [];
    client.subscribe((e) => seen.push(e));
    const ev: TabCronEvent = { type: 'job:recovered', jobId: 'x', timestamp: 1 };
    const bc = new BroadcastChannel('tabcron:events:dup');
    bc.postMessage(ev);
    await sleep(30);
    for (const l of ls) l({ data: { kind: 'event', event: ev } } as MessageEvent);
    bc.close();
    await client.dispose();
    expect(seen.length).toBe(1);
  });

  // --- Keys and events: edge cases ---

  it('rotates a passphrase vault to a device key only when asked to explicitly', async () => {
    const e = make();
    await e.unlockWithPassphrase('pw', IT);
    await e.rotateKey({ newKeyId: 'device', allowDeviceKey: true });
    await e.addJob(job('x', { encryptPayload: true, payload: 1 }));
    expect(await keyIdOf('x')).toBe('device');
  });

  it('does not move a caller-supplied key to disk on rotateKey()', async () => {
    const e = make({ cryptoKey: await TabCronCrypto.generateKey() });
    await expect(e.rotateKey({ newKeyId: 'k2' })).rejects.toThrow(/passphrase/i);
    expect(await storage.getKey('tabcron:key:r2:k2')).toBeUndefined();
  });

  it('keeps using a caller-supplied key after another tab rotates the stored one', async () => {
    const a = make();
    a.setEncryptionKey(await TabCronCrypto.generateKey(), 'mine');
    const b = make();
    await b.rotateKey({ newKeyId: 'peer' });
    await sleep(30);
    await a.addJob(job('x', { encryptPayload: true, payload: 1 }));
    expect(await keyIdOf('x')).toBe('mine');
  });

  it('uses the newest passphrase key a tab holds, even if it missed the rotation event', async () => {
    const a = make();
    await a.unlockWithPassphrase('pw', IT);
    await make().rotateKey({ newKeyId: 'q1', passphrase: 'next', ...IT });
    await sleep(30);
    await a.unlockWithPassphrase('next', { keyId: 'q1', makeActive: false, ...IT });
    await a.addJob(job('x', { encryptPayload: true, payload: 1 }));
    expect(await keyIdOf('x')).toBe('q1');
  });

  it('refuses to reuse a device key id for a passphrase key', async () => {
    const e = make();
    await e.addJob(job('x', { encryptPayload: true, payload: 1 }));
    await expect(e.unlockWithPassphrase('pw', { keyId: 'default', ...IT })).rejects.toThrow(/already/i);
  });

  it('allows the same passphrase rotation to run again on the next page load', async () => {
    const opts = { newKeyId: 'q1', passphrase: 'next', ...IT };
    await make().rotateKey(opts);
    await expect(make().rotateKey(opts)).resolves.toEqual({ keyId: 'q1' });
  });

  it('delivers separate events that look identical', async () => {
    const e = make({ namespace: 'twice' });
    const client = new TabCronClient({ namespace: 'twice', storage, lockManager: locks, now: () => t });
    const seen: TabCronEvent[] = [];
    client.subscribe((ev) => seen.push(ev));
    await client.addJob(job('x'));
    await client.addJob(job('x')); // same millisecond, same status
    await e.addJob(job('x')); // and once more from another tab
    await sleep(40);
    await client.dispose();
    expect(seen.length).toBe(3);
  });

  // --- Limits left open by the first round of fixes ---

  it('H01 a failure partway through catch_up keeps the remaining occurrences', async () => {
    const e = make();
    let ok = 0;
    let failed = false;
    e.registerHandler('x', () => {
      if (ok === 2 && !failed) { failed = true; throw new Error('503'); }
      ok += 1;
    });
    await e.addJob(job('x', { misfirePolicy: 'catch_up', retryDelayMs: 100, schedule: { type: 'interval', ms: 60_000 } }));
    t += 5 * 60_000; // 5 occurrences due
    await tick(e);
    expect(ok).toBe(2);
    t += 100;
    await tick(e);
    expect(ok).toBe(5);
    expect((await e.getJob('x'))!.nextRunAt).toBeGreaterThan(t);
  });

  it('H02 a late scan does not drop the retry of a skip job', async () => {
    const e = make();
    let calls = 0;
    e.registerHandler('x', () => { calls += 1; if (calls === 1) throw new Error('503'); });
    await e.addJob(job('x', { misfirePolicy: 'skip', retryDelayMs: 100, schedule: { type: 'interval', ms: 3_600_000 } }));
    t += 3_600_000;
    await tick(e);
    t += 60_000; // the tab was throttled well past the grace window
    await tick(e);
    expect(calls).toBe(2);
  });

  it('H03 a crash during a retry still keeps the remaining occurrences', async () => {
    const e = make();
    let ok = 0;
    let failed = false;
    e.registerHandler('x', () => { if (!failed) { failed = true; throw new Error('503'); } ok += 1; });
    await e.addJob(job('x', { misfirePolicy: 'catch_up', retryDelayMs: 100, schedule: { type: 'interval', ms: 60_000 } }));
    t += 3 * 60_000;
    await tick(e);
    const rec = (await storage.getJob('x'))!;
    rec.status = 'running'; // the tab died during the retry
    await storage.putJob(rec);
    t += 100;
    await e.recoverOrphanedJobs();
    await tick(e);
    expect(ok).toBe(3);
  });

  it('H04 resuming a job forgets the occurrence it was retrying', async () => {
    const e = make();
    let calls = 0;
    e.registerHandler('x', () => { calls += 1; if (calls === 1) throw new Error('503'); });
    await e.addJob(job('x', { misfirePolicy: 'catch_up', schedule: { type: 'interval', ms: 60_000 } }));
    t += 5 * 60_000;
    await tick(e);
    await e.pauseJob('x');
    await e.resumeJob('x');
    t += 60_000;
    await tick(e);
    expect(calls).toBe(2);
  });

  it('H05 namespaces and job ids containing a colon do not share locks', async () => {
    const a = make({ namespace: 'a' });
    const b = make({ namespace: 'a:b' });
    let release!: () => void;
    a.registerHandler('h', () => new Promise<void>((r) => { release = r; }));
    let ran = false;
    b.registerHandler('h', () => { ran = true; });
    await a.addJob(job('b:c', { handler: 'h' }));
    await b.addJob(job('c', { handler: 'h' }));
    const running = a.triggerJob('b:c');
    await sleep(20);
    await b.triggerJob('c').catch(() => {});
    release();
    await running;
    expect(ran).toBe(true);
  });

  it('H06 namespaces containing a colon do not share encryption keys', async () => {
    const a = make({ namespace: 'a' });
    const b = make({ namespace: 'a:b' });
    await a.rotateKey({ newKeyId: 'b' });
    await b.addJob(job('x', { encryptPayload: true, payload: 1 }));
    const keys = await openDB(storage.name).then(async (db) => { const n = await db.count('keys'); db.close(); return n; });
    expect(keys).toBe(2);
  });

  it('H07 triggering a job that is already running rejects instead of resolving silently', async () => {
    const e = make();
    let release!: () => void;
    e.registerHandler('x', () => new Promise<void>((r) => { release = r; }));
    await e.addJob(job('x'));
    const first = e.triggerJob('x');
    await sleep(20);
    await expect(e.triggerJob('x')).rejects.toThrow(/already running/i);
    release();
    await first;
  });
});
