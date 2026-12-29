# ADR 0012: Key Precedence and Verified Documentation

- **Status:** Accepted
- **Date:** 2026-12-29

## Context

v2.0.0 picked the write key from storage before looking at a key the app had supplied, and `rotateKey()` could silently move a passphrase vault to a key on disk or overwrite an existing key. Separately, the README had shipped an import that did not exist and claims that tests disproved.

## Decision

1. **Write key order:** a key supplied by the app, then the active key recorded in storage if this tab holds it, then the key this tab already uses. Passphrase mode only ever considers memory-only keys.
2. **Leaving a memory-only key is explicit:** `rotateKey()` without a passphrase needs `allowDeviceKey: true`.
3. **Key IDs are never reused** for a different key.
4. **Docs are tested:** CI installs the packed library, type-checks every README sample, runs the Quick Start in all three browser engines, and checks that `docs/CLAIMS.md` points at real tests.

## Consequences

### Positive
- No code path moves a key to disk without the app asking for it.
- A broken README sample fails CI.

### Negative / Trade-offs
- `rotateKey()` now rejects in cases where it used to succeed.
- The claims check proves that a named test exists, not that it proves the claim. That still needs a reviewer.
- The Enterprise samples are type-checked but not run, because they depend on services the reader provides.

## Alternatives Considered

- **Warning instead of refusing:** rejected, because the key would already be on disk by the time anyone read the log.
