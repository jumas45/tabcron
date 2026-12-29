import { scopedName } from './core/names';
import { SchedulerEngine, type SchedulerEngineOptions } from './core/scheduler';
import type {
  JobDefinition,
  JobHandler,
  JobInput,
  JobRunRecord,
  StoredJobRecord,
  TabCronEvent,
} from './types';
import type {
  MessagePortLike,
  TabCronStatus,
  WorkerOutboundMessage,
  WorkerRpcMethod,
  WorkerRpcMethodMap,
} from './worker/protocol';

export interface StoragePersistLike {
  persist: () => Promise<boolean>;
}

export interface StorageEstimateLike {
  estimate: () => Promise<{ usage?: number; quota?: number }>;
}

export interface TabCronClientOptions extends SchedulerEngineOptions {
  /**
   * Optional Dedicated Web Worker (or MessagePortLike) running `createSchedulerWorkerHost`.
   * When omitted, `TabCronClient` runs `SchedulerEngine` directly in the current runtime.
   */
  worker?: MessagePortLike;
  /** RPC call timeout in milliseconds when communicating with a worker. Defaults to 30000. */
  rpcTimeoutMs?: number;
}

type EventListener = (event: TabCronEvent) => void;

interface PendingRpc {
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

function eventDedupKey(ev: TabCronEvent): string {
  const parts: string[] = [ev.type, String(ev.timestamp)];
  if ('jobId' in ev) parts.push(ev.jobId);
  if ('runId' in ev) parts.push(ev.runId);
  if ('keyId' in ev) parts.push(ev.keyId);
  if ('status' in ev) parts.push(ev.status);
  return parts.join('|');
}

export class TabCronClient {
  private readonly namespace: string;
  private readonly worker?: MessagePortLike;
  private readonly engine?: SchedulerEngine;
  private readonly rpcTimeoutMs: number;
  private readonly logger?: TabCronClientOptions['logger'];
  private readonly listeners = new Set<EventListener>();
  private readonly pending = new Map<number, PendingRpc>();
  /** Recent events with how many copies arrived from this tab's engine and from the broadcast. */
  private readonly seenEvents = new Map<string, { local: number; broadcast: number }>();
  private nextRequestId = 1;
  private readonly onWorkerMessage?: (event: MessageEvent) => void;
  private unsubscribeDirectEvents?: () => void;
  private broadcastChannel: BroadcastChannel | null = null;

  constructor(options: TabCronClientOptions = {}) {
    this.namespace = options.namespace ?? 'default';
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? 30_000;
    this.logger = options.logger;

    if (options.worker) {
      this.worker = options.worker;
      this.onWorkerMessage = (ev: MessageEvent) => {
        const msg = ev.data as WorkerOutboundMessage | undefined;
        if (!msg) return;

        if (msg.kind === 'response') {
          const entry = this.pending.get(msg.id);
          if (!entry) return;
          if (entry.timer !== undefined) {
            clearTimeout(entry.timer);
          }
          this.pending.delete(msg.id);
          if (msg.ok) {
            entry.resolve(msg.result);
          } else {
            entry.reject(new Error(msg.error));
          }
          return;
        }

        if (msg.kind === 'event') {
          this.dispatchEvent(msg.event, true);
        }
      };
      this.worker.addEventListener('message', this.onWorkerMessage);
    } else {
      this.engine = new SchedulerEngine(options);
      this.unsubscribeDirectEvents = this.engine.onEvent((event) => {
        this.dispatchEvent(event, true);
      });
    }

    // Mirror cross-tab lifecycle events into subscribe() so standby tabs receive leader events automatically.
    if (typeof BroadcastChannel !== 'undefined') {
      this.broadcastChannel = new BroadcastChannel(scopedName('events', this.namespace));
      this.broadcastChannel.onmessage = (msg) => {
        const ev = msg.data as TabCronEvent | undefined;
        if (!ev || typeof ev.type !== 'string') return;
        // Keep leader:acquired / leader:lost authoritative to this tab's own worker/engine.
        if (ev.type === 'leader:acquired' || ev.type === 'leader:lost') {
          return;
        }
        this.dispatchEvent(ev, false);
      };
    }
  }

