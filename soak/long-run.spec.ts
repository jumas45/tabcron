import { chromium, firefox, webkit, expect, test, type BrowserContext, type Page, type Route } from '@playwright/test';
import { auditSoak, type SoakData } from '../examples/soak/audit';
import { chromePath, env, newProfileDir, saveReport, signalBrowser } from './browser-process.mjs';

/**
 * Runs the live demo for hours and keeps disturbing it, then judges it with the demo's own health
 * check. Settings: SOAK_MINUTES, SOAK_BROWSER, SOAK_EVERY (seconds), SOAK_REPOS, SOAK_SEED,
 * GITHUB_TOKEN, and SOAK_FAKE_GITHUB=1 to try it without network access.
 */
const MIN = 60_000;
const minutes = Number(env.SOAK_MINUTES ?? 30);
const browserName = (env.SOAK_BROWSER ?? 'chromium') as 'chromium' | 'firefox' | 'webkit';
const everySeconds = Number(env.SOAK_EVERY ?? 120);
const everyMs = everySeconds * 1_000;
/** Disturbances last a few of these, so that even the 10-minute schedule sees all of them. */
const unit = Math.min(everyMs, 5 * MIN);
const repos = env.SOAK_REPOS ?? 'nodejs/node, microsoft/vscode';
const seed = Number(env.SOAK_SEED ?? 1);
const slug = 'long_run';
const dbName = `tabcron_studio_${slug}`;
const url = `http://127.0.0.1:4174/?ns=${slug}&db=${dbName}&liveEvery=${everySeconds}`;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const started = Date.now();
const say = (text: string) => console.log(`[${((Date.now() - started) / MIN).toFixed(1)} min] ${text}`);

