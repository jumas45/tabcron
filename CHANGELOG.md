# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [2.0.3] - 2026-12-30

The library is unchanged from 2.0.2.

### Changed
- npm package description and keywords, so the package is easier to find in search.

## [2.0.2] - 2026-12-29

The library is unchanged from 2.0.1.

### Changed
- README: install from npm.

## [2.0.1] - 2026-12-29

The library is unchanged from 2.0.0.

### Added
- Examples Studio: demo 02 can watch real GitHub repositories for new and updated issues, with a health check that reports missed, repeated, overlapping, dropped, or stuck runs from its own log. The sample data mode is unchanged.

## [2.0.0] - 2026-12-29

### Breaking Changes
- **`setEncryptionKey()` argument order:** changed from `(keyId, key, options)` to `(key, keyId, makeActive)`.
- **Non-blocking `SchedulerEngine.tick()`:** `tick()` now scans and dispatches due jobs independently into an engine-wide bounded concurrency pool without awaiting slow handlers; call `await engine.waitForIdle()` to drain in-flight jobs in tests or shutdown flows (see ADR `0009`).
- **Reload-safe `addJob()`:** Calling `addJob()` with an existing `id` in the same namespace now preserves live `status`, unchanged `nextRunAt`, `lastRunAt`, and `consecutiveFailures` across page reloads. Pass `overwrite: true` to explicitly reset them.
- **Namespace isolation:** every namespace now has its own default database, and all queries and recovery sweeps are scoped to the engine's namespace.
- **IndexedDB schema v5:** jobs and checkpoints are keyed by `[namespace, jobId]`. Databases from earlier versions are discarded, not migrated.
- `TabCronStorage` methods that take a job ID accept an optional `namespace`, and throw if they are called without one and the ID exists in several.
- `triggerJob()` rejects when the job's key is locked instead of resolving without running.
- `triggerJob()` rejects when the job is already running instead of resolving without running (`H07`).
- **`stop()` ends runs immediately:** a run whose handler had not finished is treated as interrupted and runs again, even if the handler then returns normally (`J05`).

### Added
- `allowDeviceKey` option on `rotateKey()`.
- `npm run check:docs`, also run in CI: checks `docs/CLAIMS.md` and runs the README samples against the packed library.
- `maxCrashRecoveries` engine option: how many consecutive tab closures or crashes a job survives before it is dead-lettered (default: `maxRetries`, minimum 1).
- `SchedulerEngine.waitForIdle()`, `LeaderElection.acquireJobLock()`, `defaultDbNameForNamespace()`, and `DEFAULT_PBKDF2_ITERATIONS` (`600_000` per OWASP PBKDF2-HMAC-SHA256 guidance).
- Re-exported `TabCronStorage`, `DEFAULT_DB_NAME`, `defaultDbNameForNamespace`, and `TabCronCrypto` from the `tabcron/worker` entry point so README worker snippets compile directly.
- Automatic deduplicated cross-tab `BroadcastChannel` event forwarding inside `TabCronClient.subscribe()` for standby tabs.
- `prepare` and `prepublishOnly` scripts in `package.json` for reliable GitHub and npm installs.
- 26-test adversarial review verification suite (`tests/review-findings.test.ts`, F01–F26) and ADR `0009`.

