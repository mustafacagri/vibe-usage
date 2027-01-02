import {
  AUTO,
  AUTO_CONTINUE,
  AUTOMATION_MODES,
  canAddAccount,
  displayOrder,
  durationLabel,
  DURATION_MS,
  INHERIT,
  isProfileProvider,
  LOW_QUOTA_RANGE,
  MINUTES,
  normalizeProviderOrder,
  PROVIDER_IDS,
  providerById,
  ACCOUNT_READ_MINUTES,
  REFRESH_INTERVAL_SECONDS,
  type AddableProviderId,
  type Provider,
  type ProviderId,
  visibleProviders,
  WORK_PROVIDER_IDS
} from '../shared/catalog.ts';
import {
  compactLines,
  displayAccounts,
  defaultShownAccount,
  isCodexBusinessPlan,
  isCodexHome,
  isLowQuota,
  isSignedOut,
  moveAccount,
  needsSignIn,
  primaryFirst,
  orderWindowsByCadence,
  toolCannotStart,
  cadenceMinutes,
  limitGroupKey,
  pausedBy,
  standInWindow,
  visibleAccountWindows,
  type CompactLine,
  type CompactNote
} from '../shared/account-state.ts';
import {
  describeAccountMessage,
  describeCode,
  describeWindow,
  formatAccountName,
  formatAge,
  formatDate,
  formatDuration,
  formatFreshness,
  formatPercent,
  gridTimes,
  hasOwnName,
  LAUNCH_MESSAGES,
  statusTextKey,
  SUGGESTION_BUTTONS,
  successorName,
  toolLabel,
  type FormatContext,
  type WindowView
} from '../shared/format.ts';
import {
  DEFAULT_LANGUAGE,
  hasKey,
  isLanguage,
  LOCALES,
  SUPPORTED_LANGUAGES,
  translate,
  type Language,
  type MessageKey,
  type Params
} from '../shared/i18n/index.ts';
import { createPreviewState } from '../shared/preview-state.ts';
import type {
  ContinueOutcome,
  Envelope,
  HandoverPreview,
  HandoverRequest,
  ModelCatalog,
  SessionSummary,
  SettingsPatch,
  SmartLaunchPreview,
  VibeApi,
  VibeBridge
} from '../shared/ipc.ts';
import type {
  Account,
  AutoContinue,
  AutomationMode,
  Diagnostics,
  MeasuredAccount,
  ProjectPreference,
  ProviderState,
  ProviderStatus,
  Fault,
  PassedOver,
  QuotaWindow,
  ResetAlert,
  SettingsNotice,
  AccountTokens,
  ServiceIssue,
  Snapshot,
  Suggestion,
  TokenTotals,
  TransitionRecord,
  UpdateInfo,
  UpdateInstall,
  UpdateUnsupportedReason
} from '../shared/types.ts';

declare global {
  interface Window {
    readonly vibe: VibeBridge;
  }
}

// A toast stays long enough to be read (about 16 characters a second), within these bounds.
const TOAST_MS = { min: 5000, perCharacter: 60, max: 20000 };
const SETTINGS_MESSAGE_MS = 4000;
// Countdowns and ages are relative to now; re-render this often between snapshots.
const CLOCK_TICK_MS = 30 * DURATION_MS.SECOND;
const BYTES_PER_MEGABYTE = 1024 * 1024;
const SHORT_ID_LENGTH = 8;
const SERVICE_STATUS_TEXT = {
  degraded_performance: 'serviceDegraded',
  partial_outage: 'servicePartial',
  major_outage: 'serviceMajor'
} as const satisfies Record<ServiceIssue['status'], MessageKey>;

const STATUS_TEXT: Partial<Record<ProviderStatus, MessageKey>> = {
  pending: 'reading',
  ok: 'live',
  stale: 'refreshFailed',
  auth_missing: 'noSession'
};
const DETAILS_SECTION = 'details';
// The folded sections of a provider card, by class; an open one stays open across renders.
const CARD_SECTIONS = { history: 'history', tokens: 'tokens' } as const;
type CardSection = (typeof CARD_SECTIONS)[keyof typeof CARD_SECTIONS];
// What a toast says once a tool started, by how it started.
// Room below the last row of the compact view.
const COMPACT_BOTTOM_PADDING = 12;
const AUTO_CONTINUE_LABELS: Readonly<Record<AutoContinue, MessageKey>> = {
  off: 'autoContinueOff',
  accounts: 'autoContinueAccounts',
  tools: 'autoContinueTools'
};
const RETURN_TO_PRIMARY_LABELS: Readonly<Record<AutomationMode, MessageKey>> = {
  off: 'returnToPrimaryOff',
  ask: 'returnToPrimaryAsk',
  auto: 'returnToPrimaryAuto'
};
const REOPEN_AFTER_RESTART_LABELS: Readonly<Record<AutomationMode, MessageKey>> = {
  off: 'reopenAfterRestartOff',
  ask: 'reopenAfterRestartAsk',
  auto: 'reopenAfterRestartAuto'
};
const DEFAULT_QUIET_HOURS = { start: '22:00', end: '07:00' };
// A field with nothing to show, in any language.
const NO_VALUE = '—';
const PROJECT_AUTO_CONTINUE: readonly (readonly [ProjectPreference['autoContinue'], MessageKey])[] = [
  [INHERIT, 'projectAutoInherit'],
  ...AUTO_CONTINUE.map(value => [value, AUTO_CONTINUE_LABELS[value]] as const)
];
const UNSUPPORTED_UPDATE: Readonly<Record<UpdateUnsupportedReason, MessageKey>> = {
  unpackaged: 'updateUnsupportedUnpackaged',
  portable: 'updateUnsupportedPortable',
  unsigned: 'updateUnsupportedUnsigned',
  platform: 'updateUnsupportedPlatform'
};
const NOTICE_TEXT: Readonly<Record<SettingsNotice, MessageKey>> = {
  recovered: 'settingsNoticeRecovered',
  unrecoverable: 'settingsNoticeUnrecoverable',
  future: 'settingsNoticeFuture'
};
const TRANSITION_STATUS: Readonly<Record<TransitionRecord['status'], MessageKey>> = {
  offered: 'transitionOffered',
  dispatching: 'transitionDispatching',
  dispatched: 'transitionDispatched',
  failed: 'transitionFailed',
  interrupted: 'transitionInterrupted',
  dismissed: 'transitionDismissed'
};

// Envelopes are unwrapped in the renderer's own realm so error codes and params are never
// dropped by Electron's contextBridge when cloning rejected Errors.
async function unwrap<T>(pending: Promise<Envelope<T>>): Promise<T> {
  const result = await pending;
  if (result.ok) return result.value;
  throw Object.assign(new Error(result.error.code), result.error);
}

const bridgeMethod =
  <Args extends unknown[], Result>(fn: (...args: Args) => Promise<Envelope<Result>>) =>
  (...args: Args): Promise<Result> =>
    unwrap(fn(...args));

function createVibeClient(bridge: VibeBridge): VibeApi {
  return {
    platform: bridge.platform,
    onSnapshot: callback => bridge.onSnapshot(callback),
    snapshot: bridgeMethod(bridge.snapshot),
    refresh: bridgeMethod(bridge.refresh),
    resetCodexQuota: bridgeMethod(bridge.resetCodexQuota),
    openClaudeUsage: bridgeMethod(bridge.openClaudeUsage),
    openReset: bridgeMethod(bridge.openReset),
    saveSettings: bridgeMethod(bridge.saveSettings),
    pin: bridgeMethod(bridge.pin),
    loginItem: bridgeMethod(bridge.loginItem),
    setLoginItem: bridgeMethod(bridge.setLoginItem),
    hide: bridgeMethod(bridge.hide),
    dismissAccount: bridgeMethod(bridge.dismissAccount),
    exportSettings: bridgeMethod(bridge.exportSettings),
    importSettings: bridgeMethod(bridge.importSettings),
    resetSettings: bridgeMethod(bridge.resetSettings),
    dismissSettingsNotice: bridgeMethod(bridge.dismissSettingsNotice),
    diagnostics: bridgeMethod(bridge.diagnostics),
    copyDiagnostics: bridgeMethod(bridge.copyDiagnostics),
    exportDiagnostics: bridgeMethod(bridge.exportDiagnostics),
    restoreDismissedAccounts: bridgeMethod(bridge.restoreDismissedAccounts),
    signIn: bridgeMethod(bridge.signIn),
    addAccount: bridgeMethod(bridge.addAccount),
    switchAntigravityAccount: bridgeMethod(bridge.switchAntigravityAccount),
    restoreAntigravityAccount: bridgeMethod(bridge.restoreAntigravityAccount),
    launchClaude: bridgeMethod(bridge.launchClaude),
    getModels: bridgeMethod(bridge.getModels),
    previewSmartLaunch: bridgeMethod(bridge.previewSmartLaunch),
    smartLaunch: bridgeMethod(bridge.smartLaunch),
    listSessions: bridgeMethod(bridge.listSessions),
    selectDirectory: bridgeMethod(bridge.selectDirectory),
    defaultProjectDir: bridgeMethod(bridge.defaultProjectDir),
    previewHandover: bridgeMethod(bridge.previewHandover),
    executeHandover: bridgeMethod(bridge.executeHandover),
    continueWork: bridgeMethod(bridge.continueWork),
    dismissSuggestion: bridgeMethod(bridge.dismissSuggestion),
    history: bridgeMethod(bridge.history),
    tokenUsage: bridgeMethod(bridge.tokenUsage),
    transitions: bridgeMethod(bridge.transitions),
    retryTransition: bridgeMethod(bridge.retryTransition),
    openUpdate: bridgeMethod(bridge.openUpdate),
    downloadUpdate: bridgeMethod(bridge.downloadUpdate),
    installUpdate: bridgeMethod(bridge.installUpdate),
    fitHeight: bridgeMethod(bridge.fitHeight)
  };
}

const vibe = createVibeClient(window.vibe);

// The element for `selector`; a missing or differently typed element is a bug in index.html.
function $<T extends Element>(selector: string, type: abstract new () => T): T {
  const node = document.querySelector(selector);
  if (!(node instanceof type)) throw new Error(`${selector} is not a ${type.name}`);
  return node;
}

// The elements for `selector` that are of `type`, under `root`.
const $$ = <T extends Element>(selector: string, type: abstract new () => T, root: ParentNode = document): T[] =>
  [...root.querySelectorAll(selector)].filter((node): node is T => node instanceof type);

const ui = {
  toast: $('#toast', HTMLElement),
  settingsMessage: $('#settings-message', HTMLElement),
  providers: $('#providers', HTMLElement),
  overallStatus: $('#overall-status', HTMLElement),
  refresh: $('#refresh', HTMLButtonElement),
  pin: $('#pin', HTMLButtonElement),
  hide: $('#hide', HTMLButtonElement),
  refreshLabel: $('#refresh-label', HTMLElement),
  platformLabel: $('#platform-label', HTMLElement),
  settingsButton: $('#settings-button', HTMLButtonElement),
  settingsDialog: $('#settings-dialog', HTMLDialogElement),
  language: $('#language-select', HTMLSelectElement),
  openAtLoginRow: $('#open-at-login-row', HTMLElement),
  openAtLogin: $('#open-at-login', HTMLInputElement),
  notifications: $('#notifications', HTMLInputElement),
  notificationsLabel: $('#notifications-label', HTMLElement),
  compareAccounts: $('#compare-accounts', HTMLInputElement),
  checkUpdates: $('#check-updates', HTMLInputElement),
  appVersion: $('#app-version', HTMLElement),
  checkServiceStatus: $('#check-service-status', HTMLInputElement),
  startIdleWindows: $('#start-idle-windows', HTMLInputElement),
  startHiddenGroups: $('#start-hidden-groups', HTMLInputElement),
  lowQuota: $('#low-quota', HTMLSelectElement),
  quietHours: $('#quiet-hours', HTMLInputElement),
  quietHoursTimes: $('#quiet-hours-times', HTMLElement),
  quietStart: $('#quiet-start', HTMLInputElement),
  quietEnd: $('#quiet-end', HTMLInputElement),
  projectPreferences: $('#project-preferences', HTMLElement),
  addProject: $('#add-project', HTMLButtonElement),
  transitionsButton: $('#transitions-button', HTMLButtonElement),
  transitionsDialog: $('#transitions-dialog', HTMLDialogElement),
  transitionsList: $('#transitions-list', HTMLElement),
  diagnosticsButton: $('#diagnostics-button', HTMLButtonElement),
  diagnosticsDialog: $('#diagnostics-dialog', HTMLDialogElement),
  diagnosticsList: $('#diagnostics-list', HTMLElement),
  diagnosticsCopy: $('#diagnostics-copy', HTMLButtonElement),
  diagnosticsExport: $('#diagnostics-export', HTMLButtonElement),
  exportSettings: $('#export-settings', HTMLButtonElement),
  importSettings: $('#import-settings', HTMLButtonElement),
  resetSettings: $('#reset-settings', HTMLButtonElement),
  settingsNotice: $('#settings-notice', HTMLElement),
  settingsNoticeText: $('#settings-notice-text', HTMLElement),
  settingsNoticeAction: $('#settings-notice-action', HTMLButtonElement),
  autoContinue: $('#auto-continue', HTMLElement),
  returnToPrimary: $('#return-to-primary', HTMLElement),
  reopenAfterRestart: $('#reopen-after-restart', HTMLElement),
  compactButton: $('#compact-button', HTMLButtonElement),
  resetAlerts: $('#reset-alerts', HTMLElement),
  suggestions: $('#suggestions', HTMLElement),
  updateBanner: $('#update-banner', HTMLElement),
  updateText: $('#update-text', HTMLElement),
  updateOpen: $('#update-open', HTMLButtonElement),
  updateInstall: $('#update-install', HTMLButtonElement),
  updateDismiss: $('#update-dismiss', HTMLButtonElement),
  updateNote: $('#update-note', HTMLElement),
  interval: $('#interval', HTMLSelectElement),
  providerOrder: $('#provider-order', HTMLElement),
  accountSettings: $('#account-settings', HTMLElement),
  restoreAccounts: $('#restore-accounts', HTMLElement),
  settingsTabs: [...document.querySelectorAll<HTMLButtonElement>('.settings-tab')],
  handoverButton: $('#handover-btn', HTMLButtonElement),
  handoverDialog: $('#handover-dialog', HTMLDialogElement),
  handoverProject: $('#handover-project-input', HTMLInputElement),
  handoverBrowse: $('#handover-browse-btn', HTMLButtonElement),
  handoverFrom: $('#handover-from', HTMLSelectElement),
  handoverSession: $('#handover-session-select', HTMLSelectElement),
  handoverTo: $('#handover-to', HTMLSelectElement),
  handoverModelField: $('#handover-model-field', HTMLElement),
  handoverModel: $('#handover-model', HTMLSelectElement),
  handoverCancel: $('#handover-cancel-btn', HTMLButtonElement),
  handoverPreviewButton: $('#handover-preview-btn', HTMLButtonElement),
  handoverPreviewBox: $('#handover-preview-box', HTMLElement),
  handoverPreviewSummary: $('#handover-preview-summary', HTMLElement),
  handoverPreview: $('#handover-preview', HTMLElement),
  handoverExecute: $('#handover-execute-btn', HTMLButtonElement),
  smartButton: $('#smart-launch-btn', HTMLButtonElement),
  smartDialog: $('#smart-launch-dialog', HTMLDialogElement),
  smartProvider: $('#sl-provider', HTMLElement),
  smartQuota: $('#sl-quota', HTMLElement),
  smartModel: $('#sl-model', HTMLElement),
  smartReason: $('#sl-reason', HTMLElement),
  smartPassed: $('#sl-passed', HTMLUListElement),
  smartCancel: $('#sl-cancel-btn', HTMLButtonElement),
  smartConfirm: $('#sl-confirm-btn', HTMLButtonElement)
};

let language: Language = DEFAULT_LANGUAGE;
let state: Snapshot | null = null;
let models: ModelCatalog | null = null;
let handoverProjectDir = '';
// What the user last previewed; execution hands over exactly that, and any change clears it.
const handoverPreview = createPreviewState<HandoverRequest, HandoverPreview>(request => JSON.stringify(request));
const handoverSources = new Map<string, SessionSummary>();
// Only the latest session request may fill the list; slower earlier answers are dropped.
let sessionRequest = 0;
let modelRequest = 0;
const selectedAccount = new Map<ProviderId, string>();
// The last history read, so a rebuilt card draws its charts at once and then updates them.
let history: Awaited<ReturnType<VibeApi['history']>> | null = null;
// The last token read, so an opened card shows it at once and then updates it.
let tokenUsage: Awaited<ReturnType<VibeApi['tokenUsage']>> | null = null;
// Cards left as they are while the user works a control in them (see renderCards).
let cardsStale = false;
let toastTimer: number | undefined;
let settingsMessageTimer: number | undefined;

const t = (key: MessageKey, params?: Params): string => translate(language, key, params);
const format = (): FormatContext => ({ t, locale: language, now: Date.now() });
const accountName = (account: Account): string => formatAccountName(account, t);
const providerLabel = (id: ProviderId): string => `${providerById(id).glyph} ${providerById(id).name}`;
const describe = (code: string, params?: Params): string => describeCode(code, t, params);

