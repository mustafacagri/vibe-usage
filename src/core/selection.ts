// Which account or provider can take new work. One rule for every provider: a fresh,
// successful measurement whose relevant windows are all known and above the floor. Unknown
// quota is never treated as available.
import { cadenceMinutes, primaryFirst, visibleAccountWindows } from '../shared/account-state.ts';
import { DURATION_MS, MINUTES, normalizeProviderOrder, type ProviderId } from '../shared/catalog.ts';
import type { MessageKey } from '../shared/i18n/index.ts';
import type { Account, AutoContinue, MeasuredAccount, PassedOver, PassOverReason, QuotaWindow, Snapshot } from '../shared/types.ts';
import { AppError } from './errors.ts';
import { isObject } from './files.ts';
import { nameMatchesFamily, quotaScopeFamily } from './model-families.ts';
import { isSpent, READ_SPREAD, resetSince } from './read-schedule.ts';

export const QUOTA_FLOOR_PERCENT = 5;
// How old a reading may be to count as the quota now (eligibility, moves). Kept readings are a
// separate matter (measurements.ts).
const FRESH_READING_MAX_AGE_MS = 5 * DURATION_MS.MINUTE;

// The parts of a snapshot selection reads.
export type QuotaState = Pick<Snapshot, 'providers'> & {
  settings: Pick<Snapshot['settings'], 'accounts' | 'providerOrder'> &
    Partial<Pick<Snapshot['settings'], 'hiddenLimitGroups' | 'accountStrategy'>>;
};

interface Options {
  model?: string | undefined;
  now?: number;
}

// A partial limit that does not cover the model (Cursor's API pool for Auto).
const exempts = (window: QuotaWindow, model: string | undefined): boolean =>
  Boolean(window.partial && model && window.except?.includes(model.toLowerCase()));

// The limits that decide whether the account can take work with `model`. Secondary windows
// (spend, combined totals) never do; a partial limit does unless it does not cover the model,
// so without a known model it counts.
function relevantWindows(account: MeasuredAccount | null, model: string | undefined) {
  const windows = (account?.windows ?? []).filter(w => w.section !== 'details' && !exempts(w, model));
  const family = quotaScopeFamily(model);
  const covers = (scope: string): boolean => !family || nameMatchesFamily(scope, family.name);
  return {
    family,
    // Without a model every model scope counts: the work may be for any of them.
    windows: [...windows.filter(w => !w.scope), ...windows.filter(w => w.scope && covers(w.scope))],
    scoped: family !== undefined && windows.some(w => w.scope && covers(w.scope))
  };
}

// A reading counts as the quota now for a few minutes, and, once its limits are spent, until
// their reset: a spent limit does not come back before then, while room left may be used up
// elsewhere in the meantime. A reset that came since ends it.
export function isMeasurementFresh(account: MeasuredAccount | null, now: number): account is MeasuredAccount {
  const fetchedAt = Date.parse(account?.fetchedAt ?? '');
  const age = now - fetchedAt;
  if (account?.status !== 'ok' || !Number.isFinite(fetchedAt) || age < 0) return false;
  return !resetSince(account, fetchedAt, now) && (age <= FRESH_READING_MAX_AGE_MS || isSpent(account, now));
}

// Whether the reading is the latest word on the account: fresh, or within the wait the user chose
// for it (read-schedule.ts), which varies by up to READ_SPREAD. Such a reading answers whether the
// account can take work; only a fresh one says it can.
export function isReadingCurrent(account: MeasuredAccount, now: number): boolean {
  const { status, readEveryMinutes } = account;
  const fetchedAt = Date.parse(account.fetchedAt ?? '');
  const age = now - fetchedAt;
  if (isMeasurementFresh(account, now)) return true;
  return (
    status === 'ok' &&
    age >= 0 &&
    !resetSince(account, fetchedAt, now) &&
    age <= (readEveryMinutes ?? 0) * DURATION_MS.MINUTE * (1 + READ_SPREAD)
  );
}

export type KnownWindow = QuotaWindow & { remainingPercent: number };

