import {
  TabCronClient,
  TabCronStorage,
  isEncryptedBlob,
  type EncryptedBlob,
  type TabCronEvent,
} from '../src/index';
import type { PortalCopilotCheckpoint, PortalSource } from './agents/portal-copilot';
import {
  RESEARCH_STAGES,
  type ResearchAgentCheckpoint,
} from './agents/research-agent';
import type { ComplianceBrainCheckpoint } from './agents/compliance-brain';
import type { IssueWatchCheckpoint } from './agents/issue-watcher';
import { initLivePanel, readLiveSettings } from './soak/panel';
import type { StudioCheckpointUpdate } from './worker';

const params = new URLSearchParams(window.location.search);
const namespace = params.get('ns') || 'agent-studio';
const dbName = params.get('db') || 'tabcron_studio_v1';
const tickIntervalMs = Math.max(50, Number(params.get('tick') || '200'));

const liveSettings = readLiveSettings(params);

const inspectionStorage = new TabCronStorage(dbName);

// Shared header & tab elements
const leaderBadgeEl = document.getElementById('studio-leader-badge')!;
const namespaceLabelEl = document.getElementById('studio-namespace-label')!;
const storageLabelEl = document.getElementById('studio-storage-label')!;
const btnOpenPeer = document.getElementById('btn-open-peer') as HTMLButtonElement;
const btnToggleElection = document.getElementById('btn-toggle-election') as HTMLButtonElement;
const btnClearLog = document.getElementById('btn-clear-log') as HTMLButtonElement;
const eventLogEl = document.getElementById('studio-event-log')!;

const tabButtons = {
  copilot: document.getElementById('tab-usecase-copilot') as HTMLButtonElement,
  research: document.getElementById('tab-usecase-research') as HTMLButtonElement,
  compliance: document.getElementById('tab-usecase-compliance') as HTMLButtonElement,
};

const tabPanels = {
  copilot: document.getElementById('panel-usecase-copilot')!,
  research: document.getElementById('panel-usecase-research')!,
  compliance: document.getElementById('panel-usecase-compliance')!,
};

// Use Case 01: Portal Copilot elements
const inputCopilotPassphrase = document.getElementById(
  'input-copilot-passphrase'
) as HTMLInputElement;
const btnCopilotUnlock = document.getElementById('btn-copilot-unlock') as HTMLButtonElement;
const copilotKeyStatusEl = document.getElementById('copilot-key-status')!;
const inputCopilotSla = document.getElementById('input-copilot-sla') as HTMLInputElement;
const btnCopilotScan = document.getElementById('btn-copilot-scan') as HTMLButtonElement;
const copilotCursorEl = document.getElementById('copilot-cursor-label')!;
const copilotDigestEl = document.getElementById('copilot-digest')!;
const copilotBreachesEl = document.getElementById('copilot-breaches')!;

// Use Case 02: Research Agent elements
const inputResearchTopic = document.getElementById('input-research-topic') as HTMLInputElement;
const checkboxResearch429 = document.getElementById('checkbox-research-429') as HTMLInputElement;
const btnResearchStart = document.getElementById('btn-research-start') as HTMLButtonElement;
const btnResearchReset = document.getElementById('btn-research-reset') as HTMLButtonElement;
const researchProgressEl = document.getElementById('research-progress')!;
const researchStatusMetaEl = document.getElementById('research-status-meta')!;
const researchStepperEl = document.getElementById('research-stepper')!;
const researchFindingsEl = document.getElementById('research-findings')!;
const researchMemoEl = document.getElementById('research-memo')!;

