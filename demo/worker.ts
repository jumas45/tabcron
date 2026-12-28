import { createSchedulerWorkerHost, type SchedulerWorkerHost } from '../src/worker/scheduler-worker';
import { TabCronStorage } from '../src/storage/db';

interface BootstrapMessage {
  kind: 'bootstrap';
  namespace: string;
  dbName: string;
  tickIntervalMs: number;
}

interface AgentCheckpoint {
  step: number;
  lastRunAt: number;
  lastPayloadKeys: string[];
  notes: string[];
}

let host: SchedulerWorkerHost | null = null;

self.addEventListener('message', (event: MessageEvent) => {
  const data = event.data as BootstrapMessage | undefined;
  if (!data || data.kind !== 'bootstrap' || host) {
    return;
  }

  const storage = new TabCronStorage(data.dbName);
  host = createSchedulerWorkerHost(self, {
    namespace: data.namespace,
    storage,
    tickIntervalMs: data.tickIntervalMs,
    misfireGraceMs: Math.max(1_000, data.tickIntervalMs * 2),
    maxRunsPerJob: 50,
  });

  // 1. Stateful resumable agent loop using encrypted/plaintext checkpoints
  host.registerHandler<Record<string, unknown> | undefined, AgentCheckpoint>(
    'agent-loop',
    async (ctx) => {
      const prev = (await ctx.getCheckpoint()) ?? {
        step: 0,
        lastRunAt: 0,
        lastPayloadKeys: [],
        notes: [],
      };

      const nextStep = prev.step + 1;
      const payloadKeys =
        ctx.payload && typeof ctx.payload === 'object' ? Object.keys(ctx.payload) : [];

      await ctx.saveCheckpoint({
        step: nextStep,
        lastRunAt: Date.now(),
        lastPayloadKeys: payloadKeys,
        notes: [...prev.notes.slice(-4), `Step ${nextStep} (attempt ${ctx.attempt})`],
      });
    }
  );

  // 2. Lightweight heartbeat handler
  host.registerHandler('heartbeat', async (ctx) => {
    if (ctx.signal.aborted) {
      throw new Error('Aborted');
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  });

  // 3. Flaky handler that fails on attempt 1 and succeeds on retry
  host.registerHandler('flaky-task', async (ctx) => {
    if (ctx.attempt === 1) {
      throw new Error('Simulated transient upstream 503 on attempt 1');
    }
  });

  self.postMessage({ kind: 'bootstrapped' });
});