### Fixed
- Calling `stop()` right after `start()` no longer leaks the leader lock, which blocked every tab until the first one closed (`J01`). An engine stopped during promotion no longer acts as leader (`J02`), and `LeaderElection` can restart straight away (`J03`).
- A stopped engine no longer fails, times out, or dead-letters a run (`J04`), or changes a job's schedule (`J06`).
- The first scan after `stop()` and `start()` is no longer skipped (`J16`).
- All key changes in a namespace share one lock and one transaction, so tabs cannot undo or half-apply each other's changes (`J07`, `J08`, `J09`, `J23`).
- A passphrase key can no longer replace a key the app supplied (`J15`), and a locked checkpoint always defers the job (`J12`).
- Running out of space only prunes the history of the namespace that hit the limit (`J10`).
- Manual runs of paused or failed jobs never put them back on schedule (`J11`, `J14`, `J17`).
- `TabCronStorage` queries for `default` find records stored without a namespace (`J13`).
- A `skip` job interrupted by `stop()` finishes that occurrence later (`J18`).
- The job lock is held until a stopped or timed-out run has saved its state, as a second safeguard against another tab acting on a half-finished run (`J28`).
- A handler that failed just before `stop()` is still recorded as failed (`tests/review-gemini-2.test.ts`, R5).
- A generated device key never reuses the ID of a passphrase or supplied key (`J26`), and the key mode and active key are always read together (`J27`).
- A disposed engine refuses manual runs (`J25`), and `dispose()` also waits for scans in progress (`J24`).
- `dispose()` waits for interrupted runs to save their state (`J21`) and never lets another tab overlap a handler that is still running (`J19`).
- A locked encryption key now defers a job before its handler starts, so a locked vault no longer re-runs side effects on every tick (`G01`).
- After another tab rotates the passphrase, the leader keeps writing with the passphrase key it already holds until the new one is unlocked there (`G02`).
- Due jobs queue for free slots, so locked or hung jobs no longer starve healthy ones (`G03`, `G04`) and `skip` jobs waiting for a slot are no longer dropped (`G05`).
- An interrupted `catch_up` resumes at the next occurrence instead of repeating finished ones (`G06`).
- Closing a tab mid-run no longer uses up retries or dead-letters a `maxRetries: 0` job (`G17`).
- The leader looks for jobs orphaned by other tabs every 30 seconds, not only when it is elected (`G18`).
- `stop()` cancels runs that are still starting (`G19`).
- Timing set by `addJob()` or `resumeJob()` during a run is kept when the run finishes (`G21`).
- The same job ID can now exist in several namespaces that share one `TabCronStorage` without overwriting jobs or exposing checkpoints and run history (`G07`, `G08`).
- Namespaces such as `team/a` and `team_a` no longer share a default database (`G09`).
- `rotateKey()` without a passphrase no longer moves a passphrase or caller-supplied key to a key stored on disk (`G13`).
- A key set with `setEncryptionKey()` is used for new writes even when a stored key exists (`G14`).
- Unlocking an older key with `makeActive: false` no longer blocks new encrypted writes (`G15`).
- `rotateKey()` refuses a key ID that already exists instead of destroying the old key (`G16`).
- The README Quick Start no longer waits for Firefox's storage permission prompt before starting the scheduler.
- `subscribe()` delivers each event once, whichever copy arrives first (`G20`).
- A failure or crash partway through `catch_up` keeps the remaining occurrences, and a late scan no longer drops the retry of a `skip` job (`H01`, `H02`, `H03`).
- Namespaces, job IDs, and key IDs that contain a colon no longer share locks, channels, or encryption keys (`H05`, `H06`).
- Decoupled per-job dispatch from `tick()` so slow jobs never stall subsequent ticks (`F01`) or cause false `scheduler:woke` drift alerts (`F22`).
- Fixed `stop()` queued-job cancellation (`F02`), rechecked `nextRunAt <= scheduledAt` under `withJobStateLock` (`F03`), and guarded `stop()` → `start()` election teardown by election instance identity (`F04`).
- Held per-job Web Locks via `acquireJobLock()` until timed-out zombie handlers settle (`F08`), and fenced `saveCheckpoint()`, `clearCheckpoint()`, and status commits by `activeRunId` (`F09`, `F10`).
- Exempted clean `stop()` / leader-loss aborts from failure counts and dead-lettering (`F11`), halted `catch_up` loops on first failure to honor retry backoff (`F12`), isolated `putRun()` history errors from succeeded job commits (`F13`), bounded repeated crash-recovery loops by `maxRetries` (`F14`), and restored crashed manual triggers of paused jobs back to `paused` (`F15`).
- Added AES-GCM passphrase verifier checks to reject wrong passphrases (`F16`), deferred locked encrypted jobs without burning retries (`F17`), prevented silent post-reload fallback to on-disk IndexedDB keys (`F18`), and synced cross-tab `rotateKey()` updates to the leader immediately (`F19`).
- Preserved terminal `failed` status on manual `triggerJob()` to avoid immediate double-runs (`F21`), wrapped `saveCheckpoint()` in `withQuotaRecovery()` (`F23`), made leader promotion resilient to transient storage errors (`F24`), added chunked safe timeouts for `timeoutMs > 2^31-1` (`F25`), and exempted `triggerJob()` from the 30s control-plane `rpcTimeoutMs` (`F26`).

