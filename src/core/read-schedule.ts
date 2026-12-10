// When the background refresh reads an account again. Reading costs something (a process per
// Antigravity account, a request per account elsewhere), and a limit that is spent until a known
// time does not change before then: the window counts down to that time from the last reading.
// The app's own start, a refresh the user asks for and Smart Launch read every account anyway.
import { HEALTHY_STATUSES } from '../shared/account-state.ts';
import { DURATION_MS, SPENT_READ_MINUTES } from '../shared/catalog.ts';
import type { MeasuredAccount, QuotaWindow } from '../shared/types.ts';

const resetAt = (window: QuotaWindow): number => Date.parse(window.resetsAt ?? '');

// Spent: each group of the account's limits (a tool may have one per model family) has a limit
// at 0 that resets at a known time still to come. A group with quota left keeps it in use.
export function isSpent(account: Pick<MeasuredAccount, 'windows'>, now: number): boolean {
  const known = account.windows.filter(w => !w.stale && w.remainingPercent !== null);
  if (!known.length) return false;
  const groups = Map.groupBy(known, w => w.scope ?? '');
  return [...groups.values()].every(group => group.some(w => (w.remainingPercent ?? 1) <= 0 && resetAt(w) > now));
}

// How long a reading of the account holds: the user's choice for it, else an hour once it is
// spent, else the app's refresh interval.
export function readEveryMs(account: Pick<MeasuredAccount, 'windows' | 'readEveryMinutes'>, intervalSeconds: number, now: number): number {
  const interval = intervalSeconds * DURATION_MS.SECOND;
  if (account.readEveryMinutes) return account.readEveryMinutes * DURATION_MS.MINUTE;
  return isSpent(account, now) ? Math.max(SPENT_READ_MINUTES * DURATION_MS.MINUTE, interval) : interval;
}

// Due when it has no good reading, when a reset it reported has come since, or when its reading
// has held for as long as it should. The poll runs once per interval and not to the
// millisecond: a reading that is due within half an interval is taken now, not one poll late.
export function isDue(account: MeasuredAccount, intervalSeconds: number, now: number): boolean {
  const readAt = Date.parse(account.fetchedAt ?? '');
  if (!Number.isFinite(readAt) || !HEALTHY_STATUSES.has(account.status)) return true;
  if (account.windows.some(w => resetAt(w) > readAt && resetAt(w) <= now)) return true;
  const slack = Math.min((intervalSeconds * DURATION_MS.SECOND) / 2, 30 * DURATION_MS.SECOND);
  return now - readAt >= readEveryMs(account, intervalSeconds, now) - slack;
}