// The snapshot every view renders; views open only after the first one arrived.
function current(): Snapshot {
  if (!state) throw new Error('no snapshot yet');
  return state;
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function option(value: string, text: string): HTMLOptionElement {
  const node = element('option', '', text);
  node.value = value;
  return node;
}

// A refresh interval to the second (90 s is not "2m"), in the window's language.
const formatInterval = (seconds: number, style: 'long' | 'narrow'): string =>
  new Intl.DurationFormat(language, { style }).format({ minutes: Math.floor(seconds / 60), seconds: seconds % 60 });

// The offered choices with the saved value among them, in order: one set in an imported file
// shows as itself rather than as another choice.
const withSaved = (choices: readonly number[], saved: number): number[] => [...new Set([...choices, saved])].sort((a, b) => a - b);

// A tool's model choices: its default, the models it offers, and the saved one when the tool no
// longer lists it (it shows as itself, and stays chosen, rather than as the default).
const modelChoices = (available: readonly string[], saved: string | undefined): (readonly [string, string])[] => [
  ['', t('toolDefault')],
  ...[...available, ...(saved && !available.includes(saved) ? [saved] : [])].map(m => [m, m] as const)
];

function fillSelect(select: HTMLSelectElement, entries: readonly (readonly [string, string])[], value?: string): void {
  select.replaceChildren(...entries.map(([key, text]) => option(key, text)));
  if (value !== undefined && entries.some(([key]) => key === value)) select.value = value;
}

// A toast is a popover: shown again each time, it goes on top of the top layer, above an open
// dialog and its backdrop, which would otherwise cover it. A click closes it.
function toast(message: string): void {
  ui.toast.textContent = message;
  if (ui.toast.matches(':popover-open')) ui.toast.hidePopover();
  ui.toast.showPopover();
  clearTimeout(toastTimer);
  const shownMs = Math.min(TOAST_MS.max, Math.max(TOAST_MS.min, message.length * TOAST_MS.perCharacter));
  toastTimer = window.setTimeout(() => {
    ui.toast.hidePopover();
  }, shownMs);
}
ui.toast.addEventListener('click', () => {
  clearTimeout(toastTimer);
  ui.toast.hidePopover();
});

function showSettingsMessage(message: string): void {
  ui.settingsMessage.textContent = message;
  clearTimeout(settingsMessageTimer);
  settingsMessageTimer = window.setTimeout(() => {
    ui.settingsMessage.textContent = '';
  }, SETTINGS_MESSAGE_MS);
}

// Errors from the main process carry the code and params of its error envelope.
const isCodedError = (error: unknown): error is { code: string; params?: Params } =>
  error instanceof Error && 'code' in error && typeof error.code === 'string';

// The message of a failed action. One the app did not foresee says no more than that, so it
// says where its details are kept.
function errorMessage(error: unknown): string {
  if (!isCodedError(error)) return `${describe('unexpected')} ${t('unexpectedDetails')}`;
  const message = describe(error.code, error.params);
  return error.code === 'unexpected' ? `${message} ${t('unexpectedDetails')}` : message;
}

// Runs a user action; a failure is shown as a toast with the error's message.
async function action(task: () => Promise<unknown>): Promise<void> {
  try {
    await task();
  } catch (error) {
    toast(errorMessage(error));
  }
}

const onClick = (button: HTMLElement, task: () => Promise<unknown>): void => {
  button.addEventListener('click', () => void action(task));
};
// A button that starts something outside the window stays disabled until its task is done: a
// sign-in or launch can take seconds to show, and a second click would start it again (a second
// sign-in folder, a second terminal). Not for one whose newer click replaces the last (a preview).
const onStart = (button: HTMLElement, task: () => Promise<unknown>): void => {
  button.addEventListener('click', () => {
    if (button.getAttribute('aria-busy') === 'true') return;
    button.setAttribute('aria-busy', 'true');
    if (button instanceof HTMLButtonElement) button.disabled = true;
    void action(task).finally(() => {
      button.removeAttribute('aria-busy');
      if (button instanceof HTMLButtonElement) button.disabled = false;
    });
  });
};
const onChange = (control: HTMLElement, task: () => Promise<unknown>): void => {
  control.addEventListener('change', () => void action(task));
};

// Opens the dialog as soon as `render` has put in what it has at hand; what takes longer (models
// that may be fetched, sessions read from disk) fills in while the dialog is open, so a click
// never looks unanswered.
async function openDialog(dialog: HTMLDialogElement, render: () => Promise<void>): Promise<void> {
  const rendering = render();
  // The compact window is only as tall as its rows: it grows as far as it may for the dialog,
  // and fits its rows again once the dialog closes (see the dialogs' close listener).
  if (current().settings.compact) {
    compactHeight = 0;
    void action(() => vibe.fitHeight(window.screen.availHeight));
  }
  dialog.showModal();
  await rendering;
}

// What a list shows while its content is on the way.
const loadingNote = (tag: 'p' | 'li' = 'p'): HTMLElement => element(tag, 'help', t('reading'));

function applyStaticText(): void {
  for (const node of $$('[data-i18n]', HTMLElement)) node.textContent = staticText(node.dataset.i18n);
  for (const node of $$('[data-i18n-title]', HTMLElement)) node.title = staticText(node.dataset.i18nTitle);
  for (const node of $$('[data-i18n-aria]', HTMLElement)) node.setAttribute('aria-label', staticText(node.dataset.i18nAria));
}

// Keys written in index.html; an unknown one renders as itself so the UI check catches it.
const staticText = (key = ''): string => (hasKey(key) ? t(key) : key);

async function getModels(): Promise<ModelCatalog> {
  models ??= await vibe.getModels();
  return models;
}

// ---------------------------------------------------------------- quota cards

// The bar of what is left, for the eye and for assistive technology.
function quotaBar(percent: number, label: string): HTMLElement {
  const track = element('div', 'track');
  const fill = element('div', 'fill');
  fill.style.setProperty('--quota', String(percent));
  track.append(fill);
  track.setAttribute('role', 'progressbar');
  track.setAttribute('aria-label', label);
  track.setAttribute('aria-valuenow', String(percent));
  track.setAttribute('aria-valuemin', '0');
  track.setAttribute('aria-valuemax', '100');
  return track;
}

// The spending limits, folded away under the account's quota.
function spendingDetails(rows: readonly HTMLElement[]): HTMLElement {
  const details = element('details', 'spending');
  details.append(element('summary', '', t('spendingDetails')), ...rows);
  return details;
}

// A limit's name, with its model group when it has one ("Fable · Weekly").
function limitLabel(window: QuotaWindow): string {
  const label = describeWindow(window, format()).label;
  return window.scope ? `${window.scope} · ${label}` : label;
}

function pausedNote(window: QuotaWindow, account: MeasuredAccount): string | null {
  // An idle Codex 5h allowance cannot start while the same account's week is exhausted.
  const blocked =
    account.providerId === 'codex' && account.status === 'ok' && window.startsOnUse && cadenceMinutes(window) === MINUTES.FIVE_HOURS
      ? account.windows.find(
          w =>
            w.scope === window.scope &&
            w.section !== 'details' &&
            !w.stale &&
            cadenceMinutes(w) === MINUTES.WEEK &&
            w.remainingPercent === 0 &&
            Date.parse(w.resetsAt ?? '') > Date.now()
        )
      : undefined;
  const spent = blocked ?? pausedBy(window, account.windows);
  return spent ? t('pausedUntilReset', { label: describeWindow(spent, format()).label }) : null;
}

// The place of a limit an account has no number for: why, in a quiet dashed box.
function gapCell(note: string, account: MeasuredAccount): HTMLElement {
  const cell = element('div', 'quota missing');
  cell.classList.toggle('codex-selected', matchesCodexLogin(account));
  cell.append(element('span', 'quota-note', note));
  return cell;
}

// One limit of one account: what is left, when it resets, the bar, and when it runs out at this
// pace. `label` names the limit when the cell stands alone. Compared, the column names the
// account; the bar names it too (`owner`) for screen readers.
function quotaCell(window: QuotaWindow, account: MeasuredAccount, label?: string, owner?: string): HTMLElement {
  const paused = pausedNote(window, account);
  if (paused) {
    const cell = gapCell(paused, account);
    if (label) cell.prepend(element('span', 'quota-label', label));
    return cell;
  }
  const view = describeWindow(window, { ...format(), account });
  const low = isLowQuota(view.percent, current().settings.lowQuotaPercent);
  const inUse = isActiveAntigravity(providerById(account.providerId), account);
  // An old number stays readable but quieter; how old it is, the card's last line says, and the box's tooltip.
  const cell = element('div', ['quota', low ? 'low' : '', inUse ? 'in-use' : '', view.freshness ? 'stale' : ''].filter(Boolean).join(' '));
  cell.classList.toggle('codex-selected', matchesCodexLogin(account));
  if (view.freshness) cell.title = view.freshness;
  if (label) {
    const name = element('span', 'quota-label', label);
    name.title = label;
    cell.append(name);
  }
  const line = element('div', 'quota-line');
  line.append(element('span', 'quota-value', view.value));
  const reset = resetNode(window, view);
  if (reset) line.append(reset);
  cell.append(line);
  if (view.percent !== null) cell.append(quotaBar(view.percent, label ?? (owner ? `${owner} · ${view.label}` : view.label)));
  if (view.note) cell.append(descriptionNode(view.note));
  const runsOutInMs = runsOutIn(window, view);
  if (runsOutInMs > 0) cell.append(element('div', 'quota-forecast', t('forecastOutIn', { time: formatDuration(runsOutInMs, language) })));
  return cell;
}

// The countdown alone: the date it falls on is the tooltip.
function resetNode(window: QuotaWindow, view: WindowView): HTMLElement | null {
  const resetMs = window.resetsAt ? Date.parse(window.resetsAt) - Date.now() : NaN;
  if (view.reset && resetMs > 0) {
    const reset = element('span', 'quota-reset', formatDuration(resetMs, language));
    reset.title = [view.reset, view.resetAt].filter(Boolean).join(' · ');
    return reset;
  }
  if (!window.startsOnUse) return null;
  // Not started: its clock runs from the account's next use, so there is nothing to count down.
  const reset = element('span', 'quota-reset', t('notStarted'));
  reset.title = view.reset;
  return reset;
}

function descriptionNode(note: string): HTMLElement {
  const node = element('div', 'quota-description', note);
  node.title = note;
  return node;
}

// How long the window lasts at this pace; NaN or not above zero: no forecast.
const runsOutIn = (window: QuotaWindow, view: WindowView): number =>
  view.percent !== null && window.exhaustsAt ? Date.parse(window.exhaustsAt) - Date.now() : NaN;

// ------------------------------------------------- 5-hour and weekly in one box

// A tool's 5-hour and weekly limits of one model group, for the tools Settings lists in
// combinedLimits: one box per account, the 5-hour part over the weekly one.
interface LimitPair {
  short: QuotaWindow;
  week: QuotaWindow;
}
type LimitRow = QuotaWindow | LimitPair;
const isPair = (row: LimitRow): row is LimitPair => 'week' in row;

function pairRows(providerId: ProviderId, limits: readonly QuotaWindow[]): LimitRow[] {
  if (!current().settings.combinedLimits.includes(providerId)) return [...limits];
  const of = (minutes: number) => (w: QuotaWindow) => cadenceMinutes(w) === minutes;
  const used = new Set<QuotaWindow>();
  const rows: LimitRow[] = [];
  for (const window of limits) {
    if (used.has(window)) continue;
    const short = of(MINUTES.FIVE_HOURS)(window);
    const partner =
      short || of(MINUTES.WEEK)(window)
        ? limits.find(w => w !== window && !used.has(w) && w.scope === window.scope && of(short ? MINUTES.WEEK : MINUTES.FIVE_HOURS)(w))
        : undefined;
    if (partner) {
      used.add(partner);
      rows.push(short ? { short: window, week: partner } : { short: partner, week: window });
    } else rows.push(window);
  }
  return rows;
}

// "5 hours · Weekly", after the model group when it has one.
function rowLabel(row: LimitRow): string {
  if (!isPair(row)) return limitLabel(row);
  const { label: short } = describeWindow(row.short, format());
  const { label: week } = describeWindow(row.week, format());
  return [row.short.scope, short, week].filter(Boolean).join(' · ');
}

// The weekly limit is spent and resets later: the box says only when.
function spentWeekMs(week: QuotaWindow, account: MeasuredAccount): number {
  const view = describeWindow(week, { ...format(), account });
  const resetMs = week.resetsAt ? Date.parse(week.resetsAt) - Date.now() : NaN;
  return view.percent === 0 && resetMs > 0 ? resetMs : NaN;
}

// One of the two parts: what is left (the forecast beside it, in short), the countdown, the bar.
function pairPart(window: QuotaWindow | undefined, account: MeasuredAccount, tag: MessageKey, owner?: string): HTMLElement {
  const part = element('div', tag === 'tagWeekly' ? 'quota-part week' : 'quota-part');
  const paused = window ? pausedNote(window, account) : missingNote(account);
  if (!window || paused) {
    part.append(element('span', 'quota-note', paused ?? missingNote(account)));
    return part;
  }
  const view = describeWindow(window, { ...format(), account });
  part.classList.toggle('low', isLowQuota(view.percent, current().settings.lowQuotaPercent));
  part.classList.toggle('stale', !!view.freshness);
  const line = element('div', 'quota-line');
  const value = element('span', 'quota-value');
  value.append(element('span', 'quota-tag', t(tag)), view.value);
  const runsOutInMs = runsOutIn(window, view);
  if (runsOutInMs > 0) {
    const forecast = t('forecastOutIn', { time: formatDuration(runsOutInMs, language) });
    const node = element('span', 'quota-inline-forecast', `~${formatDuration(runsOutInMs, language)}`);
    node.title = forecast;
    value.append(node);
  }
  line.append(value);
  const reset = resetNode(window, view);
  if (reset) line.append(reset);
  part.append(line);
  if (view.percent !== null) part.append(quotaBar(view.percent, owner ? `${owner} · ${view.label}` : view.label));
  if (view.note) part.append(descriptionNode(view.note));
  return part;
}

function pairCell(row: LimitPair, account: MeasuredAccount, label?: string, owner?: string): HTMLElement {
  const windows = shownWindows(account);
  const short = windows.find(w => w.id === row.short.id);
  const week = windows.find(w => w.id === row.week.id);
  if (!short && !week) {
    const cell = gapCell(missingNote(account), account);
    if (label) cell.prepend(element('span', 'quota-label', label));
    return cell;
  }
  const cell = element('div', 'quota quota-pair');
  cell.classList.toggle('codex-selected', matchesCodexLogin(account));
  cell.classList.toggle('in-use', isActiveAntigravity(providerById(account.providerId), account));
  if (account.status === 'stale') cell.title = formatFreshness(account.fetchedAt, 'stale', { ...format(), account });
  if (label) {
    const name = element('span', 'quota-label', label);
    name.title = label;
    cell.append(name);
  }
  const spentMs = week ? spentWeekMs(week, account) : NaN;
  if (week && spentMs > 0) {
    cell.classList.add('spent');
    const spent = element('div', 'quota-spent');
    const time = element('span', 'quota-spent-time', formatDuration(spentMs, language));
    time.title = describeWindow(week, { ...format(), account }).resetAt;
    spent.append(element('span', 'quota-spent-label', t('weeklyLimitReached')), time);
    cell.append(spent);
    return cell;
  }
  cell.append(pairPart(short, account, 'tagFiveHours', owner), pairPart(week, account, 'tagWeekly', owner));
  return cell;
}

// Cells side by side, `columns` to a line.
function limitGrid(cells: readonly HTMLElement[], columns = cells.length): HTMLElement {
  const grid = element('div', 'limit-grid');
  grid.style.setProperty('--columns', String(Math.max(1, columns)));
  grid.append(...cells);
  return grid;
}

// One box per account, a column each: four to a line at most, three in a card narrower than 520px
// and two below 360px (style.css), wrapping evenly. A grid that wraps at a width names the
// account inside each box there, as its column head is then out of line.
function compareGrid(cells: readonly HTMLElement[]): HTMLElement {
  const count = cells.length;
  const grid = limitGrid(cells, perLine(count));
  grid.classList.add('compare-grid');
  const tiers = { wide: perLine(count), mid: perLine(count, 3), narrow: Math.min(count, 2) };
  grid.style.setProperty('--columns-mid', String(tiers.mid));
  grid.style.setProperty('--columns-narrow', String(tiers.narrow));
  for (const [tier, columns] of Object.entries(tiers)) if (columns < count) grid.classList.add(`wraps-${tier}`);
  return grid;
}

// How many of `count` boxes go on a line: all of them up to four, then evenly (5 and 6: three a
// line; 7 and 8: four).
const perLine = (count: number, most = 4): number => (count <= most ? count : Math.ceil(count / Math.ceil(count / most)));

// The choices of a project preference that may be left unset.
type ProjectChoice = 'tool' | 'model' | 'accountId';

interface WindowGroups {
  general: QuotaWindow[];
  scopes: Map<string, QuotaWindow[]>;
  details: QuotaWindow[];
}

function groupWindows(windows: readonly QuotaWindow[]): WindowGroups {
  const groups: WindowGroups = { general: [], scopes: new Map(), details: [] };
  for (const window of windows) {
    if (window.section === DETAILS_SECTION) groups.details.push(window);
    else if (window.scope) groups.scopes.set(window.scope, [...(groups.scopes.get(window.scope) ?? []), window]);
    else groups.general.push(window);
  }
  groups.general = orderWindowsByCadence(groups.general);
  for (const [scope, scoped] of groups.scopes) groups.scopes.set(scope, orderWindowsByCadence(scoped));
  return groups;
}

// What the toast says once work went on: the session itself, or a new one from a brief.
function continuedMessage(result: ContinueOutcome, from: ProviderId): string {
  const target = successorName(from, { providerId: result.to, accountId: result.accountId }, current().settings.accounts, t);
  return result.switchedAntigravity
    ? t('continuedAntigravitySwitched', { target })
    : result.resumed
      ? t('continuedResumed', { target })
      : t(LAUNCH_MESSAGES[result.mode], { tool: target });
}

const statusMessage = (entity: { messageCode?: string } | undefined): string => (entity?.messageCode ? describe(entity.messageCode) : '');

// Opens the sign-in of the account's own profile; without an account, the tool's default one.
async function openSignIn(provider: Provider, account?: Account): Promise<void> {
  await vibe.signIn(provider.id, account?.id);
  toast(t('signInOpened', { tool: provider.name }));
}

// An Antigravity account without a folder signs in into a new one. While that sign-in is open
// its button would only open it again, so the card says it is open instead.
const signInWaiting = (provider: Provider, account: MeasuredAccount): boolean =>
  provider.id === 'antigravity' &&
  !account.configDir &&
  current().settings.accounts.some(
    a => a.providerId === 'antigravity' && a.origin === 'pending' && a.enabled && (a.signInUntil ?? 0) > Date.now()
  );
const waitingNote = (provider: Provider): HTMLElement => element('div', 'empty', t('signInOpened', { tool: provider.name }));

function signInButton(
  provider: Provider,
  account?: MeasuredAccount,
  label = t('loginProviderBtn', { name: provider.name })
): HTMLButtonElement {
  const button = element('button', 'launch-button', account?.status === 'app_closed' ? t('launchAppBtn') : label);
  onStart(button, () => openSignIn(provider, account));
  return button;
}

// A tool that is not found, or not allowed to start, cannot be signed in to: the diagnostics say
// where it was looked for, or what to allow.
function checkInstallButton(): HTMLButtonElement {
  const button = element('button', 'launch-button', t('checkInstallBtn'));
  onStart(button, () => {
    ui.diagnosticsButton.click();
    return Promise.resolve();
  });
  return button;
}

// Claude Code in a terminal, signed in as `account`.
function launchButton(
  provider: Provider,
  account: MeasuredAccount,
  label = t('launchAccountBtn', { name: accountName(account) })
): HTMLButtonElement {
  const button = element('button', 'launch-button', label);
  button.title = `${t('launchClaudeBtn')}\n${accountName(account)}`;
  onStart(button, async () => {
    const result = await vibe.launchClaude(account.id);
    if (result.status === 'launched') toast(t('launchedTerminal', { tool: provider.name }));
  });
  return button;
}

const canLaunch = (provider: Provider, account: MeasuredAccount): boolean =>
  provider.id === 'claude' && Boolean(account.configDir) && account.status === 'ok';
// Switching rewrites the device login in the OS credential store (Windows Credential Manager,
// the macOS Keychain, the Linux Secret Service).
const canSwitchAntigravity = (provider: Provider, account: MeasuredAccount): boolean =>
  provider.id === 'antigravity' &&
  (vibe.platform === 'win32' || vibe.platform === 'darwin' || vibe.platform === 'linux') &&
  Boolean(account.configDir) &&
  account.activeLoginKnown === true &&
  !account.activeLogin &&
  !needsSignIn(account) &&
  account.status !== 'pending';
// The isolated profile this device is signed in with now: there is nothing to switch to.
const isActiveAntigravity = (provider: Provider, account: MeasuredAccount): boolean =>
  provider.id === 'antigravity' && Boolean(account.configDir) && account.activeLogin === true;
const pickerName = (account: Account): string => `${account.primary ? '★ ' : ''}${accountName(account)}`;

// Green means a verified match with the current default login, never a routing preference.
function matchesCodexLogin(account: MeasuredAccount): boolean {
  if (account.providerId !== 'codex' || account.monitorOnly || !account.accountKey || account.status !== 'ok') return false;
  const home = current()
    .providers.find(p => p.id === 'codex')
    ?.accounts.find(a => a.monitorOnly);
  return home?.status === 'ok' && home.accountKey === account.accountKey;
}

function switchAntigravityButton(account: MeasuredAccount): HTMLButtonElement {
  const name = accountName(account);
  const button = element('button', 'launch-button', t('switchAccountBtn', { name }));
  onStart(button, async () => {
    const result = await vibe.switchAntigravityAccount(account.id);
    if (result.status === 'switched') toast(t('antigravitySwitched', { name }));
  });
  return button;
}

// Accounts side by side: a small Use at the top right of the account's first box, in place of a
// Switch button under the columns.
function useAccountButton(account: MeasuredAccount): HTMLButtonElement {
  const button = switchAntigravityButton(account);
  button.className = 'use-button';
  button.title = button.textContent;
  button.setAttribute('aria-label', button.title);
  button.textContent = t('useAccountBtn');
  return button;
}

function restoreAntigravityButton(className = 'link-button'): HTMLButtonElement {
  const button = element('button', className, t('restoreAntigravityBtn'));
  onStart(button, async () => {
    const result = await vibe.restoreAntigravityAccount();
    if (result.status === 'restored') toast(t('antigravityRestored'));
  });
  return button;
}

function planBadge(account: MeasuredAccount, className: string): HTMLElement {
  const label = account.providerId === 'codex' && isCodexBusinessPlan(account.plan) ? 'Business' : account.plan;
  return element('span', className, label?.toUpperCase());
}

function defaultCodexHasBusiness(): boolean {
  const home = current()
    .providers.find(provider => provider.id === 'codex')
    ?.accounts.find(isCodexHome);
  return isCodexBusinessPlan(home?.plan);
}

function cardHeader(provider: Provider, accounts: readonly MeasuredAccount[], shown: MeasuredAccount | undefined): HTMLElement {
  const heading = element('div', 'provider-heading');
  const brand = element('div', 'provider-brand');
  brand.append(element('span', 'brand-avatar', provider.glyph), element('h2', '', provider.name));
  const meta = element('div', 'provider-header-meta');
  if (accounts.length > 1 && provider.runsWork && !shown) {
    const priority = element('button', 'account-priority', `⇅ ${t('accountPriority')}`);
    priority.type = 'button';
    priority.setAttribute('aria-label', `${provider.name} · ${t('accountPriority')}`);
    onClick(priority, async () => {
      settingsTab = 'accounts';
      await openSettings();
      const card = ui.accountSettings.querySelector(`.provider-settings-card[data-provider="${provider.id}"]`);
      card?.scrollIntoView({ block: 'center' });
      card?.querySelector<HTMLSelectElement>('.account-rank')?.focus({ preventScroll: true });
    });
    meta.append(priority);
  } else if (accounts.length > 1 && shown) {
    if (shown.plan) meta.append(planBadge(shown, 'plan-pill'));
    const picker = element('select', 'account-picker');
    picker.setAttribute('aria-label', `${provider.name} ${t('accountLabelPlaceholder')}`);
    fillSelect(
      picker,
      accounts.map(a => [a.id, pickerName(a)] as const),
      shown.id
    );
    picker.addEventListener('change', () => {
      selectedAccount.set(provider.id, picker.value);
      // Chosen: the picker is done with, and the cards show the account picked.
      picker.blur();
      render(current());
    });
    meta.append(picker);
  } else if (shown && (hasOwnName(shown) || shown.plan)) {
    meta.append(accountHead(provider, shown));
  }
  heading.append(brand, meta);
  return heading;
}

function resetControls(account: MeasuredAccount, accounts: readonly MeasuredAccount[] = [account]): HTMLElement[] {
  if (account.providerId === 'claude') {
    const button = element('button', 'secondary-button', t('claudeCheckResets'));
    onClick(button, () => vibe.openClaudeUsage());
    return [button];
  }
  if (account.providerId !== 'codex' || !account.resetCredits || !['ok', 'no_limits_reported'].includes(account.status)) return [];
  if (account.accountKey) {
    const eligible = accounts.filter(
      other => other.accountKey === account.accountKey && other.resetCredits && ['ok', 'no_limits_reported'].includes(other.status)
    );
    const selected = eligible.find(other => !other.primary) ?? eligible[0];
    if (selected?.id !== account.id) return [];
  }
  const key = account.accountKey;
  if (!key) return [element('div', 'empty', t('codexResetCredits', { n: account.resetCredits }))];
  const button = element('button', 'secondary-button', t('codexUseResetLeft', { n: account.resetCredits }));
  onStart(button, async () => {
    button.disabled = true;
    try {
      const outcome = await vibe.resetCodexQuota(account.id, key);
      if (outcome === 'unavailable') toast(t('codexResetUnavailable'));
    } finally {
      button.disabled = false;
    }
  });
  return [button];
}

const shownWindows = (account: MeasuredAccount): QuotaWindow[] => visibleAccountWindows(account, current().settings.hiddenLimitGroups);

// The limits a card shows in its boxes, account-wide ones first, then each model group's; the
// spending ones fold away below.
function cardWindows(windows: readonly QuotaWindow[]): { limits: QuotaWindow[]; details: QuotaWindow[] } {
  const groups = groupWindows(windows);
  return { limits: [...groups.general, ...[...groups.scopes.values()].flat()], details: groups.details };
}

// An account's name and plan; the name the tool uses now is marked. Its folder is in the tooltip;
// its e-mail is never shown.
function accountHead(provider: Provider, account: MeasuredAccount, compared = false, useButton = false): HTMLElement {
  const inUse = isActiveAntigravity(provider, account);
  const head = element('div', inUse ? 'account-head in-use' : 'account-head');
  head.classList.toggle('codex-selected', matchesCodexLogin(account));
  const name = element('span', 'account-name', pickerName(account));
  name.title = [
    matchesCodexLogin(account) ? t('codexDefaultLogin', { name: accountName(account) }) : accountName(account),
    account.configDir,
    inUse ? t('activeLoginBadge') : ''
  ]
    .filter((part, i, all) => part && all.indexOf(part) === i)
    .join('\n');
  // An account without a name of its own ("Current account") is the tool's only one: its plan says enough.
  if (compared || hasOwnName(account) || !account.plan) head.append(name);
  if (account.plan) head.append(planBadge(account, 'plan-badge'));
  if (useButton && canSwitchAntigravity(provider, account)) head.append(useAccountButton(account));
  if (inUse) head.setAttribute('aria-label', `${pickerName(account)} · ${t('activeLoginBadge')}`);
  return head;
}

// What an account says about itself when it has no number to show, or a warning about it.
function accountMessage(provider: Provider, account: MeasuredAccount, accounts: readonly MeasuredAccount[]): string {
  if (provider.id === 'claude' && account.plan === 'free' && account.status === 'no_limits_reported') return t('claudeFreePlanDetail');
  return describeAccountMessage(account, accounts, t);
}

// What can be done with an account: its buttons, or why there is none.
function accountActions(
  provider: Provider,
  account: MeasuredAccount,
  accounts: readonly MeasuredAccount[],
  compare: boolean
): HTMLElement[] {
  const name = accountName(account);
  // Claude's page of limit resets is the same for every account: compared, it is shown once.
  const resets = compare && provider.id === 'claude' ? [] : resetControls(account, accounts);
  const nodes: HTMLElement[] = [...resets];
  if (canLaunch(provider, account))
    nodes.push(launchButton(provider, account, t('launchAccountBtn', { name: compare ? name : provider.name })));
  // Compared, each account's first box carries a Use button instead (accountHead).
  if (!compare && canSwitchAntigravity(provider, account)) nodes.push(switchAntigravityButton(account));
  if (needsSignIn(account))
    nodes.push(
      signInWaiting(provider, account)
        ? waitingNote(provider)
        : signInButton(provider, account, compare ? t('signInAccountBtn', { name }) : undefined)
    );
  else if (toolCannotStart(account)) nodes.push(checkInstallButton());
  return nodes;
}

function accountBody(provider: Provider, shown: MeasuredAccount, accounts: readonly MeasuredAccount[]): HTMLElement[] {
  const nodes: HTMLElement[] = [];
  const windows = shownWindows(shown);
  const { limits, details } = cardWindows(windows);
  const rows = pairRows(provider.id, limits);
  if (rows.length)
    nodes.push(
      limitGrid(
        rows.map(row => (isPair(row) ? pairCell(row, shown, rowLabel(row)) : quotaCell(row, shown, limitLabel(row)))),
        perLine(rows.length, 3)
      )
    );
  if (details.length)
    nodes.push(
      spendingDetails([
        limitGrid(
          details.map(w => quotaCell(w, shown, limitLabel(w))),
          1
        )
      ])
    );
  const message = accountMessage(provider, shown, accounts) || (windows.length ? '' : t('noDataYet'));
  if (message) nodes.push(element('div', 'empty', message));
  const actions = accountActions(provider, shown, accounts, false);
  if (actions.length) {
    const row = element('div', 'card-actions');
    row.append(...actions);
    nodes.push(row);
  }
  return nodes;
}

// Why an account has no cell for a limit the others have: a good reading that lists its limits
// without this one says the plan has none (a free Antigravity plan has no 5-hour limit).
function missingNote(account: MeasuredAccount): string {
  if (account.plan === 'free' && account.status === 'no_limits_reported') return 'FREE';
  return account.windows.length && !needsSignIn(account) ? t('notInPlan') : t('noData');
}

// One limit across accounts: its name over a line, then a box per account under its column.
function compareRow(sample: LimitRow, accounts: readonly MeasuredAccount[], first = false): HTMLElement {
  const row = element('div', 'compare');
  const title = element('div', 'compare-title');
  title.append(element('span', '', rowLabel(sample)));
  row.append(
    title,
    compareGrid(
      accounts.map(account => {
        const owner = pickerName(account);
        const standIn = first ? standInWindow(account, accounts) : undefined;
        const own = isPair(sample) ? undefined : shownWindows(account).find(w => w.id === sample.id);
        const cell = standIn
          ? quotaCell(standIn, account, limitLabel(standIn), owner)
          : isPair(sample)
            ? pairCell(sample, account, undefined, owner)
            : own
              ? quotaCell(own, account, undefined, owner)
              : gapCell(missingNote(account), account);
        cell.prepend(accountHead(providerById(account.providerId), account, true, first));
        return cell;
      })
    )
  );
  return row;
}

// Each account's status and next step, under its own column.
function compareActions(provider: Provider, account: MeasuredAccount, accounts: readonly MeasuredAccount[]): HTMLElement {
  const column = element('div', 'compare-action');
  const message = accountMessage(provider, account, accounts);
  if (message) column.append(element('div', 'empty', message));
  column.append(...accountActions(provider, account, accounts, true));
  return column;
}

// The accounts as columns: their names on top, then every limit any of them reports, once. Every
// account keeps its column even without a number, so a Free or signed-out one cannot shift the
// others.
function compareBody(provider: Provider, accounts: readonly MeasuredAccount[]): HTMLElement[] {
  const samples = new Map<string, QuotaWindow>();
  for (const account of accounts) {
    const standIn = standInWindow(account, accounts);
    for (const window of shownWindows(account)) if (window !== standIn && !samples.has(window.id)) samples.set(window.id, window);
  }
  const { limits, details } = cardWindows([...samples.values()]);
  // On wrapping grids the names and plans move into the cells. Without any visible
  // limits keep the headings, even when all that is shown is a status or sign-in.
  const heads = compareGrid(accounts.map(account => accountHead(provider, account, true, true)));
  if (limits.length) heads.classList.add('compare-heads');
  const nodes = [heads, ...pairRows(provider.id, limits).map((row, i) => compareRow(row, accounts, i === 0))];
  if (details.length) nodes.push(spendingDetails(details.map(w => compareRow(w, accounts))));
  const actions = accounts.map(account => compareActions(provider, account, accounts));
  if (actions.some(column => column.childElementCount)) nodes.push(compareGrid(actions));
  const [first] = accounts;
  if (provider.id === 'claude' && first) nodes.push(...resetControls(first));
  return nodes;
}

// ------------------------------------------------------------------- history

// The two charts of the history section: the grid falls every `stepHours` of the local clock, and
// its labels name the weekday in the middle of a day or the hour at each mark.
interface HistorySpan {
  durationMs: number;
  stepHours: number;
  title: MessageKey;
  // How a grid mark is named, and whether the name sits between two marks (a day) or on one.
  markFormat: Intl.DateTimeFormatOptions;
  nameBetween: boolean;
}
const DAY_SPAN: HistorySpan = {
  durationMs: DURATION_MS.DAY,
  stepHours: 4,
  title: 'historyDayTitle',
  markFormat: { hour: 'numeric' },
  nameBetween: false
};
const WEEK_SPAN: HistorySpan = {
  durationMs: DURATION_MS.WEEK,
  stepHours: 24,
  title: 'historyTitle',
  markFormat: { weekday: 'short' },
  nameBetween: true
};
// The day comes first and is the one shown until the user picks the week.
const HISTORY_SPANS: readonly HistorySpan[] = [DAY_SPAN, WEEK_SPAN];
// Readings further apart than this mean the app was not running: the line breaks there.
const HISTORY_GAP_MS = 3 * DURATION_MS.HOUR;
// Categorical slots 1–3 stepped for the dark surface, validated (CVD and contrast) against it.
const SERIES_COLORS = ['#3987e5', '#d95926', '#199e70'];
const CHART = { width: 320, height: 120, left: 30, right: 34, top: 8, bottom: 18 };
const LABEL_MIN_GAP = 10;
const SVG_NS = 'http://www.w3.org/2000/svg';

function svg<K extends keyof SVGElementTagNameMap>(tag: K, attributes: Record<string, string | number> = {}): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, String(value));
  return node;
}

