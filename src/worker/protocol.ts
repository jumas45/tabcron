import type {
  JobDefinition,
  JobInput,
  JobRunRecord,
  RotateKeyOptions,
  StoredJobRecord,
  TabCronEvent,
  UnlockPassphraseOptions,
} from '../types';

export interface MessagePortLike {
  postMessage(message: unknown): void;
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  removeEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
}

export interface TabCronStatus {
  isLeader: boolean;
}

export type WorkerRpcMethodMap = {
  start: { params: undefined; result: void };
  stop: { params: undefined; result: void };
  addJob: { params: { input: JobInput }; result: JobDefinition };
  pauseJob: { params: { jobId: string }; result: void };
  resumeJob: { params: { jobId: string }; result: void };
  removeJob: { params: { jobId: string }; result: void };
  triggerJob: { params: { jobId: string }; result: void };
  listJobs: { params: undefined; result: StoredJobRecord[] };
  getJob: { params: { jobId: string }; result: StoredJobRecord | undefined };
  getRuns: { params: { jobId: string; limit?: number }; result: JobRunRecord[] };
  getStatus: { params: undefined; result: TabCronStatus };
  unlockWithPassphrase: {
    params: { passphrase: string; options?: UnlockPassphraseOptions };
    result: { keyId: string };
  };
  rotateKey: {
    params: { options?: RotateKeyOptions } | undefined;
    result: { keyId: string };
  };
};

export type WorkerRpcMethod = keyof WorkerRpcMethodMap;

export interface WorkerRpcRequest<M extends WorkerRpcMethod = WorkerRpcMethod> {
  kind: 'request';
  id: number;
  method: M;
  params: WorkerRpcMethodMap[M]['params'];
}

export type WorkerRpcResponse =
  | { kind: 'response'; id: number; ok: true; result: unknown }
  | { kind: 'response'; id: number; ok: false; error: string };

export interface WorkerEventMessage {
  kind: 'event';
  event: TabCronEvent;
}

export type WorkerOutboundMessage = WorkerRpcResponse | WorkerEventMessage;
