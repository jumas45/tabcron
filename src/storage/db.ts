import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type {
  CheckpointRecord,
  JobRunRecord,
  JobStatus,
  StoredJobRecord,
} from '../types';

export const DEFAULT_DB_NAME = 'tabcron_db_v1';
const DB_VERSION = 4;

/**
 * Computes an isolated default IndexedDB database name for a given namespace.
 * Preserves `DEFAULT_DB_NAME` for the `"default"` namespace for backward compatibility.
 */
export function defaultDbNameForNamespace(namespace = 'default'): string {
  if (!namespace || namespace === 'default') {
    return DEFAULT_DB_NAME;
  }
  const safe = namespace.replace(/[^a-zA-Z0-9_-]/g, '_');
  return `tabcron_db_${safe}_v4`;
}

interface TabCronDBSchema extends DBSchema {
  jobs: {
    key: string;
    value: StoredJobRecord;
    indexes: {
      nextRunAt: number;
      status: JobStatus;
      namespace: string;
    };
  };
  runs: {
    key: string;
    value: JobRunRecord;
    indexes: {
      jobId: string;
      startedAt: number;
      byJobStartedAt: [string, number];
    };
  };
  checkpoints: {
    key: string;
    value: CheckpointRecord;
    indexes: {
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

export class TabCronStorage {
  private readonly dbName: string;
  private dbPromise: Promise<IDBPDatabase<TabCronDBSchema>> | null = null;

  constructor(dbName = DEFAULT_DB_NAME) {
    this.dbName = dbName;
  }

  private async getDb(): Promise<IDBPDatabase<TabCronDBSchema>> {
    if (!this.dbPromise) {
      this.dbPromise = openDB<TabCronDBSchema>(this.dbName, DB_VERSION, {
        upgrade(db, _oldVersion, _newVersion, tx) {
          if (!db.objectStoreNames.contains('jobs')) {
            const jobStore = db.createObjectStore('jobs', { keyPath: 'id' });
            jobStore.createIndex('nextRunAt', 'nextRunAt');
            jobStore.createIndex('status', 'status');
            jobStore.createIndex('namespace', 'namespace');
          } else {
            const jobStore = tx.objectStore('jobs');
            if (!jobStore.indexNames.contains('namespace')) {
              jobStore.createIndex('namespace', 'namespace');
            }
          }
          if (!db.objectStoreNames.contains('runs')) {
            const runStore = db.createObjectStore('runs', { keyPath: 'runId' });
            runStore.createIndex('jobId', 'jobId');
            runStore.createIndex('startedAt', 'startedAt');
            runStore.createIndex('byJobStartedAt', ['jobId', 'startedAt']);
          } else {
            const runStore = tx.objectStore('runs');
            if (!runStore.indexNames.contains('byJobStartedAt')) {
              runStore.createIndex('byJobStartedAt', ['jobId', 'startedAt']);
            }
          }
          if (!db.objectStoreNames.contains('checkpoints')) {
            const cpStore = db.createObjectStore('checkpoints', { keyPath: 'jobId' });
            cpStore.createIndex('updatedAt', 'updatedAt');
          }
          if (!db.objectStoreNames.contains('keys')) {
            db.createObjectStore('keys');
          }
          if (!db.objectStoreNames.contains('meta')) {
            db.createObjectStore('meta');
          }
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

  // --- Jobs ---

  public async putJob(job: StoredJobRecord): Promise<void> {
    const db = await this.getDb();
    await db.put('jobs', job);
  }

  public async getJob(id: string): Promise<StoredJobRecord | undefined> {
    const db = await this.getDb();
    return db.get('jobs', id);
  }

  public async getAllJobs(namespace?: string): Promise<StoredJobRecord[]> {
    const db = await this.getDb();
    const all = await db.getAll('jobs');
    if (namespace === undefined) {
      return all;
    }
    return all.filter((job) => (job.namespace ?? 'default') === namespace);
  }

  public async getJobsByStatus(status: JobStatus, namespace?: string): Promise<StoredJobRecord[]> {
    const db = await this.getDb();
    const matched = await db.getAllFromIndex('jobs', 'status', status);
    if (namespace === undefined) {
      return matched;
    }
    return matched.filter((job) => (job.namespace ?? 'default') === namespace);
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
          (namespace === undefined || (job.namespace ?? 'default') === namespace)
      )
      .sort((a, b) => a.nextRunAt - b.nextRunAt);
  }

  public async deleteJob(id: string): Promise<void> {
    const db = await this.getDb();
    const tx = db.transaction(['jobs', 'checkpoints', 'runs'], 'readwrite');
    await tx.objectStore('jobs').delete(id);
    await tx.objectStore('checkpoints').delete(id);

    const runIndex = tx.objectStore('runs').index('jobId');
    let cursor = await runIndex.openCursor(id);
    while (cursor) {
      await cursor.delete();
      cursor = await cursor.continue();
    }

    await tx.done;
  }

  // --- Runs ---

  public async putRun(run: JobRunRecord): Promise<void> {
    const db = await this.getDb();
    await db.put('runs', run);
  }

  public async getRunsForJob(jobId: string, limit?: number): Promise<JobRunRecord[]> {
    const db = await this.getDb();
    const tx = db.transaction('runs', 'readonly');
    const index = tx.store.index('byJobStartedAt');
    const range = IDBKeyRange.bound([jobId, -Infinity], [jobId, Infinity]);
    const results: JobRunRecord[] = [];

    let cursor = await index.openCursor(range, 'prev');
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

  public async pruneRuns(jobId: string, options: PruneRunsOptions): Promise<number> {
    const db = await this.getDb();
    const runs = await db.getAllFromIndex('runs', 'jobId', jobId);
    runs.sort((a, b) => b.startedAt - a.startedAt);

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
   * Deletes up to `count` oldest run records across all jobs ordered by `startedAt` ascending.
   * Used for emergency recovery when IndexedDB throws `QuotaExceededError`.
   */
  public async pruneOldestRuns(count: number): Promise<number> {
    if (count <= 0) return 0;
    const db = await this.getDb();
    const tx = db.transaction('runs', 'readwrite');
    const index = tx.store.index('startedAt');

    let deleted = 0;
    let cursor = await index.openCursor(null, 'next');
    while (cursor && deleted < count) {
      await cursor.delete();
      deleted += 1;
      cursor = await cursor.continue();
    }

    await tx.done;
    return deleted;
  }

  // --- Checkpoints ---

  public async putCheckpoint(checkpoint: CheckpointRecord): Promise<void> {
    const db = await this.getDb();
    await db.put('checkpoints', checkpoint);
  }

  public async getCheckpoint(jobId: string): Promise<CheckpointRecord | undefined> {
    const db = await this.getDb();
    return db.get('checkpoints', jobId);
  }

  public async deleteCheckpoint(jobId: string): Promise<void> {
    const db = await this.getDb();
    await db.delete('checkpoints', jobId);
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

  // --- Metadata (PBKDF2 salts, active key IDs, etc.) ---

  public async putMeta(key: string, value: unknown): Promise<void> {
    const db = await this.getDb();
    await db.put('meta', value, key);
  }

  public async getMeta<T = unknown>(key: string): Promise<T | undefined> {
    const db = await this.getDb();
    return (await db.get('meta', key)) as T | undefined;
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