interface ChartSeries {
  label: string;
  color: string;
  samples: readonly (readonly [number, number])[];
}

// Used percent of each limit over the last week: one line per limit, the latest value written
// at its end, and a crosshair that reads every line at the pointer.
function historyChart(series: readonly ChartSeries[], now: number, span: HistorySpan): HTMLElement {
  const start = now - span.durationMs;
  const plotWidth = CHART.width - CHART.left - CHART.right;
  const plotHeight = CHART.height - CHART.top - CHART.bottom;
  const x = (time: number): number => CHART.left + ((time - start) / (now - start)) * plotWidth;
  const y = (percent: number): number => CHART.top + (1 - percent / 100) * plotHeight;
  const figure = element('figure', 'history-chart');
  const chart = svg('svg', { viewBox: `0 0 ${CHART.width} ${CHART.height}`, role: 'img' });
  chart.setAttribute('aria-label', series.map(s => `${s.label}: ${formatPercent(s.samples.at(-1)?.[1] ?? 0, language)}`).join(', '));
  for (const percent of [0, 50, 100]) {
    chart.append(svg('line', { class: 'grid', x1: CHART.left, x2: CHART.width - CHART.right, y1: y(percent), y2: y(percent) }));
    const label = svg('text', { class: 'axis', x: CHART.left - 4, y: y(percent) + 3, 'text-anchor': 'end' });
    label.textContent = formatPercent(percent, language);
    chart.append(label);
  }
  const markFormat = new Intl.DateTimeFormat(language, span.markFormat);
  const stepMs = span.stepHours * DURATION_MS.HOUR;
  for (const mark of gridTimes(start, now, span.stepHours)) {
    const labelAt = span.nameBetween ? mark + stepMs / 2 : mark;
    const label = svg('text', { class: 'axis', x: x(labelAt), y: CHART.height - 4, 'text-anchor': 'middle' });
    if (labelAt < now) label.textContent = markFormat.format(labelAt);
    chart.append(svg('line', { class: 'grid day', x1: x(mark), x2: x(mark), y1: CHART.top, y2: CHART.top + plotHeight }), label);
  }
  const ends: { y: number; text: string }[] = [];
  for (const { color, samples } of series) {
    const visible = samples.filter(([time]) => time >= start);
    const d = visible.map(
      ([time, used], i) => `${i && time - (visible[i - 1]?.[0] ?? time) <= HISTORY_GAP_MS ? 'L' : 'M'}${x(time)},${y(used)}`
    );
    chart.append(svg('path', { class: 'series', d: d.join(''), stroke: color }));
    const last = visible.at(-1);
    if (last) ends.push({ y: y(last[1]), text: formatPercent(last[1], language) });
  }
  // End labels are pushed apart so that close lines never print on top of each other.
  ends.sort((a, b) => a.y - b.y);
  ends.forEach((end, i) => {
    const above = ends[i - 1];
    if (above && end.y - above.y < LABEL_MIN_GAP) end.y = above.y + LABEL_MIN_GAP;
    const label = svg('text', { class: 'end-label', x: CHART.width - CHART.right + 4, y: end.y + 3 });
    label.textContent = end.text;
    chart.append(label);
  });
  const crosshair = svg('line', { class: 'crosshair', y1: CHART.top, y2: CHART.top + plotHeight, visibility: 'hidden' });
  chart.append(crosshair);
  const tooltip = element('div', 'chart-tooltip');
  tooltip.hidden = true;
  const when = new Intl.DateTimeFormat(language, { weekday: 'short', hour: 'numeric', minute: '2-digit' });
  chart.addEventListener('pointermove', event => {
    const box = chart.getBoundingClientRect();
    const time = start + (((event.clientX - box.left) / box.width) * CHART.width - CHART.left) * ((now - start) / plotWidth);
    if (time < start || time > now) return;
    const rows = series.flatMap(({ label, color, samples }) => {
      const nearest = samples.reduce<readonly [number, number] | null>(
        (best, sample) => (best && Math.abs(best[0] - time) <= Math.abs(sample[0] - time) ? best : sample),
        null
      );
      return nearest && Math.abs(nearest[0] - time) <= HISTORY_GAP_MS ? [{ label, color, used: nearest[1] }] : [];
    });
    crosshair.setAttribute('x1', String(x(time)));
    crosshair.setAttribute('x2', String(x(time)));
    crosshair.setAttribute('visibility', rows.length ? 'visible' : 'hidden');
    tooltip.hidden = !rows.length;
    tooltip.replaceChildren(
      element('div', 'chart-tooltip-time', when.format(time)),
      ...rows.map(row => {
        const line = element('div', 'chart-tooltip-row');
        const key = element('span', 'line-key');
        key.style.setProperty('--series', row.color);
        line.append(key, element('strong', '', formatPercent(row.used, language)), element('span', '', row.label));
        return line;
      })
    );
    tooltip.style.setProperty('--left', `${Math.min(event.clientX - box.left + 8, box.width - 120)}px`);
  });
  chart.addEventListener('pointerleave', () => {
    crosshair.setAttribute('visibility', 'hidden');
    tooltip.hidden = true;
  });
  const legend = element('div', 'history-legend');
  legend.append(
    ...series.map(({ label, color }) => {
      const item = element('span', 'legend-item');
      const key = element('span', 'line-key');
      key.style.setProperty('--series', color);
      item.append(key, document.createTextNode(label));
      return item;
    })
  );
  figure.append(legend, chart, tooltip);
  return figure;
}

