import type { EncryptedBlob } from '../types';

const AES_ALGORITHM = 'AES-GCM';
const KEY_LENGTH = 256;
const IV_BYTE_LENGTH = 12; // 96-bit IV recommended for AES-GCM
export const DEFAULT_PBKDF2_ITERATIONS = 600_000;
const PBKDF2_ITERATIONS = DEFAULT_PBKDF2_ITERATIONS;

export function isEncryptedBlob(value: unknown): value is EncryptedBlob {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as Partial<EncryptedBlob>;
  const validKeyId =
    candidate.keyId === undefined ||
    (typeof candidate.keyId === 'string' && candidate.keyId.length > 0);
  return (
    candidate.alg === AES_ALGORITHM &&
    validKeyId &&
    candidate.iv instanceof Uint8Array &&
    candidate.iv.byteLength === IV_BYTE_LENGTH &&
    candidate.ciphertext instanceof ArrayBuffer
  );
}

export class TabCronCrypto {
  private readonly encoder = new TextEncoder();
  private readonly decoder = new TextDecoder();

  /**
   * Generates a non-extractable AES-GCM-256 CryptoKey suitable for storing in IndexedDB.
   */
  public static async generateKey(): Promise<CryptoKey> {
    return crypto.subtle.generateKey(
      { name: AES_ALGORITHM, length: KEY_LENGTH },
      false,
      ['encrypt', 'decrypt']
    );
  }

  /**
   * Derives a non-extractable AES-GCM-256 CryptoKey from a passphrase and salt via PBKDF2 (SHA-256).
   */
  public static async deriveKeyFromPassphrase(
    passphrase: string,
    salt: Uint8Array,
    iterations = PBKDF2_ITERATIONS
  ): Promise<CryptoKey> {
    const encoder = new TextEncoder();
    const baseKey = await crypto.subtle.importKey(
      'raw',
      encoder.encode(passphrase),
      'PBKDF2',
      false,
      ['deriveKey']
    );

    return crypto.subtle.deriveKey(
      {
        name: 'PBKDF2',
        salt: salt as BufferSource,
        iterations,
        hash: 'SHA-256',
      },
      baseKey,
      { name: AES_ALGORITHM, length: KEY_LENGTH },
      false,
      ['encrypt', 'decrypt']
    );
  }

  /**
   * Generates a cryptographically random salt for PBKDF2 key derivation.
   */
  public static generateSalt(length = 16): Uint8Array {
    return crypto.getRandomValues(new Uint8Array(length));
  }

  /**
   * Encrypts any JSON-serializable value with AES-256-GCM and a fresh 12-byte random IV.
   * Returns native binary fields (Uint8Array + ArrayBuffer) for structured-clone IndexedDB storage.
   */
  public async encryptJSON<T>(
    key: CryptoKey,
    data: T,
    keyId?: string
  ): Promise<EncryptedBlob> {
    const iv = crypto.getRandomValues(new Uint8Array(IV_BYTE_LENGTH));
    const plaintext = this.encoder.encode(JSON.stringify(data));

    const ciphertext = await crypto.subtle.encrypt(
      { name: AES_ALGORITHM, iv: iv as BufferSource },
      key,
      plaintext
    );

    return keyId !== undefined
      ? { alg: AES_ALGORITHM, keyId, iv, ciphertext }
      : { alg: AES_ALGORITHM, iv, ciphertext };
  }

  /**
   * Decrypts an EncryptedBlob back into its typed JSON value.
   * Rejects if the key is incorrect or the ciphertext/IV was tampered with.
   */
  public async decryptJSON<T>(key: CryptoKey, blob: EncryptedBlob): Promise<T> {
    if (blob.alg !== AES_ALGORITHM) {
      throw new Error(`TabCronCrypto: Unsupported algorithm "${String(blob.alg)}".`);
    }

    const plaintextBuffer = await crypto.subtle.decrypt(
      { name: AES_ALGORITHM, iv: blob.iv as BufferSource },
      key,
      blob.ciphertext
    );

    return JSON.parse(this.decoder.decode(plaintextBuffer)) as T;
  }
}
