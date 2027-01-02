// The quota service: owns the settings, discovers accounts, reads quotas and hands out
// snapshots. Settings writes are serialized; reads run per provider, deduplicated.
import os from 'node:os';
import { antigravityProfileFolders, createAntigravityProvider } from '../providers/antigravity.ts';
import { createCopilotProvider } from '../providers/copilot.ts';
import { createClaudeProvider } from '../providers/claude.ts';
import { createCodexProvider } from '../providers/codex.ts';
import type { Clock } from '../providers/common.ts';
import { createCursorProvider } from '../providers/cursor.ts';
import {
  providerReading,
  type DiscoveredAccount,
  type FetchResult,
  type ProviderAdapter,
  type ProviderReading,
  type RefreshContext
} from '../providers/types.ts';
import { aggregateProviderStatus, HEALTHY_STATUSES, isCodexHome, visibleAccountWindows } from '../shared/account-state.ts';
import {
  ACCOUNT_ID_PATTERN,
  canAddAccount,
  DURATION_MS,
  MAX_DISMISSED_ACCOUNTS,
  PROFILE_PROVIDER_IDS,
  PROVIDER_IDS,
  type AddableProviderId,
  type ProviderId
} from '../shared/catalog.ts';
import { profileFolders } from '../providers/profiles.ts';
import type { Account, MeasuredAccount, ProviderState, QuotaWindow, Settings, SettingsNotice, Snapshot } from '../shared/types.ts';
import { AppError, ProviderError, providerErrorCode } from './errors.ts';
import type { SettingsPatch } from '../shared/ipc.ts';
import { isObject, pathKey, type JsonObject } from './files.ts';
import { loadMeasurements, measurementOf, saveMeasurements, type SavedMeasurement } from './measurements.ts';
import { isUnstarted, normalizeEmail, normalizeWindow } from './model.ts';
import { defaultSettings, loadSettingsWithRecovery, transactSettings, validateSettings, type SettingsTransaction } from './settings.ts';
import { accountSourceKey, sameAccountSource } from './account-source.ts';
import { withSmartOrder } from './selection.ts';
import type { ResetTracking } from './reset-tracking.ts';
import type { ResetHistory, ResetRead, ResetSignal } from './reset-history.ts';
import { isDue, nextRoutineRead, readEveryMs } from './read-schedule.ts';

const ADAPTER_FACTORIES: Readonly<Record<ProviderId, () => ProviderAdapter>> = {
  claude: () => createClaudeProvider(),
  codex: () => createCodexProvider(),
  cursor: () => createCursorProvider(),
  antigravity: () => createAntigravityProvider(),
  copilot: () => createCopilotProvider()
};

const FETCH_TIMEOUT_MS = 12000;
// Cancellation stops transports immediately; allow an owned child to report close before
// another refresh starts. A broken adapter must still not keep the service waiting forever.
const READ_CLEANUP_MS = 2000;
const DISCOVERY_INTERVAL_MS = DURATION_MS.MINUTE;
// A discovered account disappears only after this many clean discovery passes without it,
// so a transient read failure never deletes it.
const MISSES_BEFORE_REMOVAL = 3;
const DEFAULT_RATE_LIMIT_COOLDOWN_SECONDS = 120;
// An expired sign-in that could not be renewed is tried again after this.
const RENEW_INTERVAL_MS = 30 * DURATION_MS.MINUTE;
// Accounts that mirror running processes rather than files on disk; their absence means
// "app closed", not "account removed".
const PROCESS_BOUND_PROVIDERS: ReadonlySet<ProviderId> = new Set(['antigravity']);
// A sign-in finishes in the browser at the user's pace; a pending account waits this long for it.
export const SIGN_IN_WINDOW_MS = 10 * DURATION_MS.MINUTE;

// Whether the app may move work to an account by itself: continuing work that ran out, taking it
// back to the main account, or opening it again after a restart. Such an account is read first.
const movesWorkOnItsOwn = (settings: Settings): boolean =>
  settings.autoContinue !== 'off' || settings.returnToPrimary === 'auto' || settings.reopenAfterRestart === 'auto';

// Any user edit (name, primary, enabled, position) makes an account user-managed, except a
// pending one: it waits for its sign-in whatever the user changed, and discovery makes it the
// user's. Origin, configDirExplicit and a pending sign-in's time are never taken from the
// client. A pending account missing from the edit was added after the client's view of the
// list was taken (accounts are removed by dismissal, not by an edit): it is kept.
function mergeAccountEdits(current: readonly Account[], edited: readonly Account[]): Account[] {
  const editedIds = new Set(edited.map(a => a.id));
  const currentIds = new Set(current.map(a => a.id));
  // Relative order of the accounts present in both, so a removal is not seen as a move.
  const before = current.map(a => a.id).filter(id => editedIds.has(id));
  const after = edited.map(a => a.id).filter(id => currentIds.has(id));
  const addedSince = current.filter(a => a.origin === 'pending' && !editedIds.has(a.id));
  const merged = edited.map((account): Account => {
    const existing = current.find(a => a.id === account.id);
    const { origin: _origin, configDirExplicit: _explicit, signInUntil: _signInUntil, ...fields } = account;
    const configDirExplicit = existing ? existing.configDirExplicit : account.configDirExplicit;
    const userEdited =
      existing !== undefined &&
      (account.label !== existing.label ||
        account.labelKey !== existing.labelKey ||
        account.primary !== existing.primary ||
        account.enabled !== existing.enabled ||
        before.indexOf(account.id) !== after.indexOf(account.id));
    const origin = existing?.origin === 'pending' ? 'pending' : userEdited ? 'user' : (existing?.origin ?? 'user');
    return {
      ...fields,
      ...(configDirExplicit === undefined ? {} : { configDirExplicit }),
      origin,
      ...(origin === 'pending' && existing?.signInUntil !== undefined ? { signInUntil: existing.signInUntil } : {})
    };
  });
  return [...merged, ...addedSince];
}

// An account list is a patch relative to the caller's view. Keep unrelated changes made by
// another process while the edit waited for the lock, including additions and removals.
function rebaseAccountEdits(base: readonly Account[], current: readonly Account[], edited: readonly Account[]): Account[] {
  const result: Account[] = [];
  for (const account of edited) {
    const before = base.find(a => a.id === account.id);
    const latest = current.find(a => a.id === account.id);
    if (before && !latest) continue;
    if (!before || !latest) {
      result.push(account);
      continue;
    }
    const beforeFields: JsonObject = { ...before };
    const editedFields: JsonObject = { ...account };
    const changes = Object.fromEntries(
      Object.keys({ ...before, ...account })
        .filter(key => JSON.stringify(beforeFields[key]) !== JSON.stringify(editedFields[key]))
        .map(key => [key, editedFields[key]])
    );
    result.push({ ...latest, ...changes });
  }
  result.push(...current.filter(a => !base.some(b => b.id === a.id) && !result.some(b => b.id === a.id)));
  return result;
}

