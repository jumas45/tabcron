import { describe, it, expect, vi } from 'vitest';
import { LeaderElection } from '../src/core/leader-election';
import { FakeLockManager } from './helpers/fake-locks';

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 10));
}

describe('LeaderElection', () => {
  it('reports whether Web Locks support is available', () => {
    const fakeLocks = new FakeLockManager();
    expect(LeaderElection.isSupported(fakeLocks)).toBe(true);
    expect(LeaderElection.isSupported(undefined)).toBe(false);
  });

  it('elects the first tab as leader and supplies an active AbortSignal', async () => {
    const locks = new FakeLockManager();
    let capturedSignal: AbortSignal | null = null;

    const tab = new LeaderElection({
      namespace: 'enterprise-home',
      lockManager: locks,
      onBecomeLeader: (signal) => {
        capturedSignal = signal;
      },
    });

    const runPromise = tab.start();
    await flushMicrotasks();

    expect(tab.isLeader).toBe(true);
    expect(capturedSignal).not.toBeNull();
    expect(capturedSignal!.aborted).toBe(false);

    tab.stop();
    await runPromise;
    expect(tab.isLeader).toBe(false);
    expect(capturedSignal!.aborted).toBe(true);
  });

  it('guarantees only one leader per namespace and promotes the next waiting tab on failover', async () => {
    const locks = new FakeLockManager();
    const order: string[] = [];

    const tab1 = new LeaderElection({
      namespace: 'shared-ns',
      lockManager: locks,
      onBecomeLeader: () => {
        order.push('tab1-leader');
      },
      onLoseLeader: () => {
        order.push('tab1-lost');
      },
    });

    const tab2 = new LeaderElection({
      namespace: 'shared-ns',
      lockManager: locks,
      onBecomeLeader: () => {
        order.push('tab2-leader');
      },
    });

    const p1 = tab1.start();
    await flushMicrotasks();
    const p2 = tab2.start();
    await flushMicrotasks();

    expect(tab1.isLeader).toBe(true);
    expect(tab2.isLeader).toBe(false);
    expect(order).toEqual(['tab1-leader']);

    // Simulate tab1 closing/stopping -> tab2 must immediately take over
    tab1.stop();
    await p1;
    await flushMicrotasks();

    expect(tab1.isLeader).toBe(false);
    expect(tab2.isLeader).toBe(true);
    expect(order).toEqual(['tab1-leader', 'tab1-lost', 'tab2-leader']);

    tab2.stop();
    await p2;
  });

  it('allows independent leaders across distinct namespaces simultaneously', async () => {
    const locks = new FakeLockManager();

    const tabA = new LeaderElection({
      namespace: 'ns-a',
      lockManager: locks,
      onBecomeLeader: () => {},
    });
    const tabB = new LeaderElection({
      namespace: 'ns-b',
      lockManager: locks,
      onBecomeLeader: () => {},
    });

    const pA = tabA.start();
    const pB = tabB.start();
    await flushMicrotasks();

    expect(tabA.isLeader).toBe(true);
    expect(tabB.isLeader).toBe(true);

    tabA.stop();
    tabB.stop();
    await Promise.all([pA, pB]);
  });

  it('withdraws a waiting non-leader cleanly on stop() without calling onLoseLeader', async () => {
    const locks = new FakeLockManager();
    const tab2Lost = vi.fn();
    const tab2Became = vi.fn();

    const tab1 = new LeaderElection({
      namespace: 'withdraw-ns',
      lockManager: locks,
      onBecomeLeader: () => {},
    });
    const tab2 = new LeaderElection({
      namespace: 'withdraw-ns',
      lockManager: locks,
      onBecomeLeader: tab2Became,
      onLoseLeader: tab2Lost,
    });

    const p1 = tab1.start();
    await flushMicrotasks();
    const p2 = tab2.start();
    await flushMicrotasks();

    tab2.stop();
    await expect(p2).resolves.toBeUndefined();
    expect(tab2Became).not.toHaveBeenCalled();
    expect(tab2Lost).not.toHaveBeenCalled();

    tab1.stop();
    await p1;
  });

  it('releases leadership and promotes the next tab if onBecomeLeader throws', async () => {
    const locks = new FakeLockManager();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const tab2Promoted = vi.fn();

    const tab1 = new LeaderElection({
      namespace: 'crash-ns',
      lockManager: locks,
      onBecomeLeader: async () => {
        throw new Error('leader boot failed');
      },
    });
    const tab2 = new LeaderElection({
      namespace: 'crash-ns',
      lockManager: locks,
      onBecomeLeader: tab2Promoted,
    });

    const p1 = tab1.start();
    const p2 = tab2.start();
    await p1;
    await flushMicrotasks();

    expect(tab1.isLeader).toBe(false);
    expect(tab2.isLeader).toBe(true);
    expect(tab2Promoted).toHaveBeenCalledTimes(1);

    tab2.stop();
    await p2;
    errorSpy.mockRestore();
  });

  it('executes withJobLock when the job lock is free and returns its value', async () => {
    const locks = new FakeLockManager();

    const result = await LeaderElection.withJobLock(
      'sync-job',
      async () => 'done',
      locks
    );

    expect(result).toEqual({ executed: true, value: 'done' });
  });

  it('skips overlapping execution in withJobLock when the job lock is already held', async () => {
    const locks = new FakeLockManager();
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });

    const first = LeaderElection.withJobLock(
      'slow-job',
      async () => {
        await firstGate;
        return 'first';
      },
      locks
    );

    await flushMicrotasks();

    const second = await LeaderElection.withJobLock(
      'slow-job',
      async () => 'second',
      locks
    );

    expect(second).toEqual({ executed: false });

    releaseFirst();
    await expect(first).resolves.toEqual({ executed: true, value: 'first' });
  });

  it('reports active job lock status accurately via isJobLocked', async () => {
    const locks = new FakeLockManager();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });

    expect(await LeaderElection.isJobLocked('audit-job', locks)).toBe(false);

    const running = LeaderElection.withJobLock('audit-job', () => gate, locks);
    await flushMicrotasks();
    expect(await LeaderElection.isJobLocked('audit-job', locks)).toBe(true);

    release();
    await running;
    expect(await LeaderElection.isJobLocked('audit-job', locks)).toBe(false);
  });
});