// Use Case 03: Local Compliance Brain elements
const inputComplianceTitle = document.getElementById(
  'input-compliance-title'
) as HTMLInputElement;
const inputComplianceText = document.getElementById(
  'input-compliance-text'
) as HTMLTextAreaElement;
const btnComplianceScan = document.getElementById('btn-compliance-scan') as HTMLButtonElement;
const btnComplianceRotate = document.getElementById(
  'btn-compliance-rotate'
) as HTMLButtonElement;
const complianceStatsEl = document.getElementById('compliance-stats')!;
const complianceKeyMetaEl = document.getElementById('compliance-key-meta')!;
const complianceMemoryEl = document.getElementById('compliance-memory')!;
const complianceRawIdbEl = document.getElementById('compliance-raw-idb')!;

namespaceLabelEl.textContent = namespace;

let electionActive = true;
let livePanel: Awaited<ReturnType<typeof initLivePanel>> | null = null;
const seenEventKeys = new Set<string>();
const seenEventOrder: string[] = [];

function switchTab(target: keyof typeof tabButtons): void {
  (Object.keys(tabButtons) as Array<keyof typeof tabButtons>).forEach((key) => {
    const active = key === target;
    tabButtons[key].classList.toggle('is-active', active);
    tabButtons[key].setAttribute('aria-selected', String(active));
    tabPanels[key].classList.toggle('hidden', !active);
  });
}

tabButtons.copilot.addEventListener('click', () => switchTab('copilot'));
tabButtons.research.addEventListener('click', () => switchTab('research'));
tabButtons.compliance.addEventListener('click', () => switchTab('compliance'));

