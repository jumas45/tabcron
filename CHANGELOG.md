# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.0] - 2026-12-27

### Added
- Initial project scaffold, `AGENTS.md` workflow rules, developer build docs, and foundational ADRs (`0001`–`0004`).
- `TabCronCrypto` AES-256-GCM encryption/decryption with fresh 12-byte IVs, native binary `EncryptedBlob` output, non-extractable key generation, and PBKDF2 passphrase derivation.
- `LeaderElection` cross-tab Web Locks leader election, graceful failover teardown, and non-blocking per-job locking (`withJobLock`, `isJobLocked`).
- `TabCronStorage` IndexedDB persistence layer (`idb`) with `jobs`, `runs`, `checkpoints`, `keys`, and `meta` stores plus run history pruning and versionchange cleanup.
- `SchedulerEngine` and wall-clock schedule evaluator (`cron-schedule`) with IANA timezones, misfire policies (`skip`, `run_once`, `catch_up`), per-job `AbortController` timeouts, exponential backoff retries, encrypted checkpoints, crash-recovery sweeps, and `BroadcastChannel` events.
- `TabCronClient` and `createSchedulerWorkerHost` typed Web Worker RPC bridge (plus direct mode and `requestPersistentStorage()` helper).
- Interactive Vite browser demo console (`demo/`) showing live leader/standby status, job scheduling, stateful checkpoints, cross-tab `BroadcastChannel` events, live key rotation, and a raw IndexedDB AES-GCM encryption inspector.
- Playwright multi-tab E2E test suite (`e2e/multi-tab-failover.spec.ts`) verifying real browser Web Locks failover, zero-duplicate execution, encrypted storage at rest, and cross-tab event streaming.
- Official GitHub `README.md` (with high-DPI console screenshots and Enterprise Production Setup guide), MIT `LICENSE`, and ADRs `0005`–`0007`.
- Bounded concurrent job execution (`maxConcurrentJobs`), capped exponential retry backoff (`maxRetryDelayMs`), optional retry jitter (`retryJitterRatio`), and explicit `SchedulerEngine.dispose()` lifecycle separation.
- Key versioning (`EncryptedBlob.keyId`), zero-downtime key rotation (`rotateKey`), IndexedDB v3 `meta` store, and in-worker PBKDF2 passphrase/SSO unlock (`unlockWithPassphrase`) over typed Worker RPC.
- Structured logging (`TabCronLogger`), dead-letter callbacks & events (`onDeadLetter`, `job:dead_letter`), wake-drift telemetry (`scheduler:woke`), `QuotaExceededError` emergency run pruning (`pruneOldestRuns`, `storage:quota_recovered`), and `TabCronClient.getStorageEstimate()`.
- Cross-browser Playwright E2E test matrix (Chromium, Firefox, WebKit) and GitHub Actions CI workflow (`.github/workflows/ci.yml`) with zero `npm audit` vulnerabilities (`vitest@5`, `vite@8`, `tsup@9`).

### Fixed
- Prevented head-of-line blocking in `SchedulerEngine.tick()` by dispatching due jobs concurrently up to `maxConcurrentJobs`.
- Isolated missing/unregistered handler errors inside `executeJob()` so one broken job cannot starve other due jobs in the same tick.
- Eliminated stale-write job resurrection and pause overwrites by re-reading the latest job record from IndexedDB before committing post-run state.
- Serialized cold-start AES-GCM key initialization across tabs via an exclusive Web Lock (`tabcron:keyinit:<namespace>`).
- Scoped per-job Web Locks by namespace (`tabcron:job:<namespace>:<jobId>`) to prevent collisions across independent namespaces on the same origin.
- Kept `BroadcastChannel` active across `stop()` → `start()` restarts while reserving permanent teardown for `dispose()`.
- Preempted unresponsive handlers that ignore `AbortSignal` by racing `handler(ctx)` against the timeout via `Promise.race`.
- Upgraded IndexedDB with a compound `byJobStartedAt` cursor index for bounded newest-first run queries and atomic cascade deletion of runs inside `deleteJob()`.

[Unreleased]: https://github.com/jumas45/tabcron/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/jumas45/tabcron/releases/tag/v0.1.0
