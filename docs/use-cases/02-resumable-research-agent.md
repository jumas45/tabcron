# Use Case 02: Crash-Resilient Deep Research & Document Synthesis Agent

## Problem Statement

Agentic deep-research workflows—such as fetching 15–30 SEC filings, clinical studies, or engineering RFCs, extracting structured tables, verifying citations, and synthesizing an executive memo—run across dozens of sequential LLM tool calls over several minutes.

When implemented as a naive browser `async` loop:
- Refreshing or accidentally closing the tab destroys all intermediate reasoning and fetched evidence.
- A single LLM provider `429 Rate Limit` or transient `503` aborts the entire pipeline, wasting paid tokens.
- Hung tool fetches block the browser tab indefinitely.

## How TabCron Solves It

Model the multi-step agent loop as a **checkpointed TabCron job** running inside a Dedicated Web Worker. Each iteration reads its encrypted state via `ctx.getCheckpoint()`, completes the next discrete stage (`plan → fetch_sources → extract_findings → verify_citations → synthesize_memo`), and commits progress via `ctx.saveCheckpoint()`.

```mermaid
flowchart LR
  S1["1. Plan\nQuery Decomposition"] --> CP1[("Encrypted\nCheckpoint")]
  CP1 --> S2["2. Fetch\nCollect Sources"]
  S2 --> CP2[("Encrypted\nCheckpoint")]
  CP2 --> S3["3. Extract\nStructured Facts"]
  S3 --> CP3[("Encrypted\nCheckpoint")]
  CP3 --> S4["4. Verify\nCross-Check Claims"]
  S4 --> CP4[("Encrypted\nCheckpoint")]
  CP4 --> S5["5. Synthesize\nFinal Memo"]

  Crash["Tab Crash / Reload /\nLLM 429 Rate Limit"] -.->|"Crash-Recovery Sweep\n+ Jittered Backoff"| CP2
```

## Key TabCron Primitives Used

1. **Encrypted Stateful Checkpoints (`ctx.getCheckpoint()` / `ctx.saveCheckpoint()`):** Persists stage progress, retrieved citations, and partial memo drafts natively in IndexedDB with AES-256-GCM encryption.
2. **Crash-Recovery Sweep on Failover (`recoverOrphanedJobs`):** If the leader tab closes mid-stage, the newly elected peer tab immediately detects the orphaned `running` job whose per-job Web Lock is gone, logs an `aborted` run, and resumes from the last committed checkpoint without starting over.
3. **Capped Jittered Exponential Backoff (`maxRetryDelayMs`, `retryJitterRatio`):** Automatically rides out LLM `429`/`503` transient errors without losing progress or creating thundering-herd retries.
4. **Preemptive Timeouts (`Promise.race` + `AbortSignal`):** Unresponsive external fetches or stalled model streams are cleanly aborted after `timeoutMs` instead of wedging the worker.
5. **Dead-Letter Escalation (`onDeadLetter` / `job:dead_letter`):** If a stage permanently fails after `maxRetries`, TabCron fires `onDeadLetter` so the UI can prompt for human intervention with the exact failed stage and preserved checkpoint.

## Reference Implementation Pattern

```ts
// worker.ts
import { createSchedulerWorkerHost, TabCronStorage } from 'tabcron/worker';
import { runResearchAgentStage } from '../examples/agents/research-agent';

const host = createSchedulerWorkerHost(self, {
  namespace: 'deep-research',
  storage: new TabCronStorage('tabcron_research_agent'),
  maxConcurrentJobs: 2,
  maxRetryDelayMs: 30_000,
  retryJitterRatio: 0.2,
  onDeadLetter: (dlq) => {
    // Emit structured telemetry or alert the user to inspect the failed stage
    console.warn('Research job moved to dead-letter:', dlq);
  },
});

host.registerHandler('research-agent', runResearchAgentStage);
```

## Designing Idempotent Agent Stages

Because browser crash failover guarantees **at-least-once** execution for an interrupted stage:
- **Keep each stage deterministic & small:** Checkpoint after every 1–3 tool calls rather than holding 10 minutes of work in RAM.
- **Deduplicate by stage ID:** Store `completedStages: string[]` inside the checkpoint so re-running a stage after a crash right before `saveCheckpoint()` safely skips already-collected artifacts.
- **Honor `ctx.signal`:** Pass `ctx.signal` into every `fetch()` call so timeouts and leadership releases cancel in-flight HTTP/LLM requests cleanly.

## Test It for Several Days with Real Data

The sample pipeline finishes in under a second, so it cannot show whether TabCron copes with real use. The live mode can:

1. Run `npm run examples:dev`, open the **02 · Deep Research Agent** tab, and choose **Live GitHub data**.
2. Enter up to five public repositories and click **Start Watching**. It checks them every 10 minutes and pauses 5 seconds before each request, so runs last long enough to be interrupted.
3. Keep one or two tabs open for a few days. Close tabs, let the computer sleep, and go offline now and then. If the dev server stops, start it again on the same port to keep the results.
4. Read the **Health Check**. It uses its own log instead of TabCron's run history, because a bug that loses runs could lose history too. **Copy Report** puts the details on the clipboard.

What to know when reading it:

- A run is expected only while at least one tab was awake for the whole two-minute grace period. Tabs taken out of the election with **Release Lock** do not count.
- Failed attempts and interrupted runs are normal when you go offline or close a tab. They become a problem only if nobody picks the run up again.
- If a tab closes in the moment between finishing a run and saving that fact, the run repeats. TabCron promises at least once, so a rare single repeat is within its limits. More than that is a bug.
- The live mode calls no LLM. Doing that from a browser would expose your API key, so it needs a small server in between.

## Try It Live

Run `npm run examples:dev` and open the **02 · Deep Research Agent** tab to watch a 5-stage encrypted research loop advance step-by-step, inject simulated LLM `429` rate limits, and reload or close the leader tab mid-run to verify seamless checkpoint resumption.
