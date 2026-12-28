# Build, Run, and Test Guide

## Prerequisites

- **Node.js** 22+ (provides built-in Web Crypto API and `BroadcastChannel` for Vitest tests)
- **npm** 10+

## Install Dependencies

```bash
npm install
```

## Run Tests

TabCron follows strict red-green-refactor TDD (see `AGENTS.md`). Run the full Vitest suite with:

```bash
npm test
```

For interactive watch mode during development:

```bash
npm run test:watch
```

## Run Live Browser Demo Console

Starts the Vite dev server for the interactive browser dashboard (Dedicated Web Worker, Web Locks leader election, `BroadcastChannel` sync, and raw IndexedDB AES-GCM inspector) on `http://127.0.0.1:4173`:

```bash
npm run demo:dev
```

Build the static production demo bundle into `demo/dist/`:

```bash
npm run demo:build
```

## Run Playwright Cross-Browser Multi-Tab E2E Tests

Install browser engines once (if not already present):

```bash
npx playwright install chromium firefox webkit
```

Run the 18-test cross-browser suite (Chromium, Firefox, and WebKit) covering Web Locks leader election, leader crash failover, checkpoint resumption, AES-256-GCM at-rest verification, live key rotation, and `BroadcastChannel` event mirroring:

```bash
npm run test:e2e
```

Playwright automatically launches the Vite demo server via `playwright.config.ts` and uses `/usr/bin/google-chrome` for the `chromium` project when present (falling back to Playwright's bundled Chromium otherwise).

## Security Audit

```bash
npm audit
```

## Typecheck

```bash
npm run typecheck
```

## Build Library Bundles

Builds ESM (`.js`), CommonJS (`.cjs`), source maps, and TypeScript declarations (`.d.ts`) into `dist/` for both the main entry (`tabcron`) and worker entry (`tabcron/worker`):

```bash
npm run build
```

## Release Checklist

1. Ensure `npm audit` (0 vulnerabilities), `npm test`, `npm run test:e2e` (Chromium + Firefox + WebKit), `npm run typecheck`, `npm run build`, and `npm run demo:build` all pass cleanly.
2. Verify all significant decisions have Accepted ADRs in `docs/adr/` and are listed in `docs/adr/README.md`.
3. Move entries under `## [Unreleased]` in `CHANGELOG.md` into a new versioned heading with release date.
4. Bump `version` in `package.json`, tag the release, and publish with `npm publish`.
