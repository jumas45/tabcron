import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { auditSoak, type SoakData, type SoakRun } from '../examples/soak/audit';
import { readLiveSettings } from '../examples/soak/panel';
import { SoakLog } from '../examples/soak/log';
import {
  parseRepos,
  runIssueWatch,
  type IssueWatchCheckpoint,
  type IssueWatchPayload,
} from '../examples/agents/issue-watcher';
import type { JobContext } from '../src/types';

const MIN = 60_000;
const T0 = Date.UTC(2026, 11, 29, 9, 0, 0);

describe('Live demo: health check', () => {
  const run = (atMin: number, over: Partial<SoakRun> = {}): SoakRun => ({
    runId: `r${atMin}`, tabId: 'tab', attempt: 1, startedAt: T0 + atMin * MIN,
    endedAt: T0 + atMin * MIN + 20_000, outcome: 'ok', ...over,
  });
  const data = (over: Partial<SoakData> = {}): SoakData => ({
    config: { startedAt: T0 - MIN, everyMs: 10 * MIN, graceMs: 2 * MIN, timeoutMs: MIN },
    runs: [run(0), run(10), run(20)],
    awake: [{ from: T0 - MIN, to: T0 + 25 * MIN }],
    job: { status: 'active', locked: false, updatedAt: T0 + 20 * MIN },
    ...over,
  });
  const at = T0 + 25 * MIN;

  it('reports a clean run', () => {
    expect(auditSoak(data(), at)).toMatchObject({
      healthy: true, expected: 3, completed: 3, missed: [], repeated: [], overlapping: [], notResumed: [], stuck: false,
    });
  });

  it('finds a missed run while a tab was awake', () => {
    const r = auditSoak(data({ runs: [run(0), run(20)] }), at);
    expect(r).toMatchObject({ healthy: false, missed: [T0 + 10 * MIN] });
  });

  it('does not expect runs while every tab was closed or asleep', () => {
    const r = auditSoak(data({
      runs: [run(0), run(20)],
      awake: [{ from: T0 - MIN, to: T0 + 5 * MIN }, { from: T0 + 15 * MIN, to: T0 + 25 * MIN }],
    }), at);
    expect(r).toMatchObject({ healthy: true, expected: 2, missed: [] });
  });

  it('joins the awake time of overlapping tabs', () => {
    const awake = [{ from: T0 - MIN, to: T0 + 11 * MIN }, { from: T0 + 9 * MIN, to: T0 + 25 * MIN }];
    expect(auditSoak(data({ awake, runs: [run(0), run(20)] }), at).missed).toEqual([T0 + 10 * MIN]);
  });

  it('does not judge a run whose grace period is still open', () => {
    expect(auditSoak(data({ runs: [run(0), run(10)] }), T0 + 21 * MIN)).toMatchObject({ healthy: true, expected: 2 });
  });

  it('finds the same occurrence completed twice', () => {
    const r = auditSoak(data({ runs: [run(0), run(10), run(11), run(20)] }), at);
    expect(r).toMatchObject({ healthy: false, repeated: [T0 + 10 * MIN] });
  });

  it('accepts a failed attempt followed by a retry', () => {
    const r = auditSoak(data({ runs: [run(0), run(10, { outcome: 'error' }), run(11), run(20)] }), at);
    expect(r).toMatchObject({ healthy: true, failedAttempts: 1, repeated: [] });
  });

  it('finds two runs at the same time', () => {
    const second = run(10, { runId: 'other', tabId: 'tab2', startedAt: T0 + 10 * MIN + 5_000, outcome: 'interrupted' });
    expect(auditSoak(data({ runs: [run(0), run(10), second, run(20)] }), at)).toMatchObject({ healthy: false, overlapping: [T0 + 10 * MIN] });
  });

  it('counts an interrupted run that was picked up again as healthy', () => {
    const cut = run(10, { endedAt: undefined, outcome: undefined });
    expect(auditSoak(data({ runs: [run(0), cut, run(11), run(20)] }), at)).toMatchObject({ healthy: true, interrupted: 1, notResumed: [] });
  });

  it('finds an interrupted run that nobody picked up', () => {
    const cut = run(10, { endedAt: undefined, outcome: undefined });
    expect(auditSoak(data({ runs: [run(0), cut, run(20)] }), at)).toMatchObject({ healthy: false, notResumed: [T0 + 10 * MIN] });
  });

  it('does not call a run that is still going interrupted', () => {
    const live = run(20, { endedAt: undefined, outcome: undefined });
    expect(auditSoak(data({ runs: [run(0), run(10), live] }), T0 + 20 * MIN + 10_000)).toMatchObject({ healthy: true, interrupted: 0 });
  });

  it('finds a job stuck as running with nobody holding its lock', () => {
    const job = { status: 'running' as const, locked: false, updatedAt: T0 + 20 * MIN };
    expect(auditSoak(data({ job }), at)).toMatchObject({ healthy: false, stuck: true });
    expect(auditSoak(data({ job: { ...job, locked: true } }), at).stuck).toBe(false);
    expect(auditSoak(data({ job: { ...job, updatedAt: at - 10_000 } }), at).stuck).toBe(false);
  });

  it('reports a job that gave up', () => {
    expect(auditSoak(data({ job: { status: 'failed', locked: false, updatedAt: at } }), at)).toMatchObject({ healthy: false, gaveUp: true });
  });

  it('stops expecting runs once the test is stopped', () => {
    const d = data({ runs: [run(0)] });
    d.config.stoppedAt = T0 + 5 * MIN;
    expect(auditSoak(d, at)).toMatchObject({ healthy: true, expected: 1 });
  });
});

