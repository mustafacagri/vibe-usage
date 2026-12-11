// What an account's state means for what the window shows: when signing in is the next step,
// and the one line per account the compact view gives.
import { MINUTES, type ProviderId } from './catalog.ts';
import type { AccountStatus, MeasuredAccount, ProviderState, ProviderStatus, QuotaWindow } from './types.ts';

// States of an account read just now with a working sign-in: quota, or none to report.
export const HEALTHY_STATUSES: ReadonlySet<AccountStatus> = new Set(['ok', 'no_limits_reported']);

// An account with no active sign-in on this device, whether never read or holding a past reading.
export const isSignedOut = (account: { status: ProviderStatus; messageCode?: MeasuredAccount['messageCode'] | undefined }): boolean =>
  account.status === 'auth_missing' || (account.status === 'stale' && account.messageCode === 'auth_missing');

// A tool's overall status from its enabled accounts. A signed-out account beside a healthy one
// does not degrade the tool: the live account is working, and only the other lacks a sign-in.
export function aggregateProviderStatus(accounts: readonly MeasuredAccount[]): ProviderStatus {
  if (!accounts.length) return 'unavailable';
  const hasHealthy = accounts.some(a => HEALTHY_STATUSES.has(a.status));
  if (hasHealthy && accounts.every(a => HEALTHY_STATUSES.has(a.status) || isSignedOut(a))) return 'ok';
  return accounts.some(a => a.fetchedAt) ? 'stale' : (accounts[0]?.status ?? 'unavailable');
}

// The account a card shows when the user has not picked one: the primary, unless it is signed
// out while another account of the same tool is live.
export function defaultShownAccount(accounts: readonly MeasuredAccount[]): MeasuredAccount | undefined {
  const primary = accounts.find(a => a.primary) ?? accounts[0];
  if (primary && isSignedOut(primary)) return accounts.find(a => HEALTHY_STATUSES.has(a.status)) ?? primary;
  return primary;
}

// Whether a limit with `remaining` percent left is low at the user's threshold.
export const isLowQuota = (remaining: number | null, threshold: number): boolean => remaining !== null && remaining <= threshold;

// States where the useful next step is signing in or opening the provider's app.
const SIGN_IN_STATUSES: ReadonlySet<AccountStatus> = new Set([
  'auth_missing',
  'auth_invalid',
  'auth_expired',
  'auth_rejected',
  'keychain_unavailable',
  'app_closed'
]);

// States where the tool itself is not found: signing in cannot start without it, finding it can.
const NOT_FOUND_STATUSES: ReadonlySet<ProviderStatus> = new Set(['binary_missing', 'invalid_binary']);

export const toolNotFound = (state: { status: ProviderStatus }): boolean => NOT_FOUND_STATUSES.has(state.status);

// The tool is there, but the system does not let the app start it (a security policy or an
// antivirus program): a sign-in could not start either; the diagnostics say what to allow.
export const toolBlocked = (state: { status: ProviderStatus }): boolean => state.status === 'process_blocked';

// Either way the next step is the diagnostics, not a sign-in.
export const toolCannotStart = (state: { status: ProviderStatus }): boolean => toolNotFound(state) || toolBlocked(state);

// States that pass by themselves: the next read is already on its way.
const WAITING_STATUSES: ReadonlySet<AccountStatus> = new Set([
  'pending',
  'rate_limited',
  'transport_error',
  'request_timeout',
  'server_closed',
  'rpc_timeout',
  'process_timeout',
  'local_service_unavailable'
]);

// Signing in helps when the source said so (also beside a past reading: it shows, but the
// account is signed out now), or when an account was never read for a reason that does not
// pass by itself.
export const needsSignIn = (account: MeasuredAccount): boolean =>
  !toolCannotStart(account) &&
  !HEALTHY_STATUSES.has(account.status) &&
  (SIGN_IN_STATUSES.has(account.status) || isSignedOut(account) || (!account.windows.length && !WAITING_STATUSES.has(account.status)));

export type KnownWindow = QuotaWindow & { remainingPercent: number };

// Why a compact line shows no number.
export type CompactNote = 'reading' | 'waiting' | 'signIn' | 'openApp' | 'notFound' | 'blocked' | 'noLimits' | 'noData';

export interface CompactLine {
  account: MeasuredAccount;
  // The account's session limit: its shortest window that covers the whole account (a spent
  // per-model or per-API limit leaves the rest working).
  window: KnownWindow | null;
  // The account's other limit with the least left (the weekly one, say), shown beside it.
  other: KnownWindow | null;
  // The other limit, when it has less left than the session one: it runs out first.
  tighter: KnownWindow | null;
  // Every other limit shown (the weekly one, a model's), named beside the one that leads.
  others: KnownWindow[];
  // The number is the last one known, not a fresh reading.
  stale: boolean;
  // At or below the user's low line: the session limit, and the tighter one.
  low: boolean;
  tighterLow: boolean;
  note: CompactNote | null;
}

// `active` is the source's headline choice, not whether the limit binds (see selection.ts).
const isKnown = (window: QuotaWindow): window is KnownWindow =>
  !window.stale && window.section !== 'details' && window.remainingPercent !== null;