// The account-wide percentage limits, one line each (per-model scopes and spend are left out).
const chartedWindows = (account: MeasuredAccount): QuotaWindow[] =>
  orderWindowsByCadence(account.windows.filter(w => !w.scope && w.section !== DETAILS_SECTION && w.usedPercent !== null)).slice(
    0,
    SERIES_COLORS.length
  );

// Draws the charts from the last history read, if any, then from a fresh one.
async function fillHistory(details: HTMLElement, accounts: readonly MeasuredAccount[]): Promise<void> {
  if (history) drawHistory(details, accounts, history);
  history = await vibe.history();
  drawHistory(details, accounts, history);
}

// The span whose chart the history section shows; it stays while the cards are rebuilt.
let historySpan: HistorySpan = DAY_SPAN;

// Where each key moves the selected tab to, among `count` tabs.
const TAB_KEYS: Readonly<Record<string, (index: number, count: number) => number>> = {
  ArrowRight: (index, count) => (index + 1) % count,
  ArrowLeft: (index, count) => (index - 1 + count) % count,
  Home: () => 0,
  End: (_index, count) => count - 1
};
// Each history section gets ids of its own, which its tabs and its panel point to each other with.
let historySections = 0;

function drawHistory(details: HTMLElement, accounts: readonly MeasuredAccount[], read: NonNullable<typeof history>): void {
  const now = Date.now();
  const lines = new Map(
    accounts.map(account => [
      account.id,
      chartedWindows(account).flatMap((window, i) => {
        const samples = read.find(s => s.accountId === account.id && s.windowId === window.id)?.samples ?? [];
        return samples.length ? [{ label: describeWindow(window, format()).label, color: SERIES_COLORS[i] ?? '', samples }] : [];
      })
    ])
  );
  const chartsOf = (span: HistorySpan): HTMLElement[] =>
    accounts.flatMap(account => {
      // A chart of the day needs a reading inside it: older lines would only be empty axes.
      const shown = (lines.get(account.id) ?? []).filter(line => line.samples.some(([time]) => time >= now - span.durationMs));
      if (!shown.length) return [];
      const chart = historyChart(shown, now, span);
      if (accounts.length > 1) chart.prepend(element('figcaption', '', pickerName(account)));
      return [chart];
    });
  const summary = details.querySelector('summary');
  const head = summary ? [summary] : [];
  if (![...lines.values()].some(line => line.length)) {
    details.replaceChildren(...head, element('div', 'empty', t('historyEmpty')));
    return;
  }
  const sectionId = `history-${historySections++}`;
  const tablist = element('div', 'history-tabs');
  tablist.setAttribute('role', 'tablist');
  tablist.setAttribute('aria-label', t('historySection'));
  const panel = element('div', 'history-panel');
  panel.id = `${sectionId}-panel`;
  panel.setAttribute('role', 'tabpanel');
  panel.tabIndex = 0;
  const entries = HISTORY_SPANS.map((span, index) => {
    const tab = element('button', 'history-tab', t(span.title));
    tab.id = `${sectionId}-tab-${index}`;
    tab.type = 'button';
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-controls', panel.id);
    return { span, tab };
  });
  const select = (span: HistorySpan): void => {
    historySpan = span;
    for (const entry of entries) {
      const selected = entry.span === span;
      entry.tab.setAttribute('aria-selected', String(selected));
      entry.tab.tabIndex = selected ? 0 : -1;
      if (selected) panel.setAttribute('aria-labelledby', entry.tab.id);
    }
    const charts = chartsOf(span);
    panel.replaceChildren(...(charts.length ? charts : [element('div', 'empty', t('historyQuietPeriod'))]));
  };
  entries.forEach(({ span, tab }, index) => {
    tab.addEventListener('click', () => {
      select(span);
    });
    tab.addEventListener('keydown', event => {
      const next = entries[TAB_KEYS[event.key]?.(index, entries.length) ?? index];
      if (!next || next.span === span) return;
      event.preventDefault();
      select(next.span);
      next.tab.focus();
    });
  });
  tablist.append(...entries.map(entry => entry.tab));
  select(historySpan);
  details.replaceChildren(...head, tablist, panel);
}

// A card section opened from a small toggle in the card's last line: its panel shows below that
// line and is filled each time it opens.
interface CardPanel {
  toggle: HTMLButtonElement;
  panel: HTMLElement;
}

function cardPanel(providerId: ProviderId, section: CardSection, label: string, fill: (panel: HTMLElement) => Promise<void>): CardPanel {
  const panel = element('div', `card-panel ${section}`);
  panel.id = `${providerId}-${section}`;
  panel.hidden = true;
  const toggle = element('button', 'card-toggle', label);
  toggle.dataset.section = section;
  toggle.setAttribute('aria-controls', panel.id);
  toggle.setAttribute('aria-expanded', 'false');
  onClick(toggle, async () => {
    panel.hidden = !panel.hidden;
    toggle.setAttribute('aria-expanded', String(!panel.hidden));
    if (!panel.hidden) await fill(panel);
  });
  return { toggle, panel };
}

const historySection = (providerId: ProviderId, accounts: readonly MeasuredAccount[]): CardPanel =>
  cardPanel(providerId, CARD_SECTIONS.history, t('historySection'), panel => fillHistory(panel, accounts));

// ------------------------------------------------------------------- tokens

const TOKEN_COLUMNS = [
  ['input', 'tokenInput'],
  ['output', 'tokenOutput'],
  ['cacheRead', 'tokenCacheRead'],
  ['cacheWrite', 'tokenCacheWrite']
] as const satisfies readonly (readonly [keyof TokenTotals, MessageKey])[];

interface TokenRow {
  name: string;
  tokens: TokenTotals;
}

function tokenTable(heading: string, rows: readonly TokenRow[]): HTMLTableElement {
  const numbers = new Intl.NumberFormat(language, { notation: 'compact', maximumFractionDigits: 1 });
  const table = element('table', 'token-table');
  const head = element('tr');
  head.append(element('th', '', heading), ...TOKEN_COLUMNS.map(([, key]) => element('th', 'number', t(key))));
  for (const cell of head.children) cell.setAttribute('scope', 'col');
  table.append(head);
  for (const { name, tokens } of rows) {
    const row = element('tr');
    const label = element('th', 'name', name);
    label.title = name;
    label.setAttribute('scope', 'row');
    row.append(label, ...TOKEN_COLUMNS.map(([field]) => element('td', 'number', numbers.format(tokens[field]))));
    table.append(row);
  }
  return table;
}

// Draws what the tool's logs add up to, from the last read if any, then from a fresh one.
async function fillTokens(details: HTMLElement, accounts: readonly MeasuredAccount[]): Promise<void> {
  if (tokenUsage) drawTokens(details, accounts, tokenUsage);
  else details.append(loadingNote());
  tokenUsage = await vibe.tokenUsage();
  drawTokens(details, accounts, tokenUsage);
}

function drawTokens(details: HTMLElement, accounts: readonly MeasuredAccount[], read: readonly AccountTokens[]): void {
  const blocks = accounts.flatMap(account => {
    const tokens = read.find(entry => entry.accountId === account.id);
    if (!tokens?.models.length) return [];
    const block = element('div', 'token-block');
    if (accounts.length > 1) block.append(element('div', 'token-caption', pickerName(account)));
    block.append(
      tokenTable(t('tokensTitle'), [
        { name: t('tokenToday'), tokens: tokens.today },
        { name: t('historyTitle'), tokens: tokens.week }
      ]),
      tokenTable(
        t('tokenModels'),
        tokens.models.map(({ model, tokens: used }) => ({ name: model || t('tokenModelUnknown'), tokens: used }))
      )
    );
    return [block];
  });
  const summary = details.querySelector('summary');
  details.replaceChildren(...(summary ? [summary] : []), ...(blocks.length ? blocks : [element('div', 'empty', t('tokensEmpty'))]));
}

const tokensSection = (providerId: ProviderId, accounts: readonly MeasuredAccount[]): CardPanel =>
  cardPanel(providerId, CARD_SECTIONS.tokens, t('tokensTitle'), panel => fillTokens(panel, accounts));

// -------------------------------------------------------------- compact view

const COMPACT_NOTES: Readonly<Record<CompactNote, MessageKey>> = {
  reading: 'compactReading',
  waiting: 'compactWaiting',
  signIn: 'compactSignIn',
  openApp: 'compactOpenApp',
  notFound: 'compactNotFound',
  blocked: 'compactBlocked',
  noLimits: 'compactNoLimits',
  noData: 'compactNoData'
};

// A limit by its length in two or three characters ("5H", "WK", "30D"); one without a length has
// no tag, and its name is in the tooltip.
const MINUTES_PER_DAY = 24 * 60;
function shortLimit(window: QuotaWindow): string {
  const minutes = cadenceMinutes(window);
  if (minutes === 7 * MINUTES_PER_DAY) return t('compactWeekTag');
  if (minutes >= MINUTES_PER_DAY && minutes % MINUTES_PER_DAY === 0) return `${minutes / MINUTES_PER_DAY}D`;
  if (minutes >= 60 && minutes % 60 === 0) return `${minutes / 60}H`;
  return '';
}

// A row of the table: one limit, named by its length, or a model group's name over its limits.
type CompactTableRow = { group: string } | { window: QuotaWindow; label: string };

// The limits as rows, named by length ("5H", "WK"). When model groups are shown beside each other,
// each group of one limit is named by the group ("Fable"); when any group has several, every
// group gets a line with its name above its limits, so no limit sits under another group's name.
function compactTableRows(limits: readonly QuotaWindow[]): CompactTableRow[] {
  const sizes = new Map<string, number>();
  for (const w of limits) sizes.set(w.scope ?? '', (sizes.get(w.scope ?? '') ?? 0) + 1);
  const grouped = [...sizes].some(([scope, size]) => scope && size > 1);
  const rows: CompactTableRow[] = [];
  let group = '';
  for (const window of limits) {
    const scope = window.scope ?? '';
    // A limit without a length is named by its own label: its group is already said.
    const length = shortLimit(window) || describeWindow(window, format()).label;
    if (sizes.size === 1 || !scope) rows.push({ window, label: length });
    else if (!grouped) rows.push({ window, label: scope });
    else {
      if (scope !== group) rows.push({ group: scope });
      rows.push({ window, label: length });
    }
    group = scope;
  }
  return rows;
}

// Why an account has no number at all, in place of its cells: signing in is one click away.
function compactNote(provider: Provider, line: CompactLine, accounts: readonly MeasuredAccount[]): HTMLElement {
  const note = line.note ?? 'noData';
  const actionable = note === 'signIn' || note === 'openApp' || note === 'notFound' || note === 'blocked';
  const node = element(actionable ? 'button' : 'div', `compact-cell compact-gap ${note}`, t(COMPACT_NOTES[note]));
  node.classList.toggle('codex-selected', matchesCodexLogin(line.account));
  node.title = [accountName(line.account), describeAccountMessage(line.account, accounts, t) || t('noDataYet')].join(' · ');
  if (actionable) {
    onStart(node, async () => {
      if (note === 'notFound' || note === 'blocked') ui.diagnosticsButton.click();
      else await openSignIn(provider, line.account);
    });
  }
  return node;
}

// One account's number for one limit: what is left, when it resets, a bar; when the pace runs it
// out first, that is said under the box, so every box keeps one size. A limit the account has
// none of, or one paused, is a quiet dashed box. `tag` names a limit that is not its row's.
function compactCell(window: QuotaWindow | undefined, line: CompactLine, inUse: boolean, tag = ''): HTMLElement {
  const { account } = line;
  const slot = element('div', 'compact-slot');
  const paused = window ? pausedNote(window, account) : null;
  const view = window && !paused ? describeWindow(window, { ...format(), account }) : null;
  if (!window || !view) {
    const gap = element('div', 'compact-cell compact-gap', paused ? t('compactPaused') : missingNote(account));
    gap.classList.toggle('codex-selected', matchesCodexLogin(account));
    gap.title = [accountName(account), window ? limitLabel(window) : '', paused ?? ''].filter(Boolean).join(' · ');
    slot.append(gap);
    return slot;
  }
  const low = isLowQuota(view.percent, current().settings.lowQuotaPercent);
  const classes = ['compact-cell', low ? 'low' : '', line.stale ? 'stale' : '', inUse ? 'in-use' : '', window.startsOnUse ? 'idle' : ''];
  const cell = element('div', classes.filter(Boolean).join(' '));
  cell.classList.toggle('codex-selected', matchesCodexLogin(account));
  const top = element('div', 'compact-top');
  // A number from an older reading has no bar, as in the full card: only its value, quieter.
  const value = element('span', 'quota-value');
  if (tag) value.append(element('span', 'quota-tag', tag));
  value.append(view.percent === null ? view.value : formatPercent(view.percent, language));
  top.append(value);
  const resetMs = window.resetsAt ? Date.parse(window.resetsAt) - Date.now() : NaN;
  if (window.startsOnUse) top.append(element('span', 'compact-reset', t('notStarted')));
  else if (resetMs > 0) top.append(element('span', 'compact-reset', `↻ ${formatDuration(resetMs, language)}`));
  cell.append(top);
  if (view.percent !== null) cell.append(quotaBar(view.percent, `${accountName(account)} · ${limitLabel(window)}`));
  cell.title = [
    accountName(account),
    `${limitLabel(window)}: ${view.value}`,
    resetMs > 0 ? t('resetsIn', { time: formatDuration(resetMs, language) }) : view.reset,
    view.resetAt,
    line.stale ? formatFreshness(account.fetchedAt, 'stale', format()) : ''
  ]
    .filter(Boolean)
    .join(' · ');
  slot.append(cell);
  const outMs = window.exhaustsAt ? Date.parse(window.exhaustsAt) - Date.now() : NaN;
  if (outMs > 0) slot.append(element('div', 'compact-forecast', t('forecastOutIn', { time: formatDuration(outMs, language) })));
  return slot;
}

