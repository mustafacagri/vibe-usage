// What each IPC call does. Everything Electron-specific (windows, dialogs, timers) arrives
// through `MainContext`, so the handlers run and are tested without Electron.
import { randomUUID } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  restoreAntigravityBackup,
  runsWithListedAccount,
  switchAntigravityAccount,
  type AntigravitySwitchResult
} from '../core/antigravity-switch.ts';
import type { Continuity } from '../core/continuity.ts';
import type { Installer } from '../core/updater.ts';
import { collectDiagnostics, renderDiagnosticsReport, type ToolProbe } from '../core/diagnostics.ts';
import { AppError } from '../core/errors.ts';
import type { FaultLog } from '../core/faults.ts';
import { parseJson, pathKey, writeFileAtomic } from '../core/files.ts';
import { executeHandover, listSessions, parseProviderChoice, previewHandover, previewSmartLaunch, smartLaunch } from '../core/handover.ts';
import type { History } from '../core/history.ts';
import type { TokenUsage } from '../core/token-usage.ts';
import { launchTool, launchWarnings, openSignIn, type SpawnProcess } from '../core/launch.ts';
import { discoverModels, refreshCursorModels } from '../core/models.ts';
import { sessionSources } from '../core/sessions.ts';
import type { LaunchWarning } from '../core/selection.ts';
import { SIGN_IN_WINDOW_MS, type RefreshOptions, type Service } from '../core/service.ts';
import {
  ANTIGRAVITY_CLI_SUBDIR,
  antigravityProfile,
  createAntigravityProfileFolder,
  isSignedInAntigravityProfile
} from '../providers/antigravity.ts';
import { claudeProfile, isSignedInProfile } from '../providers/claude.ts';
import {
  codexDefaultWorkspace,
  codexProfile,
  DEFAULT_ACCOUNT_ID as CODEX_DEFAULT_ACCOUNT_ID,
  isSignedInCodexHome,
  resetCodexQuota,
  stageCodexWorkspaceSignIn
} from '../providers/codex.ts';
import { createProfileFolder } from '../providers/profiles.ts';
import type { DiscoveredAccount } from '../providers/types.ts';
import { HEALTHY_STATUSES } from '../shared/account-state.ts';
import { APP_NAME, APP_SLUG, AUTO, canAddAccount, isProviderId, type AddableProviderId, type ProviderId } from '../shared/catalog.ts';
import type { MessageKey } from '../shared/i18n/index.ts';
import type { Channel, HandoverRequest, LoginItem, SessionSourceRef, SettingsPatch, VibeMethods } from '../shared/ipc.ts';
import type { Account, Settings, Snapshot } from '../shared/types.ts';
import { optionalProvider, optionalString, options, requiredBoolean, requiredNumber, requiredString } from './ipc-policy.ts';

// Give a just-opened sign-in flow time to write credentials before re-reading quota.
export const SWITCH_FOLLOW_UP_MS = [3000, 10_000, 20_000, 40_000, 80_000] as const;
export const SIGN_IN_REFRESH_DELAY_MS = 3000;
// Far above any real settings document: a larger file is not one.
const MAX_IMPORT_BYTES = 1024 * 1024;
const EXPORT_FILE_NAME = `${APP_SLUG}-settings.json`;
const DIAGNOSTICS_FILE_NAME = `${APP_SLUG}-diagnostics.md`;

// What a profile folder holds: how to create it, its account, and whether it is signed in.
const PROFILES: Readonly<
  Record<
    AddableProviderId,
    {
      createFolder: (home: string, isFree: (dir: string) => Promise<boolean>) => Promise<string>;
      account: (configDir: string, home: string) => DiscoveredAccount;
      isSignedIn: (configDir: string) => Promise<boolean>;
      watchDir: (configDir: string) => string;
    }
  >
