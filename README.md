# TabCron

[![CI](https://github.com/jumas45/tabcron/actions/workflows/ci.yml/badge.svg)](https://github.com/jumas45/tabcron/actions/workflows/ci.yml)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-0f766e.svg)](./LICENSE)
[![Runtime Dependencies](https://img.shields.io/badge/runtime%20deps-2%20(cron--schedule%2C%20idb)-18181b.svg)](./package.json)
[![Cross-Browser E2E](https://img.shields.io/badge/E2E-Chromium%20%C2%B7%20Firefox%20%C2%B7%20WebKit-059669.svg)](https://github.com/jumas45/tabcron/actions/workflows/ci.yml)
[![Security Audit](https://img.shields.io/badge/npm%20audit-0%20vulnerabilities-0f766e.svg)](https://github.com/jumas45/tabcron/actions/workflows/ci.yml)

**Zero-backend, client-side browser task scheduler and resumable background agent loop library.**

TabCron turns open browser tabs (such as an enterprise homepage or persistent web application) into a crash-safe, coordinated task runner using **Dedicated Web Workers**, the **Web Locks API**, **IndexedDB**, **BroadcastChannel**, and **Web Crypto API (AES-256-GCM)**—with zero server-side cron infrastructure required.

---

## Why TabCron?

Running recurring enterprise tasks or stateful multi-step AI agent loops in the browser usually fails in four predictable ways:

1. **Duplicate firing across tabs:** Every open tab runs its own `setInterval`, double-executing API calls and LLM runs.
2. **Main-thread UI jank:** Heavy serialization, scheduling, and agent loops freeze the page.
3. **Lost progress on reload or tab crash:** In-memory timers and agent state vanish when a tab closes or sleeps.
4. **Plaintext credentials in storage:** Storing API cursors, tokens, or agent memory unencrypted in `localStorage` or IndexedDB exposes sensitive data at rest.

TabCron solves all four in a single framework-agnostic TypeScript library.

---

## Architecture

```mermaid
flowchart LR
  subgraph T1["Browser Tab 1 (Leader)"]
    C1["TabCronClient"] <-->|"Typed postMessage RPC"| W1["Dedicated Web Worker\n(SchedulerEngine)"]
  end

  subgraph T2["Browser Tab 2 (Standby)"]
    C2["TabCronClient"] <-->|"Typed postMessage RPC"| W2["Dedicated Web Worker\n(Waiting on Lock)"]
  end

  W1 -->|"Exclusive Lock\ntabcron:leader:<ns>"| WL["Web Locks API\n+ Per-Job & Key-Init Locks"]
  W2 -.->|"Queued for Instant Failover"| WL

  W1 <-->|"jobs · runs · checkpoints · keys · meta\n(AES-256-GCM native binary blobs)"| IDB["IndexedDB (v5 · Namespaced)"]
  W1 -->|"Live TabCronEvents"| BC["BroadcastChannel\ntabcron:events:<ns>"]
  BC --> C1
  BC --> C2
```

### Core Capabilities

- **Cross-tab leader election & instant failover:** Uses `navigator.locks` (`tabcron:leader:<namespace>`) so exactly one tab runs the scheduler tick loop. If the leader tab closes or crashes, the browser immediately promotes the next waiting tab.
- **Non-blocking per-job dispatch & fenced locking:** Dispatches due jobs independently up to `maxConcurrentJobs` without slow jobs stalling faster ticks, guards execution with `tabcron:job:<namespace>:<jobId>` (held until timed-out handlers actually settle), and fences status/checkpoint writes by active `runId` under `tabcron:jobstate:<namespace>:<jobId>`.
- **Dedicated Web Worker isolation:** Keeps cron evaluation, encryption, retries, and agent loops completely off the main UI thread via typed `postMessage` RPC, with automatic standby-tab event mirroring in `TabCronClient.subscribe()`.
- **Wall-clock scheduling & misfire policies:** Powered by [`cron-schedule`](https://www.npmjs.com/package/cron-schedule) (with IANA timezone and DST support) plus fixed intervals. Handles background tab throttling with configurable `skip`, `run_once`, or bounded `catch_up` policies, and preserves live status/timing on reload-safe `addJob()`.
- **Crash-safe namespaced persistence & recovery sweeps:** Persists `jobs`, `runs`, `checkpoints`, `keys`, and `meta` in IndexedDB v5 via [`idb`](https://www.npmjs.com/package/idb) with per-namespace isolation, compound `[jobId, startedAt]` cursor index, atomic cascade deletion, TTL/count run pruning, and automatic `QuotaExceededError` recovery across jobs, runs, and checkpoints. On leader promotion, orphaned `running` jobs are recovered (preserving paused manual runs and bounding crash loops via `maxCrashRecoveries`), and the leader repeats that check every 30 seconds.
- **Verified encrypted agent loops with key rotation:** Exposes `ctx.getCheckpoint()`, `ctx.saveCheckpoint()`, and `ctx.clearCheckpoint()` encrypted at rest with **AES-256-GCM** (versioned `keyId`, fresh 12-byte random IV per write, native binary storage, cross-tab `rotateKey()`, and verified OWASP 600,000-iteration PBKDF2 `unlockWithPassphrase()` with locked-vault deferral and zero fallback to on-disk keys).
- **Enterprise resilience & observability:** Enforces `AbortController` + `Promise.race` timeout preemption (with safe chunked timers beyond 24.8 days), capped jittered exponential backoff, injectable structured logging (`TabCronLogger`), dead-letter callbacks (`onDeadLetter` / `job:dead_letter`), and accurate sleeping-tab wake-drift telemetry (`scheduler:woke`).

---

## Installation

Install directly from GitHub (`prepare` builds `dist/` automatically):

```bash
npm install github:jumas45/tabcron
```

*(Once published to the npm registry: `npm install tabcron`.)*

> **Browser requirements:** Module Web Workers (`new Worker(..., { type: 'module' })`) + Web Locks + IndexedDB + BroadcastChannel + Web Crypto require **`Chrome 80+`, `Edge 80+`, `Firefox 114+`, `Safari 15.4+`** (classic worker bundles support `Chrome 69+`, `Edge 79+`, `Firefox 96+`, `Safari 15.4+`).

---

## Quick Start

### 1. Dedicated Web Worker Mode (Recommended)

Create a worker file that hosts `SchedulerEngine` and registers your job handlers:

```ts
// scheduler.worker.ts
import { createSchedulerWorkerHost, TabCronStorage } from 'tabcron/worker';

const host = createSchedulerWorkerHost(self, {
  namespace: 'enterprise-home',
  storage: new TabCronStorage('my_app_tabcron'),
  tickIntervalMs: 1_000,
  maxConcurrentJobs: 4,
  maxRetryDelayMs: 60_000,
  retryJitterRatio: 0.2,
});

// Resumable stateful AI agent loop with encrypted checkpoints
host.registerHandler<{ endpoint: string }, { step: number; cursor?: string }>(
  'research-agent',
  async (ctx) => {
    const state = (await ctx.getCheckpoint()) ?? { step: 0 };

    const res = await fetch(ctx.payload.endpoint, {
      signal: ctx.signal,
      headers: { 'x-cursor': state.cursor ?? '' },
    });
    const data = await res.json();

    await ctx.saveCheckpoint({
      step: state.step + 1,
      cursor: data.nextCursor,
    });
  }
);
```

Connect from any open tab on the same origin using `TabCronClient`:

```ts
// main.ts
import { TabCronClient } from 'tabcron';

const worker = new Worker(new URL('./scheduler.worker.ts', import.meta.url), {
  type: 'module',
});

const client = new TabCronClient({
  namespace: 'enterprise-home',
  worker,
});

// Optional: reduce browser storage eviction risk. Do not await this before start():
// Firefox asks the user first, and the promise stays pending until they answer.
void TabCronClient.requestPersistentStorage();

// Subscribe to live job & leadership lifecycle events
const unsubscribe = client.subscribe((event) => {
  console.log('[TabCron]', event);
});

await client.start();

await client.addJob({
  id: 'daily-digest',
  name: 'Daily Research Digest',
  handler: 'research-agent',
  schedule: { type: 'cron', expr: '0 9 * * 1-5', timezone: 'America/Los_Angeles' },
  misfirePolicy: 'run_once',
  maxRetries: 3,
  timeoutMs: 30_000,
  encryptPayload: true,
  encryptCheckpoints: true,
  payload: { endpoint: '/api/agent/digest' },
});
```

### 2. Direct / Embedded Mode

For tests or single-context environments without a separate worker bundle, omit the `worker` option:

```ts
import { TabCronClient } from 'tabcron';

const client = new TabCronClient({ namespace: 'embedded' });

client.registerHandler('heartbeat', async (ctx) => {
  console.log(`Run ${ctx.runId} (attempt ${ctx.attempt})`, ctx.payload);
});

await client.addJob({
  id: 'ping',
  name: 'Heartbeat',
  handler: 'heartbeat',
  schedule: { type: 'interval', ms: 15_000 },
  payload: { source: 'tab' },
});

await client.start();
```

---

## Enterprise Production Setup

For larger deployments, TabCron supports key rotation while jobs keep running, in-worker SSO/passphrase key derivation, structured logging, dead-letter forwarding, sleeping-tab telemetry, and automatic `QuotaExceededError` self-healing:

```ts
// enterprise.worker.ts
import { createSchedulerWorkerHost, TabCronStorage } from 'tabcron/worker';

const host = createSchedulerWorkerHost(self, {
  namespace: 'corp-portal',
  storage: new TabCronStorage('corp_portal_tabcron'),
  maxConcurrentJobs: 4,
  maxRetryDelayMs: 60_000,
  retryJitterRatio: 0.25, // Avoid synchronized retry storms across workstations
  quotaPruneBatchSize: 50, // Auto-prune oldest runs on QuotaExceededError
  logger: {
    warn: (msg, ctx) => telemetry.warn(msg, ctx),
    error: (msg, ctx) => telemetry.error(msg, ctx),
  },
  onDeadLetter: async (dlq) => {
    await fetch('/api/telemetry/dead-letter', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(dlq),
    });
  },
});
```

```ts
// main.ts: in-worker SSO key unlock, key rotation & telemetry
import { TabCronClient } from 'tabcron';

await client.unlockWithPassphrase(ssoDerivedSecret, { keyId: 'sso-2026-q4' });

// Rotate quarterly without breaking decryption of existing jobs or checkpoints
await client.rotateKey({ newKeyId: 'sso-2027-q1', passphrase: nextQuarterSecret });

// Monitor sleeping-tab wake drift, dead-letter events & quota health
client.subscribe((event) => {
  if (event.type === 'scheduler:woke') {
    telemetry.gauge('tabcron.wake_drift_ms', event.driftMs);
  }
  if (event.type === 'storage:quota_recovered') {
    telemetry.increment('tabcron.quota_recovered', { pruned: event.prunedRuns });
  }
});

const quota = await TabCronClient.getStorageEstimate();
if (quota && quota.usageRatio > 0.8) {
  telemetry.warn('Browser storage approaching quota', quota);
}
```

| Area | What TabCron does |
| :--- | :--- |
| **Concurrency & Isolation** | Bounded `maxConcurrentJobs` pool; missing-handler errors isolated per job; stale-write checks prevent pausing/deleting races and job resurrection. |
| **Key Rotation** | Versioned `EncryptedBlob.keyId`, atomic `tabcron:keyinit:<ns>` lock, in-worker PBKDF2 unlock (`unlockWithPassphrase`), and `rotateKey()`. |
| **Backpressure & Resilience** | `Promise.race` timeout preemption, jittered capped backoff, dead-letter callbacks (`onDeadLetter`), and `QuotaExceededError` self-healing. |
| **Supply Chain & QA** | 2 minimal runtime deps (`cron-schedule`, `idb`), **0 `npm audit` CVEs**, Vitest unit and integration tests, and Playwright E2E tests in Chromium, Firefox, and WebKit, all gated in GitHub Actions CI. Documented claims map to tests in [`docs/CLAIMS.md`](./docs/CLAIMS.md). |

---

## Real-World Agentic AI Use Cases

TabCron includes full architectural guides under [`docs/use-cases/`](./docs/use-cases/README.md) and a live interactive 3-tab **Examples Studio** (`npm run examples:dev`, source in [`examples/`](./examples/)) demonstrating how to ship production browser agents with zero backend cron infrastructure:

| # | Use Case | TabCron Primitives Showcased | Detailed Guide & Live Code |
| :---: | :--- | :--- | :--- |
| **01** | **Zero-Backend Enterprise Portal Copilot** | Single-leader Web Locks polling across open intranet tabs, in-worker SSO/PBKDF2 unlock (`unlockWithPassphrase`), encrypted delta cursors, and `BroadcastChannel` standby mirroring. | [Guide](./docs/use-cases/01-enterprise-portal-copilot.md) · [`portal-copilot.ts`](./examples/agents/portal-copilot.ts) |
| **02** | **Crash-Resilient Deep Research Agent** | 5-stage checkpointed synthesis (`plan → fetch → extract → verify → synthesize`), automatic jittered retry recovery on LLM HTTP `429` bursts, timeout preemption, and `onDeadLetter` escalation. | [Guide](./docs/use-cases/02-resumable-research-agent.md) · [`research-agent.ts`](./examples/agents/research-agent.ts) |
| **03** | **Local-First Compliance & Second Brain Agent** | On-device PII/credential redaction inside the Dedicated Worker, bounded encrypted memory compaction, live AES-256-GCM key rotation (`rotateKey`), and raw IndexedDB zero-plaintext verification. | [Guide](./docs/use-cases/03-local-first-compliance-brain.md) · [`compliance-brain.ts`](./examples/agents/compliance-brain.ts) |

Run all three live interactive blueprints locally:

```bash
npm run examples:dev
```

---

## Configuration & API Reference

### `SchedulerEngineOptions`

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `namespace` | `string` | `'default'` | Scopes stored jobs, checkpoints, run history, encryption keys, locks, and `BroadcastChannel`. |
| `storage` | `TabCronStorage` | One database per namespace | IndexedDB v5 persistence instance. The `default` namespace uses `tabcron_db_v1`. |
| `cryptoKey` | `CryptoKey` | Auto-generated | Optional caller-provided / PBKDF2-derived AES-GCM-256 key. |
| `logger` | `TabCronLogger` | `console` wrapper | Structured logger (`debug?`, `info?`, `warn`, `error`) for internal diagnostics. |
| `onDeadLetter` | `(info: DeadLetterInfo) => void \| Promise<void>` | `undefined` | Dead-letter callback invoked when a job exhausts `maxRetries` and fails permanently. |
| `tickIntervalMs` | `number` | `1000` | Wall-clock polling interval inside the leader worker (ms). |
| `maxConcurrentJobs` | `number` | `4` | Maximum due jobs executed concurrently per tick. |
| `misfireGraceMs` | `number` | `1000` | Normal timer jitter tolerance before misfire policy activates. |
| `maxCatchUpRuns` | `number` | `10` | Safety cap on sequential executions for `misfirePolicy: 'catch_up'`. |
| `maxCrashRecoveries` | `number` | `maxRetries`, minimum `1` | Consecutive tab closures or crashes mid-run before a job is dead-lettered. Resets when a run finishes. |
| `maxRunsPerJob` | `number` | `100` | Maximum run history records retained per job. |
| `runRetentionMs` | `number` | `undefined` | Optional TTL (ms) for pruning old run history records. |
| `maxRetryDelayMs` | `number` | `60000` | Upper bound (ms) for exponential retry backoff. |
| `retryJitterRatio` | `number` | `0` | Symmetric random jitter ratio (`0`–`1`, e.g., `0.2` for ±20%). |
| `quotaPruneBatchSize` | `number` | `50` | Oldest runs pruned automatically on `QuotaExceededError` before retrying a write. |

### `TabCronClient` Methods

- `start()` / `stop()` — Join or release cross-tab leadership while keeping RPC and `BroadcastChannel` reusable.
- `dispose()` — Permanently detach listeners and close the worker RPC channel / `BroadcastChannel`. In direct mode it resolves once interrupted runs have saved their state.
- `addJob(input)` — Validate schedule, optionally encrypt payload, and persist a job.
- `pauseJob(jobId)` / `resumeJob(jobId)` / `removeJob(jobId)` — Lifecycle control (`removeJob` atomically deletes job, checkpoint, and run history).
- `triggerJob(jobId)` — Manually execute a job immediately (even if paused). Rejects if the job is already running or its key is locked.
- `listJobs()` / `getJob(jobId)` / `getRuns(jobId, limit?)` / `getStatus()` — Read state and bounded newest-first run history.
- `unlockWithPassphrase(passphrase, options?)` — Derive a non-extractable AES-256-GCM key purely in worker memory (PBKDF2-SHA256) without writing key material to IndexedDB.
- `rotateKey(options?)` — Rotate to a new versioned `keyId` (auto-generated or passphrase-derived) while keeping older keys readable for existing encrypted jobs and checkpoints. Rejects a `newKeyId` that already names a different key.
- `subscribe(listener)` — Subscribe to `TabCronEvent` (`leader:acquired`, `leader:lost`, `scheduler:woke`, `job:started`, `job:completed`, `job:failed`, `job:dead_letter`, `job:recovered`, `job:updated`, `job:removed`, `crypto:key_rotated`, `storage:quota_recovered`).
- `TabCronClient.requestPersistentStorage()` / `TabCronClient.getStorageEstimate()` — Safe wrappers around `navigator.storage.persist()` and `navigator.storage.estimate()`.

### Writing Handlers

- **Handlers run at least once.** If a tab closes, or `stop()` is called before a handler finishes, the same occurrence runs again. Make external calls idempotent, for example with a key built from `ctx.jobId` and your own step number.
- **Pass `ctx.signal` on.** It aborts on timeout and on `stop()`. After that the run is over: checkpoint writes are rejected, and returning normally does not count as success.
- **Do not ignore `ctx.signal`.** A handler that keeps running keeps the job locked until it returns, so no tab can start that job again in the meantime.

---

## Security Model

- **Authenticated encryption with key versioning:** `TabCronCrypto` uses **AES-256-GCM** with a fresh 12-byte random IV (`crypto.getRandomValues`) on every write and stamps `keyId` onto each `EncryptedBlob`. Ciphertext tampering or wrong-key decryption fails authentication immediately.
- **Key rotation without stopping jobs:** `client.rotateKey()` moves new writes to a fresh `keyId`, and older data stays readable through its own `keyId`. After a passphrase rotation, a tab that has not unlocked the new passphrase keeps writing with the previous one. To retire a leaked passphrase, unlock the new one in every tab or reload them.
- **Memory-only keys stay in memory:** while a passphrase or caller-supplied key is active, `rotateKey()` without a passphrase is refused unless you pass `allowDeviceKey: true`, because it would store the new key on the device.
- **What is not encrypted:** job names, schedules, and error messages in run history are stored as plain text. Keep sensitive values out of thrown errors.
- **Native binary storage:** Encrypted payloads and checkpoints are stored directly in IndexedDB as `{ alg: 'AES-GCM', keyId, iv: Uint8Array, ciphertext: ArrayBuffer }` via structured clone—avoiding Base64 size inflation and `String.fromCharCode` stack limits on large agent checkpoints.
- **Key management options:**
  - *In-worker passphrase / SSO-derived key (recommended for high-sensitivity data):* Call `await client.unlockWithPassphrase(ssoSecret, { keyId: 'sso-2026-q4' })`. The non-extractable `CryptoKey` is derived via PBKDF2-SHA256 (600,000 iterations per OWASP guidance) strictly inside Web Worker memory and verified against an AES-GCM verifier stored in `meta`; wrong passphrases reject immediately, due encrypted jobs defer cleanly until unlock, and reloads never fall back to on-disk IndexedDB keys.
  - *Auto-generated IndexedDB key (zero-friction default):* Automatically generates a **non-extractable** `CryptoKey` under an exclusive Web Lock (`tabcron:keyinit:<namespace>`) and stores the key handle in IndexedDB. Raw key bytes cannot be exported by JavaScript; however, like any browser storage, an active same-origin XSS attacker could invoke `crypto.subtle.decrypt` using the handle.

---

## Browser Support & Enterprise Deployment

CI runs multi-tab Playwright E2E tests in current **Chromium**, **Firefox**, and **WebKit**. The minimum versions below come from published browser support tables and are not tested individually:

| Browser | Minimum Version (Module Workers) | Web Locks | Module Workers | IndexedDB | Web Crypto | E2E Verified |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: |
| Chrome / Chromium | 80+ (69+ classic) | ✅ | ✅ | ✅ | ✅ | ✅ |
| Microsoft Edge | 80+ (79+ classic) | ✅ | ✅ | ✅ | ✅ | ✅ (Chromium) |
| Firefox | 114+ (96+ classic) | ✅ | ✅ | ✅ | ✅ | ✅ |
| Safari / WebKit | 15.4+ | ✅ | ✅ | ✅ | ✅ | ✅ |

### Enterprise MDM / Tab-Discarding Policy Guidance

Modern browsers aggressively freeze or discard inactive tabs (Chrome **Memory Saver**, Edge **Sleeping Tabs**). When deploying TabCron on an enforced enterprise homepage or internal portal, configure browser group policies to exempt your origin from tab discarding:

- **Google Chrome Enterprise:** Add your origin to [`AutoDiscardable` / `TabDiscardingExceptions`](https://chromeenterprise.google/policies/#TabDiscardingExceptions).
- **Microsoft Edge Enterprise:** Add your origin to [`SleepingTabsBlockedForUrls`](https://learn.microsoft.com/en-us/deployedge/microsoft-edge-policies#sleepingtabsblockedforurls).
- Call `TabCronClient.requestPersistentStorage()` during app boot and monitor `scheduler:woke` drift events and `TabCronClient.getStorageEstimate()` in enterprise telemetry.

> **Note:** TabCron requires at least one open tab on the target origin to execute jobs. It does not run when the entire browser process is closed.

---

## Live Demo Console & Development

TabCron ships with an interactive browser console under [`demo/`](./demo/) that lets you test multi-tab Web Locks failover, stateful encrypted agent checkpoints, live AES-GCM key rotation, `BroadcastChannel` mirroring, and raw IndexedDB byte inspection.

### Leader Tab (`LEADER`) — Encrypted Agent Checkpoints, Key Rotation & Raw IndexedDB Inspector

![TabCron Console Leader Tab](./docs/images/tabcron-console-leader.png)

### Peer Tab (`STANDBY`) — Live Cross-Tab `BroadcastChannel` Event Mirroring

![TabCron Console Standby Tab](./docs/images/tabcron-console-standby.png)

```bash
# Install dependencies
npm install

# Run security audit (0 runtime & dev vulnerabilities)
npm audit

# Run unit & integration test suite (Vitest + fake-indexeddb)
npm test

# Run real cross-browser multi-tab E2E failover & encryption tests (Chromium, Firefox, WebKit)
npm run test:e2e

# Launch the interactive TabCron Console demo locally (port 4173)
npm run demo:dev

# Launch the interactive 3-use-case Agentic AI Examples Studio locally (port 4174)
npm run examples:dev

# Typecheck & build ESM/CJS/DTS bundles
npm run typecheck
npm run build

# Check documented claims and run the README samples against the packed library
npm run check:docs
```

---

## Documentation & Contributing

- [docs/use-cases/README.md](./docs/use-cases/README.md) — Detailed Agentic AI use-case architecture guides (`01`–`03`)
- [AGENTS.md](./AGENTS.md) — Mandatory red-green-refactor TDD workflow and documentation rules
- [docs/BUILD.md](./docs/BUILD.md) — Build, test, demo, examples studio, and release guide
- [docs/adr/README.md](./docs/adr/README.md) — Architecture Decision Records (`0001`–`0014`)
- [docs/CLAIMS.md](./docs/CLAIMS.md) — Every documented claim and the test that proves it
- [CHANGELOG.md](./CHANGELOG.md) — Keep a Changelog release history

## License

[MIT](./LICENSE)