  /**
   * Opt-in helper calling `navigator.storage.persist()` to reduce browser IndexedDB eviction risk.
   * Firefox prompts the user, and the promise stays pending until they answer, so do not make
   * `start()` wait for it.
   */
  public static async requestPersistentStorage(
    ...args: [storageManager?: StoragePersistLike]
  ): Promise<boolean> {
    const manager: StoragePersistLike | undefined =
      args.length > 0
        ? args[0]
        : typeof navigator !== 'undefined' && 'storage' in navigator
          ? navigator.storage
          : undefined;

    if (!manager || typeof manager.persist !== 'function') {
      return false;
    }

    try {
      return await manager.persist();
    } catch {
      return false;
    }
  }

  /**
   * Opt-in helper wrapping `navigator.storage.estimate()` to monitor browser storage quota pressure.
   */
  public static async getStorageEstimate(
    ...args: [storageManager?: StorageEstimateLike]
  ): Promise<{ usage: number; quota: number; usageRatio: number } | null> {
    const manager: StorageEstimateLike | undefined =
      args.length > 0
        ? args[0]
        : typeof navigator !== 'undefined' && 'storage' in navigator
          ? navigator.storage
          : undefined;

    if (!manager || typeof manager.estimate !== 'function') {
      return null;
    }

    try {
      const { usage = 0, quota = 0 } = await manager.estimate();
      const usageRatio = quota > 0 ? usage / quota : 0;
      return { usage, quota, usageRatio };
    } catch {
      return null;
    }
  }

  public registerHandler<TPayload = unknown, TState = unknown>(
    name: string,
    handler: JobHandler<TPayload, TState>
  ): void {
    if (!this.engine) {
      throw new Error(
        'TabCronClient: Register handlers inside the worker host via host.registerHandler() when using worker mode.'
      );
    }
    this.engine.registerHandler(name, handler);
  }

  public unregisterHandler(name: string): void {
    if (!this.engine) {
      throw new Error(
        'TabCronClient: Unregister handlers inside the worker host via host.unregisterHandler() when using worker mode.'
      );
    }
    this.engine.unregisterHandler(name);
  }