> = {
  claude: {
    createFolder: (home, isFree) => createProfileFolder('claude', home, isFree),
    account: claudeProfile,
    isSignedIn: dir => isSignedInProfile(dir),
    watchDir: dir => dir
  },
  codex: {
    createFolder: (home, isFree) => createProfileFolder('codex', home, isFree),
    account: (configDir, home) => codexProfile(configDir, home),
    isSignedIn: isSignedInCodexHome,
    watchDir: dir => dir
  },
  antigravity: {
    createFolder: createAntigravityProfileFolder,
    account: configDir => antigravityProfile(configDir),
    isSignedIn: isSignedInAntigravityProfile,
    watchDir: dir => path.join(dir, ANTIGRAVITY_CLI_SUBDIR)
  }
};

export interface MainContext {
  service: Service;
  dataDir: string;
  homeDir: string;
  platform: NodeJS.Platform;
  // Pushes the current snapshot to the window and returns it.
  publish(): Snapshot;
  // The current snapshot as the window shows it (with forecasts, suggestions, updates).
  view(): Snapshot;
  continuity: Pick<Continuity, 'accept' | 'dismiss' | 'isRunning' | 'transitions' | 'retry'>;
  history: Pick<History, 'series'>;
  tokenUsage: Pick<TokenUsage, 'read'>;
  openUpdate(): void;
  openResetPage(url: string): Promise<void>;
  installer: Pick<Installer, 'download' | 'install'>;
  fitHeight(height: number): void;
  refresh(providerId?: ProviderId, options?: RefreshOptions): Promise<Snapshot>;
  // Called after a settings change with the settings before and after it.
  settingsChanged(before: Settings, after: Settings): void;
  hideWindow(): void;
  openClaudeUsage?(): Promise<void>;
  resetCodexQuota?: typeof resetCodexQuota;
  // The operating system's open-at-login setting for the app.
  loginItem: { get(): LoginItem; set(enabled: boolean): LoginItem };
  chooseDirectory(titleKey: MessageKey, defaultPath?: string): Promise<string | null>;
  // A JSON file to read, or a place to save one; null when the user cancels.
  chooseFile(mode: 'open' | 'save', titleKey: MessageKey, defaultName?: string): Promise<string | null>;
  // Asks before something that cannot be undone.
  confirm(messageKey: MessageKey, actionKey: MessageKey): Promise<boolean>;
  confirmWarnings(warnings: readonly LaunchWarning[]): Promise<boolean>;
  setTimeout(task: () => void, ms: number): void;
  // Calls `onChange` (debounced) when the folder's entries change; the result stops watching.
  watchFolder(dir: string, onChange: () => void): () => void;
  spawnProcess?: SpawnProcess;
  // Whether each tool is installed, for diagnostics; it never starts a tool.
  probe: ToolProbe;
  // Failures the app did not foresee, for the diagnostics.
  faults: Pick<FaultLog, 'list'>;
  appVersion: string;
  copyText(text: string): Promise<void>;
  // Manual Antigravity active-login switching and backup restore (injectable for tests).
  antigravitySwitch?: {
    switchAccount: (account: Account, keepBackup: boolean) => Promise<AntigravitySwitchResult>;
    restoreBackup: () => Promise<AntigravitySwitchResult>;
    refreshBackup?: () => Promise<void>;
  };
}

type Result<K extends Channel> = ReturnType<VibeMethods[K]>;
// Arguments are untyped at run time: each handler narrows them itself.
export type Handlers = { [K in Channel]: (...args: unknown[]) => Promise<Result<K>> };

