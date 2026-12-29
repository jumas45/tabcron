import {
  openDB,
  type DBSchema,
  type IDBPDatabase,
  type IDBPTransaction,
} from 'idb';
import type {
  CheckpointRecord,
  JobRunRecord,
  JobStatus,
  StoredJobRecord,
} from '../types';

export const DEFAULT_DB_NAME = 'tabcron_db_v1';
const DB_VERSION = 5;

/** Namespace half of the key for records written before v2, which did not record an owner. */
const UNCLAIMED = '';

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

type UpgradeTx = IDBPTransaction<
  TabCronDBSchema,
  ArrayLike<'jobs' | 'runs' | 'checkpoints' | 'keys' | 'meta'>,
  'versionchange'
>;

/** All keys whose namespace half is `namespace` (arrays sort after strings in IndexedDB). */
function namespaceRange(namespace: string): IDBKeyRange {
  return IDBKeyRange.bound([namespace], [namespace, []]);
}

/**
 * Brings any earlier layout to v5 inside the versionchange transaction, so an interrupted
 * upgrade rolls back whole. Before v5, job IDs were unique per database, which is what lets
 * each checkpoint and run find its owner through the job it belongs to.
 */
async function upgradeToV5(db: IDBPDatabase<TabCronDBSchema>, tx: UpgradeTx): Promise<void> {
  const hasStore = (name: 'jobs' | 'runs' | 'checkpoints' | 'keys' | 'meta') =>
    db.objectStoreNames.contains(name);

  let oldJobs: StoredJobRecord[] = [];
  let oldCheckpoints: CheckpointRecord[] = [];
  if (hasStore('jobs') && tx.objectStore('jobs').keyPath !== null) {
    oldJobs = await tx.objectStore('jobs').getAll();
    db.deleteObjectStore('jobs');
  }
  if (hasStore('checkpoints') && tx.objectStore('checkpoints').keyPath !== null) {
    oldCheckpoints = await tx.objectStore('checkpoints').getAll();
    db.deleteObjectStore('checkpoints');
  }

  if (!hasStore('jobs')) {
    const jobStore = db.createObjectStore('jobs');
    jobStore.createIndex('id', 'id');
    jobStore.createIndex('nextRunAt', 'nextRunAt');
    jobStore.createIndex('status', 'status');
    jobStore.createIndex('namespace', 'namespace');
  }
  if (!hasStore('checkpoints')) {
    const cpStore = db.createObjectStore('checkpoints');
    cpStore.createIndex('jobId', 'jobId');
    cpStore.createIndex('updatedAt', 'updatedAt');
  }
  if (!hasStore('runs')) {
    const runStore = db.createObjectStore('runs', { keyPath: 'runId' });
    runStore.createIndex('jobId', 'jobId');
    runStore.createIndex('startedAt', 'startedAt');
  }
  const runStore = tx.objectStore('runs');
  if (!runStore.indexNames.contains('byJobStartedAt')) {
    runStore.createIndex('byJobStartedAt', ['jobId', 'startedAt']);
  }
  if (!runStore.indexNames.contains('byScopedJobStartedAt')) {
    runStore.createIndex('byScopedJobStartedAt', ['namespace', 'jobId', 'startedAt']);
  }
  if (!hasStore('keys')) db.createObjectStore('keys');
  if (!hasStore('meta')) db.createObjectStore('meta');

  const ownerOf = new Map(oldJobs.map((job) => [job.id, job.namespace ?? UNCLAIMED]));
  for (const job of oldJobs) {
    await tx.objectStore('jobs').put(job, [job.namespace ?? UNCLAIMED, job.id]);
  }
  for (const cp of oldCheckpoints) {
    const namespace = ownerOf.get(cp.jobId) ?? UNCLAIMED;
    await tx.objectStore('checkpoints').put({ ...cp, namespace }, [namespace, cp.jobId]);
  }
  let cursor = await runStore.openCursor();
  while (cursor) {
    if (cursor.value.namespace === undefined) {
      const namespace = ownerOf.get(cursor.value.jobId) ?? UNCLAIMED;
      await cursor.update({ ...cursor.value, namespace });
    }
    cursor = await cursor.continue();
  }
}

