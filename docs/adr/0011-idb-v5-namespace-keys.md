# ADR 0011: IndexedDB v5 Namespace Keys

- **Status:** Accepted
- **Date:** 2026-12-29

## Context

ADR 0009 added a `namespace` field to jobs but kept `id` as the primary key, so two namespaces sharing a storage overwrote each other's jobs and could read each other's checkpoints and history. Database names replaced special characters, so `team/a` and `team_a` shared one database. TabCron has no production users yet, so there is no stored data to preserve.

## Decision

1. Jobs and checkpoints use the key `[namespace, jobId]`. Runs carry a `namespace`.
2. Database names escape special characters instead of replacing them.
3. `TabCronStorage` calls without a namespace throw when the job ID exists in several.
4. Opening a database from an earlier version deletes its contents and creates the v5 layout. There is no migration.

## Consequences

### Positive
- Namespace isolation holds for stored data, not just locks.
- No migration code to test and maintain.

### Negative / Trade-offs
- Development databases lose their jobs, checkpoints, history, and keys on upgrade.
- **Once TabCron has users, the next schema change needs a real migration.** The upgrade handler deletes everything, so it must be replaced before then.

## Alternatives Considered

- **Migrating v1 and v2.0.0 data:** built and tested in this pull request, then removed. It added about 250 lines, mostly to guess who owned v1 jobs, for data nobody has.
- **Prefixing job IDs with the namespace:** smaller change, but leaks the prefix into the public API.
