# Architecture Decision Records

This directory tracks significant or hard-to-reverse architectural decisions for TabCron.

To add a new ADR, copy [`0000-template.md`](./0000-template.md) to the next numbered file, set `Status: Accepted`, and add a row to the table below.

| ADR | Title | Status | Date |
| :--- | :--- | :--- | :--- |
| [0001](./0001-runtime-dependencies-cron-schedule-and-idb.md) | Use `cron-schedule` and `idb` as Lightweight Runtime Dependencies | Accepted | 2026-12-27 |
| [0002](./0002-cross-tab-leader-election-via-web-locks.md) | Cross-Tab Leader Election and Per-Job Locking via Web Locks API | Accepted | 2026-12-27 |
| [0003](./0003-aes-gcm-encryption-and-non-extractable-key-storage.md) | AES-256-GCM Payload & Checkpoint Encryption with Non-Extractable IndexedDB Keys | Accepted | 2026-12-27 |
| [0004](./0004-worker-execution-and-crash-recovery-model.md) | Dedicated Web Worker Tick Loop, Misfire Policies, and Crash-Recovery Sweeps | Accepted | 2026-12-27 |
| [0005](./0005-vite-demo-console-and-playwright-multi-tab-e2e.md) | Vite Demo Console and Playwright Multi-Tab E2E Verification | Accepted | 2026-12-27 |
| [0006](./0006-p0-concurrency-locking-and-idb-v2-hardening.md) | P0 Concurrency, Namespaced Locking, and IndexedDB v2 Hardening | Accepted | 2026-12-27 |
| [0007](./0007-enterprise-key-rotation-observability-and-cross-browser-ci.md) | Enterprise Key Rotation, Observability, Quota Recovery, and Cross-Browser CI | Accepted | 2026-12-27 |
| [0008](./0008-v1-stable-api-and-agentic-reference-examples.md) | Promote TabCron to v1.0.0 Stable API and Ship Agentic AI Reference Examples | Accepted | 2026-12-27 |
| [0009](./0009-v2-namespaced-idb-v4-fenced-dispatch-and-passphrase-vault.md) | v2.0.0 Namespaced IndexedDB v4, Non-Blocking Fenced Dispatch, and Verified Passphrase Vault | Accepted | 2026-12-28 |
| [0010](./0010-queued-dispatch-key-preflight-and-crash-accounting.md) | Queued Dispatch, Key Preflight, and Separate Crash Accounting | Accepted | 2026-12-29 |
| [0011](./0011-idb-v5-namespace-keys.md) | IndexedDB v5 Namespace Keys | Accepted | 2026-12-29 |
| [0012](./0012-key-precedence-and-verified-documentation.md) | Key Precedence and Verified Documentation | Accepted | 2026-12-29 |
| [0013](./0013-retry-occurrences-and-collision-free-names.md) | Retry Occurrences and Collision-Free Names | Accepted | 2026-12-29 |
| [0014](./0014-interrupted-runs-and-serialized-key-changes.md) | Interrupted Runs and Serialized Key Changes | Accepted | 2026-12-29 |
| [0015](./0015-npm-trusted-publishing.md) | Publish to npm from the Release Workflow with Trusted Publishing | Accepted | 2026-12-30 |
