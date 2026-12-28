# ADR 0007: Enterprise Key Rotation, Observability, Quota Recovery, and Cross-Browser CI

- **Status:** Accepted
- **Date:** 2026-12-27

## Context

To meet enterprise security, operational, and QA requirements beyond a v0.1 beta, TabCron needed:
1. Zero-downtime AES-GCM key rotation (`keyId` tagging) and an in-worker passphrase/SSO unlock path that never persists derived key material to IndexedDB.
2. Structured logging (`TabCronLogger`), dead-letter callbacks (`onDeadLetter` / `job:dead_letter`), wake-drift detection (`scheduler:woke`) for sleeping-tab monitoring, and automatic `QuotaExceededError` recovery.
3. Zero `npm audit` vulnerabilities across both runtime and dev toolchains (`vitest`, `vite`, `tsup`).
4. Cross-browser verification across all three major browser engines (Chromium, Firefox, WebKit) enforced automatically in CI.

## Decision

1. **Key versioning & Worker unlock RPC:** Add optional `keyId` to `EncryptedBlob`, upgrade IndexedDB to schema v3 with a `meta` store (persisting only active key IDs and random PBKDF2 salts, never passphrases or derived keys), and expose `unlockWithPassphrase()` and `rotateKey()` on `SchedulerEngine`, `TabCronClient`, and the Worker RPC protocol. Decryption resolves keys by `blob.keyId ?? 'default'` across the in-memory keyring and IndexedDB `keys` store.
2. **Enterprise observability & quota resilience:** Inject optional `TabCronLogger`, `onDeadLetter`, and `quotaPruneBatchSize` into `SchedulerEngineOptions`; detect wake drift (`> 5x tickIntervalMs`) via `scheduler:woke`; wrap storage writes in `withQuotaRecovery()` calling `TabCronStorage.pruneOldestRuns()` on `QuotaExceededError`; and expose `TabCronClient.getStorageEstimate()`.
3. **Zero-CVE dev toolchain & cross-browser CI:** Upgrade `vitest` 5, `vite` 8, and `tsup` 9 (0 CVEs in `npm audit`), run Playwright multi-tab E2E tests across `chromium`, `firefox`, and `webkit`, and enforce all checks in `.github/workflows/ci.yml`.

## Consequences

### Positive
- Existing encrypted jobs and checkpoints remain decryptable across key rotations with zero downtime.
- Passphrase/SSO-derived keys stay strictly inside Web Worker memory (never written to IndexedDB).
- Storage quota spikes self-heal by pruning oldest run history instead of crashing jobs.
- Real cross-browser multi-tab failover, encryption, and `BroadcastChannel` behavior is proven across Chromium, Firefox, and WebKit on every PR.

### Negative / Trade-offs
- Passphrase-derived keys must be re-unlocked via `unlockWithPassphrase()` after a full tab reload (by design, so no secret material persists to disk).
- Cross-browser Playwright CI jobs take longer (~30s for 18 tests plus browser installation) than Chromium-only runs.

## Alternatives Considered

- **Re-encrypting every job synchronously during `rotateKey()`:** Rejected to keep rotation atomic and O(1); checkpoints and updated jobs re-encrypt lazily under the new active `keyId` while historical keys stay readable.
- **Keeping `vitest@2` / `vite@5`:** Rejected because enterprise SCA scanners block CI on the 3 critical `tinypool` and 3 moderate `esbuild`/`@vitest/mocker` CVEs.
