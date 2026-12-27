# ADR 0003: AES-256-GCM Payload & Checkpoint Encryption with Non-Extractable IndexedDB Keys

- **Status:** Accepted
- **Date:** 2026-12-27

## Context

Scheduled enterprise tasks and background AI agent loops often persist sensitive payloads (cursors, API tokens, prompt context, or intermediate agent state) in IndexedDB. Plaintext IndexedDB records are easily inspected via DevTools or local disk inspection, and naïve Base64 encoding via `String.fromCharCode(...bytes)` fails with stack overflow on large agent checkpoints.

## Decision

Encrypt sensitive job payloads and agent checkpoints at rest using the **Web Crypto API (`AES-GCM`, 256-bit keys)**:
- Generate a fresh, cryptographically random **12-byte (96-bit) IV** via `crypto.getRandomValues` on every encryption write.
- Store ciphertext and IV natively in IndexedDB as binary `EncryptedBlob` objects (`{ alg: 'AES-GCM', iv: Uint8Array, ciphertext: ArrayBuffer }`) via structured clone, avoiding Base64 expansion and call-stack limits.
- Support two key-provisioning strategies:
  1. **Auto-generated non-extractable `CryptoKey`** stored natively in the `keys` IndexedDB object store (zero-friction default; raw key bytes cannot be exported by JS).
  2. **Passphrase-derived `CryptoKey`** via `PBKDF2` (SHA-256, 310,000 iterations by default) with a random 16-byte salt for stronger at-rest protection when a user or enterprise SSO secret is available.

## Consequences

### Positive
- Authenticated encryption (AES-GCM) detects tampering and wrong-key decryption immediately.
- Native binary storage handles arbitrarily large checkpoints without stack overflow or 33% Base64 overhead.
- Works identically inside Dedicated Web Workers and the main thread.

### Negative / Trade-offs
- A non-extractable key stored in IndexedDB protects against casual inspection and key exfiltration, though an active XSS attacker in the same origin can still call `crypto.subtle.decrypt` with the key handle. Passphrase-derived keys kept only in memory mitigate that at the cost of UX.
- Encrypted payload fields cannot be indexed directly in IndexedDB.

## Alternatives Considered

- **Plaintext IndexedDB storage:** Unacceptable for enterprise credentials and sensitive agent memory.
- **Base64-encoded strings in `localStorage`:** Fails in Web Workers, limited to ~5 MB, and vulnerable to `String.fromCharCode` spread limits on large blobs.