describe('Live demo: settings', () => {
  const every = (value: string) => readLiveSettings(new URLSearchParams(value && `liveEvery=${value}`));

  it('checks GitHub every 10 minutes unless a test asks for a shorter time', () => {
    for (const value of ['', '0', '-4', '60', '119', '1.5', 'x']) {
      expect(every(value).everyMs, value).toBe(600_000);
    }
    expect(every('4').everyMs).toBe(4_000);
    expect(every('120').everyMs).toBe(120_000);
  });

  it('allows for the longest wait between retries', () => {
    for (const value of ['', '120']) expect(every(value).graceMs).toBeGreaterThan(60_000 * 1.2);
  });
});

describe('Live demo: soak log', () => {
  let log: SoakLog;
  beforeEach(() => { log = new SoakLog(`soak_${Math.random()}`); });
  afterEach(async () => { await log.close(); });

  const config = { startedAt: 1, everyMs: 10, graceMs: 1, timeoutMs: 1 };

  it('records runs and their outcome', async () => {
    await log.begin(config);
    await log.runStarted({ runId: 'a', tabId: 't', attempt: 1, startedAt: 5 });
    await log.runEnded('a', 'ok', 9);
    expect((await log.read())!.runs).toEqual([{ runId: 'a', tabId: 't', attempt: 1, startedAt: 5, endedAt: 9, outcome: 'ok' }]);
  });

  it('extends one awake span per tab and starts a new one after a gap', async () => {
    await log.begin(config);
    for (const t of [0, 15_000, 30_000]) await log.heartbeat('t', t);
    await log.heartbeat('t', 300_000);
    await log.heartbeat('u', 300_000);
    expect((await log.read())!.awake).toEqual([
      { from: 0, to: 30_000 }, { from: 300_000, to: 300_000 }, { from: 300_000, to: 300_000 },
    ]);
  });

  it('starting again clears the previous test, and nothing is read before the first', async () => {
    expect(await log.read()).toBeNull();
    await log.begin(config);
    await log.runStarted({ runId: 'a', tabId: 't', attempt: 1, startedAt: 5 });
    await log.begin({ ...config, startedAt: 2 });
    expect(await log.read()).toEqual({ config: { ...config, startedAt: 2 }, runs: [], awake: [] });
  });
});