// An account's name over its column: the main one starred, the one the IDE uses marked. A tool's
// only account without a name of its own ("Current account") needs none.
function compactHead(provider: Provider, account: MeasuredAccount, many: boolean): HTMLElement {
  const inUse = isActiveAntigravity(provider, account);
  const text = many ? pickerName(account) : hasOwnName(account) ? accountName(account) : '';
  const head = element('div', inUse ? 'compact-head in-use' : 'compact-head', text);
  head.classList.toggle('codex-selected', matchesCodexLogin(account));
  head.title = [accountName(account), inUse ? t('activeLoginBadge') : ''].filter(Boolean).join(' · ');
  return head;
}

// One small table per tool: accounts are the columns and limits the rows, so a row compares one
// limit across accounts. A tool with one account turns its limits into the columns instead, as its
// full card does. A narrow window puts the tool's name on its own line above the table.
function compactRow(state: ProviderState): HTMLElement {
  const provider = providerById(state.id);
  const lines = compactLines(state, Date.now(), current().settings.hiddenLimitGroups).filter(line => !line.account.monitorOnly);
  if (!lines.length && state.accounts.some(a => a.monitorOnly)) return providerCard(state);
  const accounts = lines.map(line => line.account);
  const samples = new Map<string, QuotaWindow>();
  const measured = lines.filter(line => !line.note).map(line => line.account);
  const standIns = new Map(measured.map(account => [account.id, standInWindow(account, measured)]));
  for (const account of measured)
    for (const w of account.windows) if (w !== standIns.get(account.id) && !samples.has(w.id)) samples.set(w.id, w);
  const rows = compactTableRows(cardWindows([...samples.values()]).limits);
  const windowRows = rows.filter(row => 'window' in row);
  // One account turns its limits into the columns, unless they come in model groups: those need
  // their group's name over them, so they stay rows.
  const single = lines.length === 1 && !rows.some(r => 'group' in r);
  const row = element('section', single ? 'provider compact-row single' : 'provider compact-row');
  row.dataset.provider = provider.id;
  const table = element('div', 'compact-table');
  const name = element('div', 'compact-name');
  name.append(element('span', 'brand-avatar', provider.glyph), element('span', 'compact-tool', provider.name));
  table.append(name, element('div', 'compact-spacer'));
  if (!lines.length) {
    table.style.setProperty('--columns', '1');
    table.append(element('div', 'compact-cell compact-gap noData', statusMessage(state) || t('status_no_accounts')));
    row.append(table);
    return row;
  }
  const cellsOf = (line: CompactLine): Map<string, HTMLElement> => {
    const inUse = isActiveAntigravity(provider, line.account);
    const standIn = standIns.get(line.account.id);
    return new Map(
      windowRows.map((r, i) => [
        r.window.id,
        standIn && i === 0
          ? compactCell(standIn, line, inUse, shortLimit(standIn))
          : compactCell(
              line.account.windows.find(w => w.id === r.window.id),
              line,
              inUse
            )
      ])
    );
  };
  const [line] = lines;
  if (single && line) {
    const columns = Math.max(1, windowRows.length);
    table.style.setProperty('--columns', String(columns));
    name.append(compactHead(provider, line.account, false));
    if (line.note || !windowRows.length) {
      const note = compactNote(provider, line, accounts);
      note.style.gridColumn = `span ${columns}`;
      table.append(element('div', 'compact-label'), note);
    } else {
      for (const r of windowRows) {
        const head = element('div', 'compact-head compact-limit', r.label);
        head.title = limitLabel(r.window);
        table.append(head);
      }
      const cells = cellsOf(line);
      table.append(
        element('div', 'compact-label', hasOwnName(line.account) ? accountName(line.account) : ''),
        ...windowRows.map(r => cells.get(r.window.id) ?? element('div'))
      );
    }
    row.append(table);
    return row;
  }
  table.style.setProperty('--columns', String(lines.length));
  table.append(...lines.map(line => compactHead(provider, line.account, lines.length > 1)));
  const cells = lines.map(line => (line.note ? null : cellsOf(line)));
  let first = true;
  for (const r of rows.length ? rows : [null]) {
    if (r && 'group' in r) {
      table.append(element('div', 'compact-group', r.group));
      continue;
    }
    const label = element('div', 'compact-label', r?.label ?? '');
    if (r) label.title = limitLabel(r.window);
    table.append(label);
    lines.forEach((line, i) => {
      const own = cells[i];
      if (own && r) table.append(own.get(r.window.id) ?? element('div'));
      // An account without numbers keeps its column: its note in the first row, nothing below.
      else table.append(first ? compactNote(provider, line, accounts) : element('div'));
    });
    first = false;
  }
  row.append(table);
  return row;
}

let compactHeight = 0;
// The compact window is as tall as what it shows, including after horizontal resizes wrap cells.
for (const dialog of $$('dialog', HTMLDialogElement)) {
  dialog.addEventListener('close', () => {
    fitCompactWindow(current().settings.compact);
  });
}
// What sits above the rows counts too: a notice or suggestion that goes away moves the rows up
// without changing their size, and the window has to shrink with it.
if (typeof ResizeObserver === 'function') {
  const observer = new ResizeObserver(() => {
    if (state?.settings.compact) fitCompactWindow(true);
  });
  for (const node of ui.providers.parentElement?.children ?? [ui.providers]) observer.observe(node);
}

function fitCompactWindow(compact: boolean): void {
  if (!compact) {
    compactHeight = 0;
    return;
  }
  if (document.querySelector('dialog[open]')) return;
  requestAnimationFrame(() => {
    if (!state?.settings.compact || document.querySelector('dialog[open]')) return;
    const height = Math.ceil(ui.providers.getBoundingClientRect().bottom + COMPACT_BOTTOM_PADDING);
    if (height === compactHeight) return;
    compactHeight = height;
    void action(() => vibe.fitHeight(height));
  });
}

const dismissedResets = new Set<string>();
let alertContent = '';
let expiryTimer: number | undefined;

function resetCard(alert: ResetAlert): HTMLElement {
  const { key, platform, targetAt, quota, scope } = alert;
  const name = providerById(platform).name;
  const title = t('resetAnnounced', { name });
  const card = element('div', 'reset-card');
  const dismissed = dismissedResets.has(key);
  function toggle(label: string) {
    const button = element('button', 'text-button', label);
    button.setAttribute('aria-label', `${dismissed ? t('resetShow') : t('dismissSuggestion')} · ${title}`);
    button.addEventListener('click', () => {
      if (dismissed) dismissedResets.delete(key);
      else dismissedResets.add(key);
      renderResetAlerts(current());
      ui.resetAlerts.querySelector<HTMLButtonElement>(`button[data-key="${key}"], [data-key="${key}"] button`)?.focus();
      fitCompactWindow(current().settings.compact);
    });
    return button;
  }
  card.dataset.key = key;
  if (dismissed) {
    const restore = toggle(`${t('resetShow')} · ${name}`);
    restore.dataset.key = key;
    return restore;
  }
  const header = element('div', 'reset-heading');
  header.append(element('strong', '', title), toggle('×'));
  card.append(header);
  const when = targetAt === null ? t('resetUnknown') : t('resetTarget', { date: formatDate(new Date(targetAt), language) });
  const plan = scope.plan ? `${scope.plan[0]?.toUpperCase() ?? ''}${scope.plan.slice(1)}` : null;
  const scopeText = [plan, scope.group, !quota && scope.minutes ? periodName(scope.minutes) : null].filter(Boolean);
  card.append(element('p', '', [when, ...scopeText].join(' · ')));
  if (quota) {
    const left = t('percentRemaining', { n: formatPercent(quota.remainingPercent, language) });
    const parts = [quota.account, scope.group ? null : quota.group, periodName(quota.minutes), left];
    card.append(element('strong', 'reset-quota', parts.filter(Boolean).join(' · ')));
  } else card.append(element('p', '', t('noDataYet')));
  card.append(element('p', '', t('resetCheck')));
  const open = element('button', 'text-button', t('resetView'));
  onStart(open, () => vibe.openReset(key));
  card.append(open);
  return card;
}

function periodName(minutes: number) {
  const period = durationLabel(minutes);
  return t(period.labelKey, period.labelParams);
}

function renderResetAlerts(snapshot: Snapshot) {
  const now = Date.now();
  const active = (snapshot.resetAlerts ?? []).filter(alert => alert.announcedAt <= now && now < alert.expiresAt);
  const content = JSON.stringify([language, active, [...dismissedResets]]);
  if (content === alertContent) return;
  alertContent = content;
  const focused = document.activeElement;
  const key = ui.resetAlerts.contains(focused) ? focused?.closest<HTMLElement>('[data-key]')?.dataset.key : undefined;
  const opening = focused?.matches('.reset-card > button');
  ui.resetAlerts.replaceChildren(...active.map(resetCard));
  if (key) {
    const selector = opening ? `[data-key="${key}"] > button` : `button[data-key="${key}"], [data-key="${key}"] button`;
    (ui.resetAlerts.querySelector<HTMLButtonElement>(selector) ?? ui.refresh).focus();
  }
  clearTimeout(expiryTimer);
  const first = Math.min(...active.map(alert => alert.expiresAt));
  if (Number.isFinite(first))
    expiryTimer = window.setTimeout(
      () => {
        renderResetAlerts(current());
      },
      Math.min(first - now, 2147483647)
    );
}

// --------------------------------------------------------------- suggestions

const folderName = (dir: string): string => dir.split(/[\\/]/).filter(Boolean).at(-1) ?? dir;

function suggestionCard(suggestion: Suggestion): HTMLElement {
  const { accounts } = current().settings;
  const account = accounts.find(a => a.id === suggestion.accountId);
  const name = `${providerById(suggestion.providerId).name}${account ? ` · ${accountName(account)}` : ''}`;
  const project = folderName(suggestion.projectDir);
  const target = successorName(suggestion.providerId, suggestion.target, accounts, t);
  const card = element('div', `suggestion ${suggestion.kind}`);
  card.dataset.provider = suggestion.target.providerId;
  const text = element('div', 'suggestion-text');
  text.title = suggestion.projectDir;
  text.append(
    element(
      'strong',
      '',
      suggestion.kind === 'return'
        ? t('suggestionReturnTitle', { name })
        : suggestion.kind === 'reopen'
          ? t('suggestionReopenTitle', { name })
          : t('suggestionLowTitle', { name, quota: formatPercent(suggestion.remainingPercent, language) })
    ),
    element(
      'span',
      '',
      suggestion.kind === 'return'
        ? t('suggestionReturnBody', { project })
        : suggestion.kind === 'reopen'
          ? t('suggestionReopenBody', { project, target })
          : t('suggestionLowBody', { project, target })
    )
  );
  const go = element('button', 'suggestion-action', t(SUGGESTION_BUTTONS[suggestion.kind]));
  onClick(go, async () => {
    const result = await vibe.continueWork(suggestion.id);
    if (result.status === 'canceled') return;
    toast(continuedMessage(result, suggestion.providerId));
  });
  const dismiss = element('button', 'suggestion-dismiss', '✕');
  dismiss.title = t('dismissSuggestion');
  dismiss.setAttribute('aria-label', dismiss.title);
  onClick(dismiss, async () => {
    render(await vibe.dismissSuggestion(suggestion.id));
  });
  card.append(text, go, dismiss);
  return card;
}

function renderSuggestions(snapshot: Snapshot): void {
  ui.suggestions.replaceChildren(...(snapshot.suggestions ?? []).map(suggestionCard));
}

// What the tool's maker reports about its service: a slow or failing tool may not be the user's limit.
function serviceIssueNote(issue: ServiceIssue): HTMLElement {
  const note = element('div', `service-issue ${issue.status}`);
  note.append(element('span', '', t('serviceIssue', { state: t(SERVICE_STATUS_TEXT[issue.status]) })));
  return note;
}

function accountsInView(
  accounts: readonly MeasuredAccount[],
  compare: boolean,
  shown: MeasuredAccount | undefined
): readonly MeasuredAccount[] {
  if (compare) return accounts;
  return shown ? [shown] : [];
}

function providerCard(state: ProviderState): HTMLElement {
  const provider = providerById(state.id);
  const section = element('section', 'provider');
  section.dataset.provider = provider.id;
  const monitor = state.accounts.find(a => a.monitorOnly);
  const accounts = displayAccounts(state).filter(a => !a.monitorOnly);
  const compare = current().settings.compareAccounts && accounts.length > 1;
  const shown = compare
    ? undefined
    : (accounts.find(a => a.id === selectedAccount.get(provider.id)) ??
      accounts.find(a => a.providerId === 'codex' && a.status === 'ok' && isCodexBusinessPlan(a.plan)) ??
      accounts.find(matchesCodexLogin) ??
      (state.smartOrder ? accounts[0] : defaultShownAccount(accounts)));
  section.append(cardHeader(provider, accounts, shown));
  const issue = current().serviceIssues?.find(entry => entry.providerId === provider.id);
  if (issue) section.append(serviceIssueNote(issue));
  if (monitor && !accounts.some(matchesCodexLogin)) {
    const login = monitor.signedInAs
      ? formatAccountName({ signedInAs: monitor.signedInAs }, t)
      : accountMessage(provider, monitor, state.accounts) || t('noDataYet');
    const loginRow = element('div', 'codex-monitor codex-login-row', t('codexDefaultLogin', { name: login }));
    if (monitor.plan) loginRow.append(planBadge(monitor, 'plan-badge'));
    if (monitor.plan && monitor.status === 'stale') loginRow.append(element('span', '', t('refreshFailed')));
    section.append(loginRow);
    if (monitor.status === 'ok' && (!accounts.length || isCodexBusinessPlan(monitor.plan))) {
      const limits = cardWindows(shownWindows(monitor)).limits;
      if (limits.length)
        section.append(
          limitGrid(
            limits.map(w => quotaCell(w, monitor, limitLabel(w))),
            perLine(limits.length, 3)
          )
        );
    }
    const addAccounts = element('div', 'codex-add-accounts');
    addAccounts.append(addAccountButton('codex'));
    if (isCodexBusinessPlan(monitor.plan)) addAccounts.append(addAccountButton('codex', true));
    section.append(addAccounts);
  }
  if (compare) section.append(...compareBody(provider, accounts));
  else if (shown) section.append(...accountBody(provider, shown, accounts));
  else if (!monitor)
    section.append(
      element('div', 'empty', statusMessage(state) || t('status_no_accounts')),
      toolCannotStart(state) ? checkInstallButton() : signInButton(provider)
    );
  if (provider.id === 'codex') {
    const notes = element('div', 'codex-notes');
    if (compare) {
      // Only matching account identities establish a shared quota. Equal percentages do not.
      for (const [key, profiles] of Map.groupBy(accounts, account => account.accountKey)) {
        if (!key || profiles.length < 2) continue;
        const names = new Intl.ListFormat(language).format(profiles.map(accountName));
        notes.append(element('div', 'codex-shared-quota', t('duplicateCodexAccount', { names })));
      }
    }
    if (notes.childElementCount) section.append(notes);
  }
  const inView = accountsInView(accounts, compare, shown);
  if (provider.id === 'antigravity' && current().antigravityBackup) section.append(restoreAntigravityButton());
  const panels: CardPanel[] = [];
  const charted = inView.filter(a => chartedWindows(a).length);
  if (charted.length) panels.push(historySection(provider.id, charted));
  if (isProfileProvider(provider.id) && inView.length) panels.push(tokensSection(provider.id, inView));

  // Compared, the card speaks for its accounts: while all of them only hold the readings kept
  // from before the start, they are being read; and it shows their latest reading.
  const awaiting = accounts.length > 0 && accounts.every(a => a.awaitingRead === true || a.status === 'pending');
  const footerState = shown ?? { status: state.status, ...(awaiting ? { awaitingRead: true as const } : {}) };
  const status = footerState.status;
  const stale = status === 'stale' && !footerState.awaitingRead && !(shown && isSignedOut(shown));
  const latest = accounts.map(a => a.fetchedAt).reduce<string | undefined>((a, b) => (b && (!a || b > a) ? b : a), undefined);
  const footer = element('div', 'provider-status');
  const statusKey = statusTextKey(footerState);
  const freshness = element(
    'span',
    stale ? 'freshness stale' : 'freshness',
    [formatFreshness(shown ? shown.fetchedAt : (state.fetchedAt ?? latest), status, format()), statusKey ? t(statusKey) : '']
      .filter(Boolean)
      .join(' · ')
  );
  footer.append(...panels.map(p => p.toggle), freshness);
  section.append(footer, ...panels.map(p => p.panel));
  return section;
}

// Where the copy can update itself: download, then restart into it. Elsewhere the release page
// stays the way, with the reason, and Download opens this machine's installer when the release
// has one.
// The release whose banner was closed; a newer release shows it again. Storage can be unavailable.
const DISMISSED_UPDATE_KEY = 'vibe.dismissedUpdate';
const dismissedUpdate = (): string | null => {
  try {
    return localStorage.getItem(DISMISSED_UPDATE_KEY);
  } catch {
    return null;
  }
};
let dismissedThisRun: string | undefined;

function renderUpdateInstall(install: UpdateInstall | undefined, update: UpdateInfo | undefined): void {
  const byHand = install?.state === 'unsupported' && Boolean(update?.download);
  ui.updateInstall.hidden = !install || (install.state === 'unsupported' && !byHand);
  ui.updateNote.hidden = install?.state !== 'unsupported';
  ui.updateNote.textContent = install?.state === 'unsupported' ? t(UNSUPPORTED_UPDATE[install.reason]) : '';
  ui.updateInstall.disabled = install?.state === 'downloading';
  if (byHand) ui.updateInstall.textContent = t('updateDownload');
  if (!install || install.state === 'unsupported') return;
  ui.updateInstall.textContent =
    install.state === 'downloading'
      ? t('updateDownloading', { n: formatPercent(install.percent, language) })
      : t(install.state === 'downloaded' ? 'updateRestart' : install.state === 'failed' ? 'updateRetry' : 'updateDownload');
}

// A control the user is working in a card (an account picker, open or focused) is not torn
// down under them: the cards are rebuilt once it loses focus.
const workingInCards = (focused: Element | null): boolean => focused instanceof HTMLSelectElement && ui.providers.contains(focused);

