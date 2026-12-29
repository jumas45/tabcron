import type { JobStatus } from '../../src/types';

export type SoakOutcome = 'ok' | 'error' | 'interrupted';

export interface SoakRun {
  runId: string;
  tabId: string;
  attempt: number;
  startedAt: number;
  /** Missing while the handler is running, and forever if its tab closed mid-run. */
  endedAt?: number;
  outcome?: SoakOutcome;
}

export interface SoakSpan {
  from: number;
  to: number;
}

export interface SoakConfig {
  startedAt: number;
  stoppedAt?: number;
  /** One run is expected every `everyMs`, aligned to the clock. */
  everyMs: number;
  /** How late a run may start, or an interrupted run may be picked up, before it is a problem. */
  graceMs: number;
  timeoutMs: number;
}

export interface SoakData {
  config: SoakConfig;
  runs: SoakRun[];
  /** Periods in which at least one tab was open and awake. Spans of different tabs may overlap. */
  awake: SoakSpan[];
  job: { status: JobStatus; locked: boolean; updatedAt: number } | null;
}

export interface SoakReport {
  healthy: boolean;
  from: number;
  to: number;
  awakeMs: number;
  expected: number;
  completed: number;
  failedAttempts: number;
  interrupted: number;
  /** Scheduled times with no run although a tab was awake. */
  missed: number[];
  /** Scheduled times that were completed more than once. */
  repeated: number[];
  /** Scheduled times of runs that overlapped an earlier one. */
  overlapping: number[];
  /** Scheduled times of interrupted runs that were not picked up again. */
  notResumed: number[];
  stuck: boolean;
  gaveUp: boolean;
}

function mergeSpans(spans: SoakSpan[]): SoakSpan[] {
  const merged: SoakSpan[] = [];
  for (const span of [...spans].sort((a, b) => a.from - b.from)) {
    const last = merged.at(-1);
    if (last && span.from <= last.to) {
      last.to = Math.max(last.to, span.to);
    } else {
      merged.push({ ...span });
    }
  }
  return merged;
}

function awakeBetween(spans: SoakSpan[], from: number, to: number): number {
  return spans.reduce((sum, s) => sum + Math.max(0, Math.min(s.to, to) - Math.max(s.from, from)), 0);
}

/**
 * Judges a multi-day run from the demo's own log. It deliberately does not read TabCron's run
 * history, because a bug that loses or repeats runs could just as well lose or repeat history.
 */
export function auditSoak({ config, runs: unsorted, awake: spans, job }: SoakData, now: number): SoakReport {
  const { everyMs, graceMs, timeoutMs } = config;
  const end = Math.min(now, config.stoppedAt ?? now);
  const awake = mergeSpans(spans);
  const runs = [...unsorted].sort((a, b) => a.startedAt - b.startedAt);
  const slotOf = (run: SoakRun) => Math.floor(run.startedAt / everyMs) * everyMs;

  const missed: number[] = [];
  let expected = 0;
  for (let slot = Math.ceil(config.startedAt / everyMs) * everyMs; slot + graceMs <= end; slot += everyMs) {
    if (!awake.some((s) => s.from <= slot && s.to >= slot + graceMs)) continue;
    expected += 1;
    // A run already in progress at the scheduled time covers it: TabCron merges the two.
    const covered = runs.some(
      (r) => r.startedAt <= slot + graceMs && (r.startedAt >= slot || (r.endedAt ?? r.startedAt) >= slot)
    );
    if (!covered) missed.push(slot);
  }

  const completions = new Map<number, number>();
  for (const run of runs) {
    if (run.outcome === 'ok') completions.set(slotOf(run), (completions.get(slotOf(run)) ?? 0) + 1);
  }
  const repeated = [...completions].filter(([, count]) => count > 1).map(([slot]) => slot);

  const overlapping: number[] = [];
  let latestEnd = -Infinity;
  for (const run of runs) {
    if (run.startedAt < latestEnd) overlapping.push(slotOf(run));
    latestEnd = Math.max(latestEnd, run.endedAt ?? -Infinity);
  }

  const cutShort = runs.filter(
    (r) =>
      r.outcome === 'interrupted' || (r.endedAt === undefined && now - r.startedAt > timeoutMs + graceMs)
  );
  const notResumed = cutShort
    .filter((run) => {
      const next = runs.find((r) => r.startedAt > run.startedAt)?.startedAt ?? end;
      return awakeBetween(awake, run.startedAt + timeoutMs, Math.min(next, end)) > graceMs;
    })
    .map(slotOf);

  const stuck =
    job?.status === 'running' && !job.locked && awakeBetween(awake, job.updatedAt, now) > graceMs;
  const gaveUp = job?.status === 'failed';

  return {
    healthy:
      missed.length + repeated.length + overlapping.length + notResumed.length === 0 && !stuck && !gaveUp,
    from: config.startedAt,
    to: end,
    awakeMs: awakeBetween(awake, config.startedAt, end),
    expected,
    completed: runs.filter((r) => r.outcome === 'ok').length,
    failedAttempts: runs.filter((r) => r.outcome === 'error').length,
    interrupted: cutShort.length,
    missed,
    repeated,
    overlapping,
    notResumed,
    stuck,
    gaveUp,
  };
}
