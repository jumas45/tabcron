# ADR 0004: Dedicated Web Worker Tick Loop, Misfire Policies, and Crash-Recovery Sweeps

- **Status:** Accepted
- **Date:** 2026-12-27

## Context

Browser main threads suffer from UI jank when running heavy serialization/scheduling work, and browsers throttle background tab timers aggressively (`setTimeout`/`setInterval` clamped to 1s–60s+ or frozen when inactive). Furthermore, if the leader tab crashes mid-job, persisted job records can remain stuck in a `running` state indefinitely.

## Decision

1. **Off-main-thread execution:** Run the scheduler tick loop and job execution inside a Dedicated Web Worker (communicating with `TabCronClient` via typed `postMessage` RPC), while allowing the core `SchedulerEngine` to run directly in tests or custom environments via dependency injection.
2. **Wall-clock scheduling & misfire policies:** Always evaluate due jobs against wall-clock `Date.now()` (`nextRunAt <= now`) rather than trusting timer interval accuracy. When a tab wakes after being throttled or closed, apply the job's configured `misfirePolicy`:
   - `skip`: Advance `nextRunAt` to the next future occurrence without firing missed runs.
   - `run_once`: Execute once immediately and advance `nextRunAt` to the next future occurrence.
   - `catch_up`: Fire missed runs sequentially (bounded by a configurable safety cap) until caught up.
3. **Crash-recovery sweep on leader promotion:** Immediately upon acquiring the leader lock, scan IndexedDB for jobs with `status === 'running'`. For any job whose per-job lock (`tabcron:job:<jobId>`) is not held, record an aborted/recovered run and reset the job to `active` (respecting retry limits and misfire policy).
4. **Resumable agent loop checkpoints:** Expose `getCheckpoint()` and `saveCheckpoint()` inside `JobContext`, persisted (and optionally encrypted) in the `checkpoints` store so multi-step agent loops resume cleanly after leader failover.

## Consequences

### Positive
- Keeps the UI thread responsive during scheduling, encryption, and agent execution.
- Eliminates permanently wedged `running` jobs after sudden tab closures or browser crashes.
- Makes wall-clock behavior deterministic and easy to unit-test with injected clocks.

### Negative / Trade-offs
- Job handlers executed inside a Dedicated Web Worker cannot touch the DOM directly (they must use `fetch`, IndexedDB, Web Crypto, or message passing back to the main thread).
- Background tab freezing/discarding (Chrome Memory Saver / Edge Sleeping Tabs) still pauses execution while frozen until the tab wakes or IT exempts the origin via browser policy.

## Alternatives Considered

- **Main-thread `setInterval` loop:** Simpler setup, but risks UI jank and is harder to keep responsive when running multi-step agent loops.
- **Service Worker Periodic Background Sync:** Chromium-only, requires installed PWA engagement score, and fires at browser discretion (often <= once/day).
