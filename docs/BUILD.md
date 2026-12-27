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

1. Ensure `npm test`, `npm run typecheck`, and `npm run build` all pass cleanly.
2. Verify all significant decisions have Accepted ADRs in `docs/adr/` and are listed in `docs/adr/README.md`.
3. Move entries under `## [Unreleased]` in `CHANGELOG.md` into a new versioned heading with release date.
4. Bump `version` in `package.json`, tag the release, and publish with `npm publish`.