function updateLeaderUI(isLeader: boolean): void {
  leaderBadgeEl.textContent = isLeader ? 'LEADER' : 'STANDBY';
  leaderBadgeEl.classList.toggle('role-leader', isLeader);
  leaderBadgeEl.classList.toggle('role-standby', !isLeader);
  btnToggleElection.textContent = electionActive ? 'Release Lock' : 'Rejoin Election';
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function refreshStorageEstimate(): Promise<void> {
  const est = await TabCronClient.getStorageEstimate();
  if (!est) {
    storageLabelEl.textContent = 'Unavailable';
    return;
  }
  const pct = (est.usageRatio * 100).toFixed(2);
  storageLabelEl.textContent = `${formatBytes(est.usage)} (${pct}%)`;
}

function toHexPreview(bytes: Uint8Array, maxBytes = 16): string {
  const slice = bytes.slice(0, maxBytes);
  const hex = Array.from(slice, (b) => b.toString(16).padStart(2, '0')).join('');
  return bytes.byteLength > maxBytes ? `${hex}… (${bytes.byteLength} bytes)` : hex;
}

function summarizeRawValue(value: unknown): unknown {
  if (isEncryptedBlob(value)) {
    const blob = value as EncryptedBlob;
    return {
      alg: blob.alg,
      keyId: blob.keyId ?? 'default',
      ivBytes: blob.iv.byteLength,
      ivHex: toHexPreview(blob.iv, 12),
      ciphertextBytes: blob.ciphertext.byteLength,
      ciphertextPreviewHex: toHexPreview(new Uint8Array(blob.ciphertext), 24),
    };
  }
  return value;
}

function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString([], {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function eventKey(ev: TabCronEvent): string {
  const parts: string[] = [ev.type, String(ev.timestamp)];
  if ('jobId' in ev) parts.push(ev.jobId);
  if ('runId' in ev) parts.push(ev.runId);
  if ('keyId' in ev) parts.push(ev.keyId);
  return parts.join('|');
}

function appendEventLog(ev: TabCronEvent): void {
  const key = eventKey(ev);
  if (seenEventKeys.has(key)) return;
  seenEventKeys.add(key);
  seenEventOrder.push(key);
  if (seenEventOrder.length > 200) {
    const oldest = seenEventOrder.shift()!;
    seenEventKeys.delete(oldest);
  }

  const li = document.createElement('li');
  li.className = 'event-entry';

  const typeSpan = document.createElement('span');
  typeSpan.className = 'event-type';
  if (ev.type.startsWith('leader:') || ev.type.startsWith('crypto:')) {
    typeSpan.classList.add('ev-leader');
  }
  if (ev.type === 'job:failed' || ev.type === 'job:dead_letter') {
    typeSpan.classList.add('ev-failed');
  }
  typeSpan.textContent = ev.type;

  const detailSpan = document.createElement('span');
  detailSpan.className = 'event-detail';
  if ('jobId' in ev) {
    if (ev.type === 'job:completed') {
      detailSpan.textContent = `${ev.jobId} (attempt ${ev.attempt}, ${ev.durationMs}ms)`;
    } else if (ev.type === 'job:failed' || ev.type === 'job:dead_letter') {
      detailSpan.textContent = `${ev.jobId}: ${ev.error}`;
    } else if (ev.type === 'job:updated') {
      detailSpan.textContent = `${ev.jobId} -> ${ev.status}`;
    } else {
      detailSpan.textContent = ev.jobId;
    }
  } else if (ev.type === 'crypto:key_rotated') {
    detailSpan.textContent = `active key -> ${ev.keyId}`;
  } else if (ev.type === 'scheduler:woke') {
    detailSpan.textContent = `drift ${ev.driftMs}ms`;
  } else {
    detailSpan.textContent = ev.namespace;
  }

  const timeSpan = document.createElement('span');
  timeSpan.className = 'event-time';
  timeSpan.textContent = formatTime(ev.timestamp);

  li.append(typeSpan, detailSpan, timeSpan);
  eventLogEl.prepend(li);
  while (eventLogEl.children.length > 80) {
    eventLogEl.lastElementChild?.remove();
  }
}

function renderCopilotCheckpoint(cp: PortalCopilotCheckpoint): void {
  copilotCursorEl.textContent = `cursor: ${cp.lastCursor}`;
  copilotDigestEl.textContent = cp.digestSummary;
  copilotBreachesEl.innerHTML = '';

  if (cp.breaches.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = 'Zero SLA breaches above threshold.';
    copilotBreachesEl.append(empty);
    return;
  }

  for (const breach of cp.breaches) {
    const card = document.createElement('div');
    card.className = 'record-card';

    const top = document.createElement('div');
    top.className = 'record-top';

    const title = document.createElement('span');
    title.className = 'record-title';
    title.textContent = `${breach.id} · ${breach.title}`;

    const sev = document.createElement('span');
    sev.className = `pill ${breach.severity === 'critical' ? 'pill-danger' : 'pill-warning'}`;
    sev.textContent = `${breach.severity.toUpperCase()} · ${breach.ageMins}m`;

    top.append(title, sev);

    const meta = document.createElement('span');
    meta.className = 'record-meta';
    meta.textContent = `${breach.source} · owner: ${breach.owner}`;

    card.append(top, meta);
    copilotBreachesEl.append(card);
  }
}

function renderResearchCheckpoint(cp: ResearchAgentCheckpoint): void {
  const count = cp.completedStages.length;
  const total = RESEARCH_STAGES.length;
  researchProgressEl.textContent = `${count} / ${total} stages`;
  researchProgressEl.className = `pill ${cp.done ? 'pill-success' : 'pill-warning'}`;
  researchStatusMetaEl.textContent = cp.done ? 'completed (auto-paused)' : 'running stages…';

  const stepEls = researchStepperEl.querySelectorAll<HTMLElement>('.stage-step');
  stepEls.forEach((el) => {
    const stage = el.dataset.stage as (typeof RESEARCH_STAGES)[number];
    el.classList.toggle('is-done', cp.completedStages.includes(stage));
  });

  researchFindingsEl.innerHTML = '';
  for (const f of cp.findings) {
    const card = document.createElement('div');
    card.className = 'record-card';

    const top = document.createElement('div');
    top.className = 'record-top';

    const title = document.createElement('span');
    title.className = 'record-title';
    title.textContent = f.stage;

    const cite = document.createElement('span');
    cite.className = 'pill pill-neutral';
    cite.textContent = f.citation;

    top.append(title, cite);

    const body = document.createElement('p');
    body.className = 'record-body';
    body.textContent = f.summary;

    card.append(top, body);
    researchFindingsEl.append(card);
  }

  if (cp.memo) {
    researchMemoEl.textContent = cp.memo;
  }
}

async function refreshComplianceRawInspector(): Promise<void> {
  const [rawJob, rawCheckpoint] = await Promise.all([
    inspectionStorage.getJob('compliance-brain'),
    inspectionStorage.getCheckpoint('compliance-brain'),
  ]);

  if (!rawJob) {
    complianceRawIdbEl.textContent =
      'Run a scan to inspect raw AES-256-GCM ciphertext bytes persisted in IndexedDB.';
    return;
  }

  const view = {
    database: dbName,
    jobId: rawJob.id,
    encryptPayload: rawJob.encryptPayload,
    rawStoredPayload: summarizeRawValue(rawJob.payload),
    rawStoredCheckpoint: rawCheckpoint
      ? {
          encrypted: rawCheckpoint.encrypted,
          updatedAt: new Date(rawCheckpoint.updatedAt).toISOString(),
          rawState: summarizeRawValue(rawCheckpoint.state),
        }
      : null,
  };

  complianceRawIdbEl.textContent = JSON.stringify(view, null, 2);
}

function renderComplianceCheckpoint(cp: ComplianceBrainCheckpoint): void {
  complianceStatsEl.textContent = `${cp.totalScans} scans · ${cp.totalRiskFlags} flags`;
  complianceStatsEl.className = `pill ${cp.totalRiskFlags > 0 ? 'pill-warning' : 'pill-success'}`;
  complianceMemoryEl.innerHTML = '';

  const entries = [...cp.compactedMemory].reverse();
  for (const entry of entries) {
    const card = document.createElement('div');
    card.className = 'record-card';

    const top = document.createElement('div');
    top.className = 'record-top';

    const title = document.createElement('span');
    title.className = 'record-title';
    title.textContent = entry.title;

    const badge = document.createElement('span');
    badge.className = `pill ${entry.riskCount > 0 ? 'pill-danger' : 'pill-success'}`;
    badge.textContent =
      entry.riskCount > 0 ? `${entry.riskCount} redacted (${entry.categories.join(', ')})` : 'Clean';

    top.append(title, badge);

    const body = document.createElement('p');
    body.className = 'record-body';
    body.textContent = entry.redactedSummary;

    card.append(top, body);
    complianceMemoryEl.append(card);
  }

  void refreshComplianceRawInspector();
}

function handleCheckpointUpdate(update: StudioCheckpointUpdate): void {
  if (update.jobId === 'portal-copilot') {
    renderCopilotCheckpoint(update.checkpoint as PortalCopilotCheckpoint);
  } else if (update.jobId === 'research-agent') {
    renderResearchCheckpoint(update.checkpoint as ResearchAgentCheckpoint);
  } else if (update.jobId === 'compliance-brain') {
    renderComplianceCheckpoint(update.checkpoint as ComplianceBrainCheckpoint);
  } else if (update.jobId === 'issue-watch') {
    livePanel?.showCheckpoint(update.checkpoint as IssueWatchCheckpoint);
  }
}

async function bootstrapWorker(): Promise<Worker> {
  const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Studio worker bootstrap timed out')), 10_000);
    const onMsg = (ev: MessageEvent) => {
      if (ev.data?.kind === 'bootstrapped') {
        clearTimeout(timer);
        worker.removeEventListener('message', onMsg);
        resolve();
      }
    };
    worker.addEventListener('message', onMsg);
    worker.postMessage({
      kind: 'bootstrap',
      namespace,
      dbName,
      tickIntervalMs,
      live: { pauseMs: liveSettings.pauseMs, heartbeatMs: liveSettings.heartbeatMs },
    });
  });
  return worker;
}

async function main(): Promise<void> {
  const worker = await bootstrapWorker();
  const client = new TabCronClient({ namespace, worker });

  // Receive checkpoint snapshots directly from local worker
  worker.addEventListener('message', (ev: MessageEvent) => {
    const data = ev.data as StudioCheckpointUpdate | undefined;
    if (data && data.kind === 'studio:checkpoint') {
      handleCheckpointUpdate(data);
    }
  });

  // Receive checkpoint snapshots from peer tabs via BroadcastChannel
  const studioStateBc = new BroadcastChannel(`tabcron:studio-state:${namespace}`);
  studioStateBc.onmessage = (msg) => {
    const data = msg.data as StudioCheckpointUpdate | undefined;
    if (data && data.kind === 'studio:checkpoint') {
      handleCheckpointUpdate(data);
    }
  };

  // Subscribe to local worker and cross-tab BroadcastChannel events via TabCronClient
  client.subscribe((ev) => {
    if (ev.type === 'leader:acquired') {
      updateLeaderUI(true);
    } else if (ev.type === 'leader:lost') {
      updateLeaderUI(false);
    } else if (ev.type === 'crypto:key_rotated') {
      complianceKeyMetaEl.textContent = `active key: ${ev.keyId}`;
    }
    appendEventLog(ev);
    if (ev.type === 'job:completed' && ev.jobId === 'compliance-brain') {
      void refreshComplianceRawInspector();
    }
    void refreshStorageEstimate();
  });

  // Topbar actions
  btnOpenPeer.addEventListener('click', () => {
    window.open(window.location.href, '_blank');
  });

  btnToggleElection.addEventListener('click', async () => {
    if (electionActive) {
      electionActive = false;
      worker.postMessage({ kind: 'studio:election', active: false });
      await client.stop();
    } else {
      electionActive = true;
      worker.postMessage({ kind: 'studio:election', active: true });
      await client.start();
    }
    const status = await client.getStatus();
    updateLeaderUI(status.isLeader);
  });

  btnClearLog.addEventListener('click', () => {
    eventLogEl.innerHTML = '';
    seenEventKeys.clear();
    seenEventOrder.length = 0;
  });

  // Use Case 01: Unlock in-worker SSO key + trigger portal scan
  btnCopilotUnlock.addEventListener('click', async () => {
    const passphrase = inputCopilotPassphrase.value.trim();
    if (!passphrase) return;
    btnCopilotUnlock.disabled = true;
    try {
      const { keyId } = await client.unlockWithPassphrase(passphrase, {
        keyId: 'sso-session',
        makeActive: true,
      });
      copilotKeyStatusEl.textContent = `Unlocked in Worker (keyId: ${keyId})`;
      copilotKeyStatusEl.className = 'pill pill-success';
    } finally {
      btnCopilotUnlock.disabled = false;
    }
  });

  btnCopilotScan.addEventListener('click', async () => {
    const sources: PortalSource[] = [];
    if ((document.getElementById('copilot-src-jira') as HTMLInputElement).checked) {
      sources.push('jira');
    }
    if ((document.getElementById('copilot-src-servicenow') as HTMLInputElement).checked) {
      sources.push('servicenow');
    }
    if ((document.getElementById('copilot-src-salesforce') as HTMLInputElement).checked) {
      sources.push('salesforce');
    }

    const slaThresholdMins = Math.max(10, Number(inputCopilotSla.value) || 60);

    await client.addJob({
      id: 'portal-copilot',
      name: 'Enterprise Portal Copilot',
      handler: 'portal-copilot',
      schedule: { type: 'interval', ms: 60_000 },
      misfirePolicy: 'run_once',
      payload: {
        sources: sources.length > 0 ? sources : ['jira', 'servicenow', 'salesforce'],
        slaThresholdMins,
      },
      encryptPayload: true,
      encryptCheckpoints: true,
      maxRetries: 2,
      retryDelayMs: 300,
    });
    await client.triggerJob('portal-copilot').catch((err) => console.warn(err)); // already running
  });

  // Use Case 02: Start / reset 5-stage checkpointed research loop
  btnResearchStart.addEventListener('click', async () => {
    const topic = inputResearchTopic.value.trim() || 'Client-Side Agentic Systems';
    const simulate429 = checkboxResearch429.checked;

    await client.removeJob('research-agent').catch(() => {});
    researchProgressEl.textContent = '0 / 5 stages';
    researchProgressEl.className = 'pill pill-warning';
    researchStatusMetaEl.textContent = 'starting…';
    researchFindingsEl.innerHTML = '';
    researchMemoEl.textContent = `Starting 5-stage checkpointed synthesis for "${topic}"…`;
    researchStepperEl.querySelectorAll('.stage-step').forEach((el) => el.classList.remove('is-done'));

    await client.addJob({
      id: 'research-agent',
      name: 'Deep Research Agent',
      handler: 'research-agent',
      schedule: { type: 'interval', ms: 160 },
      misfirePolicy: 'run_once',
      payload: {
        topic,
        ...(simulate429 ? { simulateRateLimitAtStage: 'fetch_sources' as const } : {}),
      },
      encryptPayload: true,
      encryptCheckpoints: true,
      maxRetries: 2,
      retryDelayMs: 180,
    });
    await client.triggerJob('research-agent').catch((err) => console.warn(err)); // already running
  });

  btnResearchReset.addEventListener('click', async () => {
    await client.removeJob('research-agent').catch(() => {});
    researchProgressEl.textContent = '0 / 5 stages';
    researchProgressEl.className = 'pill pill-neutral';
    researchStatusMetaEl.textContent = 'idle';
    researchFindingsEl.innerHTML = '';
    researchMemoEl.textContent =
      'Launch the pipeline to synthesize an encrypted, checkpointed executive research memo.';
    researchStepperEl.querySelectorAll('.stage-step').forEach((el) => el.classList.remove('is-done'));
  });

  // Use Case 03: Local Compliance scan + live AES-GCM key rotation
  btnComplianceScan.addEventListener('click', async () => {
    const noteTitle = inputComplianceTitle.value.trim() || 'Untitled Local Note';
    const noteText = inputComplianceText.value;

    await client.addJob({
      id: 'compliance-brain',
      name: 'Local Compliance Brain',
      handler: 'compliance-brain',
      schedule: { type: 'interval', ms: 300_000 },
      misfirePolicy: 'run_once',
      payload: {
        noteTitle,
        noteText,
        maxMemoryEntries: 6,
      },
      encryptPayload: true,
      encryptCheckpoints: true,
      maxRetries: 1,
      retryDelayMs: 250,
    });
    await client.triggerJob('compliance-brain').catch((err) => console.warn(err)); // already running
  });

  btnComplianceRotate.addEventListener('click', async () => {
    try {
      const { keyId } = await client.rotateKey();
      complianceKeyMetaEl.textContent = `active key: ${keyId}`;
    } catch (err) {
      // Expected after unlocking the Portal Copilot vault: its key must not move to disk.
      complianceKeyMetaEl.textContent = err instanceof Error ? err.message : String(err);
    }
  });

  await client.start();
  livePanel = await initLivePanel({ client, namespace, dbName, settings: liveSettings });
  const liveCheckpoint = await inspectionStorage.getCheckpoint('issue-watch', namespace);
  if (liveCheckpoint) {
    livePanel.showCheckpoint(liveCheckpoint.state as IssueWatchCheckpoint);
    switchTab('research');
  }
  const status = await client.getStatus();
  updateLeaderUI(status.isLeader);
  await refreshStorageEstimate();
  await refreshComplianceRawInspector();
}

void main();
