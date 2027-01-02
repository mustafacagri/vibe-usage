import type { AddableProviderId } from '../shared/catalog.ts';
import { isObject } from './files.ts';
import { validInstant } from './reset-announcements.ts';
import { enqueue, EVENT, FREQUENCY_MS, MAX_WAIT_MS, parseMeasurement, type Measurement } from './reset-delivery.ts';

type Schedule = Extract<Measurement, { event: typeof EVENT.frequent | typeof EVENT.routine }>;
interface Health {
  schedule: Schedule;
  lastSuccessAt: number | null;
}

export interface HealthState {
  health: Health[];
  outbox: Measurement[];
}

export interface Round {
  checked: number;
  unchecked: number;
  successAt: number | null;
}

export function parseHealth(input: unknown): Health[] {
  if (!Array.isArray(input)) throw new Error('Invalid health state');
  const platforms = new Set<AddableProviderId>();
  return input.map((record: unknown) => {
    if (!isObject(record)) throw new Error('Invalid health record');
    const { lastSuccessAt } = record;
    const schedule = parseMeasurement(record.schedule);
    if (schedule.event !== EVENT.frequent && schedule.event !== EVENT.routine) throw new Error('Invalid schedule');
    if (lastSuccessAt !== null && (!validInstant(lastSuccessAt) || lastSuccessAt > schedule.at)) throw new Error('Invalid check time');
    if (platforms.has(schedule.platform)) throw new Error('Duplicate schedule');
    platforms.add(schedule.platform);
    return { schedule, lastSuccessAt };
  });
}

export function recordHealth(current: HealthState, schedule: Schedule, round?: Round): HealthState {
  const { platform, at, event, nextCheckAt } = schedule;
  const previous = current.health.find(h => h.schedule.platform === platform);
  if (previous && at < previous.schedule.at) throw new Error('Clock moved backwards');
  const additions: Measurement[] = [];
  const changedMode = (previous?.schedule.event ?? EVENT.routine) !== event;
  // A check already carries its next deadline. Separate schedule messages
  // announce mode changes and edits that happen between rounds.
  if (changedMode || (!round && previous && previous.schedule.nextCheckAt !== nextCheckAt)) {
    additions.push(parseMeasurement(schedule));
  }
  const lastSuccessAt = round?.successAt ?? previous?.lastSuccessAt ?? null;
  if (round) {
    const { checked, unchecked } = round;
    additions.push(parseMeasurement({ event: EVENT.check, platform, at, lastSuccessAt, nextCheckAt, checked, unchecked }));
  }
  if (!additions.length) return current;
  const health = current.health.filter(h => h.schedule.platform !== platform);
  health.push({ schedule, lastSuccessAt });
  return { health, outbox: enqueue(current.outbox, additions) };
}

export function scheduleFor(
  platform: AddableProviderId,
  at: number,
  routineAt: number,
  rapidAt: number | null,
  watching: boolean
): Schedule {
  if (watching && rapidAt !== null && rapidAt <= at + FREQUENCY_MS)
    return { event: EVENT.frequent, platform, at, nextCheckAt: Math.max(at, rapidAt) };
  return { event: EVENT.routine, platform, at, nextCheckAt: Math.min(routineAt, rapidAt ?? Infinity, at + MAX_WAIT_MS) };
}
