import {
  openDB,
  type DBSchema,
  type IDBPDatabase,
} from 'idb';
import type {
  CheckpointRecord,
  JobRunRecord,
  JobStatus,
  StoredJobRecord,
} from '../types';

export const DEFAULT_DB_NAME = 'tabcron_db_v1';
const DB_VERSION = 5;

const DEFAULT_NAMESPACE = 'default';

/** Jobs and checkpoints are keyed by [namespace, jobId]. */
type ScopedKey = [namespace: string, jobId: string];

/**
 * Computes an isolated default IndexedDB database name for a given namespace.
 * Preserves `DEFAULT_DB_NAME` for the `"default"` namespace for backward compatibility.
 */
export function defaultDbNameForNamespace(namespace = 'default'): string {
  if (!namespace || namespace === 'default') {
    return DEFAULT_DB_NAME;
  }
  // Escape rather than replace, so "team/a" and "team_a" never share a database.
  const safe = namespace.replace(
    /[^a-zA-Z0-9_-]/g,
    (ch) => `~${ch.charCodeAt(0).toString(16).padStart(4, '0')}`
  );
  return `tabcron_db_${safe}_v4`;
}

interface TabCronDBSchema extends DBSchema {
  jobs: {
    key: ScopedKey;
    value: StoredJobRecord;
    indexes: {
      id: string;
      nextRunAt: number;
      status: JobStatus;
    };
  };
  runs: {
    key: string;
    value: JobRunRecord;
    indexes: {
      jobId: string;
      startedAt: number;
      byJobStartedAt: [string, number];
      byScopedJobStartedAt: [string, string, number];
    };
  };
  checkpoints: {
    key: ScopedKey;
    value: CheckpointRecord;
    indexes: {
      jobId: string;
      updatedAt: number;
    };
  };
  keys: {
    key: string;
    value: CryptoKey;
  };
  meta: {
    key: string;
    value: unknown;
  };
}

export interface PruneRunsOptions {
  maxRunsPerJob?: number;
  olderThanTimestamp?: number;
}

/** All keys whose namespace half is `namespace` (arrays sort after strings in IndexedDB). */
function namespaceRange(namespace: string): IDBKeyRange {
  return IDBKeyRange.bound([namespace], [namespace, []]);
}

/**
 * IndexedDB persistence. Methods taking an optional `namespace` look across all namespaces when
 * it is omitted, and throw if the job ID then matches more than one.
 */
export class TabCronStorage {
  /** Name of the underlying IndexedDB database. */
  public readonly name: string;
  private dbPromise: Promise<IDBPDatabase<TabCronDBSchema>> | null = null;

  constructor(name = DEFAULT_DB_NAME) {
    this.name = name;
  }

  private async getDb(): Promise<IDBPDatabase<TabCronDBSchema>> {
    if (!this.dbPromise) {
      this.dbPromise = openDB<TabCronDBSchema>(this.name, DB_VERSION, {
        upgrade(db) {
          // Layouts older than v5 were never used outside development, so they are discarded.
          for (const name of [...db.objectStoreNames]) {
            db.deleteObjectStore(name);
          }

          const jobStore = db.createObjectStore('jobs');
          jobStore.createIndex('id', 'id');
          jobStore.createIndex('nextRunAt', 'nextRunAt');
          jobStore.createIndex('status', 'status');

          const cpStore = db.createObjectStore('checkpoints');
          cpStore.createIndex('jobId', 'jobId');
          cpStore.createIndex('updatedAt', 'updatedAt');

          const runStore = db.createObjectStore('runs', { keyPath: 'runId' });
          runStore.createIndex('jobId', 'jobId');
          runStore.createIndex('startedAt', 'startedAt');
          runStore.createIndex('byJobStartedAt', ['jobId', 'startedAt']);
          runStore.createIndex('byScopedJobStartedAt', ['namespace', 'jobId', 'startedAt']);

          db.createObjectStore('keys');
          db.createObjectStore('meta');
        },
        blocking: () => {
          // Close stale connection if another tab initiates a schema upgrade.
          void this.close();
        },
        terminated: () => {
          this.dbPromise = null;
        },
      }).catch((err) => {
        this.dbPromise = null;
        throw err;
      });
    }
    return this.dbPromise;
  }