  public subscribe(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public async start(): Promise<void> {
    if (this.worker) {
      await this.rpc('start', undefined);
      return;
    }
    void this.engine!.start().catch((err) => {
      console.error('TabCronClient: start() failed.', err);
    });
  }

  public async stop(): Promise<void> {
    if (this.worker) {
      await this.rpc('stop', undefined);
      return;
    }

    await this.engine!.stop();
  }

  public async dispose(): Promise<void> {
    if (this.broadcastChannel) {
      this.broadcastChannel.close();
      this.broadcastChannel = null;
    }

    if (this.worker) {
      try {
        await this.rpc('stop', undefined);
      } catch {
        // Ignore errors if worker port is already closed.
      } finally {
        if (this.onWorkerMessage) {
          this.worker.removeEventListener('message', this.onWorkerMessage);
        }
        for (const entry of this.pending.values()) {
          if (entry.timer !== undefined) {
            clearTimeout(entry.timer);
          }
          entry.reject(new Error('TabCronClient disposed before RPC completed.'));
        }
        this.pending.clear();
        this.listeners.clear();
      }
      return;
    }

    this.unsubscribeDirectEvents?.();
    this.listeners.clear();
    await this.engine!.dispose();
  }

  public addJob<TPayload = unknown>(
    input: JobInput<TPayload>
  ): Promise<JobDefinition<TPayload>> {
    if (this.worker) {
      return this.rpc('addJob', { input }) as Promise<JobDefinition<TPayload>>;
    }
    return this.engine!.addJob(input);
  }

  public pauseJob(jobId: string): Promise<void> {
    if (this.worker) {
      return this.rpc('pauseJob', { jobId });
    }
    return this.engine!.pauseJob(jobId);
  }

  public resumeJob(jobId: string): Promise<void> {
    if (this.worker) {
      return this.rpc('resumeJob', { jobId });
    }
    return this.engine!.resumeJob(jobId);
  }

  public removeJob(jobId: string): Promise<void> {
    if (this.worker) {
      return this.rpc('removeJob', { jobId });
    }
    return this.engine!.removeJob(jobId);
  }

  public triggerJob(jobId: string): Promise<void> {
    if (this.worker) {
      // Manual job runs are bounded by the job's own `timeoutMs`, not the short control-plane RPC timeout.
      return this.rpc('triggerJob', { jobId }, { timeoutMs: 0 });
    }
    return this.engine!.triggerJob(jobId);
  }

  public listJobs(): Promise<StoredJobRecord[]> {
    if (this.worker) {
      return this.rpc('listJobs', undefined);
    }
    return this.engine!.listJobs();
  }

  public getJob(jobId: string): Promise<StoredJobRecord | undefined> {
    if (this.worker) {
      return this.rpc('getJob', { jobId });
    }
    return this.engine!.getJob(jobId);
  }

  public getRuns(jobId: string, limit?: number): Promise<JobRunRecord[]> {
    if (this.worker) {
      return this.rpc('getRuns', { jobId, limit });
    }
    return this.engine!.getRuns(jobId, limit);
  }

  public async getStatus(): Promise<TabCronStatus> {
    if (this.worker) {
      return this.rpc('getStatus', undefined);
    }
    return { isLeader: this.engine!.isLeader };
  }

  public unlockWithPassphrase(
    passphrase: string,
    options?: Parameters<SchedulerEngine['unlockWithPassphrase']>[1]
  ): Promise<{ keyId: string }> {
    if (this.worker) {
      return this.rpc('unlockWithPassphrase', { passphrase, options });
    }
    return this.engine!.unlockWithPassphrase(passphrase, options);
  }

  public rotateKey(
    options?: Parameters<SchedulerEngine['rotateKey']>[0]
  ): Promise<{ keyId: string }> {
    if (this.worker) {
      return this.rpc('rotateKey', { options });
    }
    return this.engine!.rotateKey(options);
  }

  private rpc<M extends WorkerRpcMethod>(
    method: M,
    params: WorkerRpcMethodMap[M]['params'],
    options?: { timeoutMs?: number }
  ): Promise<WorkerRpcMethodMap[M]['result']> {
    const id = this.nextRequestId++;
    const timeoutMs = options?.timeoutMs ?? this.rpcTimeoutMs;
    return new Promise((resolve, reject) => {
      const entry: PendingRpc = { resolve, reject };
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id);
          reject(
            new Error(`TabCronClient: Worker RPC "${method}" timed out after ${timeoutMs}ms.`)
          );
        }, timeoutMs);
      }

      this.pending.set(id, entry);
      this.worker!.postMessage({ kind: 'request', id, method, params });
    });
  }

  private dispatchEvent(event: TabCronEvent, isLocal: boolean): void {
    const key = eventDedupKey(event);
    const counts = this.seenEvents.get(key) ?? { local: 0, broadcast: 0 };
    const delivered = Math.max(counts.local, counts.broadcast);
    counts[isLocal ? 'local' : 'broadcast'] += 1;
    this.seenEvents.set(key, counts);
    if (this.seenEvents.size > 250) {
      this.seenEvents.delete(this.seenEvents.keys().next().value!);
    }
    // This tab's own events arrive on both paths in either order. Deliver the first copy only.
    if (Math.max(counts.local, counts.broadcast) === delivered) {
      return;
    }

    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (err) {
        if (this.logger) {
          this.logger.error('TabCronClient: Event subscriber error.', {
            eventType: event.type,
            error: err instanceof Error ? err.message : String(err),
          });
        } else {
          console.error('TabCronClient: Event subscriber error.', err);
        }
      }
    }
  }
}