export interface ServiceOptions {
  settingsPath: string;
  // Where each account's last good reading is kept across restarts; none without it.
  measurementsPath?: string;
  resetHistory?: ResetHistory;
  resetTracking?: ResetTracking;
  onResetError?: (reason: 'history' | 'tracking') => void;
  // For each tool that can, gets a fresh sign-in from the tool itself for an account whose saved
  // one expired; true when it did. A tool without one keeps an expired sign-in until it runs there.
  renewSignIn?: Partial<Record<ProviderId, (account: Account) => Promise<boolean>>>;
  // Starts an idle account's 5-hour window, for a tool whose adapter does not (Claude: its runner
  // lives with the sign-in renewal, which sends the same request).
  startWindow?: Partial<Record<ProviderId, (account: Account) => Promise<void>>>;
  // Called when the state changed outside a refresh (an account read again after its renewal), or
  // within one before it ends (which account the tool's app runs with, known early).
  onChange?: () => void;
  providers?: ProviderAdapter[];
  clock?: Clock;
  // The home folder the tools keep their profile folders in.
  home?: string;
}

export interface RefreshOptions {
  fresh?: boolean;
  // A refresh of every tool leaves out the ones the user hid.
  skipHidden?: boolean;
  // The background refresh: only accounts whose reading no longer holds are read (read-schedule.ts).
  due?: boolean;
}

export interface Service {
  snapshot(): Snapshot;
  // Re-read settings written by another process before making settings-driven decisions.
  syncSettings(): Promise<Snapshot>;
  // Cancels quota transports during application shutdown.
  dispose(): void;
  // The desktop resets its regular interval at startup, on resume and on interval changes.
  pollStarted(): Promise<void>;
  // A read already under way is joined; with `fresh`, one begun after the call is waited for
  // (a sign-in just written must not be answered by a read that started before it).
  refresh(providerId?: ProviderId, options?: RefreshOptions): Promise<Snapshot>;
  // Check active sign-ins and refresh changed Codex identities, including spent profiles.
  checkActiveSignIns(): Promise<boolean>;
  // `patch` is validated together with the current settings.
  updateSettings(patch: SettingsPatch): Promise<Snapshot>;
  // The same for a change from outside the process (the window), whose shape is unknown.
  updateSettingsFrom(input: unknown): Promise<Snapshot>;
  dismissAccount(accountId: unknown): Promise<Snapshot>;
  // Adds a `pending` account, the provider's primary when it has none, with its sign-in open.
  addPendingAccount(account: Omit<DiscoveredAccount, 'primary'>): Promise<Snapshot>;
  // A sign-in opened for the account: a pending one waits another SIGN_IN_WINDOW_MS for it.
  signInOpened(accountId: string): Promise<Snapshot>;
  // The tool's app was just switched to this account: it is marked so until the app is asked again.
  markSwitched(accountId: string): Snapshot;
  // Removes a pending account at once, as when its sign-in could not be opened at all.
  withdrawPendingAccount(accountId: string): Promise<Snapshot>;
  // Replaces the settings with the defaults, also when the saved file is unreadable (it is
  // kept aside); never over a newer version's file.
  resetSettings(): Promise<Snapshot>;
  // Replaces the settings with a complete exported document; the window keeps its place.
  importSettings(document: unknown): Promise<Snapshot>;
  // The settings as a document to keep or move; the window's place belongs to this screen.
  exportSettings(): Omit<Settings, 'window'>;
  dismissSettingsNotice(): Snapshot;
  restoreDismissedAccounts(): Promise<Snapshot>;
  reconcileDiscovery(): Promise<void>;
}

type DiscoveryResult = { adapter: ProviderAdapter; found: DiscoveredAccount[]; complete: boolean } | null;

