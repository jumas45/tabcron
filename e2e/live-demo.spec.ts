import { test, expect, type BrowserContext } from '@playwright/test';

const EXAMPLES = 'http://127.0.0.1:4174';

/** Stands in for GitHub, so the test needs no network. One issue changes on every request. */
async function fakeGitHub(context: BrowserContext): Promise<{ online: boolean; requests: number }> {
  const state = { online: true, requests: 0 };
  await context.route('https://api.github.com/**', async (route) => {
    state.requests += 1;
    if (!state.online) return route.abort('internetdisconnected');
    await route.fulfill({
      headers: { 'access-control-allow-origin': '*' },
      json: [
        { number: 1, title: 'Steady issue', html_url: 'https://github.com/a/one/issues/1', updated_at: 'same' },
        { number: 2, title: '<b>Busy</b> issue', html_url: 'https://github.com/a/one/issues/2', updated_at: String(state.requests) },
      ],
    });
  });
  return state;
}

// liveEvery=4 runs the job every 4 seconds instead of every 10 minutes.
const liveUrl = (slug: string) => `${EXAMPLES}/?ns=${slug}&db=tabcron_studio_${slug}&tick=100&liveEvery=4`;
const newSlug = () => `live_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

test.describe('Live demo with real-looking GitHub data', () => {
  test('keeps running healthily while tabs close and the network drops', async ({ context }) => {
    test.setTimeout(90_000);
    const github = await fakeGitHub(context);
    const url = liveUrl(newSlug());

    const first = await context.newPage();
    await first.goto(url);
    await expect(first.getByTestId('studio-leader-badge')).toHaveText('LEADER', { timeout: 10_000 });
    await first.getByTestId('tab-usecase-research').click();
    await first.getByTestId('radio-research-live').check();
    await first.getByTestId('input-live-repos').fill('a/one');
    await first.getByTestId('btn-live-start').click();
    await expect(first.getByTestId('live-changes')).toContainText('<b>Busy</b> issue', { timeout: 20_000 });
    await expect(first.getByTestId('live-changes')).not.toContainText('Steady issue');

    // A second tab finds the running test by itself and takes over when the first one closes.
    const second = await context.newPage();
    await second.goto(url);
    await expect(second.getByTestId('live-verdict')).toHaveText('No problems found', { timeout: 10_000 });
    await expect(second.getByTestId('input-live-repos')).toHaveValue('a/one');
    await first.close();
    const before = github.requests;
    await expect.poll(() => github.requests, { timeout: 20_000 }).toBeGreaterThan(before + 1);

    github.online = false;
    await expect(second.getByTestId('live-summary')).toContainText(/[1-9]\d* failed attempt/, { timeout: 20_000 });
    github.online = true;
    const offline = github.requests;
    await expect.poll(() => github.requests, { timeout: 30_000 }).toBeGreaterThan(offline + 1);

    for (const name of ['Repeated', 'Overlapping', 'Dropped', 'Stuck', 'Gave up']) {
      await expect(second.getByTestId('live-checks').locator('li', { hasText: name })).toContainText('None');
    }
  });

  test('reports a repeated run as a problem', async ({ context }) => {
    await fakeGitHub(context);
    const slug = newSlug();
    const page = await context.newPage();
    await page.goto(liveUrl(slug));
    await page.getByTestId('tab-usecase-research').click();
    await page.getByTestId('radio-research-live').check();
    await expect(page.getByTestId('live-verdict')).toHaveText('Not started');
    await page.getByTestId('input-live-repos').fill('not a repo');
    await page.getByTestId('btn-live-start').click();
    await expect(page.getByRole('status')).toContainText('not in the form owner/name');
    await page.getByTestId('input-live-repos').fill('a/one');
    await page.getByTestId('btn-live-start').click();
    await expect(page.getByTestId('live-verdict')).toHaveText('No problems found', { timeout: 10_000 });

    // Forge a second completion of the same scheduled run.
    await page.evaluate(async (name) => {
      const db = await new Promise<IDBDatabase>((resolve) => {
        const req = indexedDB.open(name);
        req.onsuccess = () => resolve(req.result);
      });
      const tx = db.transaction('runs', 'readwrite');
      const slot = Math.floor(Date.now() / 4_000) * 4_000;
      for (const [runId, offset] of [['x', 0], ['y', 100]] as const) {
        tx.objectStore('runs').put({ runId, tabId: 't', attempt: 1, startedAt: slot + offset, endedAt: slot + offset + 1, outcome: 'ok' });
      }
      await new Promise((resolve) => { tx.oncomplete = resolve; });
      db.close();
    }, `tabcron_studio_${slug}_soak`);
    await expect(page.getByTestId('live-verdict')).toHaveText('Problem found', { timeout: 10_000 });
    await expect(page.getByTestId('live-checks').locator('li', { hasText: 'Repeated' })).not.toContainText('None');
  });
});
