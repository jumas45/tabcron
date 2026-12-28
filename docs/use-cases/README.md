# Agentic AI Use Cases for TabCron

TabCron enables **zero-backend, browser-native agentic AI workflows** that run reliably across open tabs, survive reloads and crashes via encrypted IndexedDB checkpoints, and never double-execute when users open multiple tabs.

Each use case below has both a **detailed architecture guide** and a **live interactive example** in [`examples/`](../../examples/) that you can run locally with `npm run examples:dev`.

| # | Use Case | Primary TabCron Primitives | Target Environment |
| :--- | :--- | :--- | :--- |
| **01** | [Enterprise Portal Copilot](./01-enterprise-portal-copilot.md) | Web Locks leader election, `unlockWithPassphrase()`, weekday `cron`, `BroadcastChannel` live alerts | Enforced corporate homepage / internal SaaS portal |
| **02** | [Crash-Resilient Deep Research Agent](./02-resumable-research-agent.md) | Encrypted `getCheckpoint()` / `saveCheckpoint()`, crash-recovery sweeps, capped jittered retries, `onDeadLetter` | Analyst / engineering / legal research workspaces |
| **03** | [Local-First Compliance & Second Brain Agent](./03-local-first-compliance-brain.md) | Dedicated Web Worker + `maxConcurrentJobs`, AES-256-GCM + `rotateKey()`, `QuotaExceededError` self-healing, `scheduler:woke` | Regulated industries (healthcare, finance, legal) & local WebGPU AI apps |

## Running the Live Interactive Examples Studio

```bash
npm install
npm run examples:dev
```

All three interactive examples run against real TabCron Dedicated Web Workers, Web Locks, IndexedDB v3, AES-256-GCM encryption, and `BroadcastChannel`—open a second tab to watch live leader failover and zero-duplicate execution.
