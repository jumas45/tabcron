# ADR 0011: IndexedDB v5 Namespace Keys and Legacy Migration

- **Status:** Accepted
- **Date:** 2026-12-29

## Context

ADR 0009 added a `namespace` field to jobs but kept `id` as the primary key, so two namespaces sharing a storage overwrote each other. It also described the v3 to v4 upgrade as seamless. It was not: v1 jobs have no namespace, so custom namespaces lost sight of them, and the new PBKDF2 default made v1 passphrase data unreadable.

## Decision

1. **Keys:** jobs and checkpoints use the key `[namespace, jobId]`. Runs carry a `namespace`. Database names escape special characters instead of replacing them.
2. **Upgrade in place:** the v5 upgrade rebuilds the stores inside one `versionchange` transaction, so an interrupted upgrade rolls back. Checkpoints and runs inherit the owner of their job.
3. **Jobs without an owner:** when an app passes its own storage, the first namespace to open it claims them. In v1's shared default database ownership is ambiguous, so a job moves only when an app registers the same ID and handler.
4. **Old databases are read at their existing version**, never upgraded, because another app on the origin may still use the old library.
5. **v1 passphrases:** a v1 vault is unlocked at 310,000 iterations unless the caller passes a count. The derived key is tested against existing encrypted data. With no data to test, the verifier is provisional and can be replaced.

## Consequences

### Positive
- Namespace isolation holds for stored data, not just locks.
- v1 users keep jobs, checkpoints, history, and encrypted data.

### Negative / Trade-offs
- v1 vaults stay at 310,000 iterations until the app calls `rotateKey()` with a passphrase.
- If two apps shared one v1 database through an explicit storage, the first to open it claims both sets of jobs.
- A vault already re-initialized by v2.0.0 at 600,000 iterations still cannot read its v1 data. That needs a manual fix.
- Tabs running older code must reload after the upgrade.
- Lock names join the namespace and job ID with `:`, so namespaces containing `:` can contend for a lock. Stored jobs are unaffected.

## Alternatives Considered

- **Prefixing job IDs with the namespace:** smaller change, but leaks the prefix into the public API.
- **Copying every unowned job into each namespace:** loses nothing, but runs jobs twice.
