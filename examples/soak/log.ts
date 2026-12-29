import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type { SoakConfig, SoakData, SoakOutcome, SoakRun, SoakSpan } from './audit';

interface SoakSchema extends DBSchema {
  config: { key: string; value: SoakConfig };
  runs: { key: string; value: SoakRun };
  awake: { key: number; value: SoakSpan };
}

/** The demo's own record of what happened, kept in a separate database from TabCron's. */
export class SoakLog {
  private readonly db: Promise<IDBPDatabase<SoakSchema>>;
  private readonly currentSpan = new Map<string, number>();

  /** A tab silent for longer than `gapMs` counts as asleep or closed in between. */
  constructor(name: string, private readonly gapMs = 45_000) {
    this.db = openDB<SoakSchema>(name, 1, {
      upgrade(db) {
        db.createObjectStore('config');
        db.createObjectStore('runs', { keyPath: 'runId' });
        db.createObjectStore('awake', { autoIncrement: true });
      },
    });
  }

  /** Starts a new test and forgets the previous one. */
  async begin(config: SoakConfig): Promise<void> {
    const tx = (await this.db).transaction(['config', 'runs', 'awake'], 'readwrite');
    await Promise.all([
      tx.objectStore('runs').clear(),
      tx.objectStore('awake').clear(),
      tx.objectStore('config').put(config, 'current'),
      tx.done,
    ]);
  }

  async end(at: number): Promise<void> {
    const db = await this.db;
    const config = await db.get('config', 'current');
    if (config && config.stoppedAt === undefined) {
      await db.put('config', { ...config, stoppedAt: at }, 'current');
    }
  }

  async runStarted(run: SoakRun): Promise<void> {
    await (await this.db).put('runs', run);
  }

  async runEnded(runId: string, outcome: SoakOutcome, at: number): Promise<void> {
    const tx = (await this.db).transaction('runs', 'readwrite');
    const run = await tx.store.get(runId);
    if (run) await tx.store.put({ ...run, endedAt: at, outcome });
    await tx.done;
  }

  async heartbeat(tabId: string, at: number): Promise<void> {
    const tx = (await this.db).transaction(['config', 'awake'], 'readwrite');
    const config = await tx.objectStore('config').get('current');
    if (config && config.stoppedAt === undefined) {
      const store = tx.objectStore('awake');
      const key = this.currentSpan.get(tabId);
      const span = key === undefined ? undefined : await store.get(key);
      if (span && at - span.to <= this.gapMs) {
        await store.put({ ...span, to: at }, key);
      } else {
        this.currentSpan.set(tabId, await store.add({ from: at, to: at }));
      }
    }
    await tx.done;
  }

  async read(): Promise<Omit<SoakData, 'job'> | null> {
    const tx = (await this.db).transaction(['config', 'runs', 'awake']);
    const [config, runs, awake] = await Promise.all([
      tx.objectStore('config').get('current'),
      tx.objectStore('runs').getAll(),
      tx.objectStore('awake').getAll(),
    ]);
    return config ? { config, runs, awake } : null;
  }

  async close(): Promise<void> {
    (await this.db).close();
  }
}
