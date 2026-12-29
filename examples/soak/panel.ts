import { LeaderElection, type JobSchedule, type TabCronClient } from '../../src/index';
import {
  parseRepos,
  type IssueWatchCheckpoint,
  type IssueWatchPayload,
} from '../agents/issue-watcher';
import { auditSoak, type SoakReport } from './audit';
import { SoakLog } from './log';

const JOB_ID = 'issue-watch';

export interface LiveSettings {
  everyMs: number;
  graceMs: number;
  pauseMs: number;
  heartbeatMs: number;
}

/** Ten minutes between rounds stays well below GitHub's limit of 60 requests an hour. */
export function readLiveSettings(params: URLSearchParams): LiveSettings {
  const testSeconds = Number(params.get('liveEvery'));
  if (Number.isInteger(testSeconds) && testSeconds > 0 && testSeconds < 60) {
    return { everyMs: testSeconds * 1_000, graceMs: testSeconds * 500, pauseMs: 20, heartbeatMs: 200 };
  }
  // The long-run test. The grace covers TabCron's longest wait between retries, about 72 seconds.
  if (testSeconds === 120) {
    return { everyMs: 120_000, graceMs: 90_000, pauseMs: 5_000, heartbeatMs: 5_000 };
  }
  return { everyMs: 600_000, graceMs: 120_000, pauseMs: 5_000, heartbeatMs: 15_000 };
}

function scheduleFor(everyMs: number): JobSchedule {
  const expr = everyMs < 60_000 ? `*/${everyMs / 1_000} * * * * *` : `*/${everyMs / 60_000} * * * *`;
  return { type: 'cron', expr, timezone: 'UTC' };
}

function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