// `focused` is the element that has the focus, or is getting it.
function renderCards(providers: readonly ProviderState[], compact: boolean, focused: Element | null): void {
  cardsStale = workingInCards(focused);
  if (cardsStale) return;
  // Rebuilding the cards would collapse open sections; keep them open.
  const openSections = (selector: string): Set<string | undefined> =>
    new Set(
      $$(selector, HTMLElement).map(node => {
        const card = node.closest('.provider');
        return card instanceof HTMLElement ? card.dataset.provider : undefined;
      })
    );
  const spending = openSections('.provider details.spending[open]');
  const open = Object.values(CARD_SECTIONS).map(
    section => [section, openSections(`.provider .card-toggle[data-section="${section}"][aria-expanded="true"]`)] as const
  );
  ui.providers.replaceChildren(...providers.map(compact ? compactRow : providerCard));
  for (const card of $$('.provider', HTMLElement, ui.providers)) {
    const details = card.querySelector('details.spending');
    if (details instanceof HTMLDetailsElement && spending.has(card.dataset.provider)) details.open = true;
    for (const [section, providerIds] of open) {
      const toggle = card.querySelector(`.card-toggle[data-section="${section}"]`);
      if (toggle instanceof HTMLButtonElement && providerIds.has(card.dataset.provider)) toggle.click();
    }
  }
}

// While focus leaves, the active element is still the one it leaves: what gets it decides.
ui.providers.addEventListener('focusout', event => {
  const next = event.relatedTarget instanceof Element ? event.relatedTarget : null;
  if (cardsStale && !workingInCards(next)) render(current(), next);
});

function render(snapshot: Snapshot, focused: Element | null = document.activeElement): void {
  state = snapshot;
  language = isLanguage(snapshot.settings.language) ? snapshot.settings.language : DEFAULT_LANGUAGE;
  document.documentElement.lang = language;
  applyStaticText();

  const order = visibleProviders(snapshot.settings);
  // A tool that only reports its quota has a card once there is a sign-in to read it with.
  const providers = snapshot.providers
    .filter(p => order.includes(p.id) && (providerById(p.id).runsWork || p.accounts.length))
    .sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  const { compact } = snapshot.settings;
  document.body.classList.toggle('compact', compact);
  renderCards(providers, compact, focused);
  renderResetAlerts(snapshot);
  renderSuggestions(snapshot);
  const notice = snapshot.settingsNotice;
  ui.settingsNotice.hidden = !notice;
  ui.settingsNoticeText.textContent = notice ? t(NOTICE_TEXT[notice]) : '';
  // Restored settings only need to be acknowledged; the others need a decision in Settings.
  ui.settingsNoticeAction.textContent = t(notice === 'recovered' ? 'dismissSuggestion' : 'settings');
  ui.updateBanner.hidden = !snapshot.update || snapshot.update.version === (dismissedThisRun ?? dismissedUpdate());
  ui.updateText.textContent = snapshot.update ? t('updateAvailable', { version: snapshot.update.version }) : '';
  renderUpdateInstall(snapshot.updateInstall, snapshot.update);
  ui.overallStatus.textContent = snapshot.refreshing ? t('readingQuotas') : t('servicesOnDevice', { n: providers.length });
  ui.overallStatus.classList.toggle('refreshing', snapshot.refreshing);
  ui.refresh.disabled = snapshot.refreshing;
  ui.pin.setAttribute('aria-pressed', String(snapshot.settings.pinned));
  ui.compactButton.setAttribute('aria-pressed', String(compact));
  ui.compactButton.title = t(compact ? 'fullView' : 'compactView');
  ui.compactButton.setAttribute('aria-label', ui.compactButton.title);
  fitCompactWindow(compact);
  ui.refreshLabel.textContent = t('autoRefresh', { time: formatInterval(snapshot.settings.intervalSeconds, 'narrow') });
  ui.platformLabel.textContent = t(vibe.platform === 'darwin' ? 'menuBar' : vibe.platform === 'linux' ? 'linuxTray' : 'systemTray');
}

// ------------------------------------------------------------------- settings

// A rejected change would leave the control showing what the user picked; the settings are
// drawn again from what is stored.
async function changeSettings(task: () => Promise<void>): Promise<void> {
  try {
    await task();
  } catch (error) {
    await renderSettings();
    throw error;
  }
}

const saveSettings = (patch: SettingsPatch): Promise<void> =>
  changeSettings(async () => {
    render(await vibe.saveSettings(patch));
  });

// A list in which each tool can move one place up or down; the one it passes takes its place.
function moveButton(direction: -1 | 1, name: string, onMove: (() => Promise<void>) | undefined): HTMLButtonElement {
  const button = element('button', 'icon-button', direction < 0 ? '↑' : '↓');
  button.type = 'button';
  button.title = t(direction < 0 ? 'moveUp' : 'moveDown', { name });
  button.setAttribute('aria-label', button.title);
  button.disabled = !onMove;
  if (onMove) onClick(button, onMove);
  return button;
}

function swapped<T>(list: readonly T[], from: number, to: number): T[] {
  return list.map((item, i) => (i === from ? (list.at(to) ?? item) : i === to ? (list.at(from) ?? item) : item));
}

function renderProviderOrder(): void {
  const order = normalizeProviderOrder(current().settings.providerOrder);
  ui.providerOrder.replaceChildren(
    ...order.map((providerId, slot) => {
      const row = element('li', 'fallback-row');
      row.dataset.provider = providerId;
      const move = (direction: -1 | 1): HTMLButtonElement => {
        const to = slot + direction;
        return moveButton(
          direction,
          providerById(providerId).name,
          to < 0 || to >= order.length
            ? undefined
            : async () => {
                await saveSettings({ providerOrder: swapped(order, slot, to) });
                renderProviderOrder();
                // Without an order of its own, the window follows this one.
                renderAccounts();
              }
        );
      };
      row.append(
        element('span', 'fallback-slot-badge', String(slot + 1)),
        element('span', 'fallback-name', providerLabel(providerId)),
        move(-1),
        move(1)
      );
      return row;
    })
  );
}

// The tool's default model, for a handover or a smart launch, when the tool takes one.
async function fillPreferredModel(provider: Provider, select: HTMLSelectElement): Promise<void> {
  const available = await getModels();
  const chosen = current().settings.preferredModels[provider.id];
  fillSelect(select, modelChoices(available[provider.id], chosen), chosen ?? '');
}

function preferredModelSelect(provider: Provider): HTMLSelectElement {
  const select = element('select', 'compact-select model-select');
  select.id = `preferred-${provider.id}`;
  select.setAttribute('aria-label', `${provider.name} · ${t('preferredModelsTitle')}`);
  select.title = t('preferredModelsSubtitle');
  onChange(select, async () => {
    const { [provider.id]: _previous, ...others } = current().settings.preferredModels;
    await saveSettings({ preferredModels: select.value ? { ...others, [provider.id]: select.value } : others });
  });
  void fillPreferredModel(provider, select);
  return select;
}

// One row per project: its tool, model, account and continuation, each optional. A choice the
// tool no longer offers (a removed account) still shows, so the user sees it and can change it.
// Changes go to the preference by its folder (one per folder), not by its row: a row's place
// can change between its rendering and a click.
async function projectRow(preference: ProjectPreference): Promise<HTMLElement> {
  const isThis = (p: ProjectPreference): boolean => p.projectDir === preference.projectDir;
  const row = element('div', 'project-item');
  const name = folderName(preference.projectDir);
  const title = element('div', 'project-item-top');
  const label = element('strong', 'project-name', name);
  label.title = preference.projectDir;
  const remove = element('button', 'remove-account', t('removeProject'));
  remove.type = 'button';
  remove.setAttribute('aria-label', `${name} ${t('removeProject')}`);
  onClick(remove, async () => {
    await saveSettings({ projectPreferences: current().settings.projectPreferences.filter(p => !isThis(p)) });
    await renderProjectPreferences();
  });
  title.append(label, remove);

  // Applies `change` and drops the optional choices in `clear`.
  const update = async (change: Partial<ProjectPreference>, clear: readonly ProjectChoice[] = []): Promise<void> => {
    const kept = (key: ProjectChoice): boolean => !clear.includes(key);
    const next = current().settings.projectPreferences.map((p): ProjectPreference => {
      if (!isThis(p)) return p;
      const { tool, model, accountId, ...rest } = { ...p, ...change };
      return {
        ...rest,
        ...(tool !== undefined && kept('tool') ? { tool } : {}),
        ...(model !== undefined && kept('model') ? { model } : {}),
        ...(accountId !== undefined && kept('accountId') ? { accountId } : {})
      };
    });
    await saveSettings({ projectPreferences: next });
    await renderProjectPreferences();
  };
  const field = (labelKey: MessageKey, select: HTMLSelectElement): HTMLLabelElement => {
    const wrapper = element('label', 'field');
    select.setAttribute('aria-label', `${name} · ${t(labelKey)}`);
    wrapper.append(element('span', '', t(labelKey)), select);
    return wrapper;
  };

  const tool = element('select');
  fillSelect(tool, [['', t('projectAnyTool')], ...WORK_PROVIDER_IDS.map(id => [id, providerLabel(id)] as const)], preference.tool ?? '');
  onChange(tool, () => {
    const chosen = selectedProvider(tool);
    // A model or account belongs to one tool; changing the tool drops them.
    return chosen ? update({ tool: chosen }, ['model', 'accountId']) : update({}, ['tool', 'model', 'accountId']);
  });
  const fields = [field('projectTool', tool)];

  if (preference.tool) {
    const toolId = preference.tool;
    if (providerById(toolId).acceptsModel) {
      const available = (await getModels())[toolId];
      const model = element('select');
      const choices = [...new Set([...available, ...(preference.model ? [preference.model] : [])])];
      fillSelect(model, [['', t('toolDefault')], ...choices.map(m => [m, m] as const)], preference.model ?? '');
      onChange(model, () => (model.value ? update({ model: model.value }) : update({}, ['model'])));
      fields.push(field('projectModel', model));
    }
    const accounts = current().settings.accounts.filter(a => a.providerId === toolId);
    const account = element('select');
    const entries: (readonly [string, string])[] = [['', t('projectAnyAccount')], ...accounts.map(a => [a.id, accountName(a)] as const)];
    if (preference.accountId && !accounts.some(a => a.id === preference.accountId))
      entries.push([preference.accountId, t('projectMissingAccount')]);
    fillSelect(account, entries, preference.accountId ?? '');
    onChange(account, () => (account.value ? update({ accountId: account.value }) : update({}, ['accountId'])));
    fields.push(field('projectAccount', account));
  }

  const auto = element('select');
  fillSelect(
    auto,
    PROJECT_AUTO_CONTINUE.map(([value, key]) => [value, t(key)] as const),
    preference.autoContinue
  );
  onChange(auto, () => {
    const chosen = PROJECT_AUTO_CONTINUE.find(([value]) => value === auto.value)?.[0];
    return chosen ? update({ autoContinue: chosen }) : Promise.resolve();
  });
  fields.push(field('projectAutoContinue', auto));

  const grid = element('div', 'project-fields');
  grid.append(...fields);
  row.append(title, grid);
  return row;
}

async function renderProjectPreferences(): Promise<void> {
  const { projectPreferences } = current().settings;
  const rows = await Promise.all(projectPreferences.map(preference => projectRow(preference)));
  ui.projectPreferences.replaceChildren(...(rows.length ? rows : [element('p', 'help', t('projectPreferencesEmpty'))]));
}

// ---------------------------------------------------------------- transitions

function transitionItem(record: TransitionRecord): HTMLElement {
  const item = element('li', `record-item status-${record.status}`);
  const project = folderName(record.projectDir);
  const top = element('div', 'record-top');
  top.append(element('strong', '', project), element('span', 'record-status', t(TRANSITION_STATUS[record.status])));
  const accounts = current().settings.accounts;
  const route = `${successorName(record.source.providerId, { providerId: record.source.providerId, accountId: record.source.accountId }, accounts, t)} → ${successorName(record.source.providerId, record.target, accounts, t)}`;
  const details = element('div', 'record-detail', `${route} · ${formatAge(record.updatedAt, format())}`);
  item.append(top, details);
  if (record.errorCode) item.append(element('div', 'record-error', describe(record.errorCode, record.errorParams)));
  // Only a failure the app can try again gets the button: one with its offer still there.
  if (record.retryable) {
    const retry = element('button', 'secondary-button gap-top-sm', t('retryTransition'));
    retry.type = 'button';
    onClick(retry, async () => {
      const result = await vibe.retryTransition(record.id);
      if (result.status === 'continued') toast(continuedMessage(result, record.source.providerId));
      await renderTransitions();
    });
    item.append(retry);
  }
  return item;
}

async function renderTransitions(): Promise<void> {
  const records = (await vibe.transitions()).sort((a, b) => b.updatedAt - a.updatedAt);
  ui.transitionsList.replaceChildren(...(records.length ? records.map(transitionItem) : [element('li', 'help', t('transitionsEmpty'))]));
}

onClick(ui.transitionsButton, () => {
  ui.transitionsList.replaceChildren(loadingNote('li'));
  return openDialog(ui.transitionsDialog, renderTransitions);
});

// ---------------------------------------------------------------- diagnostics

function installedText(installed: boolean | null): string {
  if (installed === null) return t('installedUnknown');
  return t(installed ? 'installedYes' : 'installedNo');
}

function diagnosticsCard(entry: Diagnostics['providers'][number]): HTMLElement {
  const card = element('section', 'record-item');
  card.dataset.provider = entry.id;
  const top = element('div', 'record-top');
  top.append(element('strong', '', providerLabel(entry.id)), element('span', 'record-status', installedText(entry.installed)));
  card.append(top);
  if (!entry.accounts.length) card.append(element('div', 'record-detail', t('status_no_accounts')));
  for (const account of entry.accounts) {
    const line = element('div', `record-detail${account.stale ? ' stale' : ''}`);
    const state = account.messageCode ? describe(account.messageCode) : t(STATUS_TEXT[account.status] ?? 'reading');
    const age = account.ageMs === null ? t('notMeasuredYet') : formatAge(Date.now() - account.ageMs, format());
    line.textContent = `${t('accountOrdinal', { n: account.ordinal })}${account.enabled ? '' : ` (${t('accountDisabled')})`} · ${state} · ${account.stale ? t('staleAge', { age }) : age}`;
    card.append(line);
    if (account.remedy) card.append(element('div', 'record-remedy', `${t('nextStep')}: ${t(account.remedy)}`));
  }
  if (entry.remedy && !entry.accounts.some(a => a.remedy === entry.remedy))
    card.append(element('div', 'record-remedy', `${t('nextStep')}: ${t(entry.remedy)}`));
  return card;
}

// Failures the app did not foresee, newest first: when, in what action, and what kind of error.
function faultsCard(faults: readonly Fault[]): HTMLElement {
  const card = element('section', 'record-item');
  card.append(element('strong', '', t('faultsTitle')));
  for (const fault of faults)
    card.append(element('div', 'record-detail', `${formatDate(new Date(fault.at), language)} · ${fault.action} · ${fault.error}`));
  return card;
}

onClick(ui.diagnosticsButton, () => {
  ui.diagnosticsList.replaceChildren(loadingNote());
  return openDialog(ui.diagnosticsDialog, async () => {
    const diagnostics = await vibe.diagnostics();
    ui.diagnosticsList.replaceChildren(
      ...diagnostics.providers.map(diagnosticsCard),
      ...(diagnostics.faults.length ? [faultsCard(diagnostics.faults)] : [])
    );
  });
});
onClick(ui.diagnosticsCopy, async () => {
  await vibe.copyDiagnostics();
  toast(t('reportCopied'));
});
onClick(ui.diagnosticsExport, async () => {
  if ((await vibe.exportDiagnostics()).status === 'saved') toast(t('reportSaved'));
});

// The latest reading of a configured account, when there is one.
const measuredAccount = (account: Account): MeasuredAccount | undefined =>
  current()
    .providers.find(p => p.id === account.providerId)
    ?.accounts.find(a => a.id === account.id);

const readEveryText = (minutes: number): string =>
  new Intl.DurationFormat(language, { style: 'long' }).format({ hours: Math.floor(minutes / 60), minutes: minutes % 60 });

// Each edit builds on the previous reply. Two quick moves (or a rename and a move)
// otherwise each send the original list, silently losing the first edit.
let accountEdits = Promise.resolve();
function editAccounts(patch: (settings: Snapshot['settings']) => SettingsPatch): Promise<void> {
  const edit = accountEdits.then(async () => {
    await saveSettings(patch(current().settings));
    renderAccounts();
  });
  accountEdits = edit.catch(() => undefined);
  return edit;
}

