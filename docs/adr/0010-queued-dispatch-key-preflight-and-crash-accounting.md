# ADR 0010: Queued Dispatch, Key Preflight, and Separate Crash Accounting

- **Status:** Accepted
- **Date:** 2026-12-29

## Context

A second review of v2.0.0 found that the non-blocking dispatch from ADR 0009 introduced new failures:

1. `tick()` filled free slots from the oldest due jobs and stopped. Jobs that could not run (locked key, hung handler still holding its lock) took every slot on every tick, and jobs waiting past the misfire grace were judged late and skipped.
2. A locked key was discovered inside the handler. The job was then deferred with no backoff, so its side effects repeated on every tick.
3. An interrupted `catch_up` kept its original `nextRunAt`, so finished occurrences ran again.
4. Closing a tab mid-run counted as a handler failure.

## Decision

1. **Queue:** a scan queues every due job with the time it was first seen due. The queue drains whenever a slot frees up. Misfire policy is judged at first-seen time, so waiting for a slot is never a misfire.
2. **Key preflight:** the payload key and checkpoint keys are loaded before a run is claimed. Only this step can defer a job. A key error after the handler starts is an ordinary failure with backoff and a retry limit.
3. **Catch-up progress:** `nextRunAt` advances by one occurrence per successful run.
4. **Crash accounting:** `crashCount` is separate from `consecutiveFailures`, limited by `maxCrashRecoveries`, and reset when a run finishes.
5. **Orphan sweep:** the leader repeats crash recovery every 30 seconds. Recovery holds the job lock, so it cannot race a new run.

## Consequences

### Positive
- One bad job cannot stop others, and a locked vault costs nothing.
- A tab closed once mid-run never fails a job.

### Negative / Trade-offs
- After a passphrase rotation, a tab that has not unlocked the new passphrase keeps writing with the old one. To retire a leaked passphrase, reload or unlock every tab.
- `skip` jobs can start later than the grace window when the queue is long.
- If a run fails partway through `catch_up`, the job retries once and the remaining missed occurrences are dropped, as before.

## Alternatives Considered

- **Raising `maxConcurrentJobs`:** moves the starvation point without removing it.
- **Counting crashes as failures (ADR 0009):** simple, but ordinary tab closes then dead-letter healthy jobs.
