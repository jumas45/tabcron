import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { SchedulerEngine } from '../src/core/scheduler';
import { LeaderElection } from '../src/core/leader-election';
import { TabCronStorage } from '../src/storage/db';
import { TabCronCrypto } from '../src/core/crypto';
import { FakeLockManager } from './helpers/fake-locks';
import type { StoredJobRecord, TabCronEvent } from '../src/types';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 500): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await delay(5);
  }
  return predicate();
}

describe('Independent Review Findings (Gemini)', () => {
  let dbName: string;
  let namespace: string;
  let storage: TabCronStorage;
  let locks: FakeLockManager;
  let currentTime: number;
  const enginesToDispose: SchedulerEngine[] = [];
  const storagesToClose: TabCronStorage[] = [];

  const silentLogger = {
    warn: () => {},
    error: () => {},
  };

  function makeEngine(overrides: Partial<ConstructorParameters<typeof SchedulerEngine>[0]> = {}) {
    const engine = new SchedulerEngine({
      namespace,
      storage,
      lockManager: locks,
      now: () => currentTime,
      tickIntervalMs: 60_000,
      logger: silentLogger,
      ...overrides,
    });
    enginesToDispose.push(engine);
    return engine;
  }

  beforeEach(() => {
    dbName = `tabcron_rev_gem_${Math.random().toString(36).slice(2)}`;
    namespace = `ns-${Math.random().toString(36).slice(2)}`;
    storage = new TabCronStorage(dbName);
    storagesToClose.push(storage);
    locks = new FakeLockManager();
    currentTime = 1_700_000_000_000;
  });

  afterEach(async () => {
    while (enginesToDispose.length > 0) {
      await enginesToDispose.pop()!.dispose();
    }
    while (storagesToClose.length > 0) {
      await storagesToClose.pop()!.close();
    }
  });

  it('F-G01: stop() immediately after start() (before lock callback runs) must not permanently leak the leader lock', async () => {
    const tab1 = makeEngine();
    const tab2 = makeEngine();

    // Start tab1 and stop it immediately before the granted lock callback microtask executes.
    let p1Settled = false;
    const p1 = tab1.start().finally(() => {
      p1Settled = true;
    });
    await tab1.stop();

    // Another tab (or tab1 restarting) must be able to acquire leadership.
    const p2 = tab2.start();
    const tab2BecameLeader = await waitUntil(() => tab2.isLeader, 200);

    expect(p1Settled).toBe(true);
    expect(tab2BecameLeader).toBe(true);

    await tab2.stop();
    await Promise.race([Promise.all([p1, p2]), delay(100)]);
  });

  it('F-G02: stop() after lock grant but before onBecomeLeader microtask must not emit leader:acquired or clear stopped state', async () => {
    const engine = makeEngine();
    let ran = 0;
    engine.registerHandler('work', () => {
      ran += 1;
    });
    await engine.addJob({
      id: 'job-after-stop',
      name: 'Job After Stop',
      handler: 'work',
      schedule: { type: 'interval', ms: 1_000 },
    });

    const eventsAfterStop: TabCronEvent[] = [];
    let stoppedCalled = false;
    engine.onEvent((ev) => {
      if (stoppedCalled) eventsAfterStop.push(ev);
    });

    void engine.start();
    // Yield one microtask so LeaderElection's lock callback registers onAbort and queues onBecomeLeader.
    await Promise.resolve();
    stoppedCalled = true;
    await engine.stop();
    await delay(20);

    // Engine is stopped: it must not have emitted leader:acquired after stop()
    // and calling tick() on the stopped engine must be a no-op.
    expect(eventsAfterStop.filter((e) => e.type === 'leader:acquired')).toHaveLength(0);

    currentTime += 5_000;
    await engine.tick();
    await engine.waitForIdle();
    expect(ran).toBe(0);
  });

  it('F-G03: LeaderElection.stop() followed synchronously by LeaderElection.start() must re-enter leader election', async () => {
    let becomeCount = 0;
    let loseCount = 0;
    const election = new LeaderElection({
      namespace,
      lockManager: locks,
      logger: silentLogger,
      onBecomeLeader: () => {
        becomeCount += 1;
      },
      onLoseLeader: () => {
        loseCount += 1;
      },
    });

    const p1 = election.start();
    expect(await waitUntil(() => becomeCount === 1, 200)).toBe(true);

    // Synchronous stop followed immediately by start on the same LeaderElection instance.
    election.stop();
    const p2 = election.start();

    await p1;
    expect(loseCount).toBe(1);

    const reacquired = await waitUntil(() => becomeCount === 2 && election.isLeader, 200);
    expect(reacquired).toBe(true);
    election.stop();
    await p2;
  });

  it('F-G04: stop() during an active run must cancel the timeout timer so a stopped engine cannot fail or dead-letter the job', async () => {
    const deadLetters: unknown[] = [];
    const eventsAfterStop: TabCronEvent[] = [];
    const engine = makeEngine({
      onDeadLetter: (info) => {
        deadLetters.push(info);
      },
    });

    const started = deferred();
    const releaseHandler = deferred();
    engine.registerHandler('slow', async () => {
      started.resolve();
      await releaseHandler.promise;
    });

    await engine.addJob({
      id: 'slow-job',
      name: 'Slow Job',
      handler: 'slow',
      schedule: { type: 'interval', ms: 10_000 },
      timeoutMs: 40,
      maxRetries: 0,
    });

    currentTime += 10_000;
    await engine.tick();
    await started.promise;

    let stopped = false;
    engine.onEvent((ev) => {
      if (stopped) eventsAfterStop.push(ev);
    });
    stopped = true;
    await engine.stop();

    // Wait past timeoutMs (40ms) while handler is still unresolved.
    await delay(80);
    releaseHandler.resolve();
    await delay(20);

    const job = await engine.getJob('slow-job');
    const runs = await engine.getRuns('slow-job');

    expect(job?.status).toBe('active');
    expect(job?.consecutiveFailures).toBe(0);
    expect(runs.filter((r) => r.status === 'timeout')).toHaveLength(0);
    expect(deadLetters).toHaveLength(0);
    expect(eventsAfterStop.filter((e) => e.type === 'job:dead_letter')).toHaveLength(0);
  });

  it('F-G05: a handler that returns early when ctx.signal aborts on stop() must not be committed as succeeded', async () => {
    const engine = makeEngine();
    const started = deferred();
    const exited = deferred();

    engine.registerHandler('cooperative', async (ctx) => {
      started.resolve();
      await new Promise<void>((resolve) => {
        ctx.signal.addEventListener('abort', () => resolve(), { once: true });
      });
      // Common JS/TS cooperative cancellation pattern: return early without throwing.
      if (ctx.signal.aborted) {
        exited.resolve();
        return;
      }
    });

    const added = await engine.addJob({
      id: 'coop-job',
      name: 'Cooperative Job',
      handler: 'cooperative',
      schedule: { type: 'interval', ms: 10_000 },
    });
    const originalDueAt = added.nextRunAt;

    const completedEvents: TabCronEvent[] = [];
    engine.onEvent((ev) => {
      if (ev.type === 'job:completed') completedEvents.push(ev);
    });

    currentTime += 10_000;
    await engine.tick();
    await started.promise;

    await engine.stop();
    await exited.promise;
    await engine.waitForIdle();

    const job = await engine.getJob('coop-job');
    const runs = await engine.getRuns('coop-job');

    expect(completedEvents).toHaveLength(0);
    expect(runs.filter((r) => r.status === 'success')).toHaveLength(0);
    expect(job?.nextRunAt).toBe(originalDueAt);
  });

  it('F-G06: stop() during dispatchJobPlan must not advance nextRunAt for a skipped misfire job', async () => {
    const engine = makeEngine({ misfireGraceMs: 1_000 });
    engine.registerHandler('noop', () => {});

    const added = await engine.addJob({
      id: 'skip-job',
      name: 'Skip Job',
      handler: 'noop',
      schedule: { type: 'interval', ms: 10_000 },
      misfirePolicy: 'skip',
    });
    const originalNextRunAt = added.nextRunAt;

    // Advance far past misfireGraceMs so dispatchJobPlan takes the plan.runsToExecute === 0 path.
    currentTime += 25_000;

    // Intercept the first storage.getJob inside dispatchJobPlan and stop the engine before it resolves.
    const origGetJob = storage.getJob.bind(storage);
    let intercepted = false;
    storage.getJob = async (id, ns) => {
      const rec = await origGetJob(id, ns);
      if (!intercepted && id === 'skip-job') {
        intercepted = true;
        await engine.stop();
      }
      return rec;
    };

    await engine.tick();
    await engine.waitForIdle();

    storage.getJob = origGetJob;
    const after = await origGetJob('skip-job', namespace);
    expect(after?.nextRunAt).toBe(originalNextRunAt);
  });

  it('F-G07: concurrent unlockWithPassphrase() in Tab A and addJob(encryptPayload) in Tab B must not downgrade passphrase mode to an on-disk IDB key', async () => {
    const tabA = makeEngine();
    const tabB = makeEngine();

    // Pause tabB inside getActiveEncryptionKey's keyinit lock right after reading keyMode (undefined)
    // and before writing the generated IDB key, while tabA finishes unlockWithPassphrase.
    const tabBEnteredKeyInit = deferred();
    const allowTabBToWrite = deferred();
    const origPutKey = storage.putKeyState.bind(storage);
    let interceptedPutKey = false;
    storage.putKeyState = async (state) => {
      if (!interceptedPutKey) {
        interceptedPutKey = true;
        tabBEnteredKeyInit.resolve();
        await allowTabBToWrite.promise;
      }
      return origPutKey(state);
    };

    const tabBAddPromise = tabB.addJob({
      id: 'j-from-b',
      name: 'Job B',
      handler: 'h',
      schedule: { type: 'interval', ms: 10_000 },
      encryptPayload: true,
      payload: { secret: 'b' },
    });

    await tabBEnteredKeyInit.promise;

    // Concurrently, Tab A enables passphrase mode and completes!
    const unlocking = tabA.unlockWithPassphrase('strong-passphrase', { iterations: 1_000 });
    await delay(30);

    // Now let Tab B finish its in-flight IDB key creation.
    allowTabBToWrite.resolve();
    await tabBAddPromise.catch(() => {});
    await unlocking;
    storage.putKeyState = origPutKey;

    // Passphrase mode must NOT have been silently downgraded back to 'idb'.
    expect(await storage.getMeta<string>(`tabcron:keymode:${namespace}`)).toBe('passphrase');
  });

  it('F-G08: concurrent rotateKey({ passphrase, newKeyId }) and rotateKey({ newKeyId }) must not create colliding passphrase and IDB keys under the same keyId', async () => {
    const tabA = makeEngine();
    const tabB = makeEngine();

    // Initialize default IDB key first so both tabs start from a valid state.
    await tabA.addJob({
      id: 'init',
      name: 'Init',
      handler: 'h',
      schedule: { type: 'interval', ms: 10_000 },
      encryptPayload: true,
      payload: { ok: true },
    });

    // Delay storage.putKey in tabB's rotateKey so tabA's passphrase rotation runs concurrently.
    const tabBReadyToWrite = deferred();
    const letTabBWrite = deferred();
    const origPutKey = storage.putKeyState.bind(storage);
    let intercepted = false;
    storage.putKeyState = async (state) => {
      if (!intercepted && state.key?.id.includes('shared-id')) {
        intercepted = true;
        tabBReadyToWrite.resolve();
        await letTabBWrite.promise;
      }
      return origPutKey(state);
    };

    const rotB = tabB.rotateKey({ newKeyId: 'shared-id' });
    await tabBReadyToWrite.promise;

    const rotA = tabA.rotateKey({
      passphrase: 'my-secret-passphrase',
      newKeyId: 'shared-id',
      iterations: 1_000,
    });
    const settledA = rotA.then(
      () => 'ok',
      () => 'err'
    );
    await delay(30);
    letTabBWrite.resolve();
    const resA = await settledA;
    const resB = await rotB.then(
      () => 'ok',
      () => 'err'
    );
    storage.putKeyState = origPutKey;

    // At most one rotation may claim 'shared-id'; both succeeding creates an IDB + passphrase collision.
    expect([resA, resB].filter((r) => r === 'ok').length).toBeLessThanOrEqual(1);
  });

  it('F-G09: crash between putMeta(keyMode, idb) and putMeta(activeKey, newKeyId) during rotateKey(allowDeviceKey) must not overwrite the existing passphrase keyId on disk', async () => {
    const tab1 = makeEngine();
    await tab1.unlockWithPassphrase('my-sso-secret', { keyId: 'sso', iterations: 1_000 });
    await tab1.addJob({
      id: 'sso-job',
      name: 'SSO Job',
      handler: 'h',
      schedule: { type: 'interval', ms: 10_000 },
      encryptPayload: true,
      payload: { token: 'top-secret' },
      maxRetries: 0,
    });

    // Simulate tab crash right after writing keyMode='idb' and before writing activeKey='dev-1'.
    const origPut = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value: unknown, key?: IDBValidKey) {
      if (key === `tabcron:active-key:${namespace}` && value === 'dev-1') {
        this.transaction.abort();
        throw new Error('Simulated tab crash before active-key update');
      }
      return origPut.call(this, value, key);
    };

    await expect(
      tab1.rotateKey({ allowDeviceKey: true, newKeyId: 'dev-1' })
    ).rejects.toThrow(/Simulated tab crash/);
    IDBObjectStore.prototype.put = origPut;

    // Reloaded Tab 2 (without unlocking 'sso') adds an encrypted job, then runs a tick when sso-job is due.
    const tab2 = makeEngine();
    tab2.registerHandler('h', () => {});
    const adding = tab2.addJob({
      id: 'other-job',
      name: 'Other Job',
      handler: 'h',
      schedule: { type: 'interval', ms: 60_000 },
      encryptPayload: true,
      payload: { x: 1 },
    });
    // The vault is still in passphrase mode and locked, so this must be refused.
    await expect(adding).rejects.toThrow(/locked/i);
    expect(await storage.getKey(`tabcron:key:${namespace}:dev-1`)).toBeUndefined();

    currentTime += 10_000;
    await tab2.tick();
    await tab2.waitForIdle();

    // sso-job's passphrase keyId 'sso' must NOT have been overwritten with a random IDB key,
    // and sso-job must stay active (deferred), NOT fail/dead-letter with AES-GCM OperationError.
    const rawSsoKeyOnDisk = await storage.getKey(`tabcron:key:${namespace}:sso`);
    const ssoJob = await tab2.getJob('sso-job');
    expect(rawSsoKeyOnDisk).toBeUndefined();
    expect(ssoJob?.status).toBe('active');
    expect(ssoJob?.consecutiveFailures).toBe(0);
  });

  it('F-G10: QuotaExceededError in one namespace must not delete run history of another namespace sharing the same TabCronStorage', async () => {
    const engineA = makeEngine({ namespace: 'tenant-a', quotaPruneBatchSize: 5 });
    const engineB = makeEngine({ namespace: 'tenant-b', quotaPruneBatchSize: 5 });

    engineA.registerHandler('work', () => {});
    engineB.registerHandler('work', () => {});

    await engineA.addJob({
      id: 'job-a',
      name: 'Job A',
      handler: 'work',
      schedule: { type: 'interval', ms: 1_000 },
    });
    await engineB.addJob({
      id: 'job-b',
      name: 'Job B',
      handler: 'work',
      schedule: { type: 'interval', ms: 1_000 },
    });

    // Create 3 older run records in tenant-a.
    for (let i = 0; i < 3; i++) {
      currentTime += 1_000;
      await engineA.tick();
      await engineA.waitForIdle();
    }
    expect(await engineA.getRuns('job-a')).toHaveLength(3);

    // Create 1 newer run record in tenant-b.
    currentTime += 1_000;
    await engineB.tick();
    await engineB.waitForIdle();
    expect(await engineB.getRuns('job-b')).toHaveLength(1);

    // Trigger QuotaExceededError on tenant-b's next write.
    const origPutJob = storage.putJob.bind(storage);
    let failedOnce = false;
    storage.putJob = async (job) => {
      if (!failedOnce && job.namespace === 'tenant-b') {
        failedOnce = true;
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      }
      return origPutJob(job);
    };

    await engineB.addJob({
      id: 'job-b-2',
      name: 'Job B2',
      handler: 'work',
      schedule: { type: 'interval', ms: 1_000 },
    });
    storage.putJob = origPutJob;

    // Tenant A's run history must remain completely intact.
    expect(await engineA.getRuns('job-a')).toHaveLength(3);
  });

  it('F-G11: recoverOrphanedJobs() must restore a crashed manual triggerJob() on a failed job back to failed, not resurrect it to active', async () => {
    const engine = makeEngine();
    engine.registerHandler('always-fail', () => {
      throw new Error('boom');
    });

    await engine.addJob({
      id: 'dlq-job',
      name: 'DLQ Job',
      handler: 'always-fail',
      schedule: { type: 'interval', ms: 10_000 },
      maxRetries: 0,
    });

    // Let scheduled run dead-letter the job to status = 'failed'.
    currentTime += 10_000;
    await engine.tick();
    await engine.waitForIdle();
    expect((await engine.getJob('dlq-job'))?.status).toBe('failed');

    // Simulate a manual triggerJob() that entered 'running' with previousStatus='failed' and crashed.
    const failedRec = (await engine.getJob('dlq-job'))!;
    await storage.putJob({
      ...failedRec,
      status: 'running',
      previousStatus: 'failed',
      activeRunId: 'manual-crashed-run',
      updatedAt: currentTime,
    });

    // Recovery runs on the next leader (no job lock held).
    const recovered = await engine.recoverOrphanedJobs();
    expect(recovered).toEqual(['dlq-job']);

    // Per types.ts ("used to restore paused/failed jobs on recovery or clean stop"),
    // the dead-lettered job must be restored to 'failed', NOT resurrected to 'active'.
    const after = await engine.getJob('dlq-job');
    expect(after?.status).toBe('failed');
  });

  it('F-G12: job with an existing encrypted checkpoint whose encryptCheckpoints was toggled to false must defer cleanly when key is locked instead of burning retries and dead-lettering', async () => {
    const tab1 = makeEngine();
    await tab1.unlockWithPassphrase('vault-pass', { keyId: 'vault', iterations: 1_000 });

    tab1.registerHandler<undefined, { step: number }>('agent', async (ctx) => {
      const prev = await ctx.getCheckpoint();
      await ctx.saveCheckpoint({ step: (prev?.step ?? 0) + 1 });
    });

    await tab1.addJob({
      id: 'cp-job',
      name: 'Checkpoint Job',
      handler: 'agent',
      schedule: { type: 'interval', ms: 5_000 },
      encryptCheckpoints: true,
      maxRetries: 0,
    });

    // Run once while unlocked to save an encrypted checkpoint.
    currentTime += 5_000;
    await tab1.tick();
    await tab1.waitForIdle();

    // Reloaded tab registers the same job without encryptCheckpoints: true (defaults to false)
    // and has NOT unlocked the passphrase yet.
    const tab2 = makeEngine();
    let handlerCalled = false;
    tab2.registerHandler<undefined, { step: number }>('agent', async (ctx) => {
      handlerCalled = true;
      await ctx.getCheckpoint();
    });

    await tab2.addJob({
      id: 'cp-job',
      name: 'Checkpoint Job',
      handler: 'agent',
      schedule: { type: 'interval', ms: 5_000 },
      maxRetries: 0,
    });

    currentTime += 5_000;
    await tab2.tick();
    await tab2.waitForIdle();

    const after = await tab2.getJob('cp-job');
    expect(handlerCalled).toBe(false);
    expect(after?.status).toBe('active');
    expect(after?.consecutiveFailures).toBe(0);
  });

  it('F-G13: TabCronStorage.getDueJobs(now, default) and getJobsByStatus(status, default) must find jobs stored with namespace omitted', async () => {
    const now = 1_700_000_000_000;
    const record: StoredJobRecord = {
      id: 'unscoped-default',
      name: 'Unscoped Default Job',
      handler: 'h',
      schedule: { type: 'interval', ms: 1_000 },
      misfirePolicy: 'run_once',
      maxRetries: 0,
      timeoutMs: 5_000,
      nextRunAt: now,
      status: 'active',
      createdAt: now,
      updatedAt: now,
    };

    await storage.putJob(record);

    // putJob keyed it under ['default', 'unscoped-default'], so getJob/getAllJobs find it:
    expect(await storage.getJob('unscoped-default', 'default')).toBeDefined();
    expect(await storage.getAllJobs('default')).toHaveLength(1);

    // getDueJobs and getJobsByStatus for 'default' must be consistent and find it too:
    expect(await storage.getJobsByStatus('active', 'default')).toHaveLength(1);
    expect(await storage.getDueJobs(now + 1_000, 'default')).toHaveLength(1);
  });

  it('F-G14: manual triggerJob() on a paused job that exhausts retries must preserve status paused instead of flipping to failed', async () => {
    const engine = makeEngine();
    engine.registerHandler('fail', () => {
      throw new Error('manual run error');
    });

    await engine.addJob({
      id: 'paused-job',
      name: 'Paused Job',
      handler: 'fail',
      schedule: { type: 'interval', ms: 10_000 },
      status: 'paused',
      maxRetries: 0,
    });

    await engine.triggerJob('paused-job');

    const after = await engine.getJob('paused-job');
    expect(after?.status).toBe('paused');
  });

  it('F-G15: rotateKey({ passphrase, newKeyId }) must not overwrite an existing caller-supplied keyId', async () => {
    const appKey = await TabCronCrypto.generateKey();
    const engine = makeEngine();
    engine.setEncryptionKey(appKey, 'app-key', true);

    await engine.addJob({
      id: 'app-enc-job',
      name: 'App Encrypted Job',
      handler: 'read-payload',
      schedule: { type: 'interval', ms: 5_000 },
      encryptPayload: true,
      payload: { secret: 'from-app-key' },
    });

    // Attempting to rotate with passphrase reusing the existing in-memory keyId 'app-key' must reject.
    await expect(
      engine.rotateKey({
        passphrase: 'different-passphrase',
        newKeyId: 'app-key',
        iterations: 1_000,
      })
    ).rejects.toThrow(/already exists|already names/i);
  });

  it('F-G16: stop() followed by start() while an older tick() is still scanning must not drop the new leader initial tick', async () => {
    const engine = makeEngine({ tickIntervalMs: 60_000 });
    let ran = 0;
    engine.registerHandler('work', () => {
      ran += 1;
    });

    await engine.addJob({
      id: 'due-on-restart',
      name: 'Due On Restart',
      handler: 'work',
      schedule: { type: 'interval', ms: 5_000 },
    });

    void engine.start();
    expect(await waitUntil(() => engine.isLeader, 200)).toBe(true);

    // Block an in-flight tick() on getDueJobs.
    const holdOldTick = deferred<StoredJobRecord[]>();
    const origGetDueJobs = storage.getDueJobs.bind(storage);
    let intercepted = false;
    storage.getDueJobs = (now, ns) => {
      if (!intercepted) {
        intercepted = true;
        return holdOldTick.promise;
      }
      return origGetDueJobs(now, ns);
    };

    const oldTickPromise = engine.tick();

    // Advance time so the job is due, stop, and immediately restart while old tick is still scanning.
    currentTime += 5_000;
    await engine.stop();
    void engine.start();

    expect(await waitUntil(() => engine.isLeader, 200)).toBe(true);
    await delay(20);

    // Release the old tick.
    holdOldTick.resolve([]);
    await oldTickPromise;
    await engine.waitForIdle();
    storage.getDueJobs = origGetDueJobs;

    // The restarted leader's initial tick should have run the due job without waiting 60s.
    expect(ran).toBe(1);
  });
});