// A window's `active` is the source's choice of headline row, not whether the limit applies:
// Claude's weekly rows are reported inactive while they still bind. It says nothing here.
const isWindowKnown = (window: QuotaWindow): window is KnownWindow => !window.stale && window.remainingPercent !== null;

export function isAccountEligible(account: MeasuredAccount | null, { model, now = Date.now() }: Options = {}): boolean {
  if (!isMeasurementFresh(account, now)) return false;
  const { family, windows, scoped } = relevantWindows(account, model);
  if (family?.scopeRequired && !scoped) return false;
  return windows.length > 0 && windows.every(w => isWindowKnown(w) && w.remainingPercent > QUOTA_FLOOR_PERCENT);
}

// The relevant window with the least left, i.e. the limit that decides what the user can spend.
export function tightestWindow(account: MeasuredAccount | null, model?: string): KnownWindow | null {
  return relevantWindows(account, model)
    .windows.filter(isWindowKnown)
    .reduce<KnownWindow | null>((tightest, w) => (tightest && tightest.remainingPercent <= w.remainingPercent ? tightest : w), null);
}

export const headroomPercent = (account: MeasuredAccount | null, model?: string): number | null =>
  tightestWindow(account, model)?.remainingPercent ?? null;

// The model the account can take the work with: the one planned when it has quota for it, else
// one its spent partial limits do not cover (Cursor's Auto once the API pool is spent); null
// when none. `{ model: undefined }` is the account's own default.
export function usableModel(
  account: MeasuredAccount | null,
  model: string | undefined,
  now = Date.now()
): { model: string | undefined } | null {
  if (isAccountEligible(account, { model, now })) return { model };
  const alternatives = new Set((account?.windows ?? []).filter(w => w.partial).flatMap(w => w.except ?? []));
  for (const alternative of alternatives)
    if (alternative !== model?.toLowerCase() && isAccountEligible(account, { model: alternative, now })) return { model: alternative };
  return null;
}

function configuredAccounts(state: QuotaState, providerId: ProviderId): Account[] {
  return state.settings.accounts.filter(a => a.providerId === providerId && a.enabled);
}

// A project's preferred tool and account. The account narrows its tool's candidates to itself
// while it is still configured; a removed one no longer counts.
export interface Preference {
  tool?: ProviderId | undefined;
  accountId?: string | undefined;
}

function candidates(state: QuotaState, providerId: ProviderId, prefer: Preference = {}): Account[] {
  const accounts = configuredAccounts(state, providerId);
  const preferred = accounts.filter(a => a.id === prefer.accountId);
  return preferred.length ? preferred : accounts;
}

function measuredAccount(state: QuotaState, account: Account): MeasuredAccount | null {
  const measured = state.providers.find(p => p.id === account.providerId)?.accounts.find(a => a.id === account.id) ?? null;
  const hidden = state.settings.hiddenLimitGroups;
  return measured && hidden?.length ? { ...measured, windows: visibleAccountWindows(measured, hidden) } : measured;
}

// Estimated cost of one full Codex five-hour allowance in weekly percentage points.
// Only convert when both periods are present. Never compare spare weeks as a tie-break.
const CODEX_WEEKLY_COST = 17;

function smartCapacity(account: MeasuredAccount | null, windows: QuotaWindow[]): number {
  const convert = account?.providerId === 'codex' && windows.some(w => cadenceMinutes(w) === MINUTES.FIVE_HOURS);
  let short = 100;
  let weeklyFactor = 1;
  let other = 100;
  for (const window of windows) {
    const left = window.remainingPercent ?? 0;
    const minutes = cadenceMinutes(window);
    if (convert && minutes === MINUTES.WEEK) weeklyFactor = Math.min(weeklyFactor, left / CODEX_WEEKLY_COST);
    else if (convert && minutes === MINUTES.FIVE_HOURS) short = Math.min(short, left);
    else other = Math.min(other, left);
  }
  return Math.min(other, short * weeklyFactor);
}

export function continuationCapacity(state: QuotaState, account: MeasuredAccount | null, model?: string): number {
  if (account && state.settings.accountStrategy?.[account.providerId] === 'smart')
    return smartCapacity(account, relevantWindows(account, model).windows);
  return headroomPercent(account, model) ?? 0;
}

