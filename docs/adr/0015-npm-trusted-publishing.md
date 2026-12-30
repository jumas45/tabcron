# ADR 0015: Publish to npm from the Release Workflow with Trusted Publishing

- **Status:** Accepted
- **Date:** 2026-12-30

## Context

The Release workflow created the tag and GitHub release, but publishing to npm was a separate manual step with a login and a second approval. The two could drift apart: v2.0.3 was tagged before it was on npm.

## Decision

The Release workflow also publishes to npm, using npm trusted publishing (OIDC). The package is built in a job without write access, before the tag is created. A separate job publishes that file. It is the only job with `id-token: write`, and it runs no project or dependency code.

## Consequences

### Positive
- One manual run releases to both GitHub and npm, after the full CI.
- No npm token is stored.

### Negative / Trade-offs
- Anyone who can run the Release workflow on `main` can publish to npm.
- Publishing happens last, so npm can fail after the tag exists. "Re-run failed jobs" recovers from that.
- It needs a one-time setup on npmjs.com, which cannot be tested before the first release that uses it.

## Alternatives Considered

- **npm token in GitHub secrets:** a long-lived credential that can leak and must be rotated.
- **Keep publishing by hand:** needs two approvals per release and allows drift.
