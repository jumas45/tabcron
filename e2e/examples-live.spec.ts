import { test, expect } from '@playwright/test';

const EXAMPLES_ORIGIN = 'http://127.0.0.1:4174';

function studioUrl(testId: string): string {
  const slug = `${testId}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  return `${EXAMPLES_ORIGIN}/?ns=${slug}&db=tabcron_studio_${slug}&tick=120`;
}

test.describe('TabCron Live Interactive Agentic AI Examples Studio', () => {
  test('Use Case 01 (Portal Copilot): unlocks SSO key in worker memory, scans SLA breaches, and mirrors to standby tab', async ({
    context,
  }) => {
    const url = studioUrl('copilot');
    const tab1 = await context.newPage();
    const tab2 = await context.newPage();

    await tab1.goto(url);
    await expect(tab1.getByTestId('studio-leader-badge')).toHaveText('LEADER', {
      timeout: 10_000,
    });

    await tab2.goto(url);
    await expect(tab2.getByTestId('studio-leader-badge')).toHaveText('STANDBY', {
      timeout: 10_000,
    });

    // Unlock SSO key purely inside Worker memory and run a scan
    await tab1.getByTestId('input-copilot-passphrase').fill('corp-sso-2026-secret');
    await tab1.getByTestId('btn-copilot-unlock').click();
    await expect(tab1.getByTestId('copilot-key-status')).toContainText('Unlocked in Worker', {
      timeout: 5_000,
    });

    await tab1.getByTestId('btn-copilot-scan').click();

    await expect(tab1.getByTestId('copilot-digest')).toContainText('SLA breach', {
      timeout: 5_000,
    });
    await expect(tab1.getByTestId('copilot-breaches')).toContainText('SEC-412', {
      timeout: 5_000,
    });

    // Standby Tab 2 receives live cross-tab BroadcastChannel completion event
    await expect(tab2.getByTestId('studio-event-log')).toContainText('portal-copilot', {
      timeout: 5_000,
    });
  });

  test('Use Case 02 (Deep Research Agent): recovers from simulated LLM 429 retry and completes all 5 checkpointed stages', async ({
    page,
  }) => {
    await page.goto(studioUrl('research'));
    await expect(page.getByTestId('studio-leader-badge')).toHaveText('LEADER', {
      timeout: 10_000,
    });

    await page.getByTestId('tab-usecase-research').click();
    await page.getByTestId('input-research-topic').fill('Enterprise Browser AI Agents');
    await page.getByTestId('checkbox-research-429').check();
    await page.getByTestId('btn-research-start').click();

    // Wait for automatic retry recovery on 429 and full 5-stage synthesis
    await expect(page.getByTestId('research-progress')).toContainText('5 / 5', {
      timeout: 15_000,
    });
    await expect(page.getByTestId('research-memo')).toContainText(
      'Enterprise Browser AI Agents',
      { timeout: 5_000 }
    );
    await expect(page.getByTestId('studio-event-log')).toContainText('429', {
      timeout: 5_000,
    });
  });

  test('Use Case 03 (Local Compliance Brain): redacts PII/keys, rotates AES-GCM key live, and encrypts at rest', async ({
    page,
  }) => {
    const slug = `brain_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const dbName = `tabcron_studio_${slug}`;
    await page.goto(`${EXAMPLES_ORIGIN}/?ns=${slug}&db=${dbName}&tick=200`);
    await expect(page.getByTestId('studio-leader-badge')).toHaveText('LEADER', {
      timeout: 10_000,
    });

    await page.getByTestId('tab-usecase-compliance').click();

    const rawSsn = '123-45-6789';
    const rawKey = 'sk-live-secret99887766';
    await page.getByTestId('input-compliance-title').fill('Board Legal Review');
    await page
      .getByTestId('input-compliance-text')
      .fill(`Do not share SSN ${rawSsn} or key ${rawKey} via unapproved disclosure.`);
    await page.getByTestId('btn-compliance-scan').click();

    // Findings appear with strict redaction
    const memoryBox = page.getByTestId('compliance-memory');
    await expect(memoryBox).toContainText('Board Legal Review', { timeout: 5_000 });
    await expect(memoryBox).toContainText('[REDACTED-SSN]');
    await expect(memoryBox).not.toContainText(rawSsn);
    await expect(memoryBox).not.toContainText(rawKey);

    // Rotate AES-GCM key live and scan again without losing prior memory
    await page.getByTestId('btn-compliance-rotate').click();
    await expect(page.getByTestId('studio-event-log')).toContainText('crypto:key_rotated', {
      timeout: 5_000,
    });

    await page.getByTestId('input-compliance-title').fill('Post-Rotation Note');
    await page.getByTestId('input-compliance-text').fill('All customer records scrubbed cleanly.');
    await page.getByTestId('btn-compliance-scan').click();

    await expect(memoryBox).toContainText('Post-Rotation Note', { timeout: 5_000 });
    await expect(memoryBox).toContainText('Board Legal Review');

    // Inspect raw IndexedDB bytes to verify AES-GCM encryption and zero plaintext leakage
    const inspector = page.getByTestId('compliance-raw-idb');
    await expect(inspector).toContainText('AES-GCM');
    await expect(inspector).not.toContainText(rawSsn);
    await expect(inspector).not.toContainText(rawKey);
  });
});
