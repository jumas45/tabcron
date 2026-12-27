# ADR 0001: Use `cron-schedule` and `idb` as Lightweight Runtime Dependencies

- **Status:** Accepted
- **Date:** 2026-12-27

## Context

TabCron needs reliable cron expression parsing (including next-run calculation, leap years, and month-length edge cases) and structured IndexedDB storage with indexed queries and clean transaction lifecycle handling. Hand-rolling a cron parser and raw IndexedDB request/cursor boilerplate introduces subtle correctness bugs and high maintenance overhead for little bundle-size benefit.

## Decision

Adopt two small, focused, zero-dependency runtime packages:
- **`cron-schedule`**: For parsing 5-field (and optional 6-field) cron expressions and computing next/previous occurrences across wall-clock timestamps.
- **`idb`**: As a ~1 KB promise-based IndexedDB wrapper with full TypeScript schema typing (`DBSchema`), clean transaction promises, and `versionchange`/`blocked` lifecycle hooks.

Keep all other TabCron subsystems (Web Locks leader election, Web Crypto AES-GCM, scheduler loop, crash recovery, BroadcastChannel sync, and Worker RPC) dependency-free.

## Consequences

### Positive
- Eliminates cron edge-case bugs (e.g., 31st-of-month, leap years, step/range combinations).
- Strongly typed IndexedDB stores and indexes with minimal boilerplate and tiny bundle overhead.
- Easier testing with `fake-indexeddb` in Node/Vitest.

### Negative / Trade-offs
- TabCron has two small runtime dependencies rather than strictly zero dependencies.

## Alternatives Considered

- **Strict zero dependencies:** Writing a custom cron parser and raw `IDBRequest` wrapper increases bug surface area significantly (as observed in existing browser agent schedulers that only match the current minute without misfire calculation).
- **Heavy local-first databases (RxDB, Dexie, PGlite):** Too large and opinionated for a drop-in scheduling library.
