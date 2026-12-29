# ADR 0009: v2.0.0 Namespaced IndexedDB v4, Non-Blocking Fenced Dispatch, and Verified Passphrase Vault

- **Status:** Accepted
- **Date:** 2026-12-28

## Context

An adversarial review of TabCron `v1.0.1` uncovered 26 concurrency, isolation, retry, and passphrase-security defects across the core scheduler, storage, crypto, and client layers:

1. **Tick head-of-line stalling & false wake drift (`F01`, `F22`):** `tick()` held `this.ticking = true` until its entire batch of handlers settled, allowing a single 5-minute agent to block 15-second heartbeats and trigger false `scheduler:woke` alerts.
2. **Lifecycle & double-execution races (`F02`, `F03`, `F04`, `F24`):** `stop()` nulled `leaderAbortSignal` before queued jobs checked it; `stop()` → `start()` let the old election's `.finally()` wipe out the new election; `executeJob()` did not recheck `nextRunAt <= scheduledAt` under the state lock; and a transient storage error at leader promotion terminated scheduling in that tab.
3. **Cross-namespace job leakage (`F05`, `F06`):** Locks and `BroadcastChannel` were namespaced, but `TabCronStorage` defaulted to a single shared database without a `namespace` field on jobs.
4. **Reload resets & zombie handler corruption (`F07`–`F10`):** Re-calling `addJob()` on page reload unpaused paused jobs and reset interval timers; timed-out handlers that ignored `AbortSignal` released the per-job Web Lock early and could overlap their own retry, overwrite checkpoints, or recreate checkpoints for deleted jobs.
5. **Retry, recovery & passphrase invariants (`F11`–`F19`, `F21`, `F23`, `F25`, `F26`):** Clean `stop()` counted as a failure; `catch_up` burned retries without backoff; run-history errors failed succeeded jobs; tab-crash loops retried forever; paused manual runs recovered as active; `unlockWithPassphrase()` accepted wrong passphrases; reloads silently fell back to an on-disk IndexedDB key; locked jobs burned retries before unlock; cross-tab `rotateKey()` did not notify the leader; standby `TabCronClient.subscribe()` missed leader events; `saveCheckpoint()` lacked quota recovery; `timeoutMs > 2^31-1` overflowed `setTimeout`; and `triggerJob()` hit the 30s control-plane RPC timeout.

## Decision

Promote to **`v2.0.0`** with the following architectural changes:

1. **IndexedDB v4 with Dual Namespace Isolation (`src/storage/db.ts`):**
   - Bump `DB_VERSION` to `4` and add a `namespace` index on `jobs`.
   - Default non-`"default"` namespaces to an isolated database (`tabcron_db_<namespace>_v4`) via `defaultDbNameForNamespace(namespace)` when callers omit `options.storage`.
   - Scope all `SchedulerEngine` reads, queries, mutations, and orphan recovery sweeps to `this.namespace` even when multiple engines intentionally share one `TabCronStorage` instance.
2. **Non-Blocking Per-Job Dispatch + `waitForIdle()` (`src/core/scheduler.ts`):**
   - Make `tick()` strictly scan and dispatch newly due jobs into an engine-wide bounded concurrency pool (`activeJobDispatches`, capped by `maxConcurrentJobs`), releasing `this.scanning` immediately so slow jobs never stall subsequent ticks or cause false `scheduler:woke` alerts.
   - Add `SchedulerEngine.waitForIdle()` for callers and tests that need to drain in-flight executions.
3. **Run-ID Fencing & Zombie Lock Retention (`src/core/leader-election.ts`, `src/core/scheduler.ts`):**
   - Add `LeaderElection.acquireJobLock()` returning an async `release()` handle. When a handler times out while ignoring `AbortSignal`, `executeJob()` clears `activeRunId` and reports timeout immediately while keeping `tabcron:job:<ns>:<jobId>` held until the underlying handler promise actually settles.
   - Persist `activeRunId` and `previousStatus` on `StoredJobRecord`; fence `saveCheckpoint()`, `clearCheckpoint()`, and status commits under `tabcron:jobstate:<ns>:<jobId>` by matching `activeRunId`.
   - Recheck `nextRunAt <= scheduledAt` under the state lock on start, and preserve live status/timing in `addJob()` across page reloads unless `overwrite: true` is passed.
4. **Verified Passphrase Vault & Cross-Tab Key Sync (`src/core/crypto.ts`, `src/core/scheduler.ts`):**
   - Upgrade default `PBKDF2-HMAC-SHA256` iterations from `310,000` to **`600,000`** per current OWASP guidance while persisting per-key `{ salt, iterations, verifier }` in `meta`.
   - Reject wrong passphrases immediately by decrypting `verifier`, persist `keyMode = 'passphrase'` so reloads never fall back to on-disk IndexedDB keys, defer due encrypted jobs cleanly while locked, and sync `rotateKey()` across tabs via `meta` + `BroadcastChannel`.
5. **Client Standby Event Mirroring & Worker Entry Exports (`src/client.ts`, `src/worker/scheduler-worker.ts`):**
   - Forward deduplicated cross-tab `BroadcastChannel` job/crypto/storage events directly into `TabCronClient.subscribe()`.
   - Exempt `triggerJob()` from the 30s control-plane `rpcTimeoutMs` (relying on the job's own safe chunked `timeoutMs`).
   - Re-export `TabCronStorage`, `DEFAULT_DB_NAME`, `defaultDbNameForNamespace`, and `TabCronCrypto` from `tabcron/worker`.

## Consequences

### Positive
- Eliminates all 26 concurrency, isolation, retry, fencing, and cryptographic edge-case defects verified by `tests/review-findings.test.ts` (104 Vitest tests + 30 cross-browser Playwright E2E tests).
- Makes reload-time `addJob()` safe by default and prevents zombie handlers from corrupting checkpoints or overlapping retries.
- Aligns PBKDF2 defaults with OWASP (`600,000` iterations) and browser support docs with MDN (`Chrome 80+ / Edge 80+ / Firefox 114+ / Safari 15.4+` for module workers).

### Negative / Trade-offs
- **Breaking (`v2.0.0`):** Direct callers of `SchedulerEngine.tick()` that previously assumed `await engine.tick()` waited for slow handlers to finish should call `await engine.waitForIdle()` if they want to drain in-flight jobs.
- **Breaking (`v2.0.0`):** Calling `addJob()` with an existing `id` now preserves live `status` and unchanged `nextRunAt` across reloads; callers wanting destructive reset must pass `overwrite: true`.
- **Schema bump:** IndexedDB upgrades seamlessly from v3 → v4 by adding the `namespace` index on `jobs`.

## Alternatives Considered

- **Namespace isolation via DB name only (without a `namespace` field on jobs):** Would fail when two engines explicitly pass the same `TabCronStorage` instance. Implementing both per-namespace default DB names and a `namespace` field/index eliminates leakage in both configurations.
- **Keep blocking `tick()` for backward compatibility:** Leaves the scheduler vulnerable to head-of-line stalling across ticks and false `scheduler:woke` alerts whenever any long-running AI agent job executes.
