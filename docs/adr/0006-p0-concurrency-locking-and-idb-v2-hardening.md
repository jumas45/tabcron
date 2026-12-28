# ADR 0006: P0 Concurrency, Namespaced Locking, and IndexedDB v2 Hardening

- **Status:** Accepted
- **Date:** 2026-12-27

## Context

A critical readiness audit of the v0.1.0 MVP uncovered eight concurrency, isolation, and persistence edge cases:
1. Serial execution in `tick()` caused head-of-line blocking when one slow job stalled unrelated due jobs.
2. A missing/unregistered handler threw outside the per-job error path and starved subsequent jobs in the same tick.
3. Completing a job wrote back a stale pre-run snapshot, risking overwriting `paused` back to `active` or resurrecting a deleted job.
4. Concurrent cold-start encrypted job creation across tabs raced on `getOrCreateCryptoKey()`, risking key overwrite and unreadable ciphertexts.
5. Per-job locks (`tabcron:job:<jobId>`) lacked namespace scoping, allowing collisions across independent namespaces on the same origin.
6. `SchedulerEngine.stop()` permanently closed `BroadcastChannel`, breaking event mirroring after a `stop()` → `start()` restart.
7. Timeouts aborted `ctx.signal` without racing `handler(ctx)`, letting unresponsive handlers hold locks indefinitely.
8. `deleteJob()` left orphaned run records in `runs`, and `getRunsForJob()` loaded all runs into memory to sort in JS.

## Decision

1. **Bounded concurrency:** Dispatch due jobs in `tick()` through a bounded concurrency pool (`maxConcurrentJobs`, default `4`), while keeping per-job `catch_up` iterations sequential.
2. **Handler isolation & preemptive timeouts:** Resolve handlers inside the per-job execution error boundary and race `handler(ctx)` against a `Promise.race` timeout rejector.
3. **Fresh re-read before post-run commit:** Re-fetch the current job record from IndexedDB before writing completion/failure state; abort commit if deleted, and preserve `paused` if paused mid-flight.
4. **Namespaced locks & atomic key initialization:** Scope per-job locks to `tabcron:job:<namespace>:<jobId>` and guard `getOrCreateCryptoKey()` with an exclusive Web Lock `tabcron:keyinit:<namespace>`.
5. **`stop()` vs `dispose()` lifecycle:** Keep `BroadcastChannel` reusable across `stop()` → `start()`, reserving permanent channel/listener teardown for `dispose()`.
6. **Capped jittered backoff:** Cap exponential retry delays at `maxRetryDelayMs` (default `60000` ms) with optional symmetric `retryJitterRatio` to avoid synchronized retry storms.
7. **IndexedDB schema v2:** Add compound index `byJobStartedAt: ['jobId', 'startedAt']` on `runs` for bounded descending cursor reads, and atomically cascade-delete matching `runs` inside `deleteJob()`.

## Consequences

### Positive
- Eliminates head-of-line blocking, stale-write job resurrection, cross-tab cold-start key corruption, and orphaned run storage leaks.
- Backwards-compatible v1 → v2 IndexedDB upgrade path handled automatically inside `upgrade()`.

### Negative / Trade-offs
- Slightly higher complexity in `SchedulerEngine.executeJob()` and `TabCronStorage` transactions.
- Opening an existing v1 database triggers a one-time v2 index creation upgrade across tabs (safely coordinated via `idb` `blocking` handlers).

## Alternatives Considered

- **Single-threaded serial tick loop:** Rejected because long-running AI agent loops routinely exceed seconds and would starve short heartbeat/sync jobs.
- **Unbounded `Promise.all` on all due jobs:** Rejected to avoid saturating browser worker memory or upstream API rate limits on wake-up bursts.