  /** Resolves an unscoped job ID to its key, refusing to guess between namespaces. */
  private async findKey(
    storeName: 'jobs' | 'checkpoints',
    jobId: string,
    namespace?: string
  ): Promise<ScopedKey | undefined> {
    if (namespace !== undefined) {
      return [namespace, jobId];
    }
    const db = await this.getDb();
    const keys =
      storeName === 'jobs'
        ? await db.getAllKeysFromIndex('jobs', 'id', jobId)
        : await db.getAllKeysFromIndex('checkpoints', 'jobId', jobId);
    if (keys.length > 1) {
      throw new Error(
        `TabCron: Job "${jobId}" exists in more than one namespace. Pass the namespace to choose one.`
      );
    }
    return keys[0];
  }

  // --- Jobs ---

  public async putJob(job: StoredJobRecord): Promise<void> {
    const db = await this.getDb();
    await db.put('jobs', job, [job.namespace ?? DEFAULT_NAMESPACE, job.id]);
  }

  public async getJob(id: string, namespace?: string): Promise<StoredJobRecord | undefined> {
    const db = await this.getDb();
    const key = await this.findKey('jobs', id, namespace);
    return key && db.get('jobs', key);
  }

  public async getAllJobs(namespace?: string): Promise<StoredJobRecord[]> {
    const db = await this.getDb();
    return db.getAll('jobs', namespace === undefined ? undefined : namespaceRange(namespace));
  }

  public async getJobsByStatus(status: JobStatus, namespace?: string): Promise<StoredJobRecord[]> {
    const db = await this.getDb();
    const matched = await db.getAllFromIndex('jobs', 'status', status);
    if (namespace === undefined) {
      return matched;
    }
    return matched.filter((job) => (job.namespace ?? DEFAULT_NAMESPACE) === namespace);
  }

  public async getDueJobs(now: number, namespace?: string): Promise<StoredJobRecord[]> {
    const db = await this.getDb();
    const candidates = await db.getAllFromIndex(
      'jobs',
      'nextRunAt',
      IDBKeyRange.upperBound(now)
    );
    return candidates
      .filter(
        (job) =>
          job.status === 'active' &&
          (namespace === undefined || (job.namespace ?? DEFAULT_NAMESPACE) === namespace)
      )
      .sort((a, b) => a.nextRunAt - b.nextRunAt);
  }

  public async deleteJob(id: string, namespace?: string): Promise<void> {
    const db = await this.getDb();
    const key = await this.findKey('jobs', id, namespace);
    if (!key) return;
    const tx = db.transaction(['jobs', 'checkpoints', 'runs'], 'readwrite');
    await tx.objectStore('jobs').delete(key);
    await tx.objectStore('checkpoints').delete(key);

    const runIndex = tx.objectStore('runs').index('jobId');
    let cursor = await runIndex.openCursor(id);
    while (cursor) {
      if ((cursor.value.namespace ?? DEFAULT_NAMESPACE) === key[0]) {
        await cursor.delete();
      }
      cursor = await cursor.continue();
    }

    await tx.done;
  }

  // --- Runs ---

  public async putRun(run: JobRunRecord): Promise<void> {
    const db = await this.getDb();
    await db.put('runs', { ...run, namespace: run.namespace ?? DEFAULT_NAMESPACE });
  }

  public async getRunsForJob(
    jobId: string,
    limit?: number,
    namespace?: string
  ): Promise<JobRunRecord[]> {
    const db = await this.getDb();
    const tx = db.transaction('runs', 'readonly');
    const results: JobRunRecord[] = [];

    let cursor =
      namespace === undefined
        ? await tx.store
            .index('byJobStartedAt')
            .openCursor(IDBKeyRange.bound([jobId, -Infinity], [jobId, Infinity]), 'prev')
        : await tx.store
            .index('byScopedJobStartedAt')
            .openCursor(
              IDBKeyRange.bound([namespace, jobId, -Infinity], [namespace, jobId, Infinity]),
              'prev'
            );
    while (cursor) {
      results.push(cursor.value);
      if (limit !== undefined && results.length >= limit) {
        break;
      }
      cursor = await cursor.continue();
    }

    await tx.done;
    return results;
  }