describe('Live demo: GitHub issue watcher', () => {
  let saved: IssueWatchCheckpoint | null;
  let requests: string[];
  const ctx = (signal = new AbortController().signal): JobContext<IssueWatchPayload, IssueWatchCheckpoint> => ({
    jobId: 'issue-watch', runId: 'r', attempt: 1, signal,
    payload: { repos: ['a/one', 'b/two'] },
    getCheckpoint: async () => structuredClone(saved),
    saveCheckpoint: async (s) => { signal.throwIfAborted(); saved = structuredClone(s); },
    clearCheckpoint: async () => { saved = null; },
  });
  let issues: Record<string, unknown[]>;
  const fetcher = async (url: string | URL | Request) => {
    const repo = /repos\/([^/]+\/[^/]+)\/issues/.exec(String(url))![1]!;
    requests.push(repo);
    return new Response(JSON.stringify(issues[repo]), { status: 200 });
  };
  const issue = (number: number, updated_at: string, over = {}) => ({
    number, updated_at, title: `Issue ${number}`, html_url: `https://github.com/x/y/issues/${number}`, ...over,
  });

  beforeEach(() => {
    saved = null;
    requests = [];
    issues = { 'a/one': [issue(1, 'm1')], 'b/two': [issue(7, 'm1')] };
  });

  it('takes a baseline first, then reports only new and changed issues', async () => {
    await runIssueWatch(ctx(), { fetch: fetcher, pauseMs: 0 });
    expect(saved!.changes).toEqual([]);
    issues['a/one'] = [issue(1, 'm2'), issue(2, 'm2'), issue(3, 'm2', { pull_request: {} })];
    await runIssueWatch(ctx(), { fetch: fetcher, pauseMs: 0 });
    expect(saved!.changes.map((c) => [c.repo, c.number, c.kind])).toEqual([['a/one', 1, 'updated'], ['a/one', 2, 'new']]);
    expect(saved).toMatchObject({ roundsCompleted: 2, doneThisRound: [] });
  });

  it('does not report the same old issue again once many newer ones have been seen', async () => {
    saved = {
      roundsCompleted: 1, lastRoundAt: 1, doneThisRound: [], changesThisRound: [], changes: [],
      seen: { 'a/one': Object.fromEntries(Array.from({ length: 200 }, (_, i) => [i + 100, 'm1'])), 'b/two': { 7: 'm1' } },
    };
    issues['a/one'] = [issue(3, 'm2')]; // old issue, new comment
    await runIssueWatch(ctx(), { fetch: fetcher, pauseMs: 0 });
    await runIssueWatch(ctx(), { fetch: fetcher, pauseMs: 0 });
    expect(saved!.changes.map((c) => [c.number, c.kind])).toEqual([[3, 'updated']]);
    expect(Object.keys(saved!.seen['a/one']!).length).toBe(200);
  });

  it('continues with the next repository after an interruption instead of starting over', async () => {
    const stop = new AbortController();
    const cut = async (url: string | URL | Request) => { const r = await fetcher(url); stop.abort(); return r; };
    await expect(runIssueWatch(ctx(stop.signal), { fetch: cut, pauseMs: 0 })).rejects.toThrow();
    expect(saved).toBeNull(); // the first repository was cut off before it was saved
    let calls = 0;
    const failSecond = async (url: string | URL | Request) => { calls += 1; if (calls === 2) throw new TypeError('offline'); return fetcher(url); };
    await expect(runIssueWatch(ctx(), { fetch: failSecond, pauseMs: 0 })).rejects.toThrow(/offline/);
    expect(saved!.doneThisRound).toEqual(['a/one']);
    requests = [];
    await runIssueWatch(ctx(), { fetch: fetcher, pauseMs: 0 });
    expect(requests).toEqual(['b/two']);
    expect(saved).toMatchObject({ roundsCompleted: 1, doneThisRound: [] });
  });

  it('stops promptly while pausing between requests', async () => {
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 20);
    const started = Date.now();
    await expect(runIssueWatch(ctx(stop.signal), { fetch: fetcher, pauseMs: 5_000 })).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('explains a GitHub rate limit', async () => {
    const limited = async () => new Response('{}', { status: 403, headers: { 'x-ratelimit-remaining': '0' } });
    await expect(runIssueWatch(ctx(), { fetch: limited, pauseMs: 0 })).rejects.toThrow(/rate limit/i);
  });

  it('accepts only owner/name repositories, without duplicates, up to five', () => {
    expect(parseRepos(' a/one, b/two\na/one ')).toEqual(['a/one', 'b/two']);
    for (const bad of ['', 'nope', 'a/b/c', '../x/y', 'a/..', 'a/1,a/2,a/3,a/4,a/5,a/6']) expect(() => parseRepos(bad)).toThrow();
  });
});
