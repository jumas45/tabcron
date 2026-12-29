import { SchedulerEngine, type SchedulerEngineOptions } from '../core/scheduler';
import type { JobHandler } from '../types';
import type {
  MessagePortLike,
  WorkerOutboundMessage,
  WorkerRpcRequest,
} from './protocol';

export { TabCronStorage, DEFAULT_DB_NAME, defaultDbNameForNamespace } from '../storage/db';
export { TabCronCrypto, DEFAULT_PBKDF2_ITERATIONS, isEncryptedBlob } from '../core/crypto';
export type { SchedulerEngineOptions } from '../core/scheduler';

export interface SchedulerWorkerHost {
  readonly engine: SchedulerEngine;
  registerHandler<TPayload = unknown, TState = unknown>(
    name: string,
    handler: JobHandler<TPayload, TState>
  ): void;
  unregisterHandler(name: string): void;
  dispose(): Promise<void>;
}

/**
 * Attaches a `SchedulerEngine` to a Dedicated Web Worker global scope (`self`)
 * or any `MessagePortLike` endpoint, handling typed RPC commands and streaming events.
 */
export function createSchedulerWorkerHost(
  endpoint: MessagePortLike,
  options: SchedulerEngineOptions = {}
): SchedulerWorkerHost {
  const engine = new SchedulerEngine(options);

  const post = (msg: WorkerOutboundMessage) => {
    endpoint.postMessage(msg);
  };

  const unsubscribeEvents = engine.onEvent((event) => {
    try {
      post({ kind: 'event', event });
    } catch {
      // Ignore closed port during teardown.
    }
  });

  const handleRequest = async (req: WorkerRpcRequest): Promise<unknown> => {
    switch (req.method) {
      case 'start': {
        void engine.start().catch((err) => {
          console.error('TabCron Worker: start() failed.', err);
        });
        return undefined;
      }
      case 'stop':
        await engine.stop();
        return undefined;
      case 'addJob':
        return engine.addJob((req.params as { input: Parameters<SchedulerEngine['addJob']>[0] }).input);
      case 'pauseJob':
        await engine.pauseJob((req.params as { jobId: string }).jobId);
        return undefined;
      case 'resumeJob':
        await engine.resumeJob((req.params as { jobId: string }).jobId);
        return undefined;
      case 'removeJob':
        await engine.removeJob((req.params as { jobId: string }).jobId);
        return undefined;
      case 'triggerJob':
        await engine.triggerJob((req.params as { jobId: string }).jobId);
        return undefined;
      case 'listJobs':
        return engine.listJobs();
      case 'getJob':
        return engine.getJob((req.params as { jobId: string }).jobId);
      case 'getRuns': {
        const p = req.params as { jobId: string; limit?: number };
        return engine.getRuns(p.jobId, p.limit);
      }
      case 'getStatus':
        return { isLeader: engine.isLeader };
      case 'unlockWithPassphrase': {
        const p = req.params as {
          passphrase: string;
          options?: Parameters<SchedulerEngine['unlockWithPassphrase']>[1];
        };
        return engine.unlockWithPassphrase(p.passphrase, p.options);
      }
      case 'rotateKey': {
        const p = req.params as
          | { options?: Parameters<SchedulerEngine['rotateKey']>[0] }
          | undefined;
        return engine.rotateKey(p?.options);
      }
      default:
        throw new Error(`TabCron Worker: Unknown RPC method "${String((req as { method: unknown }).method)}".`);
    }
  };

  const onMessage = (event: MessageEvent) => {
    const data = event.data as WorkerRpcRequest | undefined;
    if (!data || data.kind !== 'request') return;

    void handleRequest(data)
      .then((result) => {
        post({ kind: 'response', id: data.id, ok: true, result });
      })
      .catch((err) => {
        const message = err instanceof Error ? err.message : String(err);
        post({ kind: 'response', id: data.id, ok: false, error: message });
      });
  };

  endpoint.addEventListener('message', onMessage);

  return {
    engine,
    registerHandler: (name, handler) => engine.registerHandler(name, handler),
    unregisterHandler: (name) => engine.unregisterHandler(name),
    dispose: async () => {
      endpoint.removeEventListener('message', onMessage);
      unsubscribeEvents();
      await engine.dispose();
    },
  };
}
