# ADR 0005: Vite Demo Console and Playwright Multi-Tab E2E Verification

- **Status:** Accepted
- **Date:** 2026-12-27

## Context

Unit tests with `fake-indexeddb` and an in-memory `FakeLockManager` verify TabCron's state machine deterministically, but they cannot prove real browser engine behavior for cross-tab Web Locks release on abrupt tab close, Dedicated Web Worker module bundling, native IndexedDB structured cloning of non-extractable `CryptoKey` and `EncryptedBlob` values, or `BroadcastChannel` delivery across separate browsing contexts.

## Decision

1. Ship a standalone vanilla TypeScript + Vite browser console under `demo/` (configured via root `vite.demo.config.ts`) that runs `TabCronClient` against a real Dedicated Web Worker (`demo/worker.ts`) and exposes an unredacted raw IndexedDB encryption inspector.
2. Parameterize the demo's Web Locks namespace, IndexedDB database name, and tick interval via URL query parameters (`?ns=...&db=...&tick=...`) so multi-tab Playwright tests share a namespace across tabs within a test while remaining isolated across test cases.
3. Run end-to-end multi-tab failover and at-rest encryption tests in real Chromium/Chrome via `@playwright/test` (`e2e/multi-tab-failover.spec.ts`), automatically serving the demo through Playwright's `webServer` hook.

## Consequences

### Positive
- Proves Web Locks failover, zero-duplicate multi-tab execution, checkpoint resumption, `BroadcastChannel` mirroring, and AES-GCM IndexedDB storage inside a real browser engine.
- Provides a lightweight, zero-framework interactive dashboard for developers and enterprise evaluators.

### Negative / Trade-offs
- Adds `vite` and `@playwright/test` to `devDependencies` (zero impact on runtime package dependencies).
- Running E2E tests requires a Chromium/Chrome browser binary available locally or in CI.

## Alternatives Considered

- **Mock-only Vitest suite:** Misses real browser Web Locks teardown timing, worker module loading, and native IndexedDB `CryptoKey` cloning behavior.
- **React/Next.js demo app:** Unnecessary framework overhead for demonstrating a framework-agnostic TypeScript library.
