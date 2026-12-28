import {
  TabCronClient,
  TabCronCrypto,
  TabCronStorage,
  isEncryptedBlob,
  type EncryptedBlob,
  type StoredJobRecord,
  type TabCronEvent,
} from '../src/index';

interface AgentCheckpoint {
  step: number;
  lastRunAt: number;
  lastPayloadKeys: string[];
  notes: string[];
}

const params = new URLSearchParams(window.location.search);
const namespace = params.get('ns') || 'demo-console';
const dbName = params.get('db') || 'tabcron_demo_v1';
const tickIntervalMs = Math.max(50, Number(params.get('tick') || '250'));

const cryptoHelper = new TabCronCrypto();
const inspectionStorage = new TabCronStorage(dbName);

// DOM references
const leaderBadgeEl = document.getElementById('leader-badge')!;
const namespaceLabelEl = document.getElementById('namespace-label')!;
const metricRoleEl = document.getElementById('metric-role')!;
const metricActiveJobsEl = document.getElementById('metric-active-jobs')!;
const metricTotalRunsEl = document.getElementById('metric-total-runs')!;
const btnOpenPeer = document.getElementById('btn-open-peer') as HTMLButtonElement;
const btnRotateKey = document.getElementById('btn-rotate-key') as HTMLButtonElement;
const btnToggleElection = document.getElementById('btn-toggle-election') as HTMLButtonElement;
const btnClearLog = document.getElementById('btn-clear-log') as HTMLButtonElement;

const jobForm = document.getElementById('job-form') as HTMLFormElement;
const inputJobId = document.getElementById('input-job-id') as HTMLInputElement;
const inputJobName = document.getElementById('input-job-name') as HTMLInputElement;
const selectHandler = document.getElementById('select-handler') as HTMLSelectElement;
const selectScheduleType = document.getElementById('select-schedule-type') as HTMLSelectElement;
const intervalField = document.getElementById('interval-field')!;
const cronField = document.getElementById('cron-field')!;
const inputIntervalMs = document.getElementById('input-interval-ms') as HTMLInputElement;
const inputCronExpr = document.getElementById('input-cron-expr') as HTMLInputElement;
const selectMisfire = document.getElementById('select-misfire') as HTMLSelectElement;
const inputPayload = document.getElementById('input-payload') as HTMLInputElement;
const checkboxEncryptPayload = document.getElementById('checkbox-encrypt-payload') as HTMLInputElement;
const checkboxEncryptCheckpoints = document.getElementById(
  'checkbox-encrypt-checkpoints'
) as HTMLInputElement;
const formErrorEl = document.getElementById('form-error')!;

const jobsEmptyEl = document.getElementById('jobs-empty')!;
const jobsListEl = document.getElementById('jobs-list')!;
const encryptionInspectorEl = document.getElementById('encryption-inspector')!;
const eventLogEl = document.getElementById('event-log')!;

namespaceLabelEl.textContent = namespace;

let electionActive = true;
let inspectedJobId: string | null = null;
const seenEventKeys = new Set<string>();
const seenEventOrder: string[] = [];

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

function updateLeaderUI(isLeader: boolean): void {
  leaderBadgeEl.textContent = isLeader ? 'LEADER' : 'STANDBY';
  leaderBadgeEl.classList.toggle('role-leader', isLeader);
  leaderBadgeEl.classList.toggle('role-standby', !isLeader);
  metricRoleEl.textContent = isLeader ? 'Leader' : 'Standby';
  btnToggleElection.textContent = electionActive ? 'Release Lock' : 'Rejoin Election';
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
  } else if (ev.type === 'storage:quota_recovered') {
    detailSpan.textContent = `pruned ${ev.prunedRuns} runs`;
  } else {
    detailSpan.textContent = ev.namespace;
  }

  const timeSpan = document.createElement('span');
  timeSpan.className = 'event-time';
  timeSpan.textContent = formatTime(ev.timestamp);

  li.append(typeSpan, detailSpan, timeSpan);
  eventLogEl.prepend(li);
  while (eventLogEl.children.length > 60) {
    eventLogEl.lastElementChild?.remove();
  }
}