// A plan's quota as a multiple of the tool's basic paid plan (Plus, Pro), for plans whose account
// does not report its own. Estimates, used only to order accounts: OpenAI publishes no multiple,
// and Google's Ultra is 5x or 20x without saying which. A plan not listed counts as 1.
const PLAN_SIZES: Partial<Record<ProviderId, Readonly<Record<string, number>>>> = {
  codex: { go: 0.5, prolite: 5, self_serve_business_prolite: 5, edu_pro: 5, pro: 20, promax: 50 },
  claude: { max: 5 },
  antigravity: { ultra: 5 }
};
const planName = (account: MeasuredAccount | null): string => account?.plan?.toLowerCase() ?? '';
const isFreePlan = (account: MeasuredAccount | null): boolean => planName(account) === 'free';
const planSize = (account: MeasuredAccount | null): number =>
  account?.planSize ?? (account && PLAN_SIZES[account.providerId]?.[planName(account)]) ?? 1;

// Bound the time bonus so a nearly empty account cannot win just because it resets soon.
function smartScore(account: MeasuredAccount | null, windows: QuotaWindow[], now: number): number {
  const left = smartCapacity(account, windows);
  const shortest = Math.min(...windows.map(cadenceMinutes));
  if (!Number.isFinite(shortest) || shortest >= MINUTES.WEEK) return left;
  // With several equally short applicable windows use the most conservative clock.
  const elapsed = Math.min(
    ...windows
      .filter(w => cadenceMinutes(w) === shortest)
      .map(w => {
        const remaining = Date.parse(w.resetsAt ?? '') - now;
        return !w.startsOnUse && remaining > 0 ? Math.max(0, 1 - remaining / (shortest * DURATION_MS.MINUTE)) : 0;
      })
  );
  return left * (1 + 0.5 * elapsed);
}

// Display low and blocked accounts separately even though neither can be auto-selected.
// Two exhausted windows must BOTH reset before an account is worth trying again.
const rankTier = { unknown: 0, spent: 1, low: 2, eligible: 3 } as const;
function smartRank(account: MeasuredAccount | null, model: string | undefined, now: number) {
  const unknown = { tier: rankTier.unknown, score: 0 };
  if (!isMeasurementFresh(account, now)) return unknown;
  const usable = usableModel(account, model, now);
  const { windows, family, scoped } = relevantWindows(account, usable?.model ?? model);
  if (!windows.length || (family?.scopeRequired && !scoped) || !windows.every(isWindowKnown)) return unknown;
  const exhausted = windows.filter(w => w.remainingPercent === 0);
  if (exhausted.length) {
    const availableAt = Math.max(
      ...exhausted.map(w => {
        const reset = Date.parse(w.resetsAt ?? '');
        return reset > now ? reset : Number.MAX_SAFE_INTEGER;
      })
    );
    return { tier: rankTier.spent, score: -availableAt };
  }
  return { tier: usable ? rankTier.eligible : rankTier.low, score: planSize(account) * smartScore(account, windows, now) };
}

// Smart order puts Free plans after every paid one, whatever either has left; a launch still falls
// back to them when no paid account can take the work. Manual order breaks score ties. The
// current default login never changes the order.
function rankedAccounts(state: QuotaState, providerId: ProviderId, accounts: Account[], model: string | undefined, now: number): Account[] {
  const smart = state.settings.accountStrategy?.[providerId] === 'smart';
  return accounts
    .map(account => {
      if (!smart) return { account, free: false, tier: rankTier.eligible, score: 0 };
      const measured = measuredAccount(state, account);
      return { account, free: isFreePlan(measured), ...smartRank(measured, model, now) };
    })
    .sort((a, b) => Number(a.free) - Number(b.free) || b.tier - a.tier || b.score - a.score || primaryFirst(a.account, b.account))
    .map(entry => entry.account);
}

// Keep the displayed order independent of one-off launch preferences.
export function withSmartOrder(snapshot: Snapshot, now = Date.now()): Snapshot {
  return {
    ...snapshot,
    providers: snapshot.providers.map(provider => {
      const id = provider.id;
      if (snapshot.settings.accountStrategy[id] !== 'smart') return provider;
      const order = rankedAccounts(snapshot, id, configuredAccounts(snapshot, id), snapshot.settings.preferredModels[id], now);
      return { ...provider, smartOrder: order.map(a => a.id) };
    })
  };
}

