import type { JobContext } from '../../src/types';

export interface IssueWatchPayload {
  /** Public GitHub repositories as `owner/name`. */
  repos: string[];
}

export interface IssueChange {
  repo: string;
  number: number;
  title: string;
  url: string;
  kind: 'new' | 'updated';
}

export interface IssueWatchCheckpoint {
  roundsCompleted: number;
  lastRoundAt: number | null;
  /** Repositories already handled in the current round, so an interrupted round can continue. */
  doneThisRound: string[];
  changesThisRound: IssueChange[];
  /** Last seen `updated_at` per issue number, per repository. */
  seen: Record<string, Record<string, string>>;
  /** Most recent changes first. */
  changes: IssueChange[];
}

export interface IssueWatchOptions {
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  /** Wait before each request. Keeps the load on GitHub low and the run long enough to interrupt. */
  pauseMs: number;
}

interface GitHubIssue {
  number: number;
  title: string;
  html_url: string;
  updated_at: string;
  pull_request?: unknown;
}

const MAX_REPOS = 5;
const MAX_CHANGES = 50;
const MAX_SEEN_PER_REPO = 200;

/** Parses a comma, space, or line separated list. Throws with a message fit to show the user. */
export function parseRepos(text: string): string[] {
  const repos = [...new Set(text.split(/[\s,]+/).filter(Boolean))];
  if (repos.length === 0) throw new Error('Enter at least one repository, such as nodejs/node.');
  if (repos.length > MAX_REPOS) {
    throw new Error(`Use up to ${MAX_REPOS} repositories. GitHub limits requests without a login.`);
  }
  for (const repo of repos) {
    if (!/^[\w-]+\/(?!\.{1,2}$)[\w.-]+$/.test(repo)) throw new Error(`"${repo}" is not in the form owner/name.`);
  }
  return repos;
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function fetchIssues(
  repo: string,
  signal: AbortSignal,
  fetcher: IssueWatchOptions['fetch']
): Promise<GitHubIssue[]> {
  const url = `https://api.github.com/repos/${repo}/issues?state=all&sort=updated&per_page=30`;
  const res = await fetcher(url, { signal, cache: 'no-store' });
  if (!res.ok) {
    const limited = res.status === 429 || res.headers.get('x-ratelimit-remaining') === '0';
    throw new Error(limited ? 'GitHub rate limit reached' : `GitHub returned ${res.status} for ${repo}`);
  }
  const body: unknown = await res.json();
  if (!Array.isArray(body)) throw new Error(`GitHub sent an unexpected answer for ${repo}`);
  // The issues endpoint also lists pull requests.
  return (body as GitHubIssue[]).filter((issue) => !issue.pull_request);
}

/**
 * Checks each repository for issues that are new or changed since the last round. Progress is
 * saved after every repository, so a closed tab costs at most one request.
 */
export async function runIssueWatch(
  ctx: JobContext<IssueWatchPayload, IssueWatchCheckpoint>,
  options: IssueWatchOptions
): Promise<void> {
  let state: IssueWatchCheckpoint = (await ctx.getCheckpoint()) ?? {
    roundsCompleted: 0,
    lastRoundAt: null,
    doneThisRound: [],
    changesThisRound: [],
    seen: {},
    changes: [],
  };

  for (const repo of ctx.payload.repos) {
    if (state.doneThisRound.includes(repo)) continue;

    await pause(options.pauseMs, ctx.signal);
    const issues = await fetchIssues(repo, ctx.signal, options.fetch);
    ctx.signal.throwIfAborted();

    const before = state.seen[repo];
    const newest = Math.max(0, ...Object.keys(before ?? {}).map(Number));
    const found: IssueChange[] = [];
    for (const issue of issues) {
      // The first look at a repository only sets the baseline.
      if (!before || before[issue.number] === issue.updated_at) continue;
      found.push({
        repo,
        number: issue.number,
        title: issue.title,
        url: issue.html_url,
        // An older issue can surface for the first time because someone just commented on it.
        kind: issue.number > newest ? 'new' : 'updated',
      });
    }

    // Always remember what is listed now, plus the newest of what was seen earlier.
    const listed = Object.fromEntries(issues.map((i) => [i.number, i.updated_at]));
    const earlier = Object.entries(before ?? {}).filter(([number]) => !(number in listed));
    const room = Math.max(0, MAX_SEEN_PER_REPO - issues.length);
    const kept = room > 0 ? earlier.slice(-room) : [];
    state = {
      ...state,
      doneThisRound: [...state.doneThisRound, repo],
      changesThisRound: [...state.changesThisRound, ...found],
      seen: { ...state.seen, [repo]: { ...Object.fromEntries(kept), ...listed } },
    };
    await ctx.saveCheckpoint(state);
  }

  await ctx.saveCheckpoint({
    ...state,
    roundsCompleted: state.roundsCompleted + 1,
    lastRoundAt: Date.now(),
    doneThisRound: [],
    changesThisRound: [],
    changes: [...state.changesThisRound, ...state.changes].slice(0, MAX_CHANGES),
  });
}
