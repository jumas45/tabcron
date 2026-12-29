import { openDB, type IDBPDatabase } from 'idb';
import type { CheckpointRecord, JobRunRecord, StoredJobRecord } from '../types';
import { DEFAULT_DB_NAME, defaultDbNameForNamespace, type TabCronStorage } from './db';

/**
 * Opens a database at whatever version it already has, or returns null if there is none.
 * Never upgrades it: another app on this origin may still use it with an older library.
 */
async function openExisting(name: string): Promise<IDBPDatabase | null> {
  let missing = false;
  try {
    const db = await openDB(name, undefined, {
      upgrade(_db, _oldVersion, _newVersion, tx) {
        missing = true;
        tx.done.catch(() => {});
        tx.abort(); // Aborting creation leaves no empty database behind.
      },
    });
    // Do not hold up another tab that wants to upgrade or delete this database.
    db.addEventListener('versionchange', () => db.close());
    if (['jobs', 'runs', 'checkpoints', 'keys', 'meta'].every((s) => db.objectStoreNames.contains(s))) {
      return db;
    }
    db.close();
    return null;
  } catch (err) {
    if (missing) return null;
    throw err;
  }
}

/** Copies one job with its checkpoint and runs, then removes the originals. */
async function moveJob(
  source: IDBPDatabase,
  target: TabCronStorage,
  job: StoredJobRecord,
  namespace: string
): Promise<void> {
  const checkpoint = (await source.get('checkpoints', job.id)) as CheckpointRecord | undefined;
  const runs = (await source.getAllFromIndex('runs', 'jobId', job.id)) as JobRunRecord[];

  // Copy before delete, job last: an interrupted move is simply repeated.
  for (const run of runs) await target.putRun({ ...run, namespace });
  if (checkpoint) await target.putCheckpoint({ ...checkpoint, namespace });
  await target.putJob({ ...job, namespace });

  const tx = source.transaction(['jobs', 'checkpoints', 'runs'], 'readwrite');
  await Promise.all([
    tx.objectStore('jobs').delete(job.id),
    tx.objectStore('checkpoints').delete(job.id),
    ...runs.map((run) => tx.objectStore('runs').delete(run.runId)),
    tx.done,
  ]);
}

async function copyNamespaceKeys(
  source: IDBPDatabase,
  target: TabCronStorage,
  namespace: string
): Promise<void> {
  const belongs = (name: string) =>
    ['key', 'active-key', 'keymode', 'salt', 'passphrase-meta'].some(
      (kind) =>
        name === `tabcron:${kind}:${namespace}` || name.startsWith(`tabcron:${kind}:${namespace}:`)
    );
  for (const name of (await source.getAllKeys('keys')) as string[]) {
    if (belongs(name) && !(await target.getKey(name))) {
      await target.putKey(name, await source.get('keys', name));
    }
  }
  for (const name of (await source.getAllKeys('meta')) as string[]) {
    if (belongs(name) && (await target.getMeta(name)) === undefined) {
      await target.putMeta(name, await source.get('meta', name));
    }
  }
}

/**
 * Brings in everything that earlier versions demonstrably stored for `namespace` elsewhere:
 * jobs tagged with it, and its encryption keys. Callers must serialize this across tabs.
 */
export async function importLegacyNamespace(
  target: TabCronStorage,
  namespace: string
): Promise<void> {
  const doneKey = `tabcron:legacy-import:${namespace}`;
  if (await target.getMeta(doneKey)) return;

  const lossyName = `tabcron_db_${namespace.replace(/[^a-zA-Z0-9_-]/g, '_')}_v4`;
  const sources = [DEFAULT_DB_NAME, lossyName].filter(
    (name) => name !== defaultDbNameForNamespace(namespace)
  );
  for (const name of sources) {
    const source = await openExisting(name);
    if (!source) continue;
    try {
      await copyNamespaceKeys(source, target, namespace);
      if (source.transaction('jobs').store.keyPath === null) continue; // already v5
      for (const job of (await source.getAll('jobs')) as StoredJobRecord[]) {
        if (job.namespace === namespace) await moveJob(source, target, job, namespace);
      }
    } finally {
      source.close();
    }
  }
  await target.putMeta(doneKey, true);
}

/**
 * v1 kept every namespace's jobs in one database without recording the owner. An app proves a job
 * is its own by registering the same ID and handler, so only then is the old state moved over.
 */
export async function adoptLegacyJob(
  target: TabCronStorage,
  namespace: string,
  jobId: string,
  handler: string
): Promise<boolean> {
  const source = await openExisting(DEFAULT_DB_NAME);
  if (!source) return false;
  try {
    if (source.transaction('jobs').store.keyPath === null) return false;
    const job = (await source.get('jobs', jobId)) as StoredJobRecord | undefined;
    if (!job || job.namespace !== undefined || job.handler !== handler) return false;
    await moveJob(source, target, job, namespace);
    return true;
  } finally {
    source.close();
  }
}