// Explicit choice wins; otherwise the first eligible account, or null.
export function selectAccount(
  state: QuotaState,
  providerId: ProviderId,
  { accountId, model, now = Date.now() }: Options & { accountId?: string | undefined } = {}
): Account | null {
  const accounts = configuredAccounts(state, providerId);
  if (accountId) {
    const chosen = accounts.find(a => a.id === accountId);
    if (!chosen) throw new AppError('account_not_found');
    return chosen;
  }
  return (
    rankedAccounts(state, providerId, accounts, model, now).find(a => isAccountEligible(measuredAccount(state, a), { model, now })) ?? null
  );
}

// The account a tool uses when nothing is verified: the user's primary, else the first.
export function primaryAccount(state: QuotaState, providerId: ProviderId): Account | null {
  return configuredAccounts(state, providerId).sort(primaryFirst)[0] ?? null;
}

// Why the tool's account, its primary first, cannot take the work with `model`.
function passOverReason(state: QuotaState, account: Account | undefined, model: string | undefined, now: number): PassOverReason {
  if (!account) return { kind: 'no_account' };
  const measured = measuredAccount(state, account);
  if (measured?.messageCode) return { kind: 'status', code: measured.messageCode };
  const tightest = isMeasurementFresh(measured, now) ? tightestWindow(measured, model) : null;
  return tightest && tightest.remainingPercent <= QUOTA_FLOOR_PERCENT
    ? { kind: 'low', percent: tightest.remainingPercent }
    : { kind: 'unverified' };
}

export interface ProviderChoice {
  providerId: ProviderId;
  account: Account | null;
  // The model to launch it with, when one was planned or had to change for the quota.
  model?: string | undefined;
  verified: boolean;
  isFallback: boolean;
  headroomPercent: number | null;
  // The tools ahead of it in the order, and why each did not take the work; every tool when none could.
  passedOver: PassedOver[];
}

// First provider in the user's order with an eligible account. When none qualifies, the
// first provider is returned unverified so the caller can say so instead of guessing. A
// preferred tool is the only candidate.
export function selectProvider(
  state: QuotaState,
  {
    exclude,
    now = Date.now(),
    models = {},
    prefer = {}
  }: { exclude?: ProviderId | null; now?: number; models?: Partial<Record<ProviderId, string>>; prefer?: Preference } = {}
): ProviderChoice {
  const order = normalizeProviderOrder(state.settings.providerOrder).filter(
    id => id !== exclude && (!prefer.tool || id === prefer.tool || prefer.tool === exclude)
  );
  const passedOver: PassedOver[] = [];
  for (const [index, providerId] of order.entries()) {
    const accounts = rankedAccounts(state, providerId, candidates(state, providerId, prefer), models[providerId], now);
    for (const account of accounts) {
      const usable = usableModel(measuredAccount(state, account), models[providerId], now);
      if (usable)
        return {
          providerId,
          account,
          ...(usable.model ? { model: usable.model } : {}),
          verified: true,
          isFallback: index > 0,
          headroomPercent: headroomPercent(measuredAccount(state, account), usable.model),
          passedOver
        };
    }
    passedOver.push({ providerId, reason: passOverReason(state, accounts[0], models[providerId], now) });
  }
  // `exclude` removes at most one provider, so the order is never empty.
  const [first] = order;
  if (!first) throw new Error('provider order is empty');
  return {
    providerId: first,
    account: primaryAccount(state, first),
    verified: false,
    isFallback: false,
    headroomPercent: null,
    passedOver
  };
}

// How far work may move when an account runs out: to the tool's other accounts only, or on to
// the other tools in the fallback order once none of them has quota.
export type ContinueScope = Exclude<AutoContinue, 'off'>;
// The scope for a setting: with auto-continue off, work is offered rather than moved, and the
// offer looks within every tool.
export const continueScope = (setting: AutoContinue): ContinueScope => (setting === 'off' ? 'tools' : setting);

export interface Successor {
  providerId: ProviderId;
  account: Account | null;
  model?: string | null;
}

