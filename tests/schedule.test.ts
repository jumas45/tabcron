import { describe, it, expect } from 'vitest';
import {
  computeNextRunAt,
  evaluateDueSchedule,
  validateSchedule,
} from '../src/core/schedule';

describe('schedule evaluator', () => {
  it('computes nextRunAt for fixed interval schedules', () => {
    const base = 1_700_000_000_000;
    expect(computeNextRunAt({ type: 'interval', ms: 5_000 }, base)).toBe(base + 5_000);
  });

  it('rejects non-positive interval values', () => {
    expect(() => validateSchedule({ type: 'interval', ms: 0 })).toThrow(/positive/i);
    expect(() => validateSchedule({ type: 'interval', ms: -100 })).toThrow(/positive/i);
  });

  it('computes nextRunAt for cron expressions with IANA timezone', () => {
    // 2026-12-27T08:00:00Z -> next 09:00 UTC is 2026-12-27T09:00:00Z
    const base = Date.UTC(2026, 11, 27, 8, 0, 0);
    const next = computeNextRunAt(
      { type: 'cron', expr: '0 9 * * *', timezone: 'UTC' },
      base
    );
    expect(next).toBe(Date.UTC(2026, 11, 27, 9, 0, 0));
  });

  it('rejects invalid cron expressions during validation', () => {
    expect(() => validateSchedule({ type: 'cron', expr: 'not a cron' })).toThrow();
  });

  it('runs once when a job is due within the normal misfire grace window even with skip policy', () => {
    const scheduledAt = 1_700_000_010_000;
    const now = scheduledAt + 200; // 200ms jitter within 1000ms grace
    const plan = evaluateDueSchedule(
      { type: 'interval', ms: 10_000 },
      scheduledAt,
      now,
      'skip',
      { misfireGraceMs: 1_000 }
    );

    expect(plan.runsToExecute).toBe(1);
    expect(plan.nextRunAt).toBe(now + 10_000);
  });

  it('skips missed runs when misfirePolicy is skip and overdue exceeds grace window', () => {
    const scheduledAt = 1_700_000_010_000;
    const now = scheduledAt + 35_000; // missed 3 intervals of 10s
    const plan = evaluateDueSchedule(
      { type: 'interval', ms: 10_000 },
      scheduledAt,
      now,
      'skip',
      { misfireGraceMs: 1_000 }
    );

    expect(plan.runsToExecute).toBe(0);
    expect(plan.nextRunAt).toBeGreaterThan(now);
  });

  it('runs once and advances past now when misfirePolicy is run_once', () => {
    const scheduledAt = Date.UTC(2026, 11, 27, 8, 0, 0);
    const now = Date.UTC(2026, 11, 27, 8, 5, 30); // missed 08:00..08:05
    const plan = evaluateDueSchedule(
      { type: 'cron', expr: '* * * * *', timezone: 'UTC' },
      scheduledAt,
      now,
      'run_once',
      { misfireGraceMs: 1_000 }
    );

    expect(plan.runsToExecute).toBe(1);
    expect(plan.nextRunAt).toBe(Date.UTC(2026, 11, 27, 8, 6, 0));
  });

  it('counts every due occurrence for catch_up even inside the misfire grace window', () => {
    const plan = evaluateDueSchedule({ type: 'interval', ms: 1_000 }, 4_000, 5_000, 'catch_up', {
      misfireGraceMs: 1_000,
    });
    expect(plan.runsToExecute).toBe(2);
  });

  it('catches up missed occurrences up to maxCatchUpRuns when misfirePolicy is catch_up', () => {
    const scheduledAt = Date.UTC(2026, 11, 27, 8, 0, 0);
    const now = Date.UTC(2026, 11, 27, 8, 4, 10); // due at 08:00, 08:01, 08:02, 08:03, 08:04 -> 5 runs
    const plan = evaluateDueSchedule(
      { type: 'cron', expr: '* * * * *', timezone: 'UTC' },
      scheduledAt,
      now,
      'catch_up',
      { misfireGraceMs: 1_000, maxCatchUpRuns: 3 }
    );

    expect(plan.runsToExecute).toBe(3);
    expect(plan.nextRunAt).toBe(Date.UTC(2026, 11, 27, 8, 5, 0));
  });
});
