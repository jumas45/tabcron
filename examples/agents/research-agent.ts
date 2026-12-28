import type { JobContext } from '../../src/types';

export const RESEARCH_STAGES = [
  'plan',
  'fetch_sources',
  'extract_findings',
  'verify_citations',
  'synthesize_memo',
] as const;

export type ResearchStage = (typeof RESEARCH_STAGES)[number];

export interface ResearchAgentPayload {
  topic: string;
  /** Optional stage name that throws a simulated HTTP 429 on attempt 1 to test jittered retries. */
  simulateRateLimitAtStage?: ResearchStage;
}

export interface ResearchFinding {
  stage: ResearchStage;
  citation: string;
  summary: string;
}

export interface ResearchAgentCheckpoint {
  topic: string;
  completedStages: ResearchStage[];
  findings: ResearchFinding[];
  memo: string;
  done: boolean;
  updatedAt: number;
}

function buildStageOutput(
  stage: ResearchStage,
  topic: string
): { finding: ResearchFinding; memo?: string } {
  switch (stage) {
    case 'plan':
      return {
        finding: {
          stage,
          citation: 'PLAN-01',
          summary: `Decomposed "${topic}" into 3 evaluation criteria: reliability, encryption at rest, and zero-backend operability.`,
        },
      };
    case 'fetch_sources':
      return {
        finding: {
          stage,
          citation: 'W3C-LOCKS / IDB-v3',
          summary: `Collected browser specification baselines for Web Locks API failover, Dedicated Web Workers, and IndexedDB structured cloning.`,
        },
      };
    case 'extract_findings':
      return {
        finding: {
          stage,
          citation: 'BENCH-2026',
          summary: `Extracted latency & durability metrics: < 50ms cross-tab lock handover and native ArrayBuffer AES-256-GCM storage with zero Base64 overhead.`,
        },
      };
    case 'verify_citations':
      return {
        finding: {
          stage,
          citation: 'AUDIT-PASS',
          summary: `Cross-checked all 3 primary claims against Chromium, Firefox, and WebKit runtime constraints (including MDM tab-discarding policies).`,
        },
      };
    case 'synthesize_memo':
      return {
        finding: {
          stage,
          citation: 'MEMO-FINAL',
          summary: `Synthesized executive brief for "${topic}" with verified citations and operational rollout checklist.`,
        },
        memo: [
          `# Executive Research Brief: ${topic}`,
          '',
          `1. **Architecture:** Execute multi-step agent loops inside a Dedicated Web Worker coordinated by Web Locks so multiple open tabs never duplicate work.`,
          `2. **Durability:** Persist encrypted checkpoints after every discrete stage; crash-recovery sweeps resume interrupted runs from the exact saved step.`,
          `3. **Resilience:** Apply capped jittered backoff for upstream LLM 429/503 bursts and escalate persistent failures via onDeadLetter.`,
        ].join('\n'),
      };
  }
}

/**
 * Use Case 02 handler: Crash-Resilient Deep Research Agent.
 * Advances one deterministic stage per run, saving an encrypted checkpoint after each step
 * so reloads, leader tab crashes, and LLM 429 retries resume cleanly without losing prior work.
 */
export async function runResearchAgentStage(
  ctx: JobContext<ResearchAgentPayload, ResearchAgentCheckpoint>
): Promise<void> {
  if (ctx.signal.aborted) {
    throw new Error('Research agent aborted');
  }

  const topic = ctx.payload?.topic?.trim() || 'Client-Side Agentic Systems';
  const prev = (await ctx.getCheckpoint()) ?? {
    topic,
    completedStages: [],
    findings: [],
    memo: '',
    done: false,
    updatedAt: Date.now(),
  };

  if (prev.done) {
    return;
  }

  const nextStage = RESEARCH_STAGES.find((s) => !prev.completedStages.includes(s));
  if (!nextStage) {
    await ctx.saveCheckpoint({ ...prev, done: true, updatedAt: Date.now() });
    return;
  }

  // Optional fault injection for demonstrating jittered backoff recovery on LLM 429
  if (ctx.payload?.simulateRateLimitAtStage === nextStage && ctx.attempt === 1) {
    throw new Error(`HTTP 429 Rate Limit from LLM provider during "${nextStage}" stage`);
  }

  const output = buildStageOutput(nextStage, topic);
  const completedStages: ResearchStage[] = [...prev.completedStages, nextStage];
  const findings: ResearchFinding[] = [...prev.findings, output.finding];
  const done = completedStages.length >= RESEARCH_STAGES.length;

  await ctx.saveCheckpoint({
    topic,
    completedStages,
    findings,
    memo: output.memo ?? prev.memo,
    done,
    updatedAt: Date.now(),
  });
}