/**
 * IndexedDB persistence. Methods taking an optional `namespace` look across all namespaces when
 * it is omitted, and throw if the job ID then matches more than one.
 */
export class TabCronStorage {
  private readonly dbName: string;
  private dbPromise: Promise<IDBPDatabase<TabCronDBSchema>> | null = null;

  constructor(dbName = DEFAULT_DB_NAME) {
    this.dbName = dbName;
  }

  private async getDb(): Promise<IDBPDatabase<TabCronDBSchema>> {
    if (!this.dbPromise) {
      this.dbPromise = openDB<TabCronDBSchema>(this.dbName, DB_VERSION, {
        async upgrade(db, _oldVersion, _newVersion, tx) {
          await upgradeToV5(db, tx);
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
    await db.put('jobs', job, [job.namespace ?? UNCLAIMED, job.id]);
  }

  public async getJob(id: string, namespace?: string): Promise<StoredJobRecord | undefined> {
    const db = await this.getDb();
    const key = await this.findKey('jobs', id, namespace);
    return key && db.get('jobs', key);
  }

  /**
   * Hands records written before v2, which have no owner, to `namespace`. The first engine to
   * open the database claims them. Runs in one transaction, so two tabs cannot both claim.
   */
  public async claimUnownedRecords(namespace: string): Promise<number> {
    const db = await this.getDb();
    if ((await db.count('jobs', namespaceRange(UNCLAIMED))) === 0) {
      return 0;
    }
    const tx = db.transaction(['jobs', 'checkpoints', 'runs'], 'readwrite');
    const jobs = tx.objectStore('jobs');
    const checkpoints = tx.objectStore('checkpoints');
    let claimed = 0;
    for (const job of await jobs.getAll(namespaceRange(UNCLAIMED))) {
      const from: ScopedKey = [UNCLAIMED, job.id];
      const to: ScopedKey = [namespace, job.id];
      if ((await jobs.count(to)) > 0) continue;

      await jobs.put({ ...job, namespace }, to);
      await jobs.delete(from);
      const checkpoint = await checkpoints.get(from);
      if (checkpoint) {
        await checkpoints.put({ ...checkpoint, namespace }, to);
        await checkpoints.delete(from);
      }
      let run = await tx.objectStore('runs').index('jobId').openCursor(job.id);
      while (run) {
        if ((run.value.namespace ?? UNCLAIMED) === UNCLAIMED) {
          await run.update({ ...run.value, namespace });
        }
        run = await run.continue();
      }
      claimed += 1;
    }
    await tx.done;
    return claimed;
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
    return matched.filter((job) => job.namespace === namespace);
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
          (namespace === undefined || job.namespace === namespace)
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
      if ((cursor.value.namespace ?? UNCLAIMED) === key[0]) {
        await cursor.delete();
      }
      cursor = await cursor.continue();
    }

    await tx.done;
  }

  // --- Runs ---

  public async putRun(run: JobRunRecord): Promise<void> {
    const db = await this.getDb();
    await db.put('runs', { ...run, namespace: run.namespace ?? UNCLAIMED });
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
    await db.put('checkpoints', checkpoint, [
      checkpoint.namespace ?? UNCLAIMED,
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

  public async getAllCheckpoints(namespace: string): Promise<CheckpointRecord[]> {
    const db = await this.getDb();
    return db.getAll('checkpoints', namespaceRange(namespace));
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

  // --- Metadata (PBKDF2 salts, active key IDs, etc.) ---

  public async putMeta(key: string, value: unknown): Promise<void> {
    const db = await this.getDb();
    await db.put('meta', value, key);
  }

  public async getMeta<T = unknown>(key: string): Promise<T | undefined> {
    const db = await this.getDb();
    return (await db.get('meta', key)) as T | undefined;
  }

  /** Lists meta keys that start with `prefix`. */
  public async getMetaKeys(prefix: string): Promise<string[]> {
    const db = await this.getDb();
    return db.getAllKeys('meta', IDBKeyRange.bound(prefix, `${prefix}\uffff`));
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
