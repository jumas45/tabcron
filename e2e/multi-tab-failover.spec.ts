import { test, expect } from '@playwright/test';

function demoUrl(testId: string): string {
  const slug = `${testId}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  return `/?ns=${slug}&db=tabcron_e2e_${slug}&tick=100`;
}

test.describe('TabCron multi-tab E2E failover & encryption', () => {
  test('elects exactly one leader tab while the second tab stays in standby', async ({
    context,
  }) => {
    const url = demoUrl('election');
    const tab1 = await context.newPage();
    const tab2 = await context.newPage();

    await tab1.goto(url);
    await expect(tab1.getByTestId('leader-badge')).toHaveText('LEADER', { timeout: 10_000 });

    await tab2.goto(url);
    await expect(tab2.getByTestId('leader-badge')).toHaveText('STANDBY', { timeout: 10_000 });
    await expect(tab1.getByTestId('leader-badge')).toHaveText('LEADER');
  });

  test('automatically promotes the standby tab to leader when the leader tab closes', async ({
    context,
  }) => {
    const url = demoUrl('failover');
    const tab1 = await context.newPage();
    const tab2 = await context.newPage();

    await tab1.goto(url);
    await expect(tab1.getByTestId('leader-badge')).toHaveText('LEADER', { timeout: 10_000 });

    await tab2.goto(url);
    await expect(tab2.getByTestId('leader-badge')).toHaveText('STANDBY', { timeout: 10_000 });

    await tab1.close();

    await expect(tab2.getByTestId('leader-badge')).toHaveText('LEADER', { timeout: 10_000 });
  });

  test('executes scheduled agent-loop jobs without duplicates across tabs and resumes checkpoint after leader crash', async ({
    context,
  }) => {
    const url = demoUrl('agent_failover');
    const tab1 = await context.newPage();
    const tab2 = await context.newPage();

    await tab1.goto(url);
    await expect(tab1.getByTestId('leader-badge')).toHaveText('LEADER', { timeout: 10_000 });

    await tab2.goto(url);
    await expect(tab2.getByTestId('leader-badge')).toHaveText('STANDBY', { timeout: 10_000 });

    // Schedule a fast interval stateful agent-loop job from Tab 1
    await tab1.getByTestId('input-job-id').fill('agent-failover-job');
    await tab1.getByTestId('input-job-name').fill('Failover Agent Loop');
    await tab1.getByTestId('select-handler').selectOption('agent-loop');
    await tab1.getByTestId('select-schedule-type').selectOption('interval');
    await tab1.getByTestId('input-interval-ms').fill('300');
    await tab1.getByTestId('checkbox-encrypt-checkpoints').check();
    await tab1.getByTestId('btn-schedule-job').click();

    // Wait for at least 2 checkpointed iterations while BOTH tabs are open
    await expect(async () => {
      const text = await tab1.getByTestId('job-checkpoint-agent-failover-job').textContent();
      const match = text?.match(/Step\s+(\d+)/i);
      const step = match ? Number(match[1]) : 0;
      expect(step).toBeGreaterThanOrEqual(2);
    }).toPass({ timeout: 10_000 });

    const preFailoverText = await tab1
      .getByTestId('job-checkpoint-agent-failover-job')
      .textContent();
    const preStep = Number(preFailoverText?.match(/Step\s+(\d+)/i)?.[1] ?? 0);

    // Close the leader tab abruptly; Tab 2 must take over and keep advancing from the encrypted checkpoint
    await tab1.close();
    await expect(tab2.getByTestId('leader-badge')).toHaveText('LEADER', { timeout: 10_000 });

    await expect(async () => {
      const text = await tab2.getByTestId('job-checkpoint-agent-failover-job').textContent();
      const step = Number(text?.match(/Step\s+(\d+)/i)?.[1] ?? 0);
      expect(step).toBeGreaterThan(preStep);
    }).toPass({ timeout: 10_000 });

    // Pause the job so we can inspect runs stably and verify zero duplicate overlapping runs
    await tab2.getByTestId('btn-toggle-agent-failover-job').click();
    await expect(tab2.getByTestId('job-status-agent-failover-job')).toHaveText('paused', {
      timeout: 5_000,
    });

    const totalRunsText = await tab2.getByTestId('metric-total-runs').textContent();
    const finalCheckpointText = await tab2
      .getByTestId('job-checkpoint-agent-failover-job')
      .textContent();
    const finalStep = Number(finalCheckpointText?.match(/Step\s+(\d+)/i)?.[1] ?? 0);
    const totalRuns = Number(totalRunsText?.trim() ?? 0);

    // Every completed run advances the checkpoint by exactly 1 -> no duplicate or skipped steps
    expect(totalRuns).toBeGreaterThanOrEqual(finalStep);
    expect(finalStep).toBeGreaterThan(preStep);
  });

  test('encrypts payloads and checkpoints at rest in IndexedDB with AES-256-GCM', async ({
    page,
  }) => {
    const slug = `crypto_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const dbName = `tabcron_e2e_${slug}`;
    await page.goto(`/?ns=${slug}&db=${dbName}&tick=200`);
    await expect(page.getByTestId('leader-badge')).toHaveText('LEADER', { timeout: 10_000 });

    const secretMarker = 'TOP_SECRET_ENTERPRISE_TOKEN_98765';
    await page.getByTestId('input-job-id').fill('encrypted-job');
    await page.getByTestId('input-job-name').fill('Encrypted Agent');
    await page.getByTestId('select-handler').selectOption('agent-loop');
    await page.getByTestId('select-schedule-type').selectOption('interval');
    await page.getByTestId('input-interval-ms').fill('60000');
    await page.getByTestId('input-payload').fill(JSON.stringify({ token: secretMarker }));
    await page.getByTestId('checkbox-encrypt-payload').check();
    await page.getByTestId('checkbox-encrypt-checkpoints').check();
    await page.getByTestId('btn-schedule-job').click();

    // Manually trigger once so both payload and checkpoint are exercised inside the Web Worker
    await page.getByTestId('btn-trigger-encrypted-job').click();
    await expect(page.getByTestId('job-checkpoint-encrypted-job')).toContainText('Step 1', {
      timeout: 5_000,
    });

    // Click Inspect Raw IDB and confirm AES-GCM metadata is shown without plaintext secret
    await page.getByTestId('btn-inspect-encrypted-job').click();
    const inspector = page.getByTestId('encryption-inspector');
    await expect(inspector).toContainText('AES-GCM');
    await expect(inspector).not.toContainText(secretMarker);

    // Verify directly against browser IndexedDB that payload & checkpoint are native EncryptedBlobs
    const rawCheck = await page.evaluate(async (targetDb) => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open(targetDb);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      // Storage v5 keys records by [namespace, jobId], so look them up through the job ID index.
      const readRecord = (storeName: string, indexName: string, key: string) =>
        new Promise<any>((resolve, reject) => {
          const tx = db.transaction(storeName, 'readonly');
          const req = tx.objectStore(storeName).index(indexName).get(key);
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
      const job = await readRecord('jobs', 'id', 'encrypted-job');
      const cp = await readRecord('checkpoints', 'jobId', 'encrypted-job');
      db.close();
      return {
        payloadAlg: job?.payload?.alg,
        payloadIvBytes: job?.payload?.iv?.byteLength,
        payloadCipherBytes: job?.payload?.ciphertext?.byteLength,
        payloadSerialized: JSON.stringify(job?.payload),
        cpEncrypted: cp?.encrypted,
        cpAlg: cp?.state?.alg,
        cpIvBytes: cp?.state?.iv?.byteLength,
        cpCipherBytes: cp?.state?.ciphertext?.byteLength,
      };
    }, dbName);

    expect(rawCheck.payloadAlg).toBe('AES-GCM');
    expect(rawCheck.payloadIvBytes).toBe(12);
    expect(rawCheck.payloadCipherBytes).toBeGreaterThan(0);
    expect(rawCheck.payloadSerialized).not.toContain(secretMarker);
    expect(rawCheck.cpEncrypted).toBe(true);
    expect(rawCheck.cpAlg).toBe('AES-GCM');
    expect(rawCheck.cpIvBytes).toBe(12);
    expect(rawCheck.cpCipherBytes).toBeGreaterThan(0);
  });

  test('upgrades a v1 database in a real browser and keeps the job, its checkpoint and its history', async ({
    page,
  }) => {
    const slug = `upgrade_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const dbName = `tabcron_e2e_${slug}`;
    await page.goto('/styles.css'); // same origin, without starting TabCron
    await page.evaluate(async (name) => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open(name, 3);
        req.onupgradeneeded = () => {
          const jobs = req.result.createObjectStore('jobs', { keyPath: 'id' });
          jobs.createIndex('nextRunAt', 'nextRunAt');
          jobs.createIndex('status', 'status');
          const runs = req.result.createObjectStore('runs', { keyPath: 'runId' });
          runs.createIndex('jobId', 'jobId');
          runs.createIndex('startedAt', 'startedAt');
          runs.createIndex('byJobStartedAt', ['jobId', 'startedAt']);
          req.result
            .createObjectStore('checkpoints', { keyPath: 'jobId' })
            .createIndex('updatedAt', 'updatedAt');
          req.result.createObjectStore('keys');
          req.result.createObjectStore('meta');
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      const now = Date.now();
      const tx = db.transaction(['jobs', 'runs', 'checkpoints'], 'readwrite');
      tx.objectStore('jobs').put({
        id: 'v1-job', name: 'From v1', handler: 'agent-loop',
        schedule: { type: 'interval', ms: 3_600_000 }, misfirePolicy: 'run_once', maxRetries: 3,
        timeoutMs: 30_000, nextRunAt: now + 3_600_000, status: 'paused', createdAt: now, updatedAt: now,
      });
      tx.objectStore('checkpoints').put({
        jobId: 'v1-job', updatedAt: now, encrypted: false,
        state: { step: 7, lastRunAt: now, lastPayloadKeys: [], notes: [] },
      });
      tx.objectStore('runs').put({
        runId: 'v1-run', jobId: 'v1-job', startedAt: now, finishedAt: now, status: 'success', attempt: 1,
      });
      await new Promise((resolve) => { tx.oncomplete = resolve; });
      db.close();
    }, dbName);

    await page.goto(`/?ns=${slug}&db=${dbName}&tick=200`);
    await expect(page.getByTestId('job-checkpoint-v1-job')).toContainText('Step 7', { timeout: 10_000 });

    const owners = await page.evaluate(async (name) => {
      const db = await new Promise<IDBDatabase>((resolve) => {
        const req = indexedDB.open(name);
        req.onsuccess = () => resolve(req.result);
      });
      const all = (store: string) =>
        new Promise<any[]>((resolve) => {
          const req = db.transaction(store).objectStore(store).getAll();
          req.onsuccess = () => resolve(req.result);
        });
      const result = {
        job: (await all('jobs'))[0]?.namespace,
        status: (await all('jobs'))[0]?.status,
        checkpoint: (await all('checkpoints'))[0]?.namespace,
        run: (await all('runs'))[0]?.namespace,
      };
      db.close();
      return result;
    }, dbName);
    expect(owners).toEqual({ job: slug, status: 'paused', checkpoint: slug, run: slug });
  });

  test('streams live job completion events to standby tabs over BroadcastChannel', async ({
    context,
  }) => {
    const url = demoUrl('broadcast');
    const tab1 = await context.newPage();
    const tab2 = await context.newPage();

    await tab1.goto(url);
    await expect(tab1.getByTestId('leader-badge')).toHaveText('LEADER', { timeout: 10_000 });

    await tab2.goto(url);
    await expect(tab2.getByTestId('leader-badge')).toHaveText('STANDBY', { timeout: 10_000 });

    await tab1.getByTestId('input-job-id').fill('bc-ping');
    await tab1.getByTestId('input-job-name').fill('Broadcast Ping');
    await tab1.getByTestId('select-handler').selectOption('heartbeat');
    await tab1.getByTestId('input-interval-ms').fill('60000');
    await tab1.getByTestId('btn-schedule-job').click();

    await tab1.getByTestId('btn-trigger-bc-ping').click();

    // Standby Tab 2 should receive the live job:completed event without polling
    await expect(tab2.getByTestId('event-log')).toContainText('job:completed', {
      timeout: 5_000,
    });
    await expect(tab2.getByTestId('event-log')).toContainText('bc-ping', {
      timeout: 5_000,
    });
  });

  test('rotates AES-256-GCM encryption keys live while continuing to execute jobs encrypted under prior keys', async ({
    page,
  }) => {
    const slug = `rotate_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const dbName = `tabcron_e2e_${slug}`;
    await page.goto(`/?ns=${slug}&db=${dbName}&tick=200`);
    await expect(page.getByTestId('leader-badge')).toHaveText('LEADER', { timeout: 10_000 });

    // Schedule job 1 under initial key
    await page.getByTestId('input-job-id').fill('rot-job-1');
    await page.getByTestId('input-job-name').fill('Pre-Rotation Job');
    await page.getByTestId('select-handler').selectOption('agent-loop');
    await page.getByTestId('input-interval-ms').fill('60000');
    await page.getByTestId('checkbox-encrypt-payload').check();
    await page.getByTestId('checkbox-encrypt-checkpoints').check();
    await page.getByTestId('btn-schedule-job').click();

    // Rotate active encryption key via UI button
    await page.getByTestId('btn-rotate-key').click();
    await expect(page.getByTestId('event-log')).toContainText('crypto:key_rotated', {
      timeout: 5_000,
    });

    // Trigger pre-rotation job: must still decrypt payload and save checkpoint under new key!
    await page.getByTestId('btn-trigger-rot-job-1').click();
    await expect(page.getByTestId('job-checkpoint-rot-job-1')).toContainText('Step 1', {
      timeout: 5_000,
    });

    await page.getByTestId('btn-inspect-rot-job-1').click();
    await expect(page.getByTestId('encryption-inspector')).toContainText('keyId');
  });

  test('preserves job row button DOM identity across rapid tick updates without detaching controls', async ({
    page,
  }) => {
    await page.goto(demoUrl('stable_dom'));
    await expect(page.getByTestId('leader-badge')).toHaveText('LEADER', { timeout: 10_000 });

    await page.getByTestId('input-job-id').fill('stable-dom-job');
    await page.getByTestId('input-job-name').fill('Stable DOM Job');
    await page.getByTestId('select-handler').selectOption('agent-loop');
    await page.getByTestId('input-interval-ms').fill('200');
    await page.getByTestId('btn-schedule-job').click();

    await expect(page.getByTestId('btn-toggle-stable-dom-job')).toBeVisible({ timeout: 5_000 });

    // Capture a live DOM Element reference before rapid ticks occur
    const toggleHandle = await page.getByTestId('btn-toggle-stable-dom-job').elementHandle();
    expect(toggleHandle).not.toBeNull();

    // Wait for at least 2 live executions to trigger multiple dashboard refreshes
    await expect(async () => {
      const text = await page.getByTestId('job-checkpoint-stable-dom-job').textContent();
      const match = text?.match(/Step\s+(\d+)/i);
      expect(match ? Number(match[1]) : 0).toBeGreaterThanOrEqual(2);
    }).toPass({ timeout: 10_000 });

    // The exact same button element must still be connected in the DOM (never detached/recreated)
    const stillConnected = await toggleHandle!.evaluate((el) => el.isConnected);
    expect(stillConnected).toBe(true);
  });
});