async function readCheckpointStep(jobId: string): Promise<number | null> {
  const cp = await inspectionStorage.getCheckpoint(jobId);
  if (!cp) return null;

  try {
    let data: unknown = cp.state;
    if (cp.encrypted && isEncryptedBlob(cp.state)) {
      const keyId = cp.state.keyId ?? 'default';
      const storageKey =
        keyId === 'default'
          ? `tabcron:key:${namespace}`
          : `tabcron:key:${namespace}:${keyId}`;
      const key = await inspectionStorage.getKey(storageKey);
      if (!key) return null;
      data = await cryptoHelper.decryptJSON<AgentCheckpoint>(key, cp.state);
    }
    if (data && typeof data === 'object' && 'step' in data && typeof (data as AgentCheckpoint).step === 'number') {
      return (data as AgentCheckpoint).step;
    }
  } catch {
    return null;
  }
  return null;
}

async function inspectJobRaw(jobId: string): Promise<void> {
  inspectedJobId = jobId;
  const rawJob = await inspectionStorage.getJob(jobId);
  const rawCheckpoint = await inspectionStorage.getCheckpoint(jobId);
  const runs = await inspectionStorage.getRunsForJob(jobId, 5);

  if (!rawJob) {
    encryptionInspectorEl.textContent = `Job "${jobId}" not found in IndexedDB.`;
    return;
  }

  const view = {
    store: dbName,
    jobId: rawJob.id,
    status: rawJob.status,
    encryptPayload: rawJob.encryptPayload,
    rawStoredPayload: summarizeRawValue(rawJob.payload),
    rawStoredCheckpoint: rawCheckpoint
      ? {
          encrypted: rawCheckpoint.encrypted,
          updatedAt: new Date(rawCheckpoint.updatedAt).toISOString(),
          rawState: summarizeRawValue(rawCheckpoint.state),
        }
      : null,
    recentRuns: runs.map((r) => ({
      runId: r.runId.slice(0, 8),
      status: r.status,
      attempt: r.attempt,
      error: r.error,
    })),
  };

  encryptionInspectorEl.textContent = JSON.stringify(view, null, 2);
}

async function bootstrapWorker(): Promise<Worker> {
  const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Worker bootstrap timed out')), 10_000);
    const onMsg = (ev: MessageEvent) => {
      if (ev.data?.kind === 'bootstrapped') {
        clearTimeout(timer);
        worker.removeEventListener('message', onMsg);
        resolve();
      }
    };
    worker.addEventListener('message', onMsg);
    worker.postMessage({ kind: 'bootstrap', namespace, dbName, tickIntervalMs });
  });
  return worker;
}

