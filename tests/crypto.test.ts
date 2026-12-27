import { describe, it, expect } from 'vitest';
import { TabCronCrypto, isEncryptedBlob } from '../src/core/crypto';
import type { EncryptedBlob } from '../src/types';

describe('TabCronCrypto', () => {
  const cryptoHelper = new TabCronCrypto();

  it('generates a non-extractable AES-GCM-256 CryptoKey', async () => {
    const key = await TabCronCrypto.generateKey();

    expect(key.extractable).toBe(false);
    expect(key.algorithm).toMatchObject({ name: 'AES-GCM', length: 256 });
    expect(key.usages).toContain('encrypt');
    expect(key.usages).toContain('decrypt');
  });

  it('generates random 16-byte salts by default', () => {
    const saltA = TabCronCrypto.generateSalt();
    const saltB = TabCronCrypto.generateSalt();

    expect(saltA).toBeInstanceOf(Uint8Array);
    expect(saltA.byteLength).toBe(16);
    expect(Array.from(saltA)).not.toEqual(Array.from(saltB));
  });

  it('derives a compatible AES-GCM key from identical passphrase and salt', async () => {
    const salt = TabCronCrypto.generateSalt();
    const keyA = await TabCronCrypto.deriveKeyFromPassphrase('enterprise-secret', salt, 10_000);
    const keyB = await TabCronCrypto.deriveKeyFromPassphrase('enterprise-secret', salt, 10_000);

    const encrypted = await cryptoHelper.encryptJSON(keyA, { token: 'abc-123' });
    const decrypted = await cryptoHelper.decryptJSON<{ token: string }>(keyB, encrypted);

    expect(decrypted).toEqual({ token: 'abc-123' });
  });

  it('derives incompatible keys when salts differ', async () => {
    const keyA = await TabCronCrypto.deriveKeyFromPassphrase(
      'enterprise-secret',
      TabCronCrypto.generateSalt(),
      10_000
    );
    const keyB = await TabCronCrypto.deriveKeyFromPassphrase(
      'enterprise-secret',
      TabCronCrypto.generateSalt(),
      10_000
    );

    const encrypted = await cryptoHelper.encryptJSON(keyA, { secret: true });
    await expect(cryptoHelper.decryptJSON(keyB, encrypted)).rejects.toThrow();
  });

  it('round-trips complex JSON payloads including large checkpoints without stack overflow', async () => {
    const key = await TabCronCrypto.generateKey();
    const payload = {
      cursor: '2026-12-27T12:00:00Z',
      step: 42,
      unicode: '日本語 🚀',
      largeContext: 'x'.repeat(200_000),
    };

    const blob = await cryptoHelper.encryptJSON(key, payload);
    const restored = await cryptoHelper.decryptJSON<typeof payload>(key, blob);

    expect(blob.alg).toBe('AES-GCM');
    expect(blob.iv).toBeInstanceOf(Uint8Array);
    expect(blob.iv.byteLength).toBe(12);
    expect(blob.ciphertext).toBeInstanceOf(ArrayBuffer);
    expect(restored).toEqual(payload);
  });

  it('uses a fresh 12-byte random IV on every encryption write', async () => {
    const key = await TabCronCrypto.generateKey();
    const data = { same: 'payload' };

    const blobA = await cryptoHelper.encryptJSON(key, data);
    const blobB = await cryptoHelper.encryptJSON(key, data);

    expect(Array.from(blobA.iv)).not.toEqual(Array.from(blobB.iv));
    expect(Array.from(new Uint8Array(blobA.ciphertext))).not.toEqual(
      Array.from(new Uint8Array(blobB.ciphertext))
    );
  });

  it('rejects decryption when using the wrong key', async () => {
    const keyA = await TabCronCrypto.generateKey();
    const keyB = await TabCronCrypto.generateKey();
    const blob = await cryptoHelper.encryptJSON(keyA, { apiKey: 'sk-test' });

    await expect(cryptoHelper.decryptJSON(keyB, blob)).rejects.toThrow();
  });

  it('rejects decryption when ciphertext is tampered with', async () => {
    const key = await TabCronCrypto.generateKey();
    const blob = await cryptoHelper.encryptJSON(key, { step: 1 });

    const tampered = new Uint8Array(blob.ciphertext.slice(0));
    tampered[0] = (tampered[0] ?? 0) ^ 0xff;

    await expect(
      cryptoHelper.decryptJSON(key, {
        alg: blob.alg,
        iv: blob.iv,
        ciphertext: tampered.buffer,
      })
    ).rejects.toThrow();
  });

  it('rejects blobs with an unsupported algorithm identifier', async () => {
    const key = await TabCronCrypto.generateKey();
    const fakeBlob = {
      alg: 'AES-CBC',
      iv: new Uint8Array(12),
      ciphertext: new ArrayBuffer(16),
    } as unknown as EncryptedBlob;

    await expect(cryptoHelper.decryptJSON(key, fakeBlob)).rejects.toThrow(/Unsupported algorithm/);
  });

  it('identifies valid EncryptedBlob shapes via isEncryptedBlob', async () => {
    const key = await TabCronCrypto.generateKey();
    const blob = await cryptoHelper.encryptJSON(key, { ok: true });

    expect(isEncryptedBlob(blob)).toBe(true);
    expect(isEncryptedBlob({ alg: 'AES-GCM' })).toBe(false);
    expect(isEncryptedBlob(null)).toBe(false);
    expect(isEncryptedBlob('plaintext')).toBe(false);
  });
});
