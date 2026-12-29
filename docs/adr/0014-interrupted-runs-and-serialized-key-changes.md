# ADR 0014: Interrupted Runs and Serialized Key Changes

- **Status:** Accepted
- **Date:** 2026-12-29

## Context

Independent review found 22 defects over three rounds. Most had two causes. After `stop()`, a run stayed half alive: its timeout could still fail the job, and a handler that returned early was recorded as a success. And key changes used two different locks and several transactions, so tabs could interleave or leave a half-finished change behind.

## Decision

1. **`stop()` ends a run at once.** Its state is restored and the occurrence stays due. A handler that had already returned or thrown counts as finished. Any other outcome is discarded.
2. **The job lock outlives the run.** It is released only after the run's state is saved and the handler has returned, including after `dispose()`. If the handler has already returned by then, the run waits for the release, so the job can be started again at once.
3. **One lock (`keyinit`) and one transaction per key change** in a namespace. Key mode and active key are also read in one transaction. A generated device key takes a fresh ID if the default one is taken.
4. **Manual runs never change whether a job is scheduled.** A paused or failed job keeps that status whatever happens.
5. **Quota recovery only deletes history of its own namespace.**

## Consequences

### Positive
- A stopped engine cannot change a job.
- Losing a tab during a key change leaves either the old state or the new one.

### Negative / Trade-offs
- A handler that finishes its work after `stop()` is run again. TabCron cannot tell that apart from an early return, and repeating work is safer than losing it.
- A handler that never returns blocks its job until its tab closes.
- A namespace with no history of its own cannot recover from a full disk caused by another.
- Unlocking a passphrase holds the key lock while the key is derived, which can take a few hundred milliseconds.

## Alternatives Considered

- **Letting handlers finish after `stop()`:** keeps completed work, but `stop()` could then take as long as the slowest handler.
