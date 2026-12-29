# ADR 0013: Retry Occurrences and Collision-Free Names

- **Status:** Accepted
- **Date:** 2026-12-29

## Context

`nextRunAt` did two jobs: the scheduled time of an occurrence, and the time a retry becomes due. Setting a retry overwrote the occurrence, so `catch_up` lost its remaining runs and a late `skip` retry was judged a misfire. Separately, lock and key names joined their parts with `:` unescaped, so namespace `a` with job `b:c` collided with namespace `a:b` with job `c`.

## Decision

1. `retryFor` stores the occurrence a pending retry belongs to. `nextRunAt` stays the time the job is next due. A successful run, `resumeJob()`, or a new schedule clears it. This replaces the limit on partial `catch_up` failures accepted in ADR 0010.
2. All names are built by `scopedName()`, which escapes `:` and `%` in each part.
3. `triggerJob()` rejects when the job is already running.

## Consequences

### Positive
- A failure or crash never loses a missed occurrence that is still inside `maxCatchUpRuns`.
- Any string is safe as a namespace, job ID, or key ID.

### Negative / Trade-offs
- Callers of `triggerJob()` must handle rejection.

## Alternatives Considered

- **A separate `retryAt` field, leaving `nextRunAt` on the occurrence:** makes `nextRunAt` lie about when the job runs next, which UIs display.
- **Forbidding colons in names:** simpler, but rejects reasonable IDs such as `jira:sync`.
