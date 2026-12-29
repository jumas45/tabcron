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

import {
  runIssueWatch,
  type IssueWatchCheckpoint,
  type IssueWatchPayload,
} from './agents/issue-watcher';
import { SoakLog } from './soak/log';

interface BootstrapMessage {
  kind: 'bootstrap';
  namespace: string;
  dbName: string;
  tickIntervalMs: number;
  /** Live demo settings. The page shortens them for automated tests. */
  live: { pauseMs: number; heartbeatMs: number };
}

export interface StudioCheckpointUpdate {
  kind: 'studio:checkpoint';
  jobId: 'portal-copilot' | 'research-agent' | 'compliance-brain' | 'issue-watch';
  checkpoint:
    | PortalCopilotCheckpoint
    | ResearchAgentCheckpoint
    | ComplianceBrainCheckpoint
    | IssueWatchCheckpoint;
}

let host: SchedulerWorkerHost | null = null;
let studioChannel: BroadcastChannel | null = null;
/** False while the user has taken this tab out of the election, so it is not counted as awake. */
let inElection = true;

function broadcastCheckpoint(update: StudioCheckpointUpdate): void {
  self.postMessage(update);
  studioChannel?.postMessage(update);
}

self.addEventListener('message', (event: MessageEvent) => {
  if (event.data?.kind === 'studio:election') {
    inElection = Boolean(event.data.active);
    return;
  }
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

  // Use Case 02, live data: checks real GitHub repositories and logs every run independently
  // of TabCron, so the health check can tell whether TabCron lost or repeated one.
  const tabId = crypto.randomUUID();
  const soakLog = new SoakLog(`${data.dbName}_soak`, data.live.heartbeatMs * 3);
  host.registerHandler<IssueWatchPayload, IssueWatchCheckpoint>('issue-watch', async (ctx) => {
    await soakLog.runStarted({
      runId: ctx.runId,
      tabId,
      attempt: ctx.attempt,
      startedAt: Date.now(),
    });
    try {
      await runIssueWatch(ctx, {
        fetch: (url, init) => fetch(url, init),
        pauseMs: data.live.pauseMs,
      });
      await soakLog.runEnded(ctx.runId, 'ok', Date.now());
    } catch (err) {
      const outcome = ctx.signal.aborted ? 'interrupted' : 'error';
      await soakLog.runEnded(ctx.runId, outcome, Date.now());
      throw err;
    }
    const checkpoint = await ctx.getCheckpoint();
    if (checkpoint) {
      broadcastCheckpoint({ kind: 'studio:checkpoint', jobId: 'issue-watch', checkpoint });
    }
  });
  const beat = () => {
    if (!inElection) return;
    void soakLog.heartbeat(tabId, Date.now()).catch((err) => console.warn(err));
  };
  beat();
  setInterval(beat, data.live.heartbeatMs);

  self.postMessage({ kind: 'bootstrapped' });
});
