# ADR 0002: Cross-Tab Leader Election and Per-Job Locking via Web Locks API

- **Status:** Accepted
- **Date:** 2026-12-27

## Context

Users frequently open multiple tabs of the same enterprise web app or homepage simultaneously. Without cross-tab coordination, every open tab runs its own scheduler loop, causing duplicate job executions, race conditions on IndexedDB updates, and redundant LLM/API calls.

## Decision

Use the browser-native **Web Locks API (`navigator.locks`)** as the coordination mechanism:
1. **Origin-wide leader election:** Each `TabCron` instance requests an exclusive lock named `tabcron:leader:<namespace>`. Only the lock holder runs the scheduler tick loop. When the leader tab closes or crashes, the browser immediately releases the lock and promotes the next queued requester.
2. **Non-blocking per-job locks:** Before executing a job, the scheduler acquires `tabcron:job:<jobId>` with `{ mode: 'exclusive', ifAvailable: true }` to guarantee no overlapping runs of the same job.
3. **Cross-tab event mirroring:** Use `BroadcastChannel('tabcron:events:<namespace>')` so non-leader tabs receive live job lifecycle updates without polling IndexedDB.

## Consequences

### Positive
- Crash-safe, zero-heartbeat leader failover handled natively by the browser engine.
- Works consistently from both main-thread contexts and Dedicated Web Workers.
- Allows crash-recovery sweeps to inspect `navigator.locks.query()` and distinguish genuinely running jobs from orphaned `running` records.

### Negative / Trade-offs
- Requires modern browsers supporting Web Locks API (Chrome 69+, Firefox 96+, Safari 15.4+).
- Across leader failover, job delivery is at-least-once if a leader dies mid-execution; handlers should be idempotent or use checkpoints.

## Alternatives Considered

- **`localStorage` / `BroadcastChannel` heartbeat election:** Fragile under background tab timer throttling, slower failover, and unavailable in Web Workers (`localStorage`).
- **`SharedWorker`:** Not universally supported on Android Chrome and harder to bundle/debug across frameworks.
