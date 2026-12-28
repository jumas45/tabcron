import {
  createSchedulerWorkerHost,
  type SchedulerWorkerHost,
} from '../src/worker/scheduler-worker';
import { TabCronStorage } from '../src/storage/db';
import {
  runPortalCopilotStep,
  type PortalCopilotCheckpoint,
  type PortalCopilotPayload,
} from './agents/portal-copilot';
import {
  runResearchAgentStage,
  type ResearchAgentCheckpoint,
  type ResearchAgentPayload,
} from './agents/research-agent';
import {
  runComplianceBrainStep,
  type ComplianceBrainCheckpoint,
  type ComplianceBrainPayload,
} from './agents/compliance-brain';

interface BootstrapMessage {
  kind: 'bootstrap';
  namespace: string;
  dbName: string;
  tickIntervalMs: number;
}

export interface StudioCheckpointUpdate {
  kind: 'studio:checkpoint';
  jobId: 'portal-copilot' | 'research-agent' | 'compliance-brain';
  checkpoint: PortalCopilotCheckpoint | ResearchAgentCheckpoint | ComplianceBrainCheckpoint;
}

let host: SchedulerWorkerHost | null = null;
let studioChannel: BroadcastChannel | null = null;

function broadcastCheckpoint(update: StudioCheckpointUpdate): void {
  self.postMessage(update);
  studioChannel?.postMessage(update);
}

self.addEventListener('message', (event: MessageEvent) => {
  const data = event.data as BootstrapMessage | undefined;
  if (!data || data.kind !== 'bootstrap' || host) {
    return;
  }

  const storage = new TabCronStorage(data.dbName);
  studioChannel =
    typeof BroadcastChannel !== 'undefined'
      ? new BroadcastChannel(`tabcron:studio-state:${data.namespace}`)
      : null;

  host = createSchedulerWorkerHost(self, {
    namespace: data.namespace,
    storage,
    tickIntervalMs: data.tickIntervalMs,
    misfireGraceMs: Math.max(500, data.tickIntervalMs * 2),
    maxRunsPerJob: 50,
    retryJitterRatio: 0.2,
  });

  // Use Case 01: Enterprise Portal Copilot
  host.registerHandler<PortalCopilotPayload, PortalCopilotCheckpoint>(
    'portal-copilot',
    async (ctx) => {
      await runPortalCopilotStep(ctx);
      const checkpoint = await ctx.getCheckpoint();
      if (checkpoint) {
        broadcastCheckpoint({
          kind: 'studio:checkpoint',
          jobId: 'portal-copilot',
          checkpoint,
        });
      }
    }
  );

  // Use Case 02: Crash-Resilient Deep Research Agent
  host.registerHandler<ResearchAgentPayload, ResearchAgentCheckpoint>(
    'research-agent',
    async (ctx) => {
      await runResearchAgentStage(ctx);
      const checkpoint = await ctx.getCheckpoint();
      if (checkpoint) {
        broadcastCheckpoint({
          kind: 'studio:checkpoint',
          jobId: 'research-agent',
          checkpoint,
        });
        if (checkpoint.done && host) {
          void host.engine.pauseJob(ctx.jobId).catch(() => {});
        }
      }
    }
  );

  // Use Case 03: Local-First Compliance & Second Brain Agent
  host.registerHandler<ComplianceBrainPayload, ComplianceBrainCheckpoint>(
    'compliance-brain',
    async (ctx) => {
      await runComplianceBrainStep(ctx);
      const checkpoint = await ctx.getCheckpoint();
      if (checkpoint) {
        broadcastCheckpoint({
          kind: 'studio:checkpoint',
          jobId: 'compliance-brain',
          checkpoint,
        });
      }
    }
  );

  self.postMessage({ kind: 'bootstrapped' });
});