// One line per account: the main-account star, its name, plan and state; naming, reading and
// removal sit behind its menu.
function accountRow(provider: Provider, account: Account, rank: number, count: number): HTMLElement {
  const item = element('div', 'account-item');
  item.dataset.account = account.id;
  const measured = measuredAccount(account);
  const name = accountName(measured ?? account);
  if (provider.runsWork && count > 1) {
    const select = element('select', 'account-rank');
    select.title = `${t('accountPriority')} · ${name}`;
    select.setAttribute('aria-label', select.title);
    for (let i = 1; i <= count; i++) select.append(option(String(i), String(i)));
    select.value = String(rank);
    onChange(select, async () => {
      const index = Number(select.value) - 1;
      await editAccounts(({ accounts, accountStrategy }) => ({
        accounts: moveAccount(accounts, account, index),
        accountStrategy: { ...accountStrategy, [provider.id]: 'order' }
      }));
      ui.accountSettings.querySelector<HTMLSelectElement>(`[data-account="${account.id}"] .account-rank`)?.focus();
    });
    item.append(select);
  }
  const star = element('button', `star-button${account.primary ? ' is-primary' : ''}`, account.primary ? '★' : '☆');
  star.type = 'button';
  star.title = t(account.primary ? 'isPrimary' : 'makePrimary', { name });
  star.setAttribute('aria-label', star.title);
  star.setAttribute('aria-pressed', String(account.primary));
  onClick(star, async () => {
    if (account.primary) return;
    await editAccounts(({ accounts }) => ({ accounts: moveAccount(accounts, account, 0) }));
  });
  item.append(star, element('span', 'account-item-name', name));
  if (measured?.plan) item.append(planBadge(measured, 'plan-pill'));
  if (measured && isActiveAntigravity(provider, measured)) item.append(element('span', 'account-in-use', `● ${t('inUseNote')}`));
  const spacer = element('span', 'account-item-spacer');
  item.append(spacer);
  if (account.readEveryMinutes) {
    const reads = element('span', 'account-item-read', readEveryText(account.readEveryMinutes));
    reads.title = t('accountReadTitle');
    item.append(reads);
  }

  const menu = element('details', 'account-menu');
  const summary = element('summary', 'icon-button', '⋯');
  summary.title = t('accountMenu', { name });
  summary.setAttribute('aria-label', summary.title);
  const panel = element('div', 'account-menu-panel');
  const input = element('input', 'account-label-input');
  input.type = 'text';
  input.value = account.label ?? '';
  // Without a typed name the account goes by the name it would show (its sign-in before the @).
  const signedInAs = measured?.signedInAs;
  const { labelKey } = account;
  input.placeholder =
    signedInAs || labelKey
      ? formatAccountName({ ...(signedInAs ? { signedInAs } : {}), ...(labelKey ? { labelKey } : {}) }, t)
      : t('accountLabelPlaceholder');
  input.maxLength = 64;
  // Clearing a custom name restores the app-supplied one when there is one.
  onChange(input, async () => {
    const label = input.value.trim();
    await editAccounts(({ accounts }) => ({
      accounts: accounts.map(a => {
        if (a.id !== account.id) return a;
        const { label: _old, ...rest } = a;
        return label ? { ...rest, label } : rest;
      })
    }));
  });
  const inputWrap = element('label', 'field');
  inputWrap.append(element('span', '', t('accountLabelTitle')), input);
  const remove = element('button', 'remove-account', t('removeAccount'));
  remove.type = 'button';
  remove.setAttribute('aria-label', `${name} · ${t('removeAccount')}`);
  onClick(remove, async () => {
    if (!confirm(t('confirmRemoveAccount', { label: name }))) return;
    render(await vibe.dismissAccount(account.id));
    await renderSettings();
  });
  panel.append(inputWrap, readEverySelect(provider, account));
  if (provider.id === 'codex' && account.enabled && account.configDir && !account.monitorOnly && defaultCodexHasBusiness()) {
    const label = t('codexSignInDefaultWorkspace');
    const workspaceLogin = element('button', 'secondary-button', label);
    workspaceLogin.setAttribute('aria-label', `${label} · ${name}`);
    onStart(workspaceLogin, async () => {
      await vibe.signIn('codex', account.id, true);
      toast(t('signInOpened', { tool: provider.name }));
    });
    panel.append(workspaceLogin);
  }
  panel.append(remove);
  menu.append(summary, panel);
  // One menu open at a time.
  menu.addEventListener('toggle', () => {
    if (menu.open)
      for (const other of ui.accountSettings.querySelectorAll('details.account-menu[open]'))
        if (other !== menu) other.removeAttribute('open');
  });
  item.append(menu);
  return item;
}

// How often the background refresh reads the account. A refresh the user asks for, and the app's
// start, read it anyway; a reset it reported reads it when it comes.
function readEverySelect(provider: Provider, account: Account): HTMLElement {
  const select = element('select');
  select.setAttribute('aria-label', `${provider.name} · ${t('accountReadTitle')}`);
  fillSelect(
    select,
    [['', t('accountReadAuto')], ...ACCOUNT_READ_MINUTES.map(m => [String(m), readEveryText(m)] as const)],
    account.readEveryMinutes ? String(account.readEveryMinutes) : ''
  );
  select.title = t('accountReadAutoDetail');
  onChange(select, async () => {
    const minutes = Number(select.value);
    await editAccounts(({ accounts }) => ({
      accounts: accounts.map(a => {
        if (a.id !== account.id) return a;
        const { readEveryMinutes: _old, ...rest } = a;
        return minutes ? { ...rest, readEveryMinutes: minutes } : rest;
      })
    }));
  });
  const wrap = element('label', 'field');
  wrap.append(element('span', '', t('accountReadTitle')), select);
  return wrap;
}

function addAccountButton(providerId: AddableProviderId, chooseWorkspace = false): HTMLButtonElement {
  const tool = providerById(providerId).name;
  const business = providerId === 'codex' && defaultCodexHasBusiness();
  const label = chooseWorkspace ? t('codexAddOtherWorkspace') : t('addAccountBtn', { tool: business ? `${tool} Business` : tool });
  const button = element('button', 'secondary-button small-button', label);
  onStart(button, async () => {
    render(await vibe.addAccount(providerId, chooseWorkspace ? true : business ? false : undefined));
    showSettingsMessage(t('signInOpened', { tool }));
    await renderSettings();
  });
  return button;
}

// The model groups a tool's limits come in (Claude's Fable, Antigravity's Gemini and Claude-and-GPT
// ones), each with a box: a group unticked is left out of the cards, the compact rows, the tray
// and the choice of an account. One group stays shown, so the card always has a limit.
function limitGroupsControl(provider: Provider): HTMLElement | null {
  const hidden = current().settings.hiddenLimitGroups;
  const prefix = `${provider.id}:`;
  const groups = new Map<string, string>();
  const record = (name: string): void => {
    const key = limitGroupKey(provider.id, name);
    if (name.trim() && !groups.has(key)) groups.set(key, name.trim());
  };
  for (const account of current().providers.find(p => p.id === provider.id)?.accounts ?? [])
    for (const window of account.windows) if (window.scope) record(window.scope);
  for (const key of hidden) if (key.startsWith(prefix) && !groups.has(key)) groups.set(key, key.slice(prefix.length));
  const hasWhole = current()
    .providers.find(p => p.id === provider.id)
    ?.accounts.some(account => account.windows.some(w => !w.scope && w.section !== 'details'));
  if (!groups.size || (groups.size < 2 && !hasWhole && !hidden.some(key => key.startsWith(prefix)))) return null;
  const shownCount = [...groups.keys()].filter(key => !hidden.includes(key)).length;
  const section = element('div', 'limit-groups');
  section.append(element('span', 'limit-groups-title', t('limitGroupsTitle')));
  const list = element('div', 'limit-groups-list');
  for (const [key, name] of groups) {
    const isHidden = hidden.includes(key);
    const label = element('label', 'limit-chip');
    const checkbox = element('input');
    checkbox.type = 'checkbox';
    checkbox.checked = !isHidden;
    checkbox.disabled = !isHidden && !hasWhole && shownCount <= 1;
    onChange(checkbox, async () => {
      const rest = current().settings.hiddenLimitGroups.filter(entry => entry !== key);
      await saveSettings({ hiddenLimitGroups: checkbox.checked ? rest : [...rest, key] });
      renderAccounts();
    });
    label.append(checkbox, element('span', '', name));
    list.append(label);
  }
  section.append(list);
  return section;
}

