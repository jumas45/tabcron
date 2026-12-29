import { parseCronExpression } from 'cron-schedule';
import type { JobSchedule, MisfirePolicy } from '../types';

export interface MisfireOptions {
  misfireGraceMs?: number;
  maxCatchUpRuns?: number;
}

export interface DueScheduleEvaluation {
  runsToExecute: number;
  nextRunAt: number;
}

export function validateSchedule(schedule: JobSchedule): void {
  if (schedule.type === 'interval') {
    if (!Number.isFinite(schedule.ms) || schedule.ms <= 0) {
      throw new Error('TabCron: Interval schedule ms must be a positive finite number.');
    }
    return;
  }

  parseCronExpression(schedule.expr, { timezone: schedule.timezone });
}

export function computeNextRunAt(schedule: JobSchedule, fromMs: number): number {
  validateSchedule(schedule);

  if (schedule.type === 'interval') {
    return fromMs + schedule.ms;
  }

  const cron = parseCronExpression(schedule.expr, { timezone: schedule.timezone });
  return cron.getNextDate(new Date(fromMs)).getTime();
}

export function evaluateDueSchedule(
  schedule: JobSchedule,
  scheduledAt: number,
  now: number,
  misfirePolicy: MisfirePolicy,
  options: MisfireOptions = {}
): DueScheduleEvaluation {
  validateSchedule(schedule);

  if (scheduledAt > now) {
    return { runsToExecute: 0, nextRunAt: scheduledAt };
  }

  const misfireGraceMs = options.misfireGraceMs ?? 1_000;
  const maxCatchUpRuns = Math.max(1, options.maxCatchUpRuns ?? 10);
  const nextRunAt = computeNextRunAt(schedule, now);

  // Within normal timer jitter grace window -> execute once as scheduled. catch_up counts exactly
  // instead: with short intervals, several occurrences can be due inside the grace window.
  if (misfirePolicy !== 'catch_up' && now - scheduledAt <= misfireGraceMs) {
    return { runsToExecute: 1, nextRunAt };
  }

  if (misfirePolicy === 'skip') {
    return { runsToExecute: 0, nextRunAt };
  }

  if (misfirePolicy === 'run_once') {
    return { runsToExecute: 1, nextRunAt };
  }

  // misfirePolicy === 'catch_up'
  let missedCount = 1; // includes scheduledAt itself
  if (schedule.type === 'interval') {
    missedCount = Math.floor((now - scheduledAt) / schedule.ms) + 1;
  } else {
    const cron = parseCronExpression(schedule.expr, { timezone: schedule.timezone });
    for (const _date of cron.getNextDatesIterator(new Date(scheduledAt), new Date(now))) {
      missedCount += 1;
      if (missedCount >= maxCatchUpRuns) {
        break;
      }
    }
  }

  return {
    runsToExecute: Math.min(missedCount, maxCatchUpRuns),
    nextRunAt,
  };
}