export async function createService({
  settingsPath,
  measurementsPath,
  resetHistory,
  resetTracking,
  onResetError,
  renewSignIn,
  startWindow: startWindowFor,
  onChange,
  providers: injected,
  clock = Date.now,
  home = os.homedir()
}: ServiceOptions): Promise<Service> {
  const adapters = injected ?? PROVIDER_IDS.map(id => ADAPTER_FACTORIES[id]());
  const loaded = await loadSettingsWithRecovery(settingsPath);
  let settings = loaded.settings;
  let notice: SettingsNotice | undefined = loaded.notice;
  let revision = loaded.revision;
  let transaction: SettingsTransaction | undefined;
  // Unreadable or newer settings are not overwritten by ordinary changes: the app runs on
  // defaults in memory until the user resets or imports.
  const locked = (): boolean => notice === 'unrecoverable' || notice === 'future';

  const providers: ProviderState[] = adapters.map(adapter => ({ id: adapter.id, status: 'pending', accounts: [] }));
  const saved = measurementsPath ? await loadMeasurements(measurementsPath, clock()) : new Map<string, SavedMeasurement>();
  let savingMeasurements: Promise<unknown> = Promise.resolve();
  const lastRenewal = new Map<string, number>();
  const renewing = new Set<string>();
  let pendingSave: Promise<unknown> = Promise.resolve();
  const cooldownUntil = new Map<string, number>();
  // When the app last started an idle account's window (startIdleWindows), by account and group.
  const windowStartedAt = new Map<string, number>();
  const startKey = (accountId: string, scope: string | undefined): string => `${accountId}\n${scope ?? ''}`;
  // Providers whose running refresh is a background one, which reads only the accounts due.
  const dueOnly = new Set<ProviderId>();
  const inFlight = new Map<ProviderId, Promise<void>>();
  const consecutiveMisses = new Map<string, number>();
  const providerGenerations = new Map<ProviderId, number>();
  const accountGenerations = new Map<string, number>();
  const activeReads = new Map<AbortController, readonly Account[]>();
  let disposed = false;
  let lastDiscovery = clock();
  let discoveryRunning: Promise<void> | null = null;
  const stamp = (): string => new Date(clock()).toISOString();

  // Settings writes run one at a time, each on the result of the previous one; a failed write
  // does not block the next.
  function serialized<T>(task: () => Promise<T>): Promise<T> {
    const run = pendingSave
      .catch(() => undefined)
      .then(() =>
        transactSettings(settingsPath, async current => {
          if (current.revision !== revision) {
            settings = current.settings;
            notice = current.notice;
            revision = current.revision;
            await rebuild();
            keepMeasurements();
            onChange?.();
          }
          transaction = current;
          try {
            return await task();
          } finally {
            transaction = undefined;
          }
        })
      );
    pendingSave = run;
    return run;
  }

  let pollOrigin = clock();
  let pollSeconds = settings.intervalSeconds;
  function routine(platform: AddableProviderId, at: number) {
    if (disposed || settings.hiddenProviders.includes(platform)) return null;
    const accounts = providers.find(p => p.id === platform)?.accounts;
    if (!accounts?.length) return null;
    return nextRoutineRead(accounts, pollSeconds, settings.hiddenLimitGroups, cooldownUntil, pollOrigin, at);
  }

  async function pollStarted() {
    if (!resetTracking || !resetHistory || disposed) return;
    pollOrigin = clock();
    pollSeconds = settings.intervalSeconds;
    await resetTracking.reschedule(routine).catch(() => onResetError?.('tracking'));
  }

  async function rebuild(): Promise<void> {
    for (const [controller, targets] of activeReads) {
      if (
        targets.some(
          target => !settings.accounts.some(a => a.id === target.id && (a.enabled || a.monitorOnly) && sameAccountSource(a, target))
        )
      )
        controller.abort();
    }
    const previousAccounts = providers.flatMap(provider => provider.accounts);
    for (const account of settings.accounts) {
      const previous = previousAccounts.find(a => a.id === account.id);
      if (previous && !sameAccountSource(previous, account)) {
        accountGenerations.delete(account.id);
        cooldownUntil.delete(account.id);
        lastRenewal.delete(account.id);
      }
    }
    for (const [id, reading] of saved) {
      const account = settings.accounts.find(a => a.id === id);
      if (!account || reading.sourceKey !== accountSourceKey(account)) saved.delete(id);
    }
    for (const provider of providers) {
      const previous = provider.accounts;
      provider.accounts = settings.accounts
        .filter(a => a.providerId === provider.id && (a.enabled || a.monitorOnly))
        .map((account): MeasuredAccount => {
          const measured = previous.find(b => b.id === account.id);
          // The settings' own fields come only from the settings: one cleared there (a read
          // interval set back to automatic) is cleared here too, not kept from before.
          if (measured && sameAccountSource(measured, account)) return { ...readingOf(measured), ...account };
          // Not read yet in this run: the last good reading, as stale. It shows the quota last
          // known; nothing acts on it, as only a fresh, ok reading counts as quota.
          const last = saved.get(account.id);
          return account.providerId !== 'codex' && last?.sourceKey === accountSourceKey(account)
            ? {
                ...account,
                status: 'stale',
                awaitingRead: true,
                windows: structuredClone(last.windows),
                fetchedAt: last.fetchedAt,
                ...(last.signedInAs ? { signedInAs: last.signedInAs } : {}),
                ...(last.plan ? { plan: last.plan } : {}),
                ...(last.planSize ? { planSize: last.planSize } : {}),
                ...(last.models ? { models: [...last.models] } : {})
              }
            : { ...account, status: 'pending', windows: [] };
        });
      if (previous.some(before => !provider.accounts.some(after => before.id === after.id && sameAccountSource(before, after)))) {
        provider.status = provider.accounts.some(a => a.fetchedAt) ? 'stale' : 'pending';
        if (!provider.accounts.some(a => a.fetchedAt)) delete provider.fetchedAt;
      }
      if (provider.status === 'pending' && provider.accounts.some(a => a.status === 'stale')) provider.status = 'stale';
    }
    if (resetTracking && resetHistory) {
      if (pollSeconds !== settings.intervalSeconds) return pollStarted();
      await resetTracking.reschedule(routine).catch(() => onResetError?.('tracking'));
    }
  }

  // What an account knows from reading it, without the fields its settings own.
  function readingOf(measured: MeasuredAccount): Omit<MeasuredAccount, keyof Account> {
    const {
      id: _id,
      providerId: _providerId,
      label: _label,
      labelKey: _labelKey,
      configDir: _configDir,
      configDirExplicit: _configDirExplicit,
      origin: _origin,
      signInUntil: _signInUntil,
      email: _email,
      readEveryMinutes: _readEveryMinutes,
      primary: _primary,
      enabled: _enabled,
      monitorOnly: _monitorOnly,
      ...reading
    } = measured;
    return reading;
  }

  // Each account's latest good reading is written after every read, one write at a time.
  function keepMeasurements(): void {
    if (!measurementsPath) return;
    for (const id of saved.keys()) if (!settings.accounts.some(account => account.id === id)) saved.delete(id);
    const now = clock();
    for (const account of providers.flatMap(p => p.accounts)) {
      const reading = measurementOf(account, readEveryMs(account, settings.intervalSeconds, now, settings.hiddenLimitGroups));
      if (reading) saved.set(account.id, reading);
      else if (
        account.status === 'no_limits_reported' ||
        (account.providerId === 'codex' && !account.accountKey && account.status !== 'pending')
      )
        saved.delete(account.id);
    }
    savingMeasurements = savingMeasurements.then(() => saveMeasurements(measurementsPath, saved)).catch(() => undefined);
  }

  function snapshot(): Snapshot {
    return structuredClone({ providers, refreshing: inFlight.size > 0, settings, ...(notice ? { settingsNotice: notice } : {}) });
  }

  function externalOrder(next: Settings): Account[] {
    const ranked = withSmartOrder({ settings: next, providers, refreshing: false }, clock());
    const byId = new Map(next.accounts.map(a => [a.id, a]));
    const ordered = new Map(ranked.providers.filter(p => p.smartOrder).map(p => [p.id, p.smartOrder]));
    const first = new Set([...ordered.values()].map(ids => ids?.[0]));
    return next.accounts.map(a => {
      if (!a.enabled) return ordered.has(a.providerId) ? { ...a, primary: false } : a;
      const id = ordered.get(a.providerId)?.shift();
      const nextAccount = id && byId.get(id);
      return nextAccount ? { ...nextAccount, primary: first.has(id) } : a;
    });
  }

  // Discovery still shows the accounts it finds while the settings are locked, in memory only.
  async function commit(next: unknown, { discovered = false } = {}): Promise<Snapshot> {
    if (locked() && !discovered) throw new AppError('settings_locked');
    if (locked()) settings = validateSettings(next);
    else {
      if (!transaction) throw new AppError('settings_locked');
      const written = await transaction.save(next, externalOrder);
      settings = written.settings;
      revision = written.revision;
    }
    await rebuild();
    keepMeasurements();
    return snapshot();
  }

  // An explicit replacement may write over an unreadable file (which is kept aside).
  async function replace(next: unknown): Promise<Snapshot> {
    if (notice === 'future') throw new AppError('settings_locked');
    if (!transaction) throw new AppError('settings_locked');
    const written = await transaction.save(next, externalOrder);
    settings = written.settings;
    revision = written.revision;
    notice = undefined;
    await rebuild();
    keepMeasurements();
    return snapshot();
  }

  await rebuild();

  // Removes the account from `next`; the provider's next enabled account becomes primary in its place.
  function removeAccount(next: Settings, accountId: string): void {
    const removed = next.accounts.find(a => a.id === accountId);
    next.accounts = next.accounts.filter(a => a.id !== accountId);
    consecutiveMisses.delete(accountId);
    if (!removed?.primary) return;
    const successor = next.accounts.find(a => a.providerId === removed.providerId && a.enabled);
    if (successor) successor.primary = true;
  }

  // Antigravity accounts were once read through the Antigravity app, with no folder of their own.
  // Each is now read from its own profile folder: the folder signed in with the same e-mail
  // becomes that account's, so it keeps its name, its place and its history, and the folder is
  // not listed a second time (nor its pending entry, when the sign-in was started from the app).
  // True when the found account is already taken care of: adopted now, or held by another entry.
  function adoptFolder(next: Settings, adapter: ProviderAdapter, found: DiscoveredAccount): boolean {
    if (adapter.id !== 'antigravity' || !found.configDir) return false;
    const folder = pathKey(found.configDir);
    if (next.accounts.some(a => a.id !== found.id && a.configDir !== undefined && pathKey(a.configDir) === folder)) return true;
    const email = found.email ? normalizeEmail(found.email) : undefined;
    const owner = email
      ? next.accounts.find(a => a.providerId === 'antigravity' && !a.configDir && a.email && normalizeEmail(a.email) === email)
      : undefined;
    if (!owner) return false;
    owner.configDir = found.configDir;
    owner.configDirExplicit = true;
    if (next.accounts.some(a => a.id === found.id)) removeAccount(next, found.id);
    return true;
  }

  // Merges one adapter's discovery, made from `seenAt`, into `next`; true when anything changed.
  function reconcile(next: Settings, { adapter, found, complete }: NonNullable<DiscoveryResult>, seenAt: number): boolean {
    let modified = false;
    const dismissed = new Set(next.dismissedAccountIds);
    const foundIds = new Set(found.map(a => a.id));
    for (const account of found) {
      consecutiveMisses.delete(account.id);
      if (adoptFolder(next, adapter, account)) {
        modified = true;
        continue;
      }
      const existing = next.accounts.find(a => a.id === account.id);
      // Its sign-in is done: the account the user added is theirs from now on.
      if (existing?.origin === 'pending') {
        existing.origin = 'user';
        delete existing.signInUntil;
        modified = true;
      }
      // Dismissal is the user's decision; discovery never re-adds those accounts.
      if (existing || dismissed.has(account.id)) continue;
      const hasPrimary = next.accounts.some(a => a.providerId === adapter.id && a.primary);
      next.accounts.push({ ...account, origin: 'discovered', primary: account.primary && !hasPrimary });
      modified = true;
    }
    if (!complete) return modified;
    // Only untouched discovered accounts are removed; anything the user disabled or customized
    // stays until the user removes it.
    const vanished = next.accounts.filter(
      a =>
        a.providerId === adapter.id &&
        !PROCESS_BOUND_PROVIDERS.has(a.providerId) &&
        a.origin === 'discovered' &&
        a.enabled &&
        !foundIds.has(a.id)
    );
    for (const account of vanished) {
      const misses = (consecutiveMisses.get(account.id) ?? 0) + 1;
      consecutiveMisses.set(account.id, misses);
      if (misses < MISSES_BEFORE_REMOVAL) continue;
      removeAccount(next, account.id);
      modified = true;
    }
    // A pending account not found by a look made after its sign-in closed never held a sign-in;
    // a look begun before then may predate a sign-in finished since.
    const withdrawn = next.accounts.filter(
      a => a.providerId === adapter.id && a.origin === 'pending' && !foundIds.has(a.id) && (a.signInUntil ?? 0) <= seenAt
    );
    for (const account of withdrawn) removeAccount(next, account.id);
    return modified || withdrawn.length > 0;
  }

  async function runDiscovery(): Promise<void> {
    const seenAt = clock();
    // A failed discovery says nothing about which accounts exist: it never counts as a miss.
    const results: DiscoveryResult[] = await Promise.all(
      adapters.map(adapter =>
        adapter.discover().then(
          discovery =>
            Array.isArray(discovery)
              ? { adapter, found: discovery, complete: true }
              : { adapter, found: discovery.accounts, complete: discovery.kind === 'complete' },
          () => null
        )
      )
    );
    // Discovery runs outside the write queue; only the reconciliation is serialized.
    await serialized(async () => {
      const next = structuredClone(settings);
      let modified = false;
      for (const result of results) if (result) modified = reconcile(next, result, seenAt) || modified;
      if (modified) await commit(next, { discovered: true });
    });
  }

  function reconcileDiscovery(): Promise<void> {
    discoveryRunning ??= runDiscovery().finally(() => {
      discoveryRunning = null;
    });
    return discoveryRunning;
  }

  await reconcileDiscovery().catch(() => undefined);

  // The account as configured now, or null when it was removed, disabled or re-pointed while
  // a read was in flight, or a newer read already reported.
  function currentTarget(provider: ProviderState, account: MeasuredAccount, generation: number): MeasuredAccount | null {
    const configured = settings.accounts.find(a => a.id === account.id);
    if (!configured || (!configured.enabled && !configured.monitorOnly) || !sameAccountSource(configured, account)) return null;
    if ((accountGenerations.get(account.id) ?? 0) > generation) return null;
    accountGenerations.set(account.id, generation);
    return provider.accounts.find(a => a.id === account.id && sameAccountSource(a, account)) ?? null;
  }

  function clearCodexReading(target: MeasuredAccount): void {
    delete target.fetchedAt;
    delete target.accountKey;
    delete target.signedInAs;
    delete target.plan;
    delete target.planSize;
    delete target.models;
    delete target.resetCredits;
    delete target.messageCode;
    target.windows = [];
    target.status = 'pending';
    saved.delete(target.id);
    cooldownUntil.delete(target.id);
    for (const map of [windowStartedAt, startFailedAt]) {
      for (const key of map.keys()) if (key.startsWith(`${target.id}\n`)) map.delete(key);
    }
  }

  function applyResult(target: MeasuredAccount, result: FetchResult, fetchedAt: string): void {
    delete target.awaitingRead;
    if (target.providerId === 'codex' && (target.accountKey !== result.accountKey || target.signedInAs !== result.signedInAs))
      clearCodexReading(target);
    const normalized = result.windows.map(normalizeWindow);
    const windows = normalized.map(window => markUnstarted(window, normalized, target.id, Date.parse(fetchedAt)));
    if (!windows.length && result.status !== 'no_limits_reported') throw new ProviderError('invalid_response');
    if (result.plan) target.plan = result.plan;
    if (result.planSize) target.planSize = result.planSize;
    else delete target.planSize;
    // A list counts for the reading that brought it: none now is unknown, not the last one.
    if (result.models) target.models = [...result.models];
    else delete target.models;
    if (result.resetCredits !== undefined) target.resetCredits = result.resetCredits;
    else delete target.resetCredits;
    if (result.accountKey) target.accountKey = result.accountKey;
    else delete target.accountKey;
    if (result.signedInAs) target.signedInAs = result.signedInAs;
    else delete target.signedInAs;
    if (result.status === 'no_limits_reported') {
      Object.assign(target, { windows: [], status: 'no_limits_reported', messageCode: 'no_limits_reported', fetchedAt });
      return;
    }
    // A window missing from this response keeps its last value, marked stale.
    // One that never had a value has nothing to keep.
    for (const prior of result.completeness === 'complete' ? [] : target.windows) {
      if (!result.removedWindowIds?.includes(prior.id) && !windows.some(w => w.id === prior.id) && prior.remainingPercent !== null)
        windows.push({ ...prior, stale: true, detailKey: 'staleWindowDetail' });
    }
    // An explicitly incomplete response cannot establish that all binding limits are known,
    // including on a first read or after a restart with no previous window to carry forward.
    Object.assign(target, { windows, status: result.completeness === 'partial' ? 'stale' : 'ok', fetchedAt });
    delete target.messageCode;
  }

  // A window whose clock has not started has no reset to count down to: it starts at the next use.
  // One the app just started reads like an unstarted one for a moment (its reset is a whole
  // window away), so a start of the app's own within that window counts as its start.
  function markUnstarted(window: QuotaWindow, windows: readonly QuotaWindow[], accountId: string, fetchedAtMs: number): QuotaWindow {
    if (!isUnstarted(window, fetchedAtMs, windows)) return window;
    const started = windowStartedAt.get(startKey(accountId, window.scope));
    if (started !== undefined && window.resetsAt && window.durationMinutes && fetchedAtMs - started < window.durationMinutes * 60_000)
      return window;
    return { ...window, resetsAt: null, startsOnUse: true };
  }

  function applyFailure(target: MeasuredAccount, error: unknown, attemptedAt: number): void {
    const code = providerErrorCode(error);
    delete target.awaitingRead;
    delete target.resetCredits;
    if (target.providerId === 'codex' && (code === 'auth_invalid' || code === 'auth_missing' || code === 'auth_expired'))
      clearCodexReading(target);
    // A failed read keeps the last good measurement, labelled stale.
    target.status = target.fetchedAt ? 'stale' : code;
    target.messageCode = code;
    if (code === 'rate_limited') {
      const seconds = (error instanceof ProviderError ? error.retryAfterSeconds : undefined) ?? DEFAULT_RATE_LIMIT_COOLDOWN_SECONDS;
      cooldownUntil.set(target.id, attemptedAt + seconds * 1000);
    }
  }

  // An expired sign-in is renewed when work may move to the account on its own (it could not
  // take it over unread): once at a time per account, at most once in a while. It runs beside the
  // refresh, which reports the expiry meanwhile and does not wait; once renewed, the tool's
  // accounts are read again and the change announced.
  function renewInBackground(adapter: ProviderAdapter, account: MeasuredAccount, error: unknown): void {
    const renew = renewSignIn?.[account.providerId];
    if (!renew || !movesWorkOnItsOwn(settings) || providerErrorCode(error) !== 'auth_expired' || renewing.has(account.id)) return;
    if (clock() - (lastRenewal.get(account.id) ?? Number.NEGATIVE_INFINITY) < RENEW_INTERVAL_MS) return;
    lastRenewal.set(account.id, clock());
    renewing.add(account.id);
    void renew(account)
      .catch(() => false)
      .then(async renewed => {
        if (!renewed) return;
        // A read already under way may predate the renewal: the tool is read again after it.
        await inFlight.get(adapter.id)?.catch(() => undefined);
        await startRefresh(adapter);
        onChange?.();
      })
      .finally(() => renewing.delete(account.id));
  }

  // An idle account's 5-hour window is started as soon as it is seen not started (per model group:
  // scope, none for a tool without groups), while none of that group's limits is spent. Its clock
  // then runs while nobody works: whoever sits down later meets a window that resets sooner, not a
  // full 5 hours after the first request. A group the user hid only when Settings asks for it. A
  // window is started once; a failed start waits an hour.
  const START_WINDOW_BUDGET_MS = 150_000;
  // Only a short window is worth starting early: a weekly one runs for days whatever happens.
  const START_WINDOW_MAX_MINUTES = 300;
  const START_RETRY_MS = 60 * 60_000;
  const startFailedAt = new Map<string, number>();
  const startingWindows = new Set<ProviderId>();
  // The account's shown limits of one group, by scope.
  function groups(account: MeasuredAccount): Map<string | undefined, QuotaWindow[]> {
    const byScope = new Map<string | undefined, QuotaWindow[]>();
    const shown = settings.startHiddenGroups ? account.windows : visibleAccountWindows(account, settings.hiddenLimitGroups);
    for (const window of shown)
      if (!window.partial && window.section !== 'details' && !window.stale)
        byScope.set(window.scope, [...(byScope.get(window.scope) ?? []), window]);
    return byScope;
  }
  const sessionWindow = (windows: readonly QuotaWindow[]): QuotaWindow | undefined =>
    windows.filter(w => w.durationMinutes).sort((p, q) => (p.durationMinutes ?? 0) - (q.durationMinutes ?? 0))[0];
  function isIdle(accountId: string, scope: string | undefined, windows: readonly QuotaWindow[], now: number): boolean {
    const session = sessionWindow(windows);
    if (!session?.startsOnUse || (session.durationMinutes ?? 0) > START_WINDOW_MAX_MINUTES) return false;
    if (windows.some(w => (w.remainingPercent ?? 0) <= 0)) return false;
    const key = startKey(accountId, scope);
    if (now - (startFailedAt.get(key) ?? Number.NEGATIVE_INFINITY) < START_RETRY_MS) return false;
    const started = windowStartedAt.get(key);
    return started === undefined || now - started >= (session.durationMinutes ?? 0) * 60_000;
  }
  async function startIdleWindows(adapter: ProviderAdapter, provider: ProviderState): Promise<void> {
    const injected = startWindowFor?.[adapter.id];
    const startWindow = adapter.startWindow?.bind(adapter) ?? (injected ? (account: Account) => injected(account) : undefined);
    if (!startWindow || startingWindows.has(adapter.id)) return;
    // Only a tool that starts a chosen model group starts groups: another one's request lands in the
    // group of the model it picked (Codex's Spark, say), so it starts the window outside any.
    const startsGroups = adapter.startsGroupWindows === true;
    const readable = provider.accounts.filter(account => account.enabled && account.status === 'ok' && !account.awaitingRead);
    const idle = readable.flatMap(account =>
      [...groups(account)]
        .filter(([scope, windows]) => (startsGroups || scope === undefined) && isIdle(account.id, scope, windows, clock()))
        .map(([scope]) => ({ account, scope }))
    );
    if (!idle.length) return;
    startingWindows.add(adapter.id);
    let started = false;
    try {
      for (const { account, scope } of idle) {
        if (disposed) return;
        try {
          await startWindow(
            account,
            { deadline: Date.now() + START_WINDOW_BUDGET_MS, signal: AbortSignal.timeout(START_WINDOW_BUDGET_MS) },
            scope
          );
          windowStartedAt.set(startKey(account.id, scope), clock());
          started = true;
        } catch {
          startFailedAt.set(startKey(account.id, scope), clock());
        }
      }
      // Read again, so the window shows running.
      if (started && !disposed) {
        await startRefresh(adapter, true).catch(() => undefined);
        onChange?.();
      }
    } finally {
      startingWindows.delete(adapter.id);
    }
  }

  async function readWithinBudget<T>(
    adapter: ProviderAdapter,
    accounts: readonly Account[],
    read: (context: RefreshContext) => Promise<T>
  ): Promise<T> {
    if (disposed) throw new ProviderError('request_timeout');
    const controller = new AbortController();
    activeReads.set(controller, accounts);
    const timeoutMs = adapter.fetchTimeoutMs ?? FETCH_TIMEOUT_MS;
    const context = { deadline: Date.now() + timeoutMs, signal: controller.signal };
    const timer = setTimeout(() => {
      controller.abort();
    }, timeoutMs);
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => {
        reject(new ProviderError('request_timeout'));
      };
      controller.signal.addEventListener('abort', onAbort, { once: true });
    });
    const pending = Promise.resolve().then(() => read(context));
    try {
      return await Promise.race([pending, aborted]);
    } finally {
      clearTimeout(timer);
      if (onAbort) controller.signal.removeEventListener('abort', onAbort);
      if (controller.signal.aborted) {
        let cleanupTimer: NodeJS.Timeout | undefined;
        await Promise.race([
          pending.catch(() => undefined),
          new Promise<void>(resolve => {
            cleanupTimer = setTimeout(resolve, READ_CLEANUP_MS);
          })
        ]);
        clearTimeout(cleanupTimer);
      }
      activeReads.delete(controller);
    }
  }

  function applyReading(
    adapter: ProviderAdapter,
    provider: ProviderState,
    account: MeasuredAccount,
    generation: number,
    reading: ProviderReading,
    attemptedAt: number,
    reads: Map<string, ResetRead> | undefined
  ): void {
    const target = currentTarget(provider, account, generation);
    if (!target) return;
    try {
      if (reading.kind === 'failed') throw reading.error;
      const at = clock();
      applyResult(target, reading.result, new Date(at).toISOString());
      reads?.set(target.id, { at, result: reading.result });
    } catch (error) {
      reads?.set(target.id, { at: clock(), result: null });
      applyFailure(target, error, attemptedAt);
      renewInBackground(adapter, target, error);
    }
  }

  async function refreshAccount(
    adapter: ProviderAdapter,
    provider: ProviderState,
    account: MeasuredAccount,
    generation: number,
    reads: Map<string, ResetRead> | undefined
  ): Promise<void> {
    const attemptedAt = clock();
    const reading = await readWithinBudget(adapter, [account], context => adapter.fetch(account, context)).then(
      providerReading,
      (error: unknown): ProviderReading => ({ kind: 'failed', error })
    );
    applyReading(adapter, provider, account, generation, reading, attemptedAt, reads);
  }

  const isHealthy = (account: MeasuredAccount): boolean => HEALTHY_STATUSES.has(account.status);

  // Which account the tool's own app runs with: the one whose sign-in it reports now. Asked apart
  // from the quota, so a switch shows at the next refresh even when no account is read then.
  async function markActiveSignIns(adapter: ProviderAdapter, provider: ProviderState): Promise<boolean> {
    if (!adapter.activeSignIns) return false;
    const active = await adapter.activeSignIns().catch((): ReadonlySet<string> => new Set());
    let changed = false;
    for (const account of provider.accounts) {
      const now = Boolean(account.signedInAs && active.has(normalizeEmail(account.signedInAs)));
      if (now !== Boolean(account.activeLogin)) changed = true;
      if (now) account.activeLogin = true;
      else delete account.activeLogin;
      if (!account.activeLoginKnown) changed = true;
      account.activeLoginKnown = true;
    }
    return changed;
  }

  async function refreshProvider(adapter: ProviderAdapter, due: boolean): Promise<void> {
    const provider = providers.find(p => p.id === adapter.id);
    if (!provider) return;
    // A new login invalidates the old quota even during a spent or slow poll period.
    if (adapter.currentAccountKey) {
      const readKey = adapter.currentAccountKey.bind(adapter);
      const changed = await Promise.all(
        provider.accounts.map(async account => {
          if (!account.accountKey) return false;
          const key = await readWithinBudget(adapter, [account], ctx => readKey(account, ctx)).catch(() => undefined);
          const target = provider.accounts.find(a => a.id === account.id && sameAccountSource(a, account));
          if (!target || target.accountKey === key) return false;
          clearCodexReading(target);
          return true;
        })
      );
      if (changed.some(Boolean)) {
        keepMeasurements();
        onChange?.();
      }
    }
    const now = clock();
    let toRead = provider.accounts;
    if (due) {
      if (resetTracking && canAddAccount(adapter.id) && resetTracking.watching(adapter.id)) {
        if ((resetTracking.nextRead(adapter.id) ?? Infinity) > now) toRead = [];
      } else {
        toRead = provider.accounts.filter(a => isDue(a, settings.intervalSeconds, now, settings.hiddenLimitGroups));
      }
    }
    if (toRead.length === provider.accounts.length && canAddAccount(adapter.id)) resetTracking?.read(adapter.id, now);
    // Nothing to read: the tool keeps its readings, and the window counts down from them.
    if (!toRead.length && provider.accounts.length) {
      await markActiveSignIns(adapter, provider);
      return;
    }
    // Accounts kept from before the start know who they are, so the app is asked at once which of
    // them it runs with, beside the slower quota read: the window shows it as soon as it is known.
    const early = provider.accounts.some(a => a.awaitingRead && a.signedInAs && !a.activeLoginKnown)
      ? markActiveSignIns(adapter, provider).then(changed => {
          if (changed) onChange?.();
        })
      : Promise.resolve();
    const generation = (providerGenerations.get(adapter.id) ?? 0) + 1;
    providerGenerations.set(adapter.id, generation);
    const reads =
      resetHistory && canAddAccount(adapter.id) && !settings.hiddenProviders.includes(adapter.id)
        ? new Map<string, ResetRead>()
        : undefined;
    let deferred = 0;
    async function fetchBatch(batch: MeasuredAccount[], target: ProviderState, responses: Map<string, ResetRead> | undefined) {
      const attemptedAt = clock();
      const accounts = batch.filter(a => (cooldownUntil.get(a.id) ?? 0) <= attemptedAt);
      deferred += batch.length - accounts.length;
      if (!accounts.length) return;
      const fetchAll = adapter.fetchAll?.bind(adapter);
      if (fetchAll) {
        const readings = await readWithinBudget(adapter, accounts, context => fetchAll(accounts, context)).catch(
          (error: unknown) => new Map(accounts.map(a => [a.id, { kind: 'failed' as const, error }]))
        );
        for (const account of accounts) {
          const reading = readings.get(account.id) ?? { kind: 'failed', error: new ProviderError('invalid_response') };
          applyReading(adapter, target, account, generation, reading, attemptedAt, responses);
        }
      } else await Promise.all(accounts.map(account => refreshAccount(adapter, target, account, generation, responses)));
    }

    await fetchBatch(toRead, provider, reads);
    if (reads?.size && resetHistory && canAddAccount(adapter.id) && !settings.hiddenProviders.includes(adapter.id)) {
      const platform = adapter.id;
      const signals: ResetSignal[] = resetHistory.record(platform, provider.accounts, reads);
      // Extend a partial round in place so the triggering account cannot be
      // read twice, even when the timer joins this refresh.
      if (resetTracking && (signals.length || resetTracking.watching(platform))) {
        const scheduled = new Set(toRead.map(a => a.id));
        const remaining = provider.accounts.filter(a => !scheduled.has(a.id));
        if (remaining.length) {
          const extra = new Map<string, ResetRead>();
          await fetchBatch(remaining, provider, extra);
          signals.push(...resetHistory.record(platform, provider.accounts, extra));
          for (const [id, response] of extra) reads.set(id, response);
        }
        const times = signals.map(s => s.at);
        resetTracking.read(platform, times.length ? Math.min(...times) : now, Math.max(now, ...times));
      }
      // A local recording failure must not suppress the normal quota update.
      const round = resetHistory.check(platform, reads);
      round.unchecked += deferred;
      await Promise.all([
        resetTracking?.measure(platform, resetHistory, signals, round).catch(() => onResetError?.('tracking')),
        resetHistory.flush().catch(() => onResetError?.('history'))
      ]);
    }

    await early;
    await markActiveSignIns(adapter, provider);
    if (
      settings.startIdleWindows &&
      (adapter.startWindow || startWindowFor?.[adapter.id]) &&
      !settings.hiddenProviders.includes(adapter.id)
    )
      void startIdleWindows(adapter, provider);
    const { accounts } = provider;
    provider.status = aggregateProviderStatus(accounts);
    if (accounts.some(isHealthy)) provider.fetchedAt = stamp();
    if (accounts.length) delete provider.messageCode;
    else provider.messageCode = 'no_accounts';
  }

  function startRefresh(adapter: ProviderAdapter, fresh = false, due = false): Promise<void> {
    const running = inFlight.get(adapter.id);
    // Callers wanting a fresh read share the one that starts after the running one; so does a
    // full read while a background one runs, which may leave accounts out.
    if (running && (fresh || (dueOnly.has(adapter.id) && !due)))
      return running.catch(() => undefined).then(() => startRefresh(adapter, false, due));
    if (running) return running;
    // Reserve this refresh immediately, before settings I/O, so concurrent callers join it
    // and a requested fresh read still starts after the reserved read finishes.
    const promise = serialized(() => Promise.resolve())
      .then(() => refreshProvider(adapter, due))
      .finally(() => {
        if (inFlight.get(adapter.id) === promise) {
          inFlight.delete(adapter.id);
          dueOnly.delete(adapter.id);
        }
        keepMeasurements();
      });
    inFlight.set(adapter.id, promise);
    if (due) dueOnly.add(adapter.id);
    else dueOnly.delete(adapter.id);
    return promise;
  }

  async function refresh(
    providerId?: ProviderId,
    { fresh = false, skipHidden = false, due = false }: RefreshOptions = {}
  ): Promise<Snapshot> {
    const targets =
      providerId === undefined
        ? adapters.filter(a => !(skipHidden && settings.hiddenProviders.includes(a.id)))
        : adapters.filter(a => a.id === providerId);
    if (!targets.length) throw new AppError('invalid_provider');
    if (clock() - lastDiscovery > DISCOVERY_INTERVAL_MS) {
      lastDiscovery = clock();
      await reconcileDiscovery().catch(() => undefined);
    }
    // Every provider is started and awaited, also those a narrower refresh already started.
    await Promise.allSettled(targets.map(adapter => startRefresh(adapter, fresh, due)));
    // A CLI command may have changed settings while the network request was in flight.
    await serialized(async () => {
      if (
        transaction &&
        !notice &&
        targets.some(
          adapter =>
            settings.accountStrategy[adapter.id] === 'smart' || (adapter.id === 'codex' && settings.accounts.some(a => a.monitorOnly))
        )
      ) {
        const written = await transaction.save(settings, externalOrder);
        revision = written.revision;
      }
    });
    // The readings just taken are on disk before the refresh counts as done.
    await savingMeasurements;
    return snapshot();
  }

  async function dismissAccount(accountId: unknown): Promise<Snapshot> {
    if (typeof accountId !== 'string' || !ACCOUNT_ID_PATTERN.test(accountId)) throw new AppError('invalid_argument');
    if (!settings.accounts.some(a => a.id === accountId)) throw new AppError('account_not_found');
    return serialized(() => {
      const next = structuredClone(settings);
      next.dismissedAccountIds = [...new Set([...next.dismissedAccountIds, accountId])].slice(-MAX_DISMISSED_ACCOUNTS);
      removeAccount(next, accountId);
      return commit(next);
    });
  }

  function addPendingAccount(account: Omit<DiscoveredAccount, 'primary'>): Promise<Snapshot> {
    return serialized(() => {
      const next = structuredClone(settings);
      const primary = !next.accounts.some(a => a.providerId === account.providerId && !isCodexHome(a));
      next.accounts.push({ ...account, primary, origin: 'pending', signInUntil: clock() + SIGN_IN_WINDOW_MS });
      // Adding it again undoes an earlier dismissal of the same folder.
      next.dismissedAccountIds = next.dismissedAccountIds.filter(id => id !== account.id);
      return commit(next);
    });
  }

  function withdrawPendingAccount(accountId: string): Promise<Snapshot> {
    return serialized(() => {
      if (!settings.accounts.some(a => a.id === accountId && a.origin === 'pending')) return Promise.resolve(snapshot());
      const next = structuredClone(settings);
      removeAccount(next, accountId);
      return commit(next);
    });
  }

  function signInOpened(accountId: string): Promise<Snapshot> {
    return serialized(() => {
      const pending = settings.accounts.find(a => a.id === accountId && a.origin === 'pending');
      if (!pending) return Promise.resolve(snapshot());
      const next = structuredClone(settings);
      next.accounts = next.accounts.map(a => (a.id === accountId ? { ...a, signInUntil: clock() + SIGN_IN_WINDOW_MS } : a));
      return commit(next);
    });
  }

  // Typed or not, every change takes this one validated path.
  function applySettings(patch: JsonObject | SettingsPatch): Promise<Snapshot> {
    const base = structuredClone(settings.accounts);
    return serialized(() => {
      const next = validateSettings({ ...settings, ...patch });
      const accounts = 'accounts' in patch ? rebaseAccountEdits(base, settings.accounts, next.accounts) : next.accounts;
      return commit({ ...next, accounts: mergeAccountEdits(settings.accounts, accounts) });
    });
  }

  const updateSettings = (patch: SettingsPatch): Promise<Snapshot> => applySettings(patch);

  function updateSettingsFrom(input: unknown): Promise<Snapshot> {
    if (!isObject(input)) throw new AppError('invalid_argument');
    return applySettings(input);
  }

  async function resetSettings(): Promise<Snapshot> {
    await serialized(() => replace({ ...defaultSettings(), ...(settings.window ? { window: settings.window } : {}) }));
    consecutiveMisses.clear();
    await reconcileDiscovery();
    return snapshot();
  }

  async function importSettings(document: unknown): Promise<Snapshot> {
    if (!isObject(document)) throw new AppError('invalid_settings');
    const { window: _ignored, ...imported } = document;
    const next = validateSettings({ ...imported, ...(settings.window ? { window: settings.window } : {}) });
    // An imported account is kept only when its folder is a profile folder of this computer, as
    // discovery finds them. Another computer's paths mean nothing here, and a folder named by a
    // file someone handed over would have the app run the tool there, with that folder's
    // settings and hooks. Discovery adds back each local account it finds.
    const local = new Set(
      (await Promise.all([...PROFILE_PROVIDER_IDS.map(id => profileFolders(id, home)), antigravityProfileFolders(home)]))
        .flat()
        .map(dir => pathKey(dir))
    );
    next.accounts = next.accounts.filter(a => a.configDir === undefined || local.has(pathKey(a.configDir)));
    await serialized(() => replace({ ...next, ...(settings.window ? { window: settings.window } : {}) }));
    await reconcileDiscovery();
    return snapshot();
  }

  function exportSettings(): Omit<Settings, 'window'> {
    const { window: _window, ...document } = structuredClone(settings);
    return document;
  }

  function dismissSettingsNotice(): Snapshot {
    if (notice === 'recovered') notice = undefined;
    return snapshot();
  }

  async function restoreDismissedAccounts(): Promise<Snapshot> {
    await updateSettings({ dismissedAccountIds: [] });
    await reconcileDiscovery();
    return snapshot();
  }

  return {
    snapshot,
    pollStarted,
    syncSettings: () => serialized(() => Promise.resolve(snapshot())),
    dispose: () => {
      disposed = true;
      for (const controller of activeReads.keys()) controller.abort();
    },
    refresh,
    updateSettings,
    updateSettingsFrom,
    dismissAccount,
    addPendingAccount,
    signInOpened,
    async checkActiveSignIns(): Promise<boolean> {
      let changed = false;
      for (const adapter of adapters) {
        const provider = providers.find(p => p.id === adapter.id);
        if (provider && (await markActiveSignIns(adapter, provider))) changed = true;
        const readKey = adapter.currentAccountKey?.bind(adapter);
        if (!provider || !readKey || inFlight.has(adapter.id) || settings.hiddenProviders.includes(adapter.id)) continue;
        const switched = await Promise.all(
          provider.accounts.map(async account => {
            // A failed network read does not justify retrying every 15 seconds.
            if (!account.accountKey && account.status !== 'auth_missing' && account.status !== 'auth_expired') return false;
            const key = await readWithinBudget(adapter, [account], ctx => readKey(account, ctx)).catch(() => undefined);
            return key !== account.accountKey;
          })
        );
        if (!disposed && switched.some(Boolean)) {
          await refresh(adapter.id, { due: true });
          changed = true;
        }
      }
      return changed;
    },
    markSwitched(accountId: string): Snapshot {
      const provider = providers.find(p => p.accounts.some(a => a.id === accountId));
      for (const account of provider?.accounts ?? []) {
        if (account.id === accountId) account.activeLogin = true;
        else delete account.activeLogin;
      }
      return snapshot();
    },
    withdrawPendingAccount,
    resetSettings,
    importSettings,
    exportSettings,
    dismissSettingsNotice,
    restoreDismissedAccounts,
    reconcileDiscovery
  };
}