  public async pruneRuns(
    jobId: string,
    options: PruneRunsOptions,
    namespace?: string
  ): Promise<number> {
    const db = await this.getDb();
    const runs = await this.getRunsForJob(jobId, undefined, namespace);

    const toDelete = new Set<string>();
    if (options.maxRunsPerJob !== undefined && runs.length > options.maxRunsPerJob) {
      for (const run of runs.slice(options.maxRunsPerJob)) {
        toDelete.add(run.runId);
      }
    }
    if (options.olderThanTimestamp !== undefined) {
      for (const run of runs) {
        if (run.startedAt < options.olderThanTimestamp) {
          toDelete.add(run.runId);
        }
      }
    }

    if (toDelete.size === 0) return 0;

    const tx = db.transaction('runs', 'readwrite');
    for (const runId of toDelete) {
      void tx.store.delete(runId);
    }
    await tx.done;
    return toDelete.size;
  }

  /**
   * Deletes up to `count` oldest run records ordered by `startedAt` ascending, across all jobs
   * in `namespace`, or in every namespace when it is omitted.
   * Used for emergency recovery when IndexedDB throws `QuotaExceededError`.
   */
  public async pruneOldestRuns(count: number, namespace?: string): Promise<number> {
    if (count <= 0) return 0;
    const db = await this.getDb();
    const tx = db.transaction('runs', 'readwrite');
    const index = tx.store.index('startedAt');

    let deleted = 0;
    let cursor = await index.openCursor(null, 'next');
    while (cursor && deleted < count) {
      if (namespace === undefined || cursor.value.namespace === namespace) {
        await cursor.delete();
        deleted += 1;
      }
      cursor = await cursor.continue();
    }

    await tx.done;
    return deleted;
  }

  // --- Checkpoints ---

  public async putCheckpoint(checkpoint: CheckpointRecord): Promise<void> {
    const db = await this.getDb();
    await db.put('checkpoints', checkpoint, [
      checkpoint.namespace ?? DEFAULT_NAMESPACE,
      checkpoint.jobId,
    ]);
  }

  public async getCheckpoint(
    jobId: string,
    namespace?: string
  ): Promise<CheckpointRecord | undefined> {
    const db = await this.getDb();
    const key = await this.findKey('checkpoints', jobId, namespace);
    return key && db.get('checkpoints', key);
  }

  public async deleteCheckpoint(jobId: string, namespace?: string): Promise<void> {
    const db = await this.getDb();
    const key = await this.findKey('checkpoints', jobId, namespace);
    if (key) await db.delete('checkpoints', key);
  }

  // --- Encryption Keys ---

  public async putKey(id: string, key: CryptoKey): Promise<void> {
    const db = await this.getDb();
    await db.put('keys', key, id);
  }

  public async getKey(id: string): Promise<CryptoKey | undefined> {
    const db = await this.getDb();
    return db.get('keys', id);
  }

  /** Stores a key change and everything that refers to it in one transaction. */
  public async putKeyState(state: {
    key?: { id: string; value: CryptoKey };
    meta: Record<string, unknown>;
  }): Promise<void> {
    const db = await this.getDb();
    const tx = db.transaction(['keys', 'meta'], 'readwrite');
    const pending: Promise<unknown>[] = [tx.done];
    try {
      if (state.key) {
        pending.push(tx.objectStore('keys').put(state.key.value, state.key.id));
      }
      for (const [name, value] of Object.entries(state.meta)) {
        pending.push(tx.objectStore('meta').put(value, name));
      }
    } catch (err) {
      // put() throws at once for a value it cannot store. Without an abort, the writes already
      // made would still be committed.
      void Promise.allSettled(pending);
      try {
        tx.abort();
      } catch {
        // Already aborted.
      }
      throw err;
    }
    await Promise.all(pending);
  }

  // --- Metadata (PBKDF2 salts, active key IDs, etc.) ---

  public async putMeta(key: string, value: unknown): Promise<void> {
    const db = await this.getDb();
    await db.put('meta', value, key);
  }

  public async getMeta<T = unknown>(key: string): Promise<T | undefined> {
    const db = await this.getDb();
    return (await db.get('meta', key)) as T | undefined;
  }

  /** Reads several meta values in one transaction, so they always belong together. */
  public async getMetas(keys: string[]): Promise<unknown[]> {
    const db = await this.getDb();
    const tx = db.transaction('meta', 'readonly');
    const [values] = await Promise.all([Promise.all(keys.map((key) => tx.store.get(key))), tx.done]);
    return values;
  }

  public async deleteMeta(key: string): Promise<void> {
    const db = await this.getDb();
    await db.delete('meta', key);
  }

  public async close(): Promise<void> {
    const pending = this.dbPromise;
    this.dbPromise = null;
    if (!pending) return;
    const db = await pending.catch(() => null);
    db?.close();
  }
}
