# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- Initial project scaffold, `AGENTS.md` workflow rules, developer build docs, and foundational ADRs (`0001`–`0004`).
- `TabCronCrypto` AES-256-GCM encryption/decryption with fresh 12-byte IVs, native binary `EncryptedBlob` output, non-extractable key generation, and PBKDF2 passphrase derivation.
- `LeaderElection` cross-tab Web Locks leader election, graceful failover teardown, and non-blocking per-job locking (`withJobLock`, `isJobLocked`).
- `TabCronStorage` IndexedDB persistence layer (`idb`) with `jobs`, `runs`, `checkpoints`, and `keys` stores plus run history pruning and versionchange cleanup.
- `SchedulerEngine` and wall-clock schedule evaluator (`cron-schedule`) with IANA timezones, misfire policies (`skip`, `run_once`, `catch_up`), per-job `AbortController` timeouts, exponential backoff retries, encrypted checkpoints, crash-recovery sweeps, and `BroadcastChannel` events.
- `TabCronClient` and `createSchedulerWorkerHost` typed Web Worker RPC bridge (plus direct mode and `requestPersistentStorage()` helper).
- Interactive Vite browser demo console (`demo/`) showing live leader/standby status, job scheduling, stateful checkpoints, cross-tab `BroadcastChannel` events, and a raw IndexedDB AES-GCM encryption inspector.
- Playwright multi-tab E2E test suite (`e2e/multi-tab-failover.spec.ts`) verifying real browser Web Locks failover, zero-duplicate execution, encrypted storage at rest, and cross-tab event streaming.