async function main(): Promise<void> {
  const worker = await bootstrapWorker();
  const client = new TabCronClient({ namespace, worker });

  interface JobRowRefs {
    row: HTMLDivElement;
    nameEl: HTMLSpanElement;
    metaEl: HTMLSpanElement;
    statusPill: HTMLSpanElement;
    cpPill: HTMLSpanElement;
    encPill: HTMLSpanElement;
    toggleBtn: HTMLButtonElement;
    status: StoredJobRecord['status'];
  }

  const jobRows = new Map<string, JobRowRefs>();
  let refreshPromise: Promise<void> | null = null;
  let refreshQueued = false;

  async function runRefreshOnce(): Promise<void> {
    const [status, jobs] = await Promise.all([client.getStatus(), client.listJobs()]);
    updateLeaderUI(status.isLeader);

    const activeCount = jobs.filter((j) => j.status === 'active' || j.status === 'running').length;
    metricActiveJobsEl.textContent = String(activeCount);

    let totalRuns = 0;
    const jobMeta = await Promise.all(
      jobs.map(async (job) => {
        const [runs, step] = await Promise.all([
          client.getRuns(job.id),
          readCheckpointStep(job.id),
        ]);
        totalRuns += runs.length;
        return { job, runCount: runs.length, step };
      })
    );
    metricTotalRunsEl.textContent = String(totalRuns);

    renderJobs(jobMeta);

    if (inspectedJobId) {
      await inspectJobRaw(inspectedJobId);
    }
  }

  function refreshDashboard(): Promise<void> {
    if (refreshPromise) {
      refreshQueued = true;
      return refreshPromise;
    }

    refreshPromise = (async () => {
      try {
        do {
          refreshQueued = false;
          await runRefreshOnce();
        } while (refreshQueued);
      } finally {
        refreshPromise = null;
      }
    })();

    return refreshPromise;
  }

  function createJobRow(jobId: string): JobRowRefs {
    const row = document.createElement('div');
    row.className = 'job-row';
    row.dataset.testid = `job-row-${jobId}`;

    const top = document.createElement('div');
    top.className = 'job-row-top';

    const titleGroup = document.createElement('div');
    titleGroup.className = 'job-title-group';

    const nameEl = document.createElement('span');
    nameEl.className = 'job-name';

    const metaEl = document.createElement('span');
    metaEl.className = 'job-meta';

    titleGroup.append(nameEl, metaEl);

    const badges = document.createElement('div');
    badges.className = 'job-badges';

    const statusPill = document.createElement('span');
    statusPill.dataset.testid = `job-status-${jobId}`;

    const cpPill = document.createElement('span');
    cpPill.className = 'pill pill-neutral hidden';
    cpPill.dataset.testid = `job-checkpoint-${jobId}`;

    const encPill = document.createElement('span');
    encPill.className = 'pill pill-neutral hidden';
    encPill.textContent = 'Encrypted Payload';

    badges.append(statusPill, cpPill, encPill);
    top.append(titleGroup, badges);

    const actions = document.createElement('div');
    actions.className = 'job-row-actions';

    const triggerBtn = document.createElement('button');
    triggerBtn.type = 'button';
    triggerBtn.className = 'btn btn-secondary btn-sm';
    triggerBtn.dataset.testid = `btn-trigger-${jobId}`;
    triggerBtn.textContent = 'Trigger Now';
    triggerBtn.onclick = async () => {
      await client.triggerJob(jobId);
      await refreshDashboard();
    };

    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'btn btn-secondary btn-sm';
    toggleBtn.dataset.testid = `btn-toggle-${jobId}`;

    const refs: JobRowRefs = {
      row,
      nameEl,
      metaEl,
      statusPill,
      cpPill,
      encPill,
      toggleBtn,
      status: 'active',
    };

    toggleBtn.onclick = async () => {
      if (refs.status === 'paused') {
        await client.resumeJob(jobId);
      } else {
        await client.pauseJob(jobId);
      }
      await refreshDashboard();
    };

    const inspectBtn = document.createElement('button');
    inspectBtn.type = 'button';
    inspectBtn.className = 'btn btn-secondary btn-sm';
    inspectBtn.dataset.testid = `btn-inspect-${jobId}`;
    inspectBtn.textContent = 'Inspect IDB';
    inspectBtn.onclick = async () => {
      await inspectJobRaw(jobId);
    };

    const deleteBtn = document.createElement('button');
    deleteBtn.type = 'button';
    deleteBtn.className = 'btn btn-danger-ghost btn-sm';
    deleteBtn.dataset.testid = `btn-delete-${jobId}`;
    deleteBtn.textContent = 'Delete';
    deleteBtn.onclick = async () => {
      if (inspectedJobId === jobId) {
        inspectedJobId = null;
      }
      await client.removeJob(jobId);
      await refreshDashboard();
    };

    actions.append(triggerBtn, toggleBtn, inspectBtn, deleteBtn);
    row.append(top, actions);
    jobsListEl.append(row);
    jobRows.set(jobId, refs);
    return refs;
  }

  function renderJobs(
    items: Array<{ job: StoredJobRecord; runCount: number; step: number | null }>
  ): void {
    jobsEmptyEl.classList.toggle('hidden', items.length > 0);

    const activeIds = new Set<string>();
    for (const { job, runCount, step } of items) {
      activeIds.add(job.id);
      const refs = jobRows.get(job.id) ?? createJobRow(job.id);

      const schedLabel =
        job.schedule.type === 'interval'
          ? `every ${job.schedule.ms}ms`
          : `cron "${job.schedule.expr}"`;

      refs.status = job.status;
      refs.nameEl.textContent = job.name;
      refs.metaEl.textContent = `${job.id} · ${job.handler} · ${schedLabel} · ${runCount} runs`;

      refs.statusPill.className = `pill status-${job.status}`;
      refs.statusPill.textContent = job.status;

      if (step !== null) {
        refs.cpPill.textContent = `Step ${step}${job.encryptCheckpoints ? ' (AES-GCM)' : ''}`;
        refs.cpPill.classList.remove('hidden');
      } else {
        refs.cpPill.classList.add('hidden');
      }

      refs.encPill.classList.toggle('hidden', !job.encryptPayload);
      refs.toggleBtn.textContent = job.status === 'paused' ? 'Resume' : 'Pause';
    }

    for (const [id, refs] of jobRows.entries()) {
      if (!activeIds.has(id)) {
        refs.row.remove();
        jobRows.delete(id);
      }
    }
  }

  // Subscribe to local worker events (authoritative for this tab's leadership state)
  client.subscribe((ev) => {
    if (ev.type === 'leader:acquired') {
      updateLeaderUI(true);
    } else if (ev.type === 'leader:lost') {
      updateLeaderUI(false);
    }
    appendEventLog(ev);
    void refreshDashboard();
  });

  // Subscribe to BroadcastChannel so Standby tabs mirror live events from the Leader tab
  const bc = new BroadcastChannel(`tabcron:events:${namespace}`);
  bc.onmessage = (msg) => {
    const ev = msg.data as TabCronEvent;
    if (!ev || typeof ev.type !== 'string') return;
    appendEventLog(ev);
    void refreshDashboard();
  };

  // UI handlers
  selectScheduleType.addEventListener('change', () => {
    const isCron = selectScheduleType.value === 'cron';
    intervalField.classList.toggle('hidden', isCron);
    cronField.classList.toggle('hidden', !isCron);
  });

  btnOpenPeer.addEventListener('click', () => {
    window.open(window.location.href, '_blank');
  });

  btnRotateKey.addEventListener('click', async () => {
    await client.rotateKey();
    await refreshDashboard();
  });

  btnToggleElection.addEventListener('click', async () => {
    if (electionActive) {
      electionActive = false;
      await client.stop();
    } else {
      electionActive = true;
      await client.start();
    }
    await refreshDashboard();
  });

  btnClearLog.addEventListener('click', () => {
    eventLogEl.innerHTML = '';
    seenEventKeys.clear();
    seenEventOrder.length = 0;
  });

  jobForm.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    formErrorEl.classList.add('hidden');
    formErrorEl.textContent = '';

    try {
      const id = inputJobId.value.trim();
      const name = inputJobName.value.trim();
      const handler = selectHandler.value;
      const schedule =
        selectScheduleType.value === 'cron'
          ? ({ type: 'cron', expr: inputCronExpr.value.trim() } as const)
          : ({ type: 'interval', ms: Number(inputIntervalMs.value) } as const);
      const misfirePolicy = selectMisfire.value as 'run_once' | 'skip' | 'catch_up';
      const rawPayload = inputPayload.value.trim();
      const payload = rawPayload.length > 0 ? JSON.parse(rawPayload) : undefined;

      await client.addJob({
        id,
        name,
        handler,
        schedule,
        misfirePolicy,
        payload,
        encryptPayload: checkboxEncryptPayload.checked,
        encryptCheckpoints: checkboxEncryptCheckpoints.checked,
        maxRetries: 2,
        retryDelayMs: 500,
      });

      await refreshDashboard();
    } catch (err) {
      formErrorEl.textContent = err instanceof Error ? err.message : String(err);
      formErrorEl.classList.remove('hidden');
    }
  });

  // Start leader election contention and render initial state
  await client.start();
  await refreshDashboard();
}

void main();