/** A small seeded generator, so a failing run can be repeated with the same disturbances. */
let randomState = seed >>> 0;
function random(): number {
  randomState = (randomState + 0x6d2b79f5) >>> 0;
  let t = randomState;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const between = (low: number, high: number) => low + random() * (high - low);

test(`runs for ${minutes} minutes in ${browserName}, every ${everySeconds} seconds`, async () => {
  const profile = newProfileDir();
  const github = { online: true, requests: 0, waiting: 0, statuses: {} as Record<string, number>, issues: 0, unreachable: 0 };
  const pageErrors: string[] = [];
  const events: Record<string, number> = {};
  let context: BrowserContext;

  /** Sends the page's request on to GitHub. The token only raises GitHub's hourly request limit. */
  async function answer(route: Route): Promise<void> {
    github.requests += 1;
    if (!github.online) return route.abort('internetdisconnected');
    github.waiting += 1;
    try {
      // Slow answers leave time to interrupt a run in the middle.
      await sleep(between(200, 4_000));
      if (env.SOAK_FAKE_GITHUB) {
        github.statuses['200 (fake)'] = (github.statuses['200 (fake)'] ?? 0) + 1;
        github.issues += 1;
        return await route.fulfill({
          headers: { 'access-control-allow-origin': '*' },
          json: [{ number: 1, title: 'Issue', html_url: 'https://github.com/a/b/issues/1', updated_at: String(github.requests) }],
        });
      }
      const response = await route.fetch({
        headers: {
          accept: 'application/vnd.github+json',
          'user-agent': 'tabcron-long-run-test',
          ...(env.GITHUB_TOKEN ? { authorization: `Bearer ${env.GITHUB_TOKEN}` } : {}),
        },
        timeout: 30_000,
      });
      github.statuses[response.status()] = (github.statuses[response.status()] ?? 0) + 1;
      if (response.ok()) github.issues += ((await response.json()) as unknown[]).length;
      await route.fulfill({ response });
    } catch {
      // The tab or browser went away while GitHub was answering, or GitHub did not answer.
      github.unreachable += 1;
      await route.abort().catch(() => {});
    } finally {
      github.waiting -= 1;
    }
  }

  async function launch(): Promise<void> {
    context = await { chromium, firefox, webkit }[browserName].launchPersistentContext(profile, {
      executablePath: browserName === 'chromium' ? chromePath : undefined,
    });
    await context.route('https://api.github.com/**', answer);
  }

  async function openTab(): Promise<Page> {
    const page = await context.newPage();
    page.on('pageerror', (error) => pageErrors.push(`${new Date().toISOString()} ${error.message}`));
    await page.goto(url);
    await expect(page.getByTestId('studio-leader-badge')).toHaveText(/^\s*(LEADER|STANDBY)\s*$/, { timeout: 60_000 });
    return page;
  }

  async function isLeader(page: Page): Promise<boolean> {
    return (await page.getByTestId('studio-leader-badge').textContent({ timeout: 30_000 }))?.trim() === 'LEADER';
  }

  const tabs = () => context.pages().filter((page) => page.url().startsWith(url));

  /** Half of the time, waits until a run is talking to GitHub, so the disturbance hits it. */
  async function maybeMidRun(): Promise<string> {
    if (random() < 0.5) return '';
    const until = Date.now() + everyMs + 30_000;
    while (github.waiting === 0 && Date.now() < until) await sleep(50);
    return github.waiting > 0 ? ' during a run' : '';
  }

  const disturbances: Record<string, () => Promise<string>> = {
    'close the leader tab': async () => {
      const when = await maybeMidRun();
      for (let tries = 0; tries < 60; tries++) {
        for (const page of tabs()) {
          if (!(await isLeader(page))) continue;
          await page.close();
          await sleep(between(1_000, 20_000));
          await openTab();
          return when;
        }
        await sleep(1_000);
      }
      throw new Error('No tab is the leader');
    },
    'reload every tab': async () => {
      const when = await maybeMidRun();
      await Promise.all(tabs().map((page) => page.reload()));
      return when;
    },
    'close every tab': async () => {
      const when = await maybeMidRun();
      // The browser itself stays open: its first, empty tab is left alone.
      await Promise.all(tabs().map((page) => page.close()));
      const pause = between(1, 3) * unit;
      await sleep(pause);
      await openTab();
      await openTab();
      return `${when} for ${Math.round(pause / 1_000)} s`;
    },
    'go offline': async () => {
      const when = await maybeMidRun();
      const pause = between(1, 4) * unit;
      github.online = false;
      await sleep(pause);
      github.online = true;
      return `${when} for ${Math.round(pause / 1_000)} s`;
    },
    'freeze the browser': async () => {
      const when = await maybeMidRun();
      const pause = between(0.5, 4) * unit;
      const count = signalBrowser(profile, 'SIGSTOP');
      await sleep(pause);
      signalBrowser(profile, 'SIGCONT');
      return `${when} for ${Math.round(pause / 1_000)} s (${count} processes)`;
    },
    'crash the browser': async () => {
      const when = await maybeMidRun();
      const closed = context.waitForEvent('close', { timeout: 60_000 });
      signalBrowser(profile, 'SIGKILL');
      await closed;
      await sleep(between(1_000, unit));
      await launch();
      await openTab();
      await openTab();
      return when;
    },
  };

  /** Reads the demo's log out of the browser and judges it here. */
  async function check() {
    const page = tabs()[0]!;
    const log = await page.evaluate(async (name) => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(name);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const tx = db.transaction(['config', 'runs', 'awake']);
      const get = <T,>(request: IDBRequest<T>) =>
        new Promise<T>((resolve, reject) => {
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
      const [config, runs, awake] = await Promise.all([
        get(tx.objectStore('config').get('current')),
        get(tx.objectStore('runs').getAll()),
        get(tx.objectStore('awake').getAll()),
      ]);
      db.close();
      return { config, runs, awake };
    }, `${dbName}_soak`);
    // Six checks, once the page has read the log.
    await expect(page.getByTestId('live-checks').locator('li')).toHaveCount(6, { timeout: 60_000 });
    const rows = await page.getByTestId('live-checks').locator('li').allTextContents();
    const report = auditSoak({ ...(log as Omit<SoakData, 'job'>), job: null }, Date.now());
    // Only the page can see TabCron's locks, so these two come from its own health check.
    report.stuck = !rows.some((row) => row.startsWith('Stuck') && row.endsWith('None'));
    report.gaveUp = !rows.some((row) => row.startsWith('Gave up') && row.endsWith('None'));
    report.healthy = report.healthy && !report.stuck && !report.gaveUp;
    return { report, log };
  }

  await launch();
  const first = await openTab();
  await first.getByTestId('tab-usecase-research').click();
  await first.getByTestId('radio-research-live').check();
  await first.getByTestId('input-live-repos').fill(repos);
  await first.getByTestId('btn-live-start').click();
  await openTab();
  say(`Started. Seed ${seed}.`);

  // Leave the last rounds undisturbed, so everything has time to recover.
  const end = started + minutes * MIN;
  const longest = 4 * unit + everyMs + MIN;
  let queue: string[] = [];
  while (Date.now() + longest + 2 * unit + 2 * everyMs < end) {
    await sleep(between(0.5, 2) * unit);
    if (queue.length === 0) queue = Object.keys(disturbances).sort(() => random() - 0.5);
    const name = queue.pop()!;
    const detail = await disturbances[name]!();
    events[name] = (events[name] ?? 0) + 1;
    const { report } = await check();
    say(
      `${name}${detail}. ${report.completed} completed, ${report.expected} checked, ${report.failedAttempts} failed, ` +
        `${report.interrupted} interrupted. ${report.healthy ? 'Healthy.' : 'PROBLEM ' + JSON.stringify(report)}`
    );
  }
  say('No more disturbances. Waiting for the end.');
  while (Date.now() < end) await sleep(Math.min(10_000, Math.max(0, end - Date.now())));

  const { report, log } = await check();
  const visibleChanges = await tabs()[0]!.getByTestId('live-changes-meta').textContent();
  const summary = { browser: browserName, everySeconds, minutes, seed, events, github, pageErrors, visibleChanges, report };
  saveReport(`${browserName}-${everySeconds}s`, { ...summary, log });
  console.log(`RESULT ${JSON.stringify(summary)}`);
  await context!.close();

  expect(report.healthy, 'health check').toBe(true);
  expect(pageErrors, 'uncaught errors in the page').toEqual([]);
  expect(Object.keys(events).sort(), 'every kind of disturbance happened').toEqual(Object.keys(disturbances).sort());
  expect(github.issues, 'issues received from GitHub').toBeGreaterThan(0);
  // Guards against a "healthy" result that only means nothing was checked.
  expect(report.expected, 'scheduled times checked').toBeGreaterThan((minutes * MIN) / everyMs / 4);
  expect(report.completed, 'completed runs').toBeGreaterThan((minutes * MIN) / everyMs / 4);
});