// Work only moves to an account with real room left: one just above the floor would run out
// again within minutes and bounce the work on.
export const SUCCESSOR_MIN_HEADROOM_PERCENT = 20;

// The saved order can break the search early, but never relaxes quota checks.
function successorForTool(
  state: QuotaState,
  providerId: ProviderId,
  accounts: Account[],
  minHeadroom: number,
  now: number,
  model?: string
): Successor | null {
  const ordered = state.settings.accountStrategy?.[providerId];
  if (ordered) accounts = rankedAccounts(state, providerId, accounts, model, now);
  let best: Successor | null = null;
  let most = -1;
  for (const account of accounts) {
    const measured = measuredAccount(state, account);
    const usable = usableModel(measured, model, now);
    if (!usable) continue;
    const left = continuationCapacity(state, measured, usable.model);
    if (left < minHeadroom || left <= most) continue;
    best = { providerId, account, ...(usable.model ? { model: usable.model } : {}) };
    if (ordered) break;
    most = left;
  }
  return best;
}

// Try the same tool first, then other tools in fallback order if allowed.
export function chooseSuccessor(
  state: QuotaState,
  from: Account,
  scope: ContinueScope,
  {
    now = Date.now(),
    minHeadroom = SUCCESSOR_MIN_HEADROOM_PERCENT,
    models = {},
    prefer = {}
  }: { now?: number; minHeadroom?: number; models?: Partial<Record<ProviderId, string>>; prefer?: Preference } = {}
): Successor | null {
  // The preferred account running out leaves its tool's other accounts to take over.
  const narrowed = prefer.accountId === from.id ? { tool: prefer.tool } : prefer;
  // Two Codex profiles can share a quota. A different folder cannot take over a spent limit.
  const sharedKey = from.providerId === 'codex' ? measuredAccount(state, from)?.accountKey : undefined;
  const find = (providerId: ProviderId) => {
    const others = candidates(state, providerId, narrowed).filter(
      a => a.id !== from.id && (!sharedKey || providerId !== 'codex' || measuredAccount(state, a)?.accountKey !== sharedKey)
    );
    return successorForTool(state, providerId, others, minHeadroom, now, models[providerId]);
  };
  const sibling = find(from.providerId);
  if (sibling || scope === 'accounts') return sibling;
  const order = normalizeProviderOrder(state.settings.providerOrder).filter(id => id !== from.providerId);
  const preferred = order.filter(id => id === prefer.tool);
  for (const providerId of [...preferred, ...order.filter(id => id !== prefer.tool)]) {
    const found = find(providerId);
    if (found) return found;
  }
  return null;
}

const CREDENTIAL_ENV_PREFIXES = ['ANTHROPIC_', 'CLAUDE_', 'AWS_'];

export interface LaunchWarning {
  key: MessageKey;
  params: Readonly<Record<string, string>>;
}

// Risks of starting Claude Code with a chosen profile. `settingsFiles` maps a display name
// to a parsed Claude settings.json (or null).
export function claudeLaunchWarnings(
  state: QuotaState,
  account: Account,
  { model, settingsFiles = {}, now = Date.now() }: Options & { settingsFiles?: Readonly<Record<string, unknown>> } = {}
): LaunchWarning[] {
  const warnings: LaunchWarning[] = [];
  for (const [file, settings] of Object.entries(settingsFiles)) {
    if (!isObject(settings)) continue;
    const overrides = isObject(settings.env) ? Object.keys(settings.env) : [];
    if (overrides.some(name => CREDENTIAL_ENV_PREFIXES.some(prefix => name.toUpperCase().startsWith(prefix))))
      warnings.push({ key: 'warnSettingsEnvOverride', params: { file } });
    if (settings.apiKeyHelper) warnings.push({ key: 'warnApiKeyHelper', params: { file } });
  }
  const measured = measuredAccount(state, account);
  if (!isAccountEligible(measured, { model, now })) warnings.push({ key: 'warnQuotaUnverified', params: {} });
  if (relevantWindows(measured, model).windows.some(w => w.remainingPercent === 0))
    warnings.push({ key: 'warnQuotaExhausted', params: {} });
  return warnings;
}