export function createHandlers(context: MainContext): Handlers {
  const { service, dataDir, homeDir, platform, spawnProcess } = context;
  const settings = (): Settings => service.snapshot().settings;
  const launchContext = { dataDir, homeDir, platform, spawnProcess };
  const agySwitch = context.antigravitySwitch ?? {
    switchAccount: (account, keepBackup) => switchAntigravityAccount(account, { platform, keepBackup }),
    restoreBackup: () => restoreAntigravityBackup({ platform })
  };

  // Applies a settings change and reports it, so the side effects of changed fields follow.
  async function updateSettings(patch: SettingsPatch): Promise<Snapshot> {
    return changeSettings(() => service.updateSettings(patch));
  }

  async function changeSettings(change: () => Promise<unknown>): Promise<Snapshot> {
    const before = settings();
    await change();
    context.settingsChanged(before, settings());
    return context.publish();
  }

  async function diagnosticsReport(): Promise<string> {
    const now = Date.now();
    return renderDiagnosticsReport(await collectDiagnostics(context.view(), context.probe, now, context.faults.list()), {
      appVersion: context.appVersion,
      platform,
      arch: process.arch,
      generatedAt: now,
      homeDir
    });
  }

  async function readImport(file: string): Promise<unknown> {
    const stat = await fsp.stat(file).catch(() => null);
    if (!stat?.isFile()) throw new AppError('file_not_found');
    if (stat.size > MAX_IMPORT_BYTES) throw new AppError('invalid_settings');
    try {
      return parseJson(await fsp.readFile(file, 'utf8'));
    } catch {
      throw new AppError('invalid_settings');
    }
  }

  const isSignedIn = (snapshot: Snapshot, accountId: string): boolean =>
    snapshot.providers.some(p => p.accounts.some(a => a.id === accountId && HEALTHY_STATUSES.has(a.status)));

  // The tool writes a finished sign-in into the profile folder, so the folder is watched while
  // the sign-in is open to read quota right away. When it closes, a pending account still
  // without a sign-in is withdrawn there and then rather than at the next discovery.
  async function signIn(providerId: ProviderId, account: Account | undefined, codexWorkspace?: string): Promise<void> {
    await openSignIn({ providerId, account, codexWorkspace, dataDir, cwd: homeDir, platform, spawnProcess });
    context.setTimeout(() => {
      context.refresh(providerId).catch(() => undefined);
    }, SIGN_IN_REFRESH_DELAY_MS);
    if (!account?.configDir) return;
    const { id } = account;
    await service.signInOpened(id);
    const watchDir = canAddAccount(providerId) ? PROFILES[providerId].watchDir(account.configDir) : account.configDir;
    // Discovery runs first: a finished sign-in may belong to an account already listed (the same
    // e-mail), which takes the folder over at once instead of at the next periodic look.
    const stop = context.watchFolder(watchDir, () => {
      service
        .reconcileDiscovery()
        // Only the accounts without a good reading: the one signing in, not all its neighbours.
        .then(() => context.refresh(providerId, { due: true }))
        .then(
          snapshot => {
            if (isSignedIn(snapshot, id) || !snapshot.settings.accounts.some(a => a.id === id)) stop();
          },
          () => undefined
        );
    });
    context.setTimeout(() => {
      stop();
      service.reconcileDiscovery().then(
        () => context.publish(),
        () => undefined
      );
    }, SIGN_IN_WINDOW_MS);
  }

  const codexWorkspaceSignIns = new Set<string>();
  async function changeCodexWorkspace(account: Account, configDir: string, workspace: string): Promise<void> {
    if (codexWorkspaceSignIns.has(configDir)) return;
    codexWorkspaceSignIns.add(configDir);
    try {
      const staged = await stageCodexWorkspaceSignIn(configDir, workspace);
      let active = true;
      let checking: Promise<void> | undefined;
      let changed = false;
      const finish = async (): Promise<void> => {
        if (!active) return;
        active = false;
        stop();
        try {
          await staged.dispose();
        } finally {
          codexWorkspaceSignIns.delete(configDir);
        }
      };
      const check = async (): Promise<void> => {
        if (!active) return;
        try {
          if (!settings().accounts.some(a => a.id === account.id && a.enabled && a.configDir === configDir)) {
            await finish();
          } else if (await staged.commit()) {
            await finish();
            await context.refresh('codex', { fresh: true });
          }
        } catch {
          await finish().catch(() => undefined);
        }
      };
      const scheduleCheck = (): void => {
        if (!active) return;
        if (checking) {
          changed = true;
          return;
        }
        changed = false;
        checking = check().finally(() => {
          checking = undefined;
          if (changed) scheduleCheck();
        });
      };
      const stop = context.watchFolder(staged.config, scheduleCheck);
      try {
        await openSignIn({
          providerId: 'codex',
          account: { ...account, configDir: staged.config },
          codexWorkspace: workspace,
          dataDir,
          cwd: homeDir,
          platform,
          spawnProcess
        });
      } catch (error) {
        await finish().catch(() => undefined);
        throw error;
      }
      context.setTimeout(scheduleCheck, SIGN_IN_REFRESH_DELAY_MS);
      context.setTimeout(
        () =>
          void Promise.resolve(checking)
            .then(finish)
            .catch(() => undefined),
        SIGN_IN_WINDOW_MS
      );
    } catch (error) {
      codexWorkspaceSignIns.delete(configDir);
      throw error;
    }
  }

  // A session that is still being written runs in its terminal: continuing it elsewhere too
  // would have two agents editing the same folder, so the user confirms first.
  async function confirmIfRunning(suggestionId: string): Promise<boolean> {
    await context.refresh();
    const snapshot = await service.syncSettings();
    return (
      !(await context.continuity.isRunning(suggestionId, snapshot)) || context.confirmWarnings([{ key: 'warnSessionRunning', params: {} }])
    );
  }

  // Continuing onto an isolated Antigravity account replaces the active OS-keyring login,
  // so the user explicitly confirms before any credential change happens.
  async function confirmAntigravitySwitchForSuggestion(suggestionId: string): Promise<boolean> {
    const suggestion = context.view().suggestions?.find(entry => entry.id === suggestionId);
    if (suggestion?.target.providerId !== 'antigravity' || !suggestion.target.accountId) return true;
    const target = settings().accounts.find(a => a.id === suggestion.target.accountId && a.enabled && a.providerId === 'antigravity');
    if (!target?.configDir) return true;
    return context.confirm('switchAntigravityConfirm', 'suggestionContinueBtn');
  }

  function handoverRequest(request: unknown): HandoverRequest {
    const fields = options(request);
    const projectDir = optionalString(fields.projectDir);
    if (!projectDir) throw new AppError('folder_not_found');
    const targetModel = optionalString(fields.targetModel);
    const sessionProvider = optionalProvider(fields.sessionProvider);
    const sourceAccountId = optionalString(fields.sourceAccountId);
    let sessionSource: SessionSourceRef | null | undefined;
    if (fields.sessionSource === null) sessionSource = null;
    else if (fields.sessionSource !== undefined) {
      const source = options(fields.sessionSource);
      const id = requiredString(source.id);
      const version = requiredString(source.version);
      const accountId = optionalString(source.accountId);
      if (!/^[a-f0-9]{64}$/.test(id) || !/^[a-f0-9]{64}$/.test(version) || (sourceAccountId && accountId && sourceAccountId !== accountId))
        throw new AppError('invalid_argument');
      sessionSource = { id, version, ...(accountId ? { accountId } : {}) };
    }
    return {
      projectDir,
      fromProvider: parseProviderChoice(fields.fromProvider ?? AUTO),
      toProvider: parseProviderChoice(fields.toProvider ?? AUTO),
      sessionId: optionalString(fields.sessionId) ?? AUTO,
      ...(targetModel ? { targetModel } : {}),
      ...(sessionProvider ? { sessionProvider } : {}),
      ...(sourceAccountId ? { sourceAccountId } : {}),
      ...(sessionSource !== undefined ? { sessionSource } : {})
    };
  }

  function enabledAccount(providerId: ProviderId, accountId: unknown): Account {
    const account = settings().accounts.find(a => a.id === accountId && a.providerId === providerId && a.enabled);
    if (!account) throw new AppError('account_not_found');
    return account;
  }

  // The tool keeps one sign-in per folder, so a new account gets a new folder. It is named
  // "New account" until the sign-in finishes; then its e-mail names it. It stays pending until
  // then, and goes again if its sign-in closes without one.
  async function addProfileAccount(providerId: ProviderId, chooseWorkspace?: boolean): Promise<void> {
    if (!canAddAccount(providerId)) throw new AppError('invalid_provider');
    const workspace =
      providerId === 'codex' && !chooseWorkspace ? await codexDefaultWorkspace(homeDir, true).catch(() => undefined) : undefined;
    if (providerId === 'codex' && chooseWorkspace === false && !workspace) throw new AppError('invalid_argument');
    const used = new Set(settings().accounts.flatMap(a => (a.configDir ? [pathKey(a.configDir)] : [])));
    // A folder that cannot be inspected is not free: it may hold a sign-in.
    const isFree = async (dir: string): Promise<boolean> =>
      !used.has(pathKey(dir)) && !(await PROFILES[providerId].isSignedIn(dir).catch(() => true));
    const {
      label: _folderName,
      primary: _primary,
      ...profile
    } = PROFILES[providerId].account(await PROFILES[providerId].createFolder(homeDir, isFree), homeDir);
    await service.addPendingAccount({ ...profile, labelKey: 'newAccount' });
    // A sign-in that could not even be opened (the tool is missing) leaves nothing to wait for.
    await signIn(providerId, enabledAccount(providerId, profile.id), workspace).catch(async (error: unknown) => {
      await service.withdrawPendingAccount(profile.id);
      context.publish();
      throw error;
    });
  }

  // A switch restarts the app's services, which take a while to come back with the new sign-in;
  // which account it runs with is asked again as they do. Asking reads no quota.
  function followSwitch(): void {
    for (const ms of SWITCH_FOLLOW_UP_MS)
      context.setTimeout(() => {
        context.refresh('antigravity', { due: true }).catch(() => undefined);
      }, ms);
  }

  const resetBusy = new Set<string>();
  const resetAttempts = new Map<string, string>();

  return {
    snapshot: () => Promise.resolve(context.view()),
    refresh: async providerId => context.refresh(optionalProvider(providerId)),
    openReset: async value => {
      const key = requiredString(value);
      const alert = context.view().resetAlerts?.find(event => event.key === key);
      if (!alert) throw new AppError('invalid_argument');
      await context.openResetPage(`https://resetlanded.com/${alert.platform}`);
    },
    openClaudeUsage: async () => context.openClaudeUsage?.(),
    async resetCodexQuota(id, key) {
      const account = enabledAccount('codex', id);
      const live = service
        .snapshot()
        .providers.find(p => p.id === 'codex')
        ?.accounts.find(a => a.id === account.id);
      if (
        !account.configDir ||
        !live?.accountKey ||
        live.accountKey !== key ||
        !live.resetCredits ||
        !['ok', 'no_limits_reported'].includes(live.status) ||
        resetBusy.has(key)
      )
        return 'unavailable';
      resetBusy.add(key);
      try {
        if (!(await context.confirm('codexResetConfirm', 'codexUseReset'))) return 'canceled';
        const current = enabledAccount('codex', id);
        if (current.configDir !== account.configDir) return 'unavailable';
        const attempt = resetAttempts.get(key) ?? randomUUID();
        resetAttempts.set(key, attempt);
        const reset = await (context.resetCodexQuota ?? resetCodexQuota)(account.configDir, key, attempt);
        await context.refresh('codex', { fresh: true });
        resetAttempts.delete(key);
        return reset ? 'reset' : 'unavailable';
      } finally {
        resetBusy.delete(key);
      }
    },
    saveSettings: async patch => changeSettings(() => service.updateSettingsFrom(patch)),
    pin: async () => updateSettings({ pinned: !settings().pinned }),
    loginItem: () => Promise.resolve(context.loginItem.get()),
    setLoginItem: enabled => Promise.try(() => context.loginItem.set(requiredBoolean(enabled))),
    hide: () => {
      context.hideWindow();
      return Promise.resolve();
    },
    async dismissAccount(accountId) {
      await service.dismissAccount(accountId);
      return context.publish();
    },
    async exportSettings() {
      const file = await context.chooseFile('save', 'exportSettings', EXPORT_FILE_NAME);
      if (!file) return { status: 'canceled' };
      await writeFileAtomic(
        file,
        `${JSON.stringify(service.exportSettings(), null, 2)}
`
      );
      return { status: 'saved' };
    },
    async importSettings() {
      const file = await context.chooseFile('open', 'importSettings');
      if (!file) return { status: 'canceled' };
      const document = await readImport(file);
      await changeSettings(() => service.importSettings(document));
      return { status: 'imported' };
    },
    async resetSettings() {
      if (!(await context.confirm('resetSettingsConfirm', 'resetSettings'))) return context.view();
      return changeSettings(() => service.resetSettings());
    },
    diagnostics: () => collectDiagnostics(context.view(), context.probe, Date.now(), context.faults.list()),
    async copyDiagnostics() {
      await context.copyText(await diagnosticsReport());
    },
    async exportDiagnostics() {
      const file = await context.chooseFile('save', 'exportDiagnostics', DIAGNOSTICS_FILE_NAME);
      if (!file) return { status: 'canceled' };
      await writeFileAtomic(file, await diagnosticsReport());
      return { status: 'saved' };
    },
    dismissSettingsNotice: () =>
      Promise.try(() => {
        service.dismissSettingsNotice();
        return context.publish();
      }),
    async restoreDismissedAccounts() {
      await service.restoreDismissedAccounts();
      return context.refresh();
    },
    async signIn(providerId, accountId, useDefaultWorkspace) {
      if (!isProviderId(providerId)) throw new AppError('invalid_provider');
      const account = accountId === undefined ? undefined : enabledAccount(providerId, accountId);
      if (useDefaultWorkspace !== undefined && requiredBoolean(useDefaultWorkspace)) {
        if (providerId !== 'codex' || !account?.configDir || account.id === CODEX_DEFAULT_ACCOUNT_ID)
          throw new AppError('invalid_argument');
        const workspace = await codexDefaultWorkspace(homeDir, true);
        if (!workspace) throw new AppError('invalid_argument');
        await changeCodexWorkspace(account, account.configDir, workspace);
        return;
      }
      // An Antigravity account read only through the app has no sign-in of its own: it signs in
      // into a new folder, which becomes its own once the same e-mail is found there.
      if (providerId === 'antigravity' && account && !account.configDir) {
        // A sign-in already waiting is opened again, not doubled with a second folder.
        const waiting = settings().accounts.find(
          a => a.providerId === 'antigravity' && a.origin === 'pending' && a.enabled && a.configDir && (a.signInUntil ?? 0) > Date.now()
        );
        if (waiting) {
          await service.signInOpened(waiting.id);
          await signIn(providerId, waiting);
        } else await addProfileAccount(providerId);
        context.publish();
        return;
      }
      await signIn(providerId, account);
    },
    async addAccount(providerId, chooseWorkspace) {
      if (!isProviderId(providerId)) throw new AppError('invalid_provider');
      await addProfileAccount(providerId, chooseWorkspace === undefined ? undefined : requiredBoolean(chooseWorkspace));
      return context.publish();
    },
    async switchAntigravityAccount(accountId) {
      const id = requiredString(accountId);
      const account = enabledAccount('antigravity', id);
      if (!account.configDir) throw new AppError('account_not_found');
      // The device is already signed in as this profile: rewriting the keyring and restarting the hub would only disturb it.
      const live = service
        .snapshot()
        .providers.find(p => p.id === 'antigravity')
        ?.accounts.find(a => a.id === account.id);
      if (live?.activeLogin) return { status: 'already_active' };
      if (!(await context.confirm('switchAntigravityConfirm', 'switchAntigravityBtn'))) return { status: 'canceled' };
      const result = await agySwitch.switchAccount(account, runsWithListedAccount(service.snapshot()));
      await agySwitch.refreshBackup?.();
      // The keyring holds this account now: a second click on it, or one on the account just left,
      // must not act on the app's old sign-in while its services come back.
      service.markSwitched(account.id);
      context.publish();
      followSwitch();
      return { status: 'switched', hubRestarted: result.hubRestarted };
    },
    async restoreAntigravityAccount() {
      if (!(await context.confirm('restoreAntigravityConfirm', 'restoreAntigravityBtn'))) return { status: 'canceled' };
      const result = await agySwitch.restoreBackup();
      await agySwitch.refreshBackup?.();
      followSwitch();
      return { status: 'restored', hubRestarted: result.hubRestarted };
    },
    async launchClaude(accountId) {
      await service.syncSettings();
      enabledAccount('claude', accountId);
      const projectDir = await context.chooseDirectory('chooseProjectFolder');
      if (!projectDir) return { status: 'canceled' };
      const current = await service.syncSettings();
      if (!(await context.confirmWarnings(await launchWarnings(current, enabledAccount('claude', accountId), { projectDir }))))
        return { status: 'canceled' };
      const { accounts } = (await service.syncSettings()).settings;
      const account = enabledAccount('claude', accountId);
      await launchTool({ providerId: 'claude', account, cwd: projectDir, dataDir, title: APP_NAME, platform, spawnProcess, accounts });
      return { status: 'launched' };
    },
    async getModels() {
      await refreshCursorModels({ cacheDir: dataDir });
      await service.syncSettings();
      return discoverModels({ homeDir, cacheDir: dataDir, accounts: settings().accounts });
    },
    // The quota is read first, as the launch reads it: a reading older than a few minutes is not
    // verified, and the preview would pass over every tool read before then.
    async previewSmartLaunch() {
      await context.refresh();
      return previewSmartLaunch(await service.syncSettings());
    },
    async smartLaunch() {
      const projectDir = await context.chooseDirectory('chooseProjectFolder');
      if (!projectDir) return { status: 'canceled' };
      const refreshed = await context.refresh();
      const current = { ...refreshed, settings: (await service.syncSettings()).settings };
      return { status: 'launched', ...(await smartLaunch(projectDir, current, launchContext)) };
    },
    async listSessions(request) {
      const { providerId, projectDir } = options(request);
      await service.syncSettings();
      return listSessions(
        parseProviderChoice(providerId ?? AUTO),
        requiredString(projectDir),
        sessionSources(homeDir, settings().accounts)
      );
    },
    async continueWork(suggestionId) {
      const id = requiredString(suggestionId);
      if (!(await confirmIfRunning(id))) return { status: 'canceled' };
      if (!(await confirmAntigravitySwitchForSuggestion(id))) return { status: 'canceled' };
      const result = await context.continuity.accept(id, await service.syncSettings());
      if (result.switchedAntigravity) {
        await agySwitch.refreshBackup?.();
        await context.refresh('antigravity', { fresh: true }).catch(() => undefined);
      }
      context.publish();
      return { status: 'continued', ...result };
    },
    transitions: () => Promise.resolve(context.continuity.transitions()),
    async retryTransition(transitionId) {
      const id = requiredString(transitionId);
      const record = context.continuity.transitions().find(r => r.id === id);
      if (record?.status !== 'failed') throw new AppError('suggestion_expired');
      if (!(await confirmIfRunning(record.suggestionId))) return { status: 'canceled' };
      if (!(await confirmAntigravitySwitchForSuggestion(record.suggestionId))) return { status: 'canceled' };
      const result = await context.continuity.retry(id, await service.syncSettings());
      if (result.switchedAntigravity) {
        await agySwitch.refreshBackup?.();
        await context.refresh('antigravity', { fresh: true }).catch(() => undefined);
      }
      context.publish();
      return { status: 'continued', ...result };
    },
    dismissSuggestion: suggestionId =>
      Promise.try(() => {
        context.continuity.dismiss(requiredString(suggestionId));
        return context.publish();
      }),
    history: () => {
      const accounts = service.snapshot().providers.flatMap(p => p.accounts);
      return Promise.resolve(
        context.history.series(
          accounts.map(a => a.id),
          accounts
        )
      );
    },
    tokenUsage: () => context.tokenUsage.read(service.snapshot().providers.flatMap(p => p.accounts)),
    openUpdate: () =>
      Promise.try(() => {
        context.openUpdate();
      }),
    // Turning update checks off also turns off installing them.
    async downloadUpdate() {
      if ((await service.syncSettings()).settings.checkUpdates) await context.installer.download();
    },
    async installUpdate() {
      if ((await service.syncSettings()).settings.checkUpdates) context.installer.install();
    },
    fitHeight: height =>
      Promise.try(() => {
        context.fitHeight(requiredNumber(height));
      }),
    selectDirectory: async request => context.chooseDirectory('chooseProjectFolder', optionalString(options(request).defaultPath)),
    defaultProjectDir: () => Promise.resolve(homeDir),
    previewHandover: async request => previewHandover(handoverRequest(request), await service.syncSettings(), launchContext),
    executeHandover: async request => executeHandover(handoverRequest(request), await service.syncSettings(), launchContext)
  };
}
