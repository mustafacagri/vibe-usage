// When the background refresh reads an account again. Reading costs something (a process per
// Antigravity account, a request per account elsewhere), and a limit that is spent until a known
// time does not change before then: the window counts down to that time from the last reading.
// The app's own start, a refresh the user asks for and Smart Launch read every account anyway.
import crypto from 'node:crypto';
import { HEALTHY_STATUSES, visibleAccountWindows } from '../shared/account-state.ts';
import { DURATION_MS, SPENT_READ_MINUTES } from '../shared/catalog.ts';
import type { MeasuredAccount, QuotaWindow } from '../shared/types.ts';

export const READ_SPREAD = 0.15;

const resetAt = (window: QuotaWindow): number => Date.parse(window.resetsAt ?? '');

// Spent: each group of the account's limits (a tool may have one per model family) has a limit
// at 0 that resets at a known time still to come. A group with quota left keeps it in use,
// unless the user hid it (Antigravity model groups): a hidden group is one they do not use.
export function isSpent(account: MeasuredAccount, now: number, hiddenGroups: readonly string[] = []): boolean {
  const known = visibleAccountWindows(account, hiddenGroups).filter(w => !w.stale && w.remainingPercent !== null);
  if (!known.length) return false;
  const groups = Map.groupBy(known, w => w.scope ?? '');
  return [...groups.values()].every(group => group.some(w => (w.remainingPercent ?? 1) <= 0 && resetAt(w) > now));
}

// How long a reading of the account holds: the user's choice for it, else an hour once it is
// spent, else the app's refresh interval.
export function readEveryMs(account: MeasuredAccount, intervalSeconds: number, now: number, hiddenGroups: readonly string[] = []): number {
  const interval = intervalSeconds * DURATION_MS.SECOND;
  const wait = account.readEveryMinutes
    ? account.readEveryMinutes * DURATION_MS.MINUTE
    : isSpent(account, now, hiddenGroups)
      ? Math.max(SPENT_READ_MINUTES * DURATION_MS.MINUTE, interval)
      : interval;
  // A wait longer than the refresh interval varies a little by account and by reading, so
  // accounts read at the same time once drift apart instead of asking together every time.
  return wait > interval ? Math.round(wait * spread(`${account.id}|${account.fetchedAt ?? ''}`)) : wait;
}

// A factor in [1 - READ_SPREAD, 1 + READ_SPREAD), the same for the same key: the wait of one
// reading does not change from one look to the next.
function spread(key: string): number {
  const digest = crypto.createHash('sha256').update(key).digest();
  return 1 - READ_SPREAD + (digest.readUInt32BE(0) / 2 ** 32) * 2 * READ_SPREAD;
}

// Whether a limit the reading reported has reset since it was taken.
export const resetSince = (account: Pick<MeasuredAccount, 'windows'>, readAt: number, now: number): boolean =>
  account.windows.some(w => resetAt(w) > readAt && resetAt(w) <= now);

// Due when it has no good reading, when a reset it reported has come since, or when its reading
// has held for as long as it should. The poll runs once per interval and not to the
// millisecond: a reading that is due within half an interval is taken now, not one poll late.
export function isDue(account: MeasuredAccount, intervalSeconds: number, now: number, hiddenGroups: readonly string[] = []): boolean {
  return dueAt(account, intervalSeconds, now, hiddenGroups) <= now;
}

function dueAt(account: MeasuredAccount, intervalSeconds: number, now: number, hiddenGroups: readonly string[]) {
  const readAt = Date.parse(account.fetchedAt ?? '');
  if (!Number.isFinite(readAt) || !HEALTHY_STATUSES.has(account.status)) return now;
  const resets = visibleAccountWindows(account, hiddenGroups)
    .map(w => resetAt(w))
    .filter(at => at > readAt);
  const slack = Math.min((intervalSeconds * DURATION_MS.SECOND) / 2, 30 * DURATION_MS.SECOND);
  return Math.min(readAt + readEveryMs(account, intervalSeconds, now, hiddenGroups) - slack, ...resets);
}

// The first regular timer tick that can actually read a quota. A manual
// refresh between ticks does not move the timer.
export function nextRoutineRead(
  accounts: readonly MeasuredAccount[],
  intervalSeconds: number,
  hiddenGroups: readonly string[],
  cooldownUntil: ReadonlyMap<string, number>,
  origin: number,
  now: number
) {
  const interval = intervalSeconds * DURATION_MS.SECOND;
  const due = Math.min(...accounts.map(a => Math.max(cooldownUntil.get(a.id) ?? 0, dueAt(a, intervalSeconds, now, hiddenGroups))));
  const tick = Math.max(Math.floor((now - origin) / interval) + 1, Math.ceil((due - origin) / interval));
  return origin + tick * interval;
}
