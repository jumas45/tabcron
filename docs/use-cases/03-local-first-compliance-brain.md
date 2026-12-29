# Use Case 03: Local-First Compliance & Privacy-Preserving "Second Brain" Agent

## Problem Statement

Organizations in regulated domains (healthcare, finance, legal, defense) increasingly adopt **local-first AI workspaces** powered by in-browser WebGPU/WASM models or zero-data-retention enterprise gateways. These workspaces need autonomous background agents to:
- Periodically scan local notes, call transcripts, and drafts for PII or compliance policy risks (SSNs, API keys, unapproved disclosures).
- Compact long conversation histories into rolling summaries so context windows stay fast and bounded.
- Rotate local encryption keys on a quarterly compliance schedule without losing historical memory.

Running this work on the main thread causes UI stutter; storing raw notes or compacted memory in plaintext IndexedDB violates local-data-at-rest policies; and unbounded run history eventually triggers browser `QuotaExceededError`.

## How TabCron Solves It

TabCron runs the compliance scanner and memory compactor inside a **Dedicated Web Worker** with **AES-256-GCM native binary storage**, **live key rotation (`rotateKey`)**, **`QuotaExceededError` self-healing**, and **sleeping-tab wake-drift telemetry (`scheduler:woke`)**.

```mermaid
flowchart TD
  UI["Local AI Workspace UI\n(Main Thread — 60fps)"] -->|"Add sensitive note / Rotate key"| Client["TabCronClient"]
  Client <-->|"Typed RPC"| Worker["Dedicated Web Worker\n(Compliance & Compaction Agent)"]
  Worker -->|"AES-256-GCM\n(keyId: v1 -> v2)"| IDB["IndexedDB v3\n(Encrypted Checkpoints & Payloads)"]
  Worker -->|"QuotaExceededError"| Prune["Auto-Prune Oldest Runs\n& Retry Write"]
  Worker -->|"scheduler:woke\nstorage:quota_recovered"| Telemetry["Structured Logger &\nQuota Health Monitor"]
```

## Key TabCron Primitives Used

1. **Off-Main-Thread Worker Isolation (`maxConcurrentJobs`):** Runs PII regex/classifier scans and memory compaction without dropping UI frames.
2. **Versioned AES-256-GCM Encryption & Live Key Rotation (`rotateKey()`):** Every encrypted payload and checkpoint carries a `keyId`. Rotating from `v1` to `v2` immediately switches new writes to `v2` while continuing to decrypt historical `v1` notes and checkpoints transparently.
3. **Native Binary `EncryptedBlob` Storage:** Stores raw `Uint8Array` IVs and `ArrayBuffer` ciphertexts directly in IndexedDB—handling megabytes of compacted conversation memory without Base64 expansion or `String.fromCharCode` stack overflows.
4. **Storage Quota Defense (`QuotaExceededError` Recovery + `getStorageEstimate()`):** Automatically prunes the oldest `runs` records and retries writes when storage pressure hits, while exposing `TabCronClient.getStorageEstimate()` so the UI can surface quota warnings proactively.
5. **Structured Logging & Wake-Drift Telemetry (`TabCronLogger`, `scheduler:woke`):** Emits structured audit logs (never bare `console.error`) and detects long browser sleep intervals so compliance dashboards know when background scans were paused.

## Reference Implementation Pattern

```ts
// main.ts — Compliance rotation & quota monitoring
const quota = await TabCronClient.getStorageEstimate();
if (quota && quota.usageRatio > 0.8) {
  showQuotaWarning(quota);
}

// Quarterly compliance key rotation (existing encrypted memory stays readable). Run once: an existing key ID is refused.
const { keyId } = await client.rotateKey({ newKeyId: 'compliance-2027-q1' });

client.subscribe((event) => {
  if (event.type === 'crypto:key_rotated') {
    auditLog.record('KEY_ROTATED', { keyId: event.keyId, at: event.timestamp });
  }
  if (event.type === 'storage:quota_recovered') {
    auditLog.record('QUOTA_SELF_HEALED', { prunedRuns: event.prunedRuns });
  }
  if (event.type === 'scheduler:woke') {
    auditLog.record('TAB_WAKE_DRIFT', { driftMs: event.driftMs });
  }
});
```

## Try It Live

Run `npm run examples:dev` and open the **03 · Local Compliance Brain** tab to submit local notes containing simulated PII/secrets, run off-main-thread compliance scanning & memory compaction, rotate the AES-256-GCM key live while preserving historical memory, inspect raw `AES-GCM` bytes in IndexedDB, and monitor live browser storage quota telemetry.
