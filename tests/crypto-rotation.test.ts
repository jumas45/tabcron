import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { TabCronCrypto, isEncryptedBlob } from '../src/core/crypto';
import { SchedulerEngine } from '../src/core/scheduler';
import { TabCronStorage } from '../src/storage/db';
import { TabCronClient } from '../src/client';
import { createSchedulerWorkerHost } from '../src/worker/scheduler-worker';
import { FakeLockManager } from './helpers/fake-locks';
import type { EncryptedBlob, TabCronEvent } from '../src/types';

describe('Key versioning (keyId), rotation & Worker passphrase unlock', () => {
  let dbName: string;
  let storage: TabCronStorage;
  let locks: FakeLockManager;

  beforeEach(() => {
    dbName = `tabcron_rot_${Math.random().toString(36).slice(2)}`;
    storage = new TabCronStorage(dbName);
    locks = new FakeLockManager();
  });

  afterEach(async () => {
    await storage.close();
  });

  it('stamps optional keyId metadata onto EncryptedBlob without breaking backwards compatibility', async () => {
    const cryptoHelper = new TabCronCrypto();
    const key = await TabCronCrypto.generateKey();

    const versioned = await cryptoHelper.encryptJSON(key, { ok: 1 }, 'key-v2');
    const legacy = await cryptoHelper.encryptJSON(key, { ok: 2 });

    expect(versioned.keyId).toBe('key-v2');
    expect(legacy.keyId).toBeUndefined();
    expect(isEncryptedBlob(versioned)).toBe(true);
    expect(isEncryptedBlob(legacy)).toBe(true);
    expect(await cryptoHelper.decryptJSON(key, versioned)).toEqual({ ok: 1 });
  });

  it('rotates auto-generated IndexedDB keys while continuing to decrypt jobs encrypted with prior keys', async () => {
    const ns = `rot-idb-${Math.random().toString(36).slice(2)}`;
    const engine = new SchedulerEngine({
      namespace: ns,
      storage,
      lockManager: locks,
    });

    const events: TabCronEvent[] = [];
    engine.onEvent((e) => events.push(e));

    const seen: Record<string, unknown> = {};
    engine.registerHandler('read', async (ctx) => {
      seen[ctx.jobId] = ctx.payload;
    });

    // Encrypt job 1 under initial default key
    await engine.addJob({
      id: 'job-v1',
      name: 'Job V1',
      handler: 'read',
      schedule: { type: 'interval', ms: 60_000 },
      encryptPayload: true,
      payload: { secret: 'before-rotation' },
    });

    // Rotate to key v2
    const rotated = await engine.rotateKey({ newKeyId: 'v2' });
    expect(rotated.keyId).toBe('v2');
    expect(events.some((e) => e.type === 'crypto:key_rotated' && e.keyId === 'v2')).toBe(true);

    // Encrypt job 2 under key v2
    await engine.addJob({
      id: 'job-v2',
      name: 'Job V2',
      handler: 'read',
      schedule: { type: 'interval', ms: 60_000 },
      encryptPayload: true,
      payload: { secret: 'after-rotation' },
    });

    const rawV1 = await storage.getJob('job-v1');
    const rawV2 = await storage.getJob('job-v2');
    expect((rawV1?.payload as EncryptedBlob).keyId).toBe('default');
    expect((rawV2?.payload as EncryptedBlob).keyId).toBe('v2');

    // A brand-new engine reading the same IndexedDB must decrypt BOTH v1 and v2 jobs cleanly
    const freshEngine = new SchedulerEngine({
      namespace: ns,
      storage,
      lockManager: locks,
    });
    freshEngine.registerHandler('read', async (ctx) => {
      seen[ctx.jobId] = ctx.payload;
    });

    await freshEngine.triggerJob('job-v1');
    await freshEngine.triggerJob('job-v2');

    expect(seen).toEqual({
      'job-v1': { secret: 'before-rotation' },
      'job-v2': { secret: 'after-rotation' },
    });

    await engine.dispose();
    await freshEngine.dispose();
  });

  it('derives a passphrase key purely in memory inside the Worker via RPC without persisting the key to IndexedDB', async () => {
    const ns = `worker-unlock-${Math.random().toString(36).slice(2)}`;
    const channel = new MessageChannel();
    channel.port1.start();
    channel.port2.start();

    const host = createSchedulerWorkerHost(channel.port2, {
      namespace: ns,
      storage,
      lockManager: locks,
    });
    const client = new TabCronClient({ namespace: ns, worker: channel.port1 });

    let observedPayload: unknown = null;
    host.registerHandler('secure-agent', async (ctx) => {
      observedPayload = ctx.payload;
      await ctx.saveCheckpoint({ step: 1, secretNote: 'in-worker-only' });
    });

    const unlocked = await client.unlockWithPassphrase('enterprise-sso-derived-secret', {
      keyId: 'sso-2026-12',
      iterations: 10_000,
    });
    expect(unlocked.keyId).toBe('sso-2026-12');

    await client.addJob({
      id: 'sso-job',
      name: 'SSO Encrypted Job',
      handler: 'secure-agent',
      schedule: { type: 'interval', ms: 60_000 },
      encryptPayload: true,
      encryptCheckpoints: true,
      payload: { apiToken: 'tok-sso-only' },
    });

    // Verify NO CryptoKey was written to IndexedDB keys store for sso-2026-12
    expect(await storage.getKey(`tabcron:key:${ns}:sso-2026-12`)).toBeUndefined();

    const rawJob = await storage.getJob('sso-job');
    expect((rawJob?.payload as EncryptedBlob).keyId).toBe('sso-2026-12');

    await client.triggerJob('sso-job');
    expect(observedPayload).toEqual({ apiToken: 'tok-sso-only' });

    const rawCp = await storage.getCheckpoint('sso-job');
    expect((rawCp?.state as EncryptedBlob).keyId).toBe('sso-2026-12');

    // Rotate passphrase key via Worker RPC and verify old checkpoint still decrypts!
    await client.rotateKey({
      newKeyId: 'sso-2027-01',
      passphrase: 'next-quarter-sso-secret',
      iterations: 10_000,
    });

    let resumedStep = 0;
    host.registerHandler<unknown, { step: number }>('secure-agent', async (ctx) => {
      const cp = await ctx.getCheckpoint();
      resumedStep = cp?.step ?? 0;
      await ctx.saveCheckpoint({ step: resumedStep + 1 });
    });

    await client.triggerJob('sso-job');
    expect(resumedStep).toBe(1);

    // Checkpoint is now re-encrypted under the rotated keyId
    const updatedCp = await storage.getCheckpoint('sso-job');
    expect((updatedCp?.state as EncryptedBlob).keyId).toBe('sso-2027-01');

    await client.dispose();
    await host.dispose();
    channel.port1.close();
    channel.port2.close();
  });
});