// A limit that counts nothing now: Antigravity pauses a model group's 5-hour limit while that
// group's week is spent, and reports it inactive and full until the week resets. (Claude reports
// every limit but the binding one inactive: those still count.)
export function pausedBy(window: QuotaWindow, windows: readonly QuotaWindow[]): QuotaWindow | undefined {
  if (window.active !== false || !window.scope) return undefined;
  return windows.find(other => other !== window && other.scope === window.scope && other.remainingPercent === 0 && Boolean(other.resetsAt));
}

const tightest = (windows: readonly KnownWindow[]): KnownWindow | null =>
  [...windows].sort((p, q) => p.remainingPercent - q.remainingPercent)[0] ?? null;

// Window length in minutes, falling back to semantic period labels for older persisted readings.
export function cadenceMinutes(window: QuotaWindow): number {
  if (typeof window.durationMinutes === 'number' && Number.isFinite(window.durationMinutes) && window.durationMinutes > 0)
    return window.durationMinutes;
  const n = typeof window.labelParams?.n === 'number' ? window.labelParams.n : NaN;
  if (window.labelKey === 'labelNMins' && Number.isFinite(n) && n > 0) return n;
  if (window.labelKey === 'labelNHours' && Number.isFinite(n) && n > 0) return n * MINUTES.HOUR;
  if (window.labelKey === 'labelNDays' && Number.isFinite(n) && n > 0) return n * MINUTES.DAY;
  if (window.labelKey === 'labelWeekly') return MINUTES.WEEK;
  return Number.POSITIVE_INFINITY;
}

function limits(account: MeasuredAccount): Pick<CompactLine, 'window' | 'other' | 'tighter' | 'others'> {
  const known = account.windows.filter(isKnown).filter(w => !pausedBy(w, account.windows));
  const whole = known.filter(w => !w.scope && !w.partial);
  const pool = whole.length ? whole : known;
  const shortest = Math.min(...pool.map(cadenceMinutes));
  const window = tightest(pool.filter(w => cadenceMinutes(w) === shortest));
  // The other limit may be one model's or part of the account's: spent, it stops that work, so
  // it is shown. Only a limit over the same work runs it out first, though: one model's limit
  // (Claude's Fable) never leads the account's own.
  const other = window ? tightest(known.filter(w => w !== window)) : null;
  const rival = window ? tightest(pool.filter(w => w !== window && !w.partial && w.scope === window.scope)) : null;
  const tighter = window && rival && rival.remainingPercent < window.remainingPercent ? rival : null;
  const lead = tighter ?? window;
  return { window, other, tighter, others: orderWindowsByCadence(known.filter(w => w !== lead)) };
}

function noteFor(account: MeasuredAccount): CompactNote {
  if (account.status === 'pending') return 'reading';
  if (account.status === 'app_closed') return 'openApp';
  if (toolNotFound(account)) return 'notFound';
  if (toolBlocked(account)) return 'blocked';
  if (account.status === 'no_limits_reported') return 'noLimits';
  if (WAITING_STATUSES.has(account.status)) return 'waiting';
  if (isSignedOut(account)) return 'signIn';
  return needsSignIn(account) ? 'signIn' : 'noData';
}

// Shorter cadences (e.g. 5 hours) come before longer ones (e.g. Weekly); ties keep source order.
export function orderWindowsByCadence<T extends QuotaWindow>(windows: readonly T[]): T[] {
  return [...windows].sort((a, b) => cadenceMinutes(a) - cadenceMinutes(b));
}

// Excludes Antigravity model groups the user explicitly hid in Settings.
// A tool's model group the user hid in Settings, as `hiddenLimitGroups` names it.
export const limitGroupKey = (providerId: ProviderId, group: string): string => `${providerId}:${group.trim().toLowerCase()}`;

// The account's windows without the model groups (Claude's Fable, an Antigravity group) the user
// hid in Settings: `hiddenLimitGroups` holds `<tool>:<group>`.
export function visibleAccountWindows(account: MeasuredAccount, hiddenLimitGroups: readonly string[] = []): QuotaWindow[] {
  if (!hiddenLimitGroups.length) return account.windows;
  const hidden = new Set(hiddenLimitGroups.map(entry => entry.trim().toLowerCase()));
  return account.windows.filter(w => !w.scope || !hidden.has(limitGroupKey(account.providerId, w.scope)));
}

// One line per account of the tool, its main account first.
export function compactLines(
  state: ProviderState,
  lowQuotaPercent: number,
  now = Date.now(),
  hiddenLimitGroups: readonly string[] = []
): CompactLine[] {
  return [...state.accounts]
    .sort((a, b) => Number(b.primary) - Number(a.primary))
    .map(raw => {
      const account = { ...raw, windows: visibleAccountWindows(raw, hiddenLimitGroups) };
      const expired = account.windows.some(w => w.resetsAt && Date.parse(w.resetsAt) <= now && w.section !== 'details');
      const measured = account.status === 'ok' || (account.status === 'stale' && Boolean(account.fetchedAt) && !expired);
      const { window, other, tighter, others } = measured ? limits(account) : { window: null, other: null, tighter: null, others: [] };
      const isLow = (limit: KnownWindow | null): boolean => isLowQuota(limit?.remainingPercent ?? null, lowQuotaPercent);
      return {
        account,
        window,
        other,
        tighter,
        others,
        stale: account.status === 'stale',
        low: isLow(window),
        tighterLow: isLow(tighter),
        // Decide the note from the unfiltered account so hiding a model group on a stale account
        // reports "No data" rather than asking the user to sign in again.
        note: window ? null : noteFor(raw)
      };
    });
}