function formatDuration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours} h ${minutes % 60} min` : `${Math.floor(hours / 24)} d ${hours % 24} h`;
}

export async function initLivePanel(options: {
  client: TabCronClient;
  namespace: string;
  dbName: string;
  settings: LiveSettings;
}): Promise<{ showCheckpoint(cp: IssueWatchCheckpoint): void }> {
  const { client, namespace, dbName, settings } = options;
  const log = new SoakLog(`${dbName}_soak`);

  const sampleView = byId('research-sample-view');
  const liveView = byId('research-live-view');
  const modeInputs = document.querySelectorAll<HTMLInputElement>('input[name="research-mode"]');
  const reposInput = byId<HTMLInputElement>('input-live-repos');
  const startButton = byId<HTMLButtonElement>('btn-live-start');
  const stopButton = byId<HTMLButtonElement>('btn-live-stop');
  const copyButton = byId<HTMLButtonElement>('btn-live-copy');
  const messageEl = byId('live-message');
  const verdictEl = byId('live-verdict');
  const summaryEl = byId('live-summary');
  const checksEl = byId('live-checks');
  const changesMetaEl = byId('live-changes-meta');
  const changesEl = byId('live-changes');
  let lastReport: SoakReport | null = null;

  function setMode(mode: 'sample' | 'live'): void {
    modeInputs.forEach((input) => { input.checked = input.value === mode; });
    sampleView.classList.toggle('hidden', mode !== 'sample');
    liveView.classList.toggle('hidden', mode !== 'live');
    byId('research-progress').classList.toggle('hidden', mode === 'live');
  }

  function renderReport(report: SoakReport | null, running: boolean): void {
    lastReport = report;
    copyButton.disabled = !report;
    startButton.textContent = running ? 'Restart Test' : 'Start Watching';
    stopButton.disabled = !running;
    checksEl.replaceChildren();
    if (!report) {
      verdictEl.textContent = 'Not started';
      verdictEl.className = 'pill pill-neutral';
      summaryEl.textContent = 'Start watching, then use this browser as you normally would for a few days.';
      return;
    }

    verdictEl.textContent = report.healthy ? 'No problems found' : 'Problem found';
    verdictEl.className = `pill ${report.healthy ? 'pill-success' : 'pill-danger'}`;
    summaryEl.textContent =
      `${running ? 'Running' : 'Stopped'}. ${report.completed} runs completed. ${report.expected} scheduled times ` +
      `checked, with a tab awake for ${formatDuration(report.awakeMs)} of ${formatDuration(report.to - report.from)}. ` +
      `${report.failedAttempts} failed attempts and ${report.interrupted} interrupted runs, which are normal when ` +
      `you go offline or close a tab.`;

    const checks: Array<[string, number[] | boolean]> = [
      ['Missed: a tab was awake, but nothing ran', report.missed],
      ['Repeated: the same run completed twice', report.repeated],
      ['Overlapping: two runs at the same time', report.overlapping],
      ['Dropped: an interrupted run was not picked up again', report.notResumed],
      ['Stuck: marked as running, but nothing is running it', report.stuck],
      ['Gave up: TabCron stopped retrying the job', report.gaveUp],
    ];
    for (const [label, result] of checks) {
      const failed = Array.isArray(result) ? result.length > 0 : result;
      const row = document.createElement('li');
      row.className = 'check-row';
      const text = document.createElement('span');
      text.textContent = label;
      const status = document.createElement('span');
      status.className = `pill ${failed ? 'pill-danger' : 'pill-success'}`;
      status.textContent = !failed ? 'None' : Array.isArray(result) ? String(result.length) : 'Yes';
      row.append(text, status);
      if (failed && Array.isArray(result)) {
        const times = document.createElement('span');
        times.className = 'check-times';
        times.textContent = result.slice(-5).map((t) => new Date(t).toLocaleString()).join(', ');
        row.append(times);
      }
      checksEl.append(row);
    }
  }

  function showCheckpoint(cp: IssueWatchCheckpoint): void {
    changesMetaEl.textContent = cp.lastRoundAt
      ? `round ${cp.roundsCompleted}, ${new Date(cp.lastRoundAt).toLocaleTimeString()}`
      : 'first round in progress';
    changesEl.replaceChildren();
    if (cp.changes.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'digest-banner';
      empty.textContent = cp.roundsCompleted
        ? 'No new or updated issues since the first round.'
        : 'The first round records what is already there.';
      changesEl.append(empty);
      return;
    }
    for (const change of cp.changes) {
      const card = document.createElement('div');
      card.className = 'record-card';
      const top = document.createElement('div');
      top.className = 'record-top';
      const link = document.createElement('a');
      link.className = 'record-title';
      link.textContent = `${change.repo} #${change.number}`;
      if (change.url.startsWith('https://github.com/')) link.href = change.url;
      link.target = '_blank';
      link.rel = 'noreferrer';
      const kind = document.createElement('span');
      kind.className = `pill ${change.kind === 'new' ? 'pill-success' : 'pill-neutral'}`;
      kind.textContent = change.kind;
      const body = document.createElement('p');
      body.className = 'record-body';
      body.textContent = change.title;
      top.append(link, kind);
      card.append(top, body);
      changesEl.append(card);
    }
  }

  async function refresh(): Promise<void> {
    const [data, job, locked] = await Promise.all([
      log.read(),
      client.getJob(JOB_ID),
      LeaderElection.isJobLocked(JOB_ID, undefined, namespace),
    ]);
    const running = Boolean(data && data.config.stoppedAt === undefined);
    renderReport(
      data &&
        auditSoak(
          { ...data, job: job ? { status: job.status, locked, updatedAt: job.updatedAt } : null },
          Date.now()
        ),
      running
    );
  }

  startButton.addEventListener('click', async () => {
    messageEl.textContent = '';
    let repos: string[];
    try {
      repos = parseRepos(reposInput.value);
    } catch (err) {
      messageEl.textContent = err instanceof Error ? err.message : String(err);
      return;
    }
    const current = await log.read();
    const running = current && current.config.stoppedAt === undefined;
    if (running && !window.confirm('Restart the test? This clears the results so far.')) return;
    startButton.disabled = true;
    try {
      await client.removeJob(JOB_ID);
      await log.begin({
        startedAt: Date.now(),
        everyMs: settings.everyMs,
        graceMs: settings.graceMs,
        timeoutMs: 60_000,
      });
      await client.addJob<IssueWatchPayload>({
        id: JOB_ID,
        name: 'GitHub Issue Watcher',
        handler: 'issue-watch',
        schedule: scheduleFor(settings.everyMs),
        misfirePolicy: 'run_once',
        payload: { repos },
        timeoutMs: 60_000,
        // Being offline for hours must not end the test, so keep retrying.
        maxRetries: 100_000,
        retryDelayMs: 5_000,
      });
      showCheckpoint({
        roundsCompleted: 0, lastRoundAt: null, doneThisRound: [], changesThisRound: [], seen: {}, changes: [],
      });
      // Do not wait for the run: it can take a while, and the page shows it when it is done.
      void client.triggerJob(JOB_ID).catch((err) => console.warn(err));
      await refresh();
    } finally {
      startButton.disabled = false;
    }
  });

  stopButton.addEventListener('click', async () => {
    await log.end(Date.now());
    await client.pauseJob(JOB_ID).catch(() => {});
    await refresh();
  });

  copyButton.addEventListener('click', async () => {
    if (!lastReport) return;
    const history = await client.getRuns(JOB_ID, 20);
    const text = JSON.stringify(
      { report: lastReport, latestRuns: history, browser: navigator.userAgent },
      null,
      2
    );
    try {
      await navigator.clipboard.writeText(text);
      messageEl.textContent = 'Report copied.';
    } catch {
      messageEl.textContent = 'The browser blocked copying. The report is in the developer console.';
      console.log(text);
    }
  });

  modeInputs.forEach((input) => {
    input.addEventListener('change', () => {
      if (input.checked) setMode(input.value === 'live' ? 'live' : 'sample');
    });
  });

  // Pick up a test that was already running before this tab was opened.
  const job = await client.getJob(JOB_ID);
  if (job) {
    setMode('live');
    reposInput.value = (job.payload as IssueWatchPayload).repos.join(', ');
  }
  await refresh();
  setInterval(() => void refresh().catch((err) => console.warn(err)), Math.min(5_000, settings.everyMs / 2));

  return { showCheckpoint };
}