// An eye, struck through when the tool is hidden.
function eyeIcon(struck: boolean): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const paths = [
    'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z',
    'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
    ...(struck ? ['M4 4l16 16'] : [])
  ];
  for (const d of paths) {
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

// The tools with a 5-hour and a weekly limit, which Settings can show in one box per account.
const COMBINABLE_TOOLS: ReadonlySet<ProviderId> = new Set(['claude', 'codex', 'antigravity']);

function combinedLimitsToggle(provider: Provider): HTMLElement {
  const row = element('label', 'toggle-row combined-limits-row');
  const input = element('input');
  input.type = 'checkbox';
  input.checked = current().settings.combinedLimits.includes(provider.id);
  onChange(input, () => {
    const others = current().settings.combinedLimits.filter(id => id !== provider.id);
    return saveSettings({ combinedLimits: input.checked ? [...others, provider.id] : others });
  });
  row.append(input, element('span', '', t('combinedLimitsLabel')));
  return row;
}

function toolCard(provider: Provider, order: readonly ProviderId[]): HTMLElement {
  const { accounts, hiddenProviders } = current().settings;
  const owned = accounts.filter(a => a.providerId === provider.id && !isCodexHome(a)).sort(primaryFirst);
  const hidden = hiddenProviders.includes(provider.id);
  const card = element('div', 'provider-settings-card');
  card.dataset.provider = provider.id;
  const header = element('div', 'provider-card-header');
  header.append(element('span', 'brand-avatar-badge', provider.glyph), element('strong', 'provider-name-text', provider.name));
  // Up and down pass the next tool shown the same way (hidden or not): passing one out of sight
  // would change nothing the user sees.
  const slot = order.indexOf(provider.id);
  const neighbour = (direction: -1 | 1): number => {
    for (let i = slot + direction; i >= 0 && i < order.length; i += direction) {
      const id = order[i];
      if (id && hiddenProviders.includes(id) === hidden) return i;
    }
    return -1;
  };
  const move = (direction: -1 | 1): HTMLButtonElement => {
    const to = neighbour(direction);
    return moveButton(
      direction,
      provider.name,
      to < 0
        ? undefined
        : async () => {
            await saveSettings({ homeOrder: swapped(order, slot, to) });
            renderAccounts();
          }
    );
  };
  const toggle = element('button', 'icon-button');
  toggle.append(eyeIcon(hidden));
  toggle.type = 'button';
  toggle.title = t(hidden ? 'showTool' : 'hideTool', { name: provider.name });
  toggle.setAttribute('aria-label', toggle.title);
  toggle.setAttribute('aria-pressed', String(hidden));
  // A tool that runs work always stays: the window would have nothing to show.
  toggle.disabled = !hidden && provider.runsWork && WORK_PROVIDER_IDS.every(id => id === provider.id || hiddenProviders.includes(id));
  onClick(toggle, async () => {
    await saveSettings({
      hiddenProviders: hidden ? hiddenProviders.filter(id => id !== provider.id) : [...hiddenProviders, provider.id]
    });
    renderAccounts();
  });
  header.append(element('span', 'account-item-spacer'));
  if (provider.acceptsModel) {
    const select = preferredModelSelect(provider);
    const label = element('label', 'model-label', t('modelLabel'));
    label.htmlFor = select.id;
    const field = element('span', 'model-field');
    field.append(label, select);
    header.append(field);
  }
  header.append(move(-1), move(1), toggle);
  card.append(header);
  if (COMBINABLE_TOOLS.has(provider.id)) card.append(combinedLimitsToggle(provider));
  // A hidden tool keeps its settings: handover and the command line still use it.
  const rows = element('div', 'provider-accounts-list');
  const home = provider.id === 'codex' && accounts.find(isCodexHome);
  if (home) {
    const measured = measuredAccount(home);
    const name =
      measured?.status === 'ok' && measured.signedInAs ? formatAccountName({ signedInAs: measured.signedInAs }, t) : t('noDataYet');
    const info = element('label', 'toggle-row codex-monitor');
    const toggle = element('input');
    toggle.type = 'checkbox';
    toggle.checked = !!home.monitorOnly;
    onChange(toggle, async () => {
      const checked = toggle.checked;
      await editAccounts(({ accounts }) => ({
        accounts: accounts.map(a => {
          if (a.id !== home.id) return a;
          const { monitorOnly: _old, ...rest } = a;
          return checked ? { ...rest, monitorOnly: true as const } : rest;
        })
      }));
      if (checked) await vibe.refresh();
    });
    info.append(toggle, element('span', '', t('monitorCodexLogin')));
    if (home.monitorOnly && measured?.status === 'ok' && measured.signedInAs) info.append(element('span', 'codex-monitor', name));
    info.title = home.configDir ?? '';
    rows.append(info);
  }
  if (provider.runsWork && owned.length > 1) {
    const mode = element('div', 'account-order');
    mode.id = `strategy-${provider.id}`;
    radioGroup(
      mode,
      ['default', 'order', 'smart'] as const,
      {
        default: 'mostQuotaOnStop',
        order: 'continueInOrder',
        smart: 'smartAccountOrder'
      },
      value =>
        editAccounts(({ accountStrategy }) => {
          const { [provider.id]: _old, ...others } = accountStrategy;
          return { accountStrategy: value === 'default' ? others : { ...others, [provider.id]: value } };
        })
    )(current().settings.accountStrategy[provider.id] ?? 'default');
    rows.append(mode);
  }
  rows.append(...owned.map((account, i) => accountRow(provider, account, i + 1, owned.length)));
  card.append(rows);
  const footer = element('div', 'provider-card-footer');
  const groupsControl = limitGroupsControl(provider);
  if (groupsControl) footer.append(groupsControl);
  footer.append(element('span', 'account-item-spacer'));
  if (canAddAccount(provider.id)) footer.append(addAccountButton(provider.id));
  if (provider.id === 'codex') footer.append(addAccountButton('codex', true));
  if (provider.id === 'antigravity' && current().antigravityBackup) footer.append(restoreAntigravityButton('link-button'));
  if (footer.childElementCount > 1) card.append(footer);
  return card;
}

function renderAccounts(): void {
  const { settings } = current();
  const order = displayOrder(settings);
  const open = ui.accountSettings.querySelector<HTMLDetailsElement>('details.hidden-tools')?.open ?? false;
  // An account's menu stays open through the change made in it, with the focus where it was.
  const openMenu = ui.accountSettings.querySelector<HTMLDetailsElement>('details.account-menu[open]');
  const menuAccount = openMenu?.closest<HTMLElement>('.account-item')?.dataset.account;
  const focused =
    openMenu && document.activeElement && openMenu.contains(document.activeElement) ? document.activeElement.tagName : undefined;
  const shown = order.filter(id => !settings.hiddenProviders.includes(id)).map(id => toolCard(providerById(id), order));
  const hiddenIds = order.filter(id => settings.hiddenProviders.includes(id));
  ui.accountSettings.replaceChildren(...shown);
  if (hiddenIds.length) {
    const fold = element('details', 'hidden-tools');
    fold.open = open;
    fold.append(
      element('summary', '', t('hiddenToolsSummary', { names: hiddenIds.map(id => providerById(id).name).join(', ') })),
      ...hiddenIds.map(id => toolCard(providerById(id), order))
    );
    ui.accountSettings.append(fold);
  }
  if (menuAccount) {
    const item = [...ui.accountSettings.querySelectorAll<HTMLElement>('.account-item')].find(row => row.dataset.account === menuAccount);
    const menu = item?.querySelector<HTMLDetailsElement>('details.account-menu');
    if (menu) {
      menu.open = true;
      if (focused) menu.querySelector<HTMLElement>(`.account-menu-panel ${focused.toLowerCase()}`)?.focus();
    }
  }
  const { dismissedAccountIds } = settings;
  ui.restoreAccounts.replaceChildren();
  if (dismissedAccountIds.length) {
    const restore = element('button', 'secondary-button', t('restoreAccountsBtn', { n: dismissedAccountIds.length }));
    onClick(restore, async () => {
      render(await vibe.restoreDismissedAccounts());
      await renderSettings();
    });
    ui.restoreAccounts.append(restore);
  }
}

async function renderSettings(): Promise<void> {
  const { settings } = current();
  fillSelect(
    ui.language,
    SUPPORTED_LANGUAGES.map(code => [code, LOCALES[code].name] as const),
    settings.language
  );

  fillSelect(
    ui.interval,
    withSaved(REFRESH_INTERVAL_SECONDS.choices, settings.intervalSeconds).map(s => [String(s), formatInterval(s, 'long')] as const),
    String(settings.intervalSeconds)
  );
  const loginItem = await vibe.loginItem();
  ui.openAtLoginRow.hidden = !loginItem.supported;
  ui.openAtLogin.checked = loginItem.enabled;
  ui.notifications.checked = settings.notifications;
  ui.notificationsLabel.textContent = t('quotaNotifications', { n: formatPercent(settings.lowQuotaPercent, language) });
  fillSelect(
    ui.lowQuota,
    withSaved(LOW_QUOTA_RANGE.choices, settings.lowQuotaPercent).map(n => [String(n), formatPercent(n, language)] as const),
    String(settings.lowQuotaPercent)
  );
  ui.quietHours.checked = settings.quietHours !== undefined;
  ui.quietHoursTimes.hidden = !settings.quietHours;
  ui.quietStart.value = settings.quietHours?.start ?? DEFAULT_QUIET_HOURS.start;
  ui.quietEnd.value = settings.quietHours?.end ?? DEFAULT_QUIET_HOURS.end;
  ui.compareAccounts.checked = settings.compareAccounts;
  ui.checkUpdates.checked = settings.checkUpdates;
  ui.checkServiceStatus.checked = settings.checkServiceStatus;
  ui.startIdleWindows.checked = settings.startIdleWindows;
  ui.startHiddenGroups.checked = settings.startHiddenGroups;
  ui.startHiddenGroups.disabled = !settings.startIdleWindows;
  const { appVersion } = current();
  ui.appVersion.hidden = !appVersion;
  ui.appVersion.textContent = appVersion ? t('appVersionLabel', { version: appVersion }) : '';
  showAutoContinue(settings.autoContinue);
  showReturnToPrimary(settings.returnToPrimary);
  showReopenAfterRestart(settings.reopenAfterRestart);
  renderProviderOrder();
  renderAccounts();
  await renderProjectPreferences();
}

// An account's menu closes on a click anywhere outside it, as a menu does.
document.addEventListener('click', event => {
  for (const menu of document.querySelectorAll<HTMLDetailsElement>('details.account-menu[open]'))
    if (!(event.target instanceof Node && menu.contains(event.target))) menu.open = false;
});

// The settings come in four tabs; the one last open opens again.
let settingsTab = 'general';
function showSettingsTab(name: string, focus = false): void {
  settingsTab = name;
  for (const tab of ui.settingsTabs) {
    const selected = tab.id === `tab-${name}`;
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
    const panel = document.getElementById(tab.getAttribute('aria-controls') ?? '');
    if (panel) panel.hidden = !selected;
    if (selected && focus) tab.focus();
  }
  ui.settingsDialog.scrollTop = 0;
}
for (const [index, tab] of ui.settingsTabs.entries()) {
  tab.addEventListener('click', () => {
    showSettingsTab(tab.id.slice('tab-'.length));
  });
  // Arrow keys move along the tabs, as in any tab list.
  tab.addEventListener('keydown', event => {
    const count = ui.settingsTabs.length;
    const target =
      event.key === 'ArrowRight'
        ? (index + 1) % count
        : event.key === 'ArrowLeft'
          ? (index - 1 + count) % count
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? count - 1
              : -1;
    if (target < 0) return;
    event.preventDefault();
    const next = ui.settingsTabs[target];
    if (next) showSettingsTab(next.id.slice('tab-'.length), true);
  });
}

function openSettings(): Promise<void> {
  ui.settingsMessage.textContent = '';
  showSettingsTab(settingsTab);
  return openDialog(ui.settingsDialog, renderSettings);
}

onClick(ui.settingsButton, openSettings);
onChange(ui.language, async () => {
  if (!isLanguage(ui.language.value)) return;
  await saveSettings({ language: ui.language.value });
  await renderSettings();
});
onChange(ui.interval, () => saveSettings({ intervalSeconds: Number(ui.interval.value) }));
// The system may refuse the change (macOS can require approval): show what it settled on.
onChange(ui.openAtLogin, () =>
  changeSettings(async () => {
    ui.openAtLogin.checked = (await vibe.setLoginItem(ui.openAtLogin.checked)).enabled;
  })
);
onChange(ui.notifications, () => saveSettings({ notifications: ui.notifications.checked }));
onChange(ui.compareAccounts, () => saveSettings({ compareAccounts: ui.compareAccounts.checked }));
onChange(ui.checkUpdates, () => saveSettings({ checkUpdates: ui.checkUpdates.checked }));
onChange(ui.checkServiceStatus, () => saveSettings({ checkServiceStatus: ui.checkServiceStatus.checked }));
onChange(ui.startIdleWindows, () => {
  ui.startHiddenGroups.disabled = !ui.startIdleWindows.checked;
  return saveSettings({ startIdleWindows: ui.startIdleWindows.checked });
});
onChange(ui.startHiddenGroups, () => saveSettings({ startHiddenGroups: ui.startHiddenGroups.checked }));
onChange(ui.lowQuota, () => saveSettings({ lowQuotaPercent: Number(ui.lowQuota.value) }));
// Quiet hours are saved once both times are valid and different; the inputs keep the choice.
function saveQuietHours(): Promise<void> {
  ui.quietHoursTimes.hidden = !ui.quietHours.checked;
  if (!ui.quietHours.checked) return saveSettings({ quietHours: null });
  const quietHours = { start: ui.quietStart.value, end: ui.quietEnd.value };
  if (!quietHours.start || !quietHours.end || quietHours.start === quietHours.end) return Promise.resolve();
  return saveSettings({ quietHours });
}
onChange(ui.quietHours, saveQuietHours);
onChange(ui.quietStart, saveQuietHours);
onChange(ui.quietEnd, saveQuietHours);
onClick(ui.addProject, async () => {
  const projectDir = await vibe.selectDirectory({});
  if (!projectDir) return;
  const { projectPreferences } = current().settings;
  if (!projectPreferences.some(p => p.projectDir === projectDir))
    await saveSettings({ projectPreferences: [...projectPreferences, { projectDir, autoContinue: INHERIT }] });
  await renderProjectPreferences();
});
onClick(ui.exportSettings, async () => {
  if ((await vibe.exportSettings()).status === 'saved') showSettingsMessage(t('settingsExported'));
});
onClick(ui.importSettings, async () => {
  if ((await vibe.importSettings()).status !== 'imported') return;
  render(await vibe.snapshot());
  await renderSettings();
  showSettingsMessage(t('settingsImported'));
});
onClick(ui.resetSettings, async () => {
  render(await vibe.resetSettings());
  await renderSettings();
});
onClick(ui.settingsNoticeAction, async () => {
  if (current().settingsNotice === 'recovered') {
    render(await vibe.dismissSettingsNotice());
    return;
  }
  await openSettings();
});
// A setting chosen from a row of radio buttons, built from its values and their labels so that
// the two never part. The result shows the saved choice.
function radioGroup<T extends string>(
  container: HTMLElement,
  values: readonly T[],
  labels: Readonly<Record<T, MessageKey>>,
  save: (value: T) => Promise<unknown>
): (chosen: T) => void {
  const choices = values.map(value => {
    const input = element('input');
    input.type = 'radio';
    input.name = container.id;
    input.value = value;
    const text = element('span');
    text.dataset.i18n = labels[value];
    text.textContent = t(labels[value]);
    const row = element('label', 'toggle-row');
    row.append(input, text);
    return { value, input, row };
  });
  container.replaceChildren(...choices.map(choice => choice.row));
  onChange(container, async () => {
    const chosen = choices.find(choice => choice.input.checked);
    if (chosen) await save(chosen.value);
  });
  return chosen => {
    for (const choice of choices) choice.input.checked = choice.value === chosen;
  };
}

const showAutoContinue = radioGroup(ui.autoContinue, AUTO_CONTINUE, AUTO_CONTINUE_LABELS, autoContinue => saveSettings({ autoContinue }));
const showReturnToPrimary = radioGroup(ui.returnToPrimary, AUTOMATION_MODES, RETURN_TO_PRIMARY_LABELS, returnToPrimary =>
  saveSettings({ returnToPrimary })
);
const showReopenAfterRestart = radioGroup(ui.reopenAfterRestart, AUTOMATION_MODES, REOPEN_AFTER_RESTART_LABELS, reopenAfterRestart =>
  saveSettings({ reopenAfterRestart })
);

// ------------------------------------------------------------------- handover

function sessionLabel(session: SessionSummary, showProvider: boolean): string {
  const size = new Intl.NumberFormat(language, { style: 'unit', unit: 'megabyte', maximumFractionDigits: 1 });
  const sourceAccount = current().settings.accounts.find(account => account.id === session.source.accountId);
  const parts = [
    sourceAccount ? accountName(sourceAccount) : '',
    formatAge(session.updatedAt, format()),
    session.turnCount ? t('turnsCount', { n: session.turnCount }) : '',
    session.model,
    session.sizeBytes ? size.format(session.sizeBytes / BYTES_PER_MEGABYTE) : ''
  ].filter(Boolean);
  const title = session.title || t('untitledSession', { id: session.id.slice(0, SHORT_ID_LENGTH) });
  return `${showProvider ? `${providerLabel(session.providerId)} · ` : ''}${title} (${parts.join(' · ')})`;
}

const selectedProvider = (select: HTMLSelectElement): ProviderId | undefined => PROVIDER_IDS.find(id => id === select.value);

async function refreshHandoverSessions(): Promise<void> {
  const request = ++sessionRequest;
  handoverSources.clear();
  const fromProvider = selectedProvider(ui.handoverFrom) ?? AUTO;
  const mostRecent = option(AUTO, t('mostRecentSession'));
  if (!handoverProjectDir) {
    ui.handoverSession.replaceChildren(mostRecent);
    return;
  }
  const loading = option('', t('reading'));
  loading.disabled = true;
  ui.handoverSession.replaceChildren(mostRecent, loading);
  let sessions: SessionSummary[];
  try {
    sessions = await vibe.listSessions({ providerId: fromProvider, projectDir: handoverProjectDir });
  } catch (error) {
    if (request === sessionRequest) throw error;
    return;
  }
  if (request !== sessionRequest) return;
  loading.remove();
  if (!sessions.length) {
    const empty = option('', t('noSessionsFound'));
    empty.disabled = true;
    ui.handoverSession.append(empty);
    return;
  }
  ui.handoverSession.append(
    ...sessions.map(session => {
      handoverSources.set(session.source.id, session);
      const node = option(session.source.id, sessionLabel(session, fromProvider === AUTO));
      node.dataset.provider = session.providerId;
      return node;
    })
  );
}

async function refreshHandoverModels(): Promise<void> {
  const request = ++modelRequest;
  const target = selectedProvider(ui.handoverTo);
  const accepts = target !== undefined && providerById(target).acceptsModel;
  ui.handoverModelField.hidden = !accepts;
  if (!target || !accepts) return;
  // The tool's default holds the place until the models are in.
  if (!models) fillSelect(ui.handoverModel, [['', t('toolDefault')]]);
  const saved = current().settings.preferredModels[target];
  let catalog: ModelCatalog;
  try {
    catalog = await getModels();
  } catch (error) {
    if (request === modelRequest) throw error;
    return;
  }
  if (request !== modelRequest || target !== selectedProvider(ui.handoverTo)) return;
  clearHandoverPreview();
  fillSelect(ui.handoverModel, modelChoices(catalog[target], saved), saved ?? '');
}

// A task is handed to a different tool: the source (the chosen tool, else the provider of the
// chosen session) is never left as the target.
function syncHandoverTarget(): void {
  const from = selectedProvider(ui.handoverFrom) ?? ui.handoverSession.selectedOptions[0]?.dataset.provider;
  if (from && ui.handoverTo.value === from) ui.handoverTo.value = WORK_PROVIDER_IDS.find(id => id !== from) ?? '';
}

function setHandoverProject(dir: string): void {
  handoverProjectDir = dir;
  ui.handoverProject.value = dir;
  clearHandoverPreview();
}

function clearHandoverPreview(): void {
  handoverPreview.clear();
  ui.handoverPreviewBox.hidden = true;
  ui.handoverPreview.textContent = '';
  ui.handoverExecute.disabled = true;
}

function handoverRequest(): HandoverRequest {
  const session = handoverSources.get(ui.handoverSession.value);
  const sessionId = session?.id ?? AUTO;
  const targetModel = ui.handoverModelField.hidden ? '' : ui.handoverModel.value;
  return {
    projectDir: handoverProjectDir,
    fromProvider: selectedProvider(ui.handoverFrom) ?? AUTO,
    toProvider: selectedProvider(ui.handoverTo) ?? AUTO,
    sessionId,
    ...(targetModel ? { targetModel } : {}),
    ...(session ? { sessionProvider: session.providerId, sessionSource: session.source } : {})
  };
}

onClick(ui.handoverButton, async () => {
  if (!handoverProjectDir) setHandoverProject(await vibe.defaultProjectDir());
  fillSelect(ui.handoverFrom, [[AUTO, t('autoDetectSession')], ...WORK_PROVIDER_IDS.map(id => [id, providerLabel(id)] as const)], AUTO);
  fillSelect(
    ui.handoverTo,
    WORK_PROVIDER_IDS.map(id => [id, providerLabel(id)] as const),
    normalizeProviderOrder(current().settings.providerOrder)[0]
  );
  clearHandoverPreview();
  await openDialog(ui.handoverDialog, async () => {
    await Promise.all([refreshHandoverModels(), refreshHandoverSessions()]);
  });
});
onClick(ui.handoverBrowse, async () => {
  const dir = await vibe.selectDirectory({ defaultPath: handoverProjectDir });
  if (!dir) return;
  setHandoverProject(dir);
  await refreshHandoverSessions();
});
onChange(ui.handoverFrom, async () => {
  clearHandoverPreview();
  syncHandoverTarget();
  // These reads are independent. Start both under this form's generation so a late
  // model reply cannot start a new session read after the dialog was closed.
  await Promise.all([refreshHandoverModels(), refreshHandoverSessions()]);
});
onChange(ui.handoverSession, async () => {
  clearHandoverPreview();
  syncHandoverTarget();
  await refreshHandoverModels();
});
onChange(ui.handoverTo, async () => {
  clearHandoverPreview();
  await refreshHandoverModels();
});
onChange(ui.handoverModel, async () => {
  clearHandoverPreview();
  return Promise.resolve();
});
onClick(ui.handoverPreviewButton, async () => {
  const request = handoverRequest();
  clearHandoverPreview();
  const preview = await handoverPreview.load(request, request => vibe.previewHandover(request), handoverRequest);
  if (!preview || !ui.handoverDialog.open) return;
  const from = preview.from ? providerById(preview.from).name : t('autoDetectSession');
  ui.handoverPreviewSummary.textContent = t('previewSummary', { from, to: toolLabel(preview.to, preview.model) });
  ui.handoverPreview.textContent = preview.brief;
  ui.handoverPreviewBox.hidden = false;
  ui.handoverExecute.disabled = false;
});
ui.handoverCancel.addEventListener('click', () => {
  clearHandoverPreview();
  ui.handoverDialog.close();
});
ui.handoverDialog.addEventListener('cancel', clearHandoverPreview);
ui.handoverDialog.addEventListener('close', () => {
  // The event comes after the close: a dialog opened again meanwhile keeps its new form.
  if (ui.handoverDialog.open) return;
  clearHandoverPreview();
  sessionRequest++;
  modelRequest++;
});
// The previewed session is handed over as shown: an automatic session choice is pinned to what
// the preview resolved, so a newer session cannot slip in.
onClick(ui.handoverExecute, async () => {
  const reviewed = handoverPreview.read(handoverRequest());
  if (!reviewed || !ui.handoverDialog.open) return;
  const { request, preview } = reviewed;
  clearHandoverPreview();
  ui.handoverDialog.close();
  // An automatic target is decided again from the quota at execution time.
  const result = await vibe.executeHandover({
    ...request,
    ...(preview.sessionId && preview.sessionProvider ? { sessionId: preview.sessionId, sessionProvider: preview.sessionProvider } : {}),
    sessionSource: preview.sessionSource ?? null
  });
  toast(t(LAUNCH_MESSAGES[result.mode], { tool: toolLabel(result.to, result.model) }));
});

// --------------------------------------------------------------- smart launch

function smartReason(preview: SmartLaunchPreview): string {
  if (!preview.verified) return t('reasonUnverified');
  return t(preview.isFallback ? 'reasonFallback' : 'reasonPrimary');
}

// Why a tool was passed over; a failed reading in the words its card uses.
function passOverText({ reason }: PassedOver): string {
  switch (reason.kind) {
    case 'no_account':
      return t('status_no_accounts');
    case 'status':
      return describe(reason.code);
    case 'unverified':
      return t('passUnverified');
    case 'low':
      return t('passLowQuota', { n: formatPercent(reason.percent, language) });
  }
}

function passedOverItem(entry: PassedOver): HTMLElement {
  const item = element('li');
  item.append(element('strong', '', providerById(entry.providerId).name), ` ${passOverText(entry)}`);
  return item;
}

// Nothing is started without verified quota, so then no tool is named and the launch is off.
onClick(ui.smartButton, () => {
  for (const field of [ui.smartProvider, ui.smartQuota, ui.smartModel, ui.smartReason]) field.textContent = t('reading');
  ui.smartPassed.replaceChildren();
  ui.smartPassed.hidden = true;
  ui.smartConfirm.disabled = true;
  return openDialog(ui.smartDialog, async () => {
    const preview = await vibe.previewSmartLaunch();
    ui.smartProvider.textContent = preview.verified ? providerById(preview.providerId).name : NO_VALUE;
    ui.smartQuota.textContent =
      preview.headroomPercent === null
        ? t('quotaUnverified')
        : t('percentRemaining', { n: formatPercent(preview.headroomPercent, language) });
    ui.smartModel.textContent = preview.verified ? (preview.model ?? t('toolDefault')) : NO_VALUE;
    ui.smartReason.textContent = smartReason(preview);
    ui.smartPassed.replaceChildren(...preview.passedOver.map(passedOverItem));
    ui.smartPassed.hidden = !preview.passedOver.length;
    ui.smartConfirm.disabled = !preview.verified;
  });
});
ui.smartCancel.addEventListener('click', () => {
  ui.smartDialog.close();
});
onStart(ui.smartConfirm, async () => {
  ui.smartDialog.close();
  const result = await vibe.smartLaunch();
  if (result.status === 'launched')
    toast(t(result.mode === 'app' ? 'launchedApp' : 'launchedTerminal', { tool: toolLabel(result.to, result.model) }));
});

// ------------------------------------------------------------------- titlebar

onClick(ui.refresh, () => vibe.refresh());
onClick(ui.pin, () => vibe.pin());
onClick(ui.compactButton, () => saveSettings({ compact: !current().settings.compact }));
onClick(ui.updateOpen, () => vibe.openUpdate());
onClick(ui.updateDismiss, () => {
  const version = current().update?.version;
  if (!version) return Promise.resolve();
  dismissedThisRun = version;
  try {
    localStorage.setItem(DISMISSED_UPDATE_KEY, version);
  } catch {
    // The banner stays closed for this run only.
  }
  render(current());
  return Promise.resolve();
});
onClick(ui.updateInstall, () => (current().updateInstall?.state === 'downloaded' ? vibe.installUpdate() : vibe.downloadUpdate()));
onClick(ui.hide, () => vibe.hide());

// Text cut off with "…" shows in full in a tooltip: on hover, the cut element under the pointer
// gets its own text as its title. One that already has a title keeps it.
const AUTO_TITLE = 'data-auto-title';
document.addEventListener('mouseover', event => {
  for (let node = event.target instanceof Element ? event.target : null; node instanceof HTMLElement; node = node.parentElement) {
    const auto = node.hasAttribute(AUTO_TITLE);
    if (node.title && !auto) return;
    if (node.scrollWidth > node.clientWidth && getComputedStyle(node).textOverflow === 'ellipsis') {
      node.title = node.textContent.trim();
      node.setAttribute(AUTO_TITLE, '');
      return;
    }
    if (auto) {
      node.removeAttribute('title');
      node.removeAttribute(AUTO_TITLE);
    }
  }
});

applyStaticText();
vibe.onSnapshot(render);
window.setInterval(() => {
  if (state && !document.hidden) render(state);
}, CLOCK_TICK_MS);
void action(async () => {
  render(await vibe.snapshot());
});
