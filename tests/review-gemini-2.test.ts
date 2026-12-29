import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { SchedulerEngine } from '../src/core/scheduler';
import { TabCronStorage } from '../src/storage/db';
import { TabCronCrypto } from '../src/core/crypto';
import { scopedName } from '../src/core/names';
import { LeaderElection } from '../src/core/leader-election';
import { FakeLockManager } from './helpers/fake-locks';
import type { TabCronEvent } from '../src/types';

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('Independent review (6d6e21f..eea968e)', () => {
  let dbName: string;
  let namespace: string;
  let storage: TabCronStorage;
  let locks: FakeLockManager;
  let currentTime: number;
  const enginesToDispose: SchedulerEngine[] = [];

  function makeEngine(
    overrides: ConstructorParameters<typeof SchedulerEngine>[0] = {}
  ): SchedulerEngine {
    const eng = new SchedulerEngine({
      namespace,
      storage,
      lockManager: locks,
      now: () => currentTime,
      tickIntervalMs: 60_000,
      logger: { warn: () => {}, error: () => {} },
      ...overrides,
    });
    enginesToDispose.push(eng);
    return eng;
  }

  beforeEach(() => {
    dbName = `tabcron_rev_g2_${Math.random().toString(36).slice(2)}`;
    namespace = `ns-${Math.random().toString(36).slice(2)}`;
    storage = new TabCronStorage(dbName);
    locks = new FakeLockManager();
    currentTime = 1_700_000_000_000;
    enginesToDispose.length = 0;
  });

  afterEach(async () => {
    for (const eng of enginesToDispose) {
      await eng.dispose();
    }
    await storage.close();
  });

  it('R1a: stop() keeps the per-job lock until Case A restores job status from "running"', async () => {
    const tab1 = makeEngine();
    const started = createDeferred<void>();

    // Well-behaved handler that respects ctx.signal and exits promptly on abort.
    tab1.registerHandler('polite', async (ctx) => {
      started.resolve();
      await new Promise<void>((resolve) => {
        ctx.signal.addEventListener('abort', () => resolve(), { once: true });
      });
    });

    await tab1.addJob({
      id: 'polite-job',
      name: 'Polite Job',
      handler: 'polite',
      schedule: { type: 'interval', ms: 10_000 },
    });

    currentTime += 10_000;
    const tickPromise = tab1.tick();
    await started.promise;

    // Pure read-only observation: right before Case A writes the restored status='active'
    // record to IndexedDB (so IndexedDB still has status='running'), the per-job Web Lock
    // MUST still be held. Otherwise another tab's recoverOrphanedJobs() or triggerJob()
    // can acquire the lock while the job is still 'running'.
    const originalPutJob = storage.putJob.bind(storage);
    let lockHeldWhenRestoringState: boolean | null = null;
    let statusInDbWhenLockChecked: string | undefined;
    storage.putJob = async (job) => {
      if (job.id === 'polite-job' && job.status !== 'running') {
        const currentInDb = await storage.getJob('polite-job', namespace);
        statusInDbWhenLockChecked = currentInDb?.status;
        lockHeldWhenRestoringState = await LeaderElection.isJobLocked(
          'polite-job',
          locks,
          namespace
        );
      }
      return originalPutJob(job);
    };

    try {
      await tab1.stop();
      await tickPromise;
      await tab1.waitForIdle();
    } finally {
      storage.putJob = originalPutJob;
    }

    expect(statusInDbWhenLockChecked).toBe('running');
    expect(lockHeldWhenRestoringState).toBe(true);
  });

  it('R1b: timeoutMs with a signal-respecting handler keeps the job lock until Case B commits failure state', async () => {
    const engine = makeEngine();

    // Well-behaved handler that rejects promptly when ctx.signal aborts on timeout.
    engine.registerHandler('abort-aware', async (ctx) => {
      await new Promise<void>((_, reject) => {
        ctx.signal.addEventListener(
          'abort',
          () => reject(new DOMException('Aborted', 'AbortError')),
          { once: true }
        );
      });
    });

    await engine.addJob({
      id: 'timeout-job',
      name: 'Timeout Job',
      handler: 'abort-aware',
      schedule: { type: 'interval', ms: 60_000 },
      timeoutMs: 25,
      maxRetries: 2,
    });

    // Pure read-only observation: right before Case B writes the failure/retry record to
    // IndexedDB (while IndexedDB still has status='running'), the per-job Web Lock MUST
    // still be held so no peer tab can overlap or steal activeRunId.
    const originalPutJob = storage.putJob.bind(storage);
    let lockHeldBeforeTimeoutCommit: boolean | null = null;
    let statusInDbWhenLockChecked: string | undefined;
    storage.putJob = async (job) => {
      if (job.id === 'timeout-job' && job.status !== 'running') {
        const currentInDb = await storage.getJob('timeout-job', namespace);
        statusInDbWhenLockChecked = currentInDb?.status;
        lockHeldBeforeTimeoutCommit = await LeaderElection.isJobLocked(
          'timeout-job',
          locks,
          namespace
        );
      }
      return originalPutJob(job);
    };

    try {
      await engine.triggerJob('timeout-job');
    } finally {
      storage.putJob = originalPutJob;
    }

    expect(statusInDbWhenLockChecked).toBe('running');
    expect(lockHeldBeforeTimeoutCommit).toBe(true);
  });

  it('R2: dispose() does not resolve while an in-flight triggerJob() is still starting and prevents it from running after dispose', async () => {
    const engine = makeEngine();
    let handlerCalls = 0;
    engine.registerHandler('manual-work', async () => {
      handlerCalls += 1;
    });

    await engine.addJob({
      id: 'manual-job',
      name: 'Manual Job',
      handler: 'manual-work',
      schedule: { type: 'interval', ms: 60_000 },
    });

    // Pause triggerJob()'s initial getJob() read so dispose() arrives before executeJob().
    const originalGetJob = storage.getJob.bind(storage);
    const readStarted = createDeferred<void>();
    const releaseRead = createDeferred<void>();
    let intercepted = false;
    storage.getJob = async (id, ns) => {
      const record = await originalGetJob(id, ns);
      if (!intercepted && id === 'manual-job') {
        intercepted = true;
        readStarted.resolve();
        await releaseRead.promise;
      }
      return record;
    };

    let triggerPromise!: Promise<void>;
    try {
      triggerPromise = engine.triggerJob('manual-job');
      await readStarted.promise;

      let disposeResolved = false;
      const disposePromise = engine.dispose().then(() => {
        disposeResolved = true;
      });

      // Let dispose() finish its current awaits while triggerJob() is still blocked in getJob().
      await Promise.resolve();
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 10));

      // Now let triggerJob()'s getJob() return.
      releaseRead.resolve();
      await Promise.allSettled([disposePromise, triggerPromise]);

      // Either dispose() waited or the disposed engine refused to run the handler;
      // either way, a disposed engine must never execute the handler after dispose() resolved.
      expect(disposeResolved).toBe(true);
      expect(handlerCalls).toBe(0);
    } finally {
      storage.getJob = originalGetJob;
    }
  });

  it('R3a: getActiveEncryptionKey() must not overwrite a passphrase key id "default" created with makeActive:false in another tab', async () => {
    const tabA = makeEngine();
    const tabB = makeEngine();

    // Tab A sets up a passphrase key with keyId='default' without making it active yet.
    await tabA.unlockWithPassphrase('correct-horse-battery-staple', {
      keyId: 'default',
      iterations: 1_000,
      makeActive: false,
    });

    // Tab B adds an encrypted job; getActiveEncryptionKey() initializes a device key.
    // Whether it rejects or picks a fresh non-colliding keyId, it must NOT write a colliding
    // on-disk IDB key under 'default' alongside passphrase-meta.
    await tabB
      .addJob({
        id: 'job-b',
        name: 'Job B',
        handler: 'noop',
        schedule: { type: 'interval', ms: 60_000 },
        encryptPayload: true,
        payload: { from: 'tabB' },
      })
      .catch(() => {});

    // Tab A activates its passphrase key 'default' and adds an encrypted job.
    await tabA.unlockWithPassphrase('correct-horse-battery-staple', {
      keyId: 'default',
      iterations: 1_000,
      makeActive: true,
    });
    await tabA.addJob({
      id: 'job-a',
      name: 'Job A',
      handler: 'work',
      schedule: { type: 'interval', ms: 1_000 },
      encryptPayload: true,
      payload: { secret: 'passphrase-protected' },
      maxRetries: 0,
    });

    // A fresh Tab C (reloaded, passphrase NOT unlocked yet) ticks when job-a is due.
    // job-a MUST be deferred as locked (status='active', consecutiveFailures=0),
    // NOT decrypted with a colliding IDB key and failed/dead-lettered with OperationError.
    const tabC = makeEngine();
    tabC.registerHandler('work', async () => {});
    currentTime += 1_000;
    await tabC.tick();
    await tabC.waitForIdle();

    const jobA = await tabC.getJob('job-a');
    expect(jobA?.status).toBe('active');
    expect(jobA?.consecutiveFailures ?? 0).toBe(0);
    expect(await storage.getKey(scopedName('key', namespace))).toBeUndefined();
  });

  it('R3b: passphrase mode must never encrypt with an on-disk IDB key after makeActive:false keyId="default" collision', async () => {
    const tabA = makeEngine();
    const tabB = makeEngine();

    // Tab A registers passphrase key 'default' (makeActive: false), then triggers default IDB init.
    await tabA.unlockWithPassphrase('pw-one', {
      keyId: 'default',
      iterations: 1_000,
      makeActive: false,
    });
    await tabA
      .addJob({
        id: 'job-1',
        name: 'Job 1',
        handler: 'work',
        schedule: { type: 'interval', ms: 60_000 },
        encryptPayload: true,
        payload: { n: 1 },
      })
      .catch(() => {});

    // Tab B switches the namespace to passphrase mode with a new key 'p2'.
    await tabB.unlockWithPassphrase('pw-two', {
      keyId: 'p2',
      iterations: 1_000,
      makeActive: true,
    });

    // Tab A does NOT hold 'p2' and its in-memory 'default' key was overwritten by an on-disk
    // IDB key, yet memoryOnlyKeys still lists 'default' as 'passphrase'.
    // Adding an encrypted job on Tab A MUST fail with KeyLockedError instead of encrypting
    // with the on-disk IDB key while the namespace is in passphrase mode.
    await expect(
      tabA.addJob({
        id: 'job-2',
        name: 'Job 2',
        handler: 'work',
        schedule: { type: 'interval', ms: 60_000 },
        encryptPayload: true,
        payload: { secret: 'should-never-use-idb-key' },
      })
    ).rejects.toThrow(/locked or not loaded/i);
  });

  it('R3c: getActiveEncryptionKey() must not replace an app-supplied "default" key registered with makeActive:false', async () => {
    const engine = makeEngine();
    const cryptoHelper = new TabCronCrypto();
    const suppliedKey = await TabCronCrypto.generateKey();

    // Register an app-supplied key for 'default' (e.g. to decrypt existing jobs) with makeActive:false.
    engine.setEncryptionKey(suppliedKey, 'default', false);

    // Pre-existing job encrypted with the app-supplied 'default' key.
    const encryptedWithSupplied = await cryptoHelper.encryptJSON(
      suppliedKey,
      { origin: 'app-supplied' },
      'default'
    );
    await storage.putJob({
      id: 'legacy-supplied',
      namespace,
      name: 'Legacy Supplied',
      handler: 'verify',
      schedule: { type: 'interval', ms: 60_000 },
      misfirePolicy: 'run_once',
      maxRetries: 0,
      retryDelayMs: 5_000,
      timeoutMs: 30_000,
      encryptPayload: true,
      encryptCheckpoints: false,
      payload: encryptedWithSupplied,
      nextRunAt: currentTime + 60_000,
      consecutiveFailures: 0,
      crashCount: 0,
      status: 'active',
      createdAt: currentTime,
      updatedAt: currentTime,
    });

    // Adding an encrypted job triggers getActiveEncryptionKey() default init.
    // It must NOT replace the app-supplied 'default' key in keyring/storage.
    await engine
      .addJob({
        id: 'new-job',
        name: 'New Job',
        handler: 'verify',
        schedule: { type: 'interval', ms: 60_000 },
        encryptPayload: true,
        payload: { origin: 'new' },
      })
      .catch(() => {});

    let decrypted: unknown = null;
    engine.registerHandler('verify', async (ctx) => {
      decrypted = ctx.payload;
    });

    await engine.triggerJob('legacy-supplied');
    expect(decrypted).toEqual({ origin: 'app-supplied' });
  });

  it('R4: getActiveEncryptionKey() reads keymode and active-key atomically across passphrase->idb rotation', async () => {
    const tabA = makeEngine();
    const tabB = makeEngine();

    // Start namespace in passphrase mode ('p1').
    await tabA.unlockWithPassphrase('pw-initial', {
      keyId: 'p1',
      iterations: 1_000,
      makeActive: true,
    });

    // Interleave Tab A's atomic rotateKey({ allowDeviceKey: true, newKeyId: 'dev2' })
    // between Tab B's two separate getMeta() calls in getActiveEncryptionKey().
    const keyModeMeta = scopedName('keymode', namespace);
    const activeKeyMeta = scopedName('active-key', namespace);
    const originalGetMeta = storage.getMeta.bind(storage);

    let modeReadStarted = false;
    let activeReadIntercepted = false;
    const rotated = createDeferred<void>();

    storage.getMeta = async <T = unknown>(key: string): Promise<T | undefined> => {
      if (!modeReadStarted && key === keyModeMeta) {
        modeReadStarted = true;
        const val = await originalGetMeta<T>(key); // reads 'passphrase' before rotation
        // Perform Tab A's atomic putKeyState rotation to ('idb', 'dev2') now.
        await tabA.rotateKey({ allowDeviceKey: true, newKeyId: 'dev2' });
        rotated.resolve();
        return val;
      }
      if (modeReadStarted && !activeReadIntercepted && key === activeKeyMeta) {
        activeReadIntercepted = true;
        await rotated.promise;
        return originalGetMeta<T>(key); // reads 'dev2' after rotation -> torn ('passphrase', 'dev2')!
      }
      return originalGetMeta<T>(key);
    };

    let thrownError: unknown = null;
    try {
      await tabB.addJob({
        id: 'job-after-rotate',
        name: 'Job After Rotate',
        handler: 'work',
        schedule: { type: 'interval', ms: 60_000 },
        encryptPayload: true,
        payload: { ok: true },
      });
    } catch (err) {
      thrownError = err;
    } finally {
      storage.getMeta = originalGetMeta;
    }

    // Under an atomic read, Tab B can see either ('passphrase', 'p1') -> KeyLockedError('p1')
    // OR ('idb', 'dev2') -> success. It must NEVER observe the torn pair ('passphrase', 'dev2')
    // and claim that the unlocked device key 'dev2' is locked.
    if (thrownError !== null) {
      expect(String(thrownError)).not.toContain('"dev2"');
    }
  });

  it('R5: stop() after a handler has already rejected still records the failure instead of swallowing it as a clean abort', async () => {
    const engine = makeEngine();
    const events: TabCronEvent[] = [];
    engine.onEvent((ev) => events.push(ev));

    const handlerGate = createDeferred<void>();
    const handlerStarted = createDeferred<void>();

    engine.registerHandler('failing-job', async () => {
      handlerStarted.resolve();
      await handlerGate.promise;
    });

    await engine.addJob({
      id: 'fail-before-stop',
      name: 'Fail Before Stop',
      handler: 'failing-job',
      schedule: { type: 'interval', ms: 10_000 },
      maxRetries: 0,
    });

    currentTime += 10_000;
    const tickPromise = engine.tick();
    await handlerStarted.promise;

    // Reject the handler first, then call stop() on the microtask right after handlerPromise
    // sets handlerSettled=true (before runJob's await Promise.race enters catch).
    handlerGate.reject(new Error('real handler failure'));
    // Microtask 1: async handler rejects -> Microtask 2: handlerPromise sets handlerSettled=true
    // -> Microtask 3: stop() runs while handlerSettled is ALREADY true, before catch(err) commits.
    void Promise.resolve()
      .then(() => Promise.resolve())
      .then(() => engine.stop());

    await tickPromise;
    await engine.waitForIdle();

    const job = await engine.getJob('fail-before-stop');
    const runs = await engine.getRuns('fail-before-stop');

    // Because the handler had already rejected before stop() ran, its failure must still count.
    expect(job?.consecutiveFailures).toBe(1);
    expect(job?.status).toBe('failed');
    expect(runs).toHaveLength(1);
    expect(runs[0]?.status).toBe('error');
    expect(events.some((e) => e.type === 'job:failed')).toBe(true);
  });
});
