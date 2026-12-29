# Use Case 01: Zero-Infra Enterprise Portal Copilot

## Problem Statement

Enterprise teams want proactive AI copilots that watch internal systems (Jira queues, ServiceNow incidents, Salesforce escalations, Confluence pages) during business hours and alert employees to SLA breaches, stalled approvals, or urgent changes.

Building this on a server usually stalls for months:
- Provisioning centralized OAuth service accounts with broad read scopes across SaaS tools.
- Standing up cron infrastructure, secret vaults, and audit pipelines.
- Passing Infosec review for moving internal corporate data into a new cloud orchestrator.

## How TabCron Solves It

Embed TabCron directly inside an **enforced enterprise homepage or internal portal**. The agent runs in a **Dedicated Web Worker** inside the user's browser, inheriting the employee's already-authenticated SSO session (same-origin APIs / BFF endpoints) with **zero backend cron servers**.

```mermaid
sequenceDiagram
  participant T1 as Portal Tab 1 (Leader)
  participant T2 as Portal Tab 2 (Standby)
  participant W as Dedicated Web Worker
  participant IDB as IndexedDB v3 (AES-GCM)
  participant BC as BroadcastChannel

  T1->>W: unlockWithPassphrase(ssoDerivedSecret, { keyId: "sso-q4" })
  T1->>W: addJob("portal-copilot", cron "0 8-18 * * 1-5")
  Note over T1,T2: Web Locks API guarantees only Tab 1 runs the tick loop
  W->>IDB: Decrypt last delta cursor via in-worker SSO key
  W->>W: Scan Jira / ServiceNow / Salesforce deltas & flag SLA breaches
  W->>IDB: Save encrypted digest + updated cursor checkpoint
  W->>BC: Emit job:completed event
  BC-->>T1: Update alert feed
  BC-->>T2: Mirror alert feed to Standby tab (zero duplicate API calls)
```

## Key TabCron Primitives Used

1. **Web Locks Leader Election (`tabcron:leader:<namespace>`):** Employees routinely keep 5–10 portal tabs open. Only one tab runs the copilot; closing it promotes a standby tab immediately.
2. **In-Worker SSO Passphrase Unlock (`client.unlockWithPassphrase()`):** Derives a non-extractable AES-256-GCM key via PBKDF2-SHA256 strictly in worker memory (persisting only the random 16-byte salt in `meta`, never the secret or derived key).
3. **IANA Timezone & DST-Safe Cron (`cron-schedule`):** Schedule exact business-hour checks (`0 8-18 * * 1-5`, `timezone: 'America/New_York'`) with `misfirePolicy: 'run_once'` so waking from a weekend or meeting triggers one clean catch-up scan instead of flooding upstream APIs.
4. **Cross-Tab `BroadcastChannel` Mirroring:** Any open portal tab receives live digest completion events without polling IndexedDB or firing redundant fetches.

## Reference Implementation Pattern

```ts
// worker.ts
import { createSchedulerWorkerHost, TabCronStorage } from 'tabcron/worker';
import { runPortalCopilotStep } from '../examples/agents/portal-copilot';

const host = createSchedulerWorkerHost(self, {
  namespace: 'corp-portal',
  storage: new TabCronStorage('corp_portal_copilot'),
  maxConcurrentJobs: 2,
  retryJitterRatio: 0.25, // Avoid synchronized retry storms across corporate seats
});

host.registerHandler('portal-copilot', runPortalCopilotStep);
```

```ts
// main.ts
import { TabCronClient } from 'tabcron';

const client = new TabCronClient({
  namespace: 'corp-portal',
  worker: new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' }),
});

// Not awaited: Firefox asks the user first, and start() should not wait for the answer.
void TabCronClient.requestPersistentStorage();
await client.unlockWithPassphrase(sessionDerivedSecret, { keyId: 'sso-session' });
await client.start();

await client.addJob({
  id: 'sla-copilot',
  name: 'Business-Hours SLA Copilot',
  handler: 'portal-copilot',
  schedule: { type: 'cron', expr: '0 8-18 * * 1-5', timezone: 'America/New_York' },
  misfirePolicy: 'run_once',
  encryptPayload: true,
  encryptCheckpoints: true,
  payload: { sources: ['jira', 'servicenow', 'salesforce'], slaThresholdMins: 60 },
});
```

## Enterprise MDM Deployment Checklist

Configure browser policies so corporate homepages are not frozen by Memory Saver / Sleeping Tabs:

* **Chrome Enterprise (`TabDiscardingExceptions`):**
  ```json
  { "TabDiscardingExceptions": ["https://portal.corp.example/*"] }
  ```
* **Microsoft Edge Enterprise (`SleepingTabsBlockedForUrls`):**
  ```json
  { "SleepingTabsBlockedForUrls": ["https://portal.corp.example"] }
  ```
* **Content Security Policy:** Include `worker-src 'self';` so the Dedicated Web Worker loads cleanly under strict enterprise CSPs.

## Security & Threat Model Notes

* **Zero centralized credential aggregation:** Each employee's worker operates strictly with their own least-privilege session permissions.
* **No key material on disk:** Using `unlockWithPassphrase()` keeps the AES-256-GCM key exclusively in worker memory; closing the browser wipes the key while encrypted checkpoints remain unreadable at rest until the next SSO login.

## Try It Live

Run `npm run examples:dev` and open the **01 · Enterprise Portal Copilot** tab to test SSO unlock, multi-tab Web Locks deduplication, and `BroadcastChannel` alert mirroring.
