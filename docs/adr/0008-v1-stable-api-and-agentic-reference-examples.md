# ADR 0008: Promote TabCron to v1.0.0 Stable API and Ship Agentic AI Reference Examples

- **Status:** Accepted
- **Date:** 2026-12-27

## Context

TabCron v0.1.0 completed all core and enterprise-hardening capabilities—Dedicated Web Worker RPC, Web Locks leader election and per-job locking, IndexedDB v3 persistence with atomic cascade deletion and quota self-healing, versioned AES-256-GCM encryption with zero-downtime `rotateKey()` and in-worker `unlockWithPassphrase()`, structured logging, dead-letter callbacks, wake-drift telemetry, zero `npm audit` CVEs, and green CI across Chromium, Firefox, and WebKit.

Users adopting TabCron for agentic AI workflows additionally requested concrete architectural blueprints and runnable interactive reference applications demonstrating how these primitives compose in production (enterprise portal copilots, crash-resilient multi-stage deep research loops, and local-first privacy/compliance second-brain agents), alongside a formal `1.0.0` release.

## Decision

1. **Promote the public TypeScript API (`tabcron` and `tabcron/worker`) to `1.0.0`**, adopting strict Semantic Versioning (SemVer 2.0.0) stability guarantees for exported types, `TabCronClient`, `SchedulerEngine`, `createSchedulerWorkerHost`, `TabCronStorage`, `TabCronCrypto`, `LeaderElection`, and IndexedDB schema version `3`.
2. **Ship three detailed Agentic AI use-case guides under `docs/use-cases/`** covering architecture diagrams, threat models, configuration choices, and enterprise rollout checklists.
3. **Ship a dedicated interactive Agentic AI Examples Studio under `examples/`** (served on port `4174` via `vite.examples.config.ts`), backed by pure, TDD-tested handler modules (`examples/agents/`) and verified by cross-browser Playwright E2E tests (`e2e/examples-live.spec.ts`) in GitHub Actions CI.
4. **Keep `examples/` and `demo/` excluded from the published npm package** (`package.json` `"files"` remains `["dist", "README.md", "CHANGELOG.md"]`) so downstream library consumers incur zero bundle bloat.

## Consequences

### Positive
- Establishes a clear SemVer stability contract for enterprise teams adopting TabCron in production.
- Gives engineers both copy-paste architectural documentation and live interactive sandboxes verified across Chromium, Firefox, and WebKit on every commit.
- Keeps the published `tabcron` npm artifact minimal (2 runtime dependencies, zero demo/example code).

### Negative / Trade-offs
- Breaking public API or IndexedDB schema changes after `1.0.0` require a major version bump (`2.0.0`) and documented migration path.
- Field-specific browser edge cases (such as enterprise MDM policy drift or Safari Private Browsing storage limits) have been mitigated architecturally and verified in CI, but long-duration real-world enterprise soak testing will continue through `1.x` patch/minor releases.

## Alternatives Considered

- **Remain on `0.x` until after multi-week field soak:** Safer for rapid breaking API churn, but delays giving early enterprise adopters a stable SemVer baseline once the core public surface and IndexedDB v3 schema have already converged.
- **Embed all 3 agentic examples inside `demo/`:** Would clutter the focused low-level TabCron Console debugger; separating `demo/` (scheduler operations console) and `examples/` (end-to-end agentic AI blueprints) keeps both interfaces clear and independently testable.
