import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { SchedulerEngine } from '../src/core/scheduler';
import { TabCronStorage } from '../src/storage/db';
import { FakeLockManager } from './helpers/fake-locks';
import {
  runPortalCopilotStep,
  type PortalCopilotCheckpoint,
  type PortalCopilotPayload,
} from '../examples/agents/portal-copilot';
import {
  RESEARCH_STAGES,
  runResearchAgentStage,
  type ResearchAgentCheckpoint,
  type ResearchAgentPayload,
} from '../examples/agents/research-agent';
import {
  runComplianceBrainStep,
  scanComplianceRisks,
  type ComplianceBrainCheckpoint,
  type ComplianceBrainPayload,
} from '../examples/agents/compliance-brain';

describe('Agentic AI example handlers (Portal Copilot, Research Agent, Compliance Brain)', () => {
  let storage: TabCronStorage;
  let locks: FakeLockManager;
  let currentTime: number;
  let engine: SchedulerEngine;

  beforeEach(() => {
    const slug = Math.random().toString(36).slice(2);
    storage = new TabCronStorage(`tabcron_ex_${slug}`);
    locks = new FakeLockManager();
    currentTime = 1_700_000_000_000;
    engine = new SchedulerEngine({
      namespace: `ex-${slug}`,
      storage,
      lockManager: locks,
      now: () => currentTime,
    });
  });

  afterEach(async () => {
    await engine.dispose();
    await storage.close();
  });

  it('Portal Copilot scans configured sources, flags SLA breaches, and advances incremental delta checkpoints', async () => {
    engine.registerHandler<PortalCopilotPayload, PortalCopilotCheckpoint>(
      'portal-copilot',
      runPortalCopilotStep
    );

    await engine.unlockWithPassphrase('corp-sso-token', {
      keyId: 'sso-2026-q4',
      iterations: 10_000,
    });

    await engine.addJob<PortalCopilotPayload>({
      id: 'copilot-1',
      name: 'Enterprise SLA Copilot',
      handler: 'portal-copilot',
      schedule: { type: 'interval', ms: 60_000 },
      encryptPayload: true,
      encryptCheckpoints: true,
      payload: {
        sources: ['jira', 'servicenow'],
        slaThresholdMins: 60,
      },
    });

    await engine.triggerJob('copilot-1');
    await engine.triggerJob('copilot-1');

    // Read checkpoint via a second handler call to inspect accumulated state
    let latestState: PortalCopilotCheckpoint | null = null;
    engine.registerHandler<PortalCopilotPayload, PortalCopilotCheckpoint>(
      'inspect',
      async (ctx) => {
        latestState = await ctx.getCheckpoint();
      }
    );
    await engine.addJob({
      id: 'copilot-1',
      name: 'Inspect',
      handler: 'inspect',
      schedule: { type: 'interval', ms: 60_000 },
      encryptCheckpoints: true,
    });
    await engine.triggerJob('copilot-1');

    expect(latestState).not.toBeNull();
    expect(latestState!.scanCount).toBe(2);
    expect(latestState!.breaches.length).toBeGreaterThan(0);
    expect(latestState!.breaches.every((b) => b.ageMins >= 60)).toBe(true);
    expect(latestState!.digestSummary).toContain('SLA');
  });

  it('Research Agent progresses across all 5 checkpointed stages and produces a synthesized memo', async () => {
    let observedCheckpoint: ResearchAgentCheckpoint | null = null;

    engine.registerHandler<ResearchAgentPayload, ResearchAgentCheckpoint>(
      'research-agent',
      async (ctx) => {
        await runResearchAgentStage(ctx);
        observedCheckpoint = await ctx.getCheckpoint();
      }
    );

    await engine.addJob<ResearchAgentPayload>({
      id: 'research-1',
      name: 'Q4 AI Governance Research',
      handler: 'research-agent',
      schedule: { type: 'interval', ms: 1_000 },
      encryptPayload: true,
      encryptCheckpoints: true,
      payload: {
        topic: 'Zero-Backend Enterprise AI Agents',
      },
    });

    for (let i = 0; i < RESEARCH_STAGES.length; i++) {
      await engine.triggerJob('research-1');
    }

    expect(observedCheckpoint).not.toBeNull();
    expect(observedCheckpoint!.completedStages).toEqual([...RESEARCH_STAGES]);
    expect(observedCheckpoint!.done).toBe(true);
    expect(observedCheckpoint!.findings.length).toBeGreaterThanOrEqual(3);
    expect(observedCheckpoint!.memo).toContain('Zero-Backend Enterprise AI Agents');
  });

  it('Research Agent recovers from a simulated LLM 429 rate limit on retry without losing prior stages', async () => {
    const state: { checkpoint: ResearchAgentCheckpoint | null } = { checkpoint: null };
    engine.registerHandler<ResearchAgentPayload, ResearchAgentCheckpoint>(
      'research-agent',
      async (ctx) => {
        await runResearchAgentStage(ctx);
        state.checkpoint = (await ctx.getCheckpoint()) ?? null;
      }
    );

    await engine.addJob<ResearchAgentPayload>({
      id: 'research-retry',
      name: 'Rate-Limited Research',
      handler: 'research-agent',
      schedule: { type: 'interval', ms: 1_000 },
      maxRetries: 2,
      retryDelayMs: 500,
      encryptCheckpoints: true,
      payload: {
        topic: 'Browser Web Locks',
        simulateRateLimitAtStage: 'fetch_sources',
      },
    });

    // Stage 1: plan succeeds
    currentTime += 1_000;
    await engine.tick();
    await engine.waitForIdle();
    expect(state.checkpoint?.completedStages).toEqual(['plan']);

    // Stage 2 attempt 1: fetch_sources throws 429 and schedules retry in 500ms
    currentTime += 1_000;
    await engine.tick();
    await engine.waitForIdle();
    const runsAfterFail = await engine.getRuns('research-retry');
    expect(runsAfterFail[0]?.status).toBe('error');
    expect(runsAfterFail[0]?.error).toMatch(/429/i);
    expect(state.checkpoint?.completedStages).toEqual(['plan']);

    // Stage 2 attempt 2 (retry): succeeds and preserves stage 1 checkpoint
    currentTime += 500;
    await engine.tick();
    await engine.waitForIdle();
    expect(state.checkpoint?.completedStages).toEqual(['plan', 'fetch_sources']);
  });

  it('Compliance Brain detects PII/secret patterns and redacts findings accurately', () => {
    const risks = scanComplianceRisks(
      'Customer SSN 123-45-6789 and leaked key sk-live-abcdef1234567890 in unapproved disclosure'
    );

    expect(risks.map((r) => r.category).sort()).toEqual([
      'api_key',
      'policy_phrase',
      'ssn',
    ]);
    expect(risks.every((r) => !r.excerpt.includes('123-45-6789'))).toBe(true);
    expect(risks.every((r) => !r.excerpt.includes('sk-live-abcdef1234567890'))).toBe(true);
  });

  it('Compliance Brain compacts local memory to maxMemoryEntries and survives live key rotation', async () => {
    let lastCp: ComplianceBrainCheckpoint | null = null;
    engine.registerHandler<ComplianceBrainPayload, ComplianceBrainCheckpoint>(
      'compliance-brain',
      async (ctx) => {
        await runComplianceBrainStep(ctx);
        lastCp = await ctx.getCheckpoint();
      }
    );

    await engine.addJob<ComplianceBrainPayload>({
      id: 'brain-1',
      name: 'Compliance Second Brain',
      handler: 'compliance-brain',
      schedule: { type: 'interval', ms: 60_000 },
      encryptPayload: true,
      encryptCheckpoints: true,
      payload: {
        noteTitle: 'Q4 Audit Call',
        noteText: 'Do not send SSN 123-45-6789 to external endpoints.',
        maxMemoryEntries: 2,
      },
    });

    await engine.triggerJob('brain-1');
    await engine.rotateKey({ newKeyId: 'compliance-v2' });
    await engine.triggerJob('brain-1');
    await engine.triggerJob('brain-1');

    expect(lastCp).not.toBeNull();
    expect(lastCp!.totalScans).toBe(3);
    expect(lastCp!.compactedMemory).toHaveLength(2);
    expect(lastCp!.totalRiskFlags).toBe(3);
  });
});
