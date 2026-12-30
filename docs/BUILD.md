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

## Run Live Agentic AI Examples Studio

Starts the Vite dev server for the interactive 3-use-case Agentic AI Examples Studio (Enterprise Portal Copilot, Crash-Resilient Deep Research Agent, and Local-First Compliance Brain) on `http://127.0.0.1:4174`:

```bash
npm run examples:dev
```

Build the static production Examples Studio bundle into `examples/dist/`:

```bash
npm run examples:build
```

## Run Playwright Cross-Browser Multi-Tab E2E Tests

Install browser engines once (if not already present):

```bash
npx playwright install chromium firefox webkit
```

Run the cross-browser suite (each spec in Chromium, Firefox, and WebKit) covering the v1 database upgrade, Web Locks leader election, leader crash failover, checkpoint resumption, AES-256-GCM at-rest verification, live key rotation, `BroadcastChannel` event mirroring, DOM control stability under rapid ticks, all three live Agentic AI Examples Studio flows, and the live GitHub demo with a stand-in for GitHub:

```bash
npm run test:e2e
```

Playwright automatically launches both the Vite demo server (`4173`) and Examples Studio server (`4174`) via `playwright.config.ts` and uses `/usr/bin/google-chrome` for the `chromium` project when present (falling back to Playwright's bundled Chromium otherwise).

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

## Check Documentation

Checks that every row in `docs/CLAIMS.md` names proof that exists, type-checks every README sample against the packed library, and runs the Quick Start samples in Chromium. It builds the library itself.

```bash
npm run check:docs
```

## Long-Run Test

Runs the live GitHub demo for hours in a real browser. Along the way it closes and reloads tabs, goes offline, freezes the whole browser (close to a computer going to sleep) and crashes it. Then the demo's health check must find no missed, repeated, overlapping, dropped or stuck runs.

On GitHub, open **Actions > Long Run > Run workflow**. It also runs on pull requests that change the test or the health check. Each job log ends with a `RESULT` line.

To try the test itself on Linux for a few minutes, without calling GitHub:

```bash
SOAK_FAKE_GITHUB=1 SOAK_MINUTES=30 npx playwright test -c playwright.soak.config.ts
```

It does not cover a computer that really sleeps, or a browser slowing down background tabs.

## Release Checklist

1. Ensure `npm audit` (0 vulnerabilities), `npm test`, `npm run test:e2e` (Chromium + Firefox + WebKit), `npm run typecheck`, `npm run build`, `npm run check:docs`, `npm run demo:build`, and `npm run examples:build` all pass cleanly.
2. Verify all significant decisions have Accepted ADRs in `docs/adr/` and are listed in `docs/adr/README.md`.
3. Move entries under `## [Unreleased]` in `CHANGELOG.md` into a new versioned heading with release date.
4. Raise the version with `npm version <version> --no-git-tag-version`, which updates `package.json` and `package-lock.json`. Merge this and the changelog into `main` through a PR.
5. On GitHub, open **Actions > Release > Run workflow** and keep the branch on `main`. It checks the version and changelog, runs the full CI, builds the npm package, creates the tag and the GitHub release with that version's changelog section as notes, and publishes the package to npm. A version like `2.1.0-beta.1` goes to the npm tag `next`, not `latest`. It refuses a version that already exists or is not newer than every existing one, and it never moves a tag.
6. If only the **Publish to npm** job fails because of npm or its setup, fix that and use **Re-run failed jobs** on that run, within 30 days. It succeeds without publishing again if npm already has the package. If the cause is in this repository, a re-run still uses the old commit, so release a new patch version instead.

### npm trusted publishing (one-time setup)

The Release workflow signs in to npm with a short-lived GitHub identity. No npm token is stored. On npmjs.com, open the package's **Settings > Trusted publishing**, add **GitHub Actions**, and enter:

- Organization or user: `jumas45`
- Repository: `tabcron`
- Workflow filename: `release.yml`
- Environment name: leave empty
- Allowed actions: turn on `npm publish`. New setups allow only `npm stage publish` by default.

These values are case-sensitive, and npm does not check them until the first publish. To change them, delete the setup and add it again.

Anyone with write access to the repository can publish through this setup, because they can run a changed workflow from any branch. To limit it to `main`, create a GitHub environment that allows only `main`, set it on the `npm` job, and enter its name on npmjs.com.

npm removes the setup if nothing is published through it within 2 days, so add it on the day of a release. See the [npm documentation](https://docs.npmjs.com/trusted-publishers).