### Changed
- Updated `AGENTS.md` with mandatory full verification commands, pre-code invariants, 10-point failure checklist, `docs/CLAIMS.md` proof rules, independent review policy, and Definition of Done report template.

## [1.0.1] - 2026-12-27

### Fixed
- Serialized `pauseJob()`, `resumeJob()`, `removeJob()`, and `executeJob()` start/finish status transitions under a short-lived namespaced per-job state lock (`tabcron:jobstate:<namespace>:<jobId>`) in `SchedulerEngine` so concurrent pause or delete operations can never be overwritten during a tick transition.
- Prevented job action buttons in the TabCron Demo Console (`demo/main.ts`) from detaching during rapid job ticks by switching `renderJobs()` to keyed in-place DOM patching and coalescing concurrent `refreshDashboard()` updates.

## [1.0.0] - 2026-12-27

### Added
- **Stable v1.0.0 API:** Promoted `tabcron` and `tabcron/worker` public APIs and IndexedDB v3 schema to SemVer `1.0.0` stability (see ADR `0008`).
- **Agentic AI Use-Case Documentation (`docs/use-cases/`):** Added in-depth architecture guides, security models, and production rollout blueprints for three real-world browser agentic AI patterns:
  1. [Zero-Backend Enterprise Portal Copilot](./docs/use-cases/01-enterprise-portal-copilot.md)
  2. [Crash-Resilient Deep Research Agent](./docs/use-cases/02-resumable-research-agent.md)
  3. [Local-First Compliance & Second Brain Agent](./docs/use-cases/03-local-first-compliance-brain.md)
- **Live Interactive Agentic AI Examples Studio (`examples/`):** Built a 3-tab browser studio (`npm run examples:dev` / `npm run examples:build`) backed by TDD-tested handler modules (`examples/agents/`) showcasing in-worker SSO passphrase unlock, 5-stage checkpointed research with simulated LLM HTTP 429 retry recovery, local PII/secret redaction with live AES-256-GCM key rotation, raw IndexedDB zero-plaintext inspection, and cross-tab `BroadcastChannel` mirroring.
- **Expanded Cross-Browser E2E & Unit Test Coverage:** Added `tests/examples-agents.test.ts` (77 total Vitest tests) and `e2e/examples-live.spec.ts` (27 total cross-browser Playwright E2E tests across Chromium, Firefox, and WebKit) and integrated `examples:build` into GitHub Actions CI.
- **README & ADR Updates:** Added a "Real-World Agentic AI Use Cases" section to `README.md` and recorded ADR `0008`.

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

[Unreleased]: https://github.com/jumas45/tabcron/compare/v2.0.3...HEAD
[2.0.3]: https://github.com/jumas45/tabcron/compare/v2.0.2...v2.0.3
[2.0.2]: https://github.com/jumas45/tabcron/compare/v2.0.1...v2.0.2
[2.0.1]: https://github.com/jumas45/tabcron/compare/v2.0.0...v2.0.1
[2.0.0]: https://github.com/jumas45/tabcron/compare/v1.0.1...v2.0.0
[1.0.1]: https://github.com/jumas45/tabcron/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/jumas45/tabcron/compare/v0.1.0...v1.0.0
[0.1.0]: https://github.com/jumas45/tabcron/releases/tag/v0.1.0
