// Electron entry point: the tray, the window and the IPC wiring around the quota service.
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  net,
  Notification,
  powerMonitor,
  screen,
  session,
  shell,
  Tray,
  type NativeImage,
  type Rectangle
} from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import electronUpdater from 'electron-updater';
import { withSmartOrder } from '../core/selection.ts';
import { createContinuity, type Notice } from '../core/continuity.ts';
import { createToolProbe } from '../core/diagnostics.ts';
import { AppError } from '../core/errors.ts';
import { createFaultLog, type FaultLog } from '../core/faults.ts';
import { removeAbandonedWrites } from '../core/files.ts';
import { createQuotaWatch, describeAlert, describeNotice, trayTool, trayTooltip, type QuotaAlert } from '../core/glance.ts';
import { createHistory } from '../core/history.ts';
import { createTokenUsage } from '../core/token-usage.ts';
import { hasAntigravityBackup, restoreAntigravityBackup, switchAntigravityAccount } from '../core/antigravity-switch.ts';
import { renewClaudeSignIn, startClaudeWindow } from '../core/claude-renew.ts';
import { loginShellPath, mergePath } from '../core/shell-path.ts';
import { MEASUREMENTS_FILE } from '../core/measurements.ts';
import { createService, type Service } from '../core/service.ts';
import { appDataDir, inQuietHours, settingsPath } from '../core/settings.ts';
import { ringIcon } from '../core/tray-icon.ts';
import { createInstaller, updateSupport, type UpdaterBackend } from '../core/updater.ts';
import { checkServiceStatus, mergeServiceIssues, STATUS_PROVIDER_IDS } from '../core/status.ts';
import { checkForUpdate, isReleaseDownload, isReleasePage, manualInstallerSuffix } from '../core/updates.ts';
import { APP_NAME, APP_REPOSITORY, DURATION_MS, MEDIA_TYPE, providerById, visibleProviders } from '../shared/catalog.ts';
import { DEFAULT_LANGUAGE, translator, type Translate } from '../shared/i18n/index.ts';
import { formatDate, SUGGESTION_BUTTONS, type FormatContext } from '../shared/format.ts';
import { IPC_PREFIX, SNAPSHOT_EVENT, type LoginItem } from '../shared/ipc.ts';
import type { ServiceIssue, Settings, Snapshot, UpdateInfo, WindowBounds } from '../shared/types.ts';
import { createHandlers, type MainContext } from './handlers.ts';
import { assertSender, envelope } from './ipc-policy.ts';
import { createResetAlerts } from './reset-alerts.ts';
import { createResetMonitor } from './reset-monitor.ts';

const WINDOW = {
  defaultWidth: 430,
  minWidth: 340,
  maxWidth: 620,
  defaultHeight: 900,
  minHeight: 420,
  // The compact view is as tall as its content, within these limits.
  compactMinHeight: 120,
  compactMaxHeight: 600,
  screenMargin: 30,
  background: '#171a1e'
};
// Tray icon sizes for 100%, 150% and 200% display scaling.
const TRAY_ICON_SCALES = [1, 1.5, 2];
const TRAY_ICON_SIZE = 16;
const UPDATE_FIRST_CHECK_DELAY_MS = 15 * DURATION_MS.SECOND;
const UPDATE_CHECK_INTERVAL_MS = DURATION_MS.DAY;
const STATUS_FIRST_CHECK_DELAY_MS = 10 * DURATION_MS.SECOND;
const STATUS_CHECK_INTERVAL_MS = 5 * DURATION_MS.MINUTE;
// A check that gets no answer ends, so that the next one is still scheduled.
const CHECK_REQUEST_TIMEOUT_MS = 15 * DURATION_MS.SECOND;
const BOUNDS_SAVE_DELAY_MS = 500;
// A tool writes several files while signing in; it is read once they settle.
const FOLDER_CHANGE_DEBOUNCE_MS = 1000;
// The network is often not back yet when the system reports that it woke up.
const RESUME_REFRESH_DELAY_MS = 5000;
// Returning to the window (after a sign-in in the browser, say) reads quota again unless it
// was read this recently.
const FOCUS_REFRESH_MIN_AGE_MS = 30 * DURATION_MS.SECOND;
// While the window shows, a sign-in made in a tool's own app is followed this often. Only that app
// is asked, on this device; no quota is read.
const ACTIVE_SIGN_IN_CHECK_MS = 15 * DURATION_MS.SECOND;
// Marks a start by the login item, which opens the app to the tray only. Windows passes it
// to the registered command; macOS reports such a start through `wasOpenedAtLogin`.
const OPENED_AT_LOGIN_ARG = '--opened-at-login';
const LOGIN_ITEM = { args: [OPENED_AT_LOGIN_ARG] };
// An unpackaged build would register the bare Electron binary.
const LOGIN_ITEM_SUPPORTED = app.isPackaged && (process.platform === 'darwin' || process.platform === 'win32');
const HTML = path.join(import.meta.dirname, '../ui/index.html');
const PRELOAD = path.join(import.meta.dirname, 'preload.cjs');
const ASSETS = path.join(import.meta.dirname, '../../assets');
const EXPECTED_URL = pathToFileURL(HTML).href;

const deviceFile = process.env.VIBE_RESETLANDED_DEVICE_FILE;
delete process.env.VIBE_RESETLANDED_DEVICE_FILE;
app.setName(APP_NAME);
// Every renderer is sandboxed, regardless of per-window options.
app.enableSandbox();
lockDownWebContents();
// One owner for where the data lives, shared with the CLI.
app.setPath('userData', appDataDir());

const openedAtLogin = (): boolean =>
  process.argv.includes(OPENED_AT_LOGIN_ARG) || (process.platform === 'darwin' && app.getLoginItemSettings().wasOpenedAtLogin);

let quitting = false;
// Wording for a failed start, in the user's language once the settings are loaded.
let startupT: Translate = translator(DEFAULT_LANGUAGE);
let poll: NodeJS.Timeout | undefined;
let signInCheck: NodeJS.Timeout | undefined;
let boundsTimer: NodeJS.Timeout | undefined;
let resumeTimer: NodeJS.Timeout | undefined;
let updateTimer: NodeJS.Timeout | undefined;
let statusTimer: NodeJS.Timeout | undefined;
// Records a deliberate quit, so sessions closed after it are not taken for ones the system ended.
let quitContinuity: (() => void) | undefined;
// Held so that their handlers live as long as the notifications are shown. On Linux the dock's
// badge counts the ones still pending, so they are closed once the window has been looked at.
const notifications = new Set<Notification>();

function dismissNotifications(): void {
  for (const pending of notifications) pending.close();
  notifications.clear();
}

const contains = (area: Rectangle, bounds: WindowBounds): boolean =>
  bounds.x >= area.x &&
  bounds.x + bounds.width <= area.x + area.width &&
  bounds.y >= area.y &&
  bounds.y + bounds.height <= area.y + area.height;

// The saved size within the screen's limits; the saved position only while it is on a screen.
function initialBounds(saved: Settings['window']): Partial<WindowBounds> {
  const area = screen.getPrimaryDisplay().workArea;
  const width = Math.min(Math.max(saved?.width ?? WINDOW.defaultWidth, WINDOW.minWidth), Math.min(area.width, WINDOW.maxWidth));
  const height = Math.min(Math.max(saved?.height ?? WINDOW.defaultHeight, WINDOW.minHeight), area.height - WINDOW.screenMargin);
  const placed = saved && { x: saved.x, y: saved.y, width, height };
  return placed && screen.getAllDisplays().some(display => contains(display.workArea, placed)) ? placed : { width, height };
}

function createWindow(settings: Settings, service: Service): BrowserWindow {
  const win = new BrowserWindow({
    ...initialBounds(settings.window),
    minWidth: WINDOW.minWidth,
    minHeight: settings.compact ? WINDOW.compactMinHeight : WINDOW.minHeight,
    title: APP_NAME,
    frame: false,
    show: false,
    alwaysOnTop: settings.pinned,
    backgroundColor: WINDOW.background,
    // Shown by Windows (and Linux) only; macOS takes the app's own icon.
    icon: path.join(ASSETS, 'icon-windows.png'),
    webPreferences: { preload: PRELOAD, nodeIntegration: false, contextIsolation: true, sandbox: true }
  });
  win.on('close', event => {
    if (quitting) return;
    event.preventDefault();
    win.hide();
  });
  // The compact view sizes itself to its content: only its position is kept, so the full
  // window opens again at the size the user gave it.
  const saveBounds = (): void => {
    clearTimeout(boundsTimer);
    boundsTimer = setTimeout(() => {
      if (win.isDestroyed()) return;
      const bounds = win.getBounds();
      const { compact, window: saved } = service.snapshot().settings;
      const window = compact && saved ? { ...saved, x: bounds.x, y: bounds.y } : compact ? undefined : bounds;
      if (window) service.updateSettings({ window }).catch(() => undefined);
    }, BOUNDS_SAVE_DELAY_MS);
  };
  win.on('resize', saveBounds);
  win.on('move', saveBounds);
  return win;
}

function show(win: BrowserWindow): void {
  if (win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function quit(): void {
  quitting = true;
  app.quit();
}

function trayMenu(t: Translate, win: BrowserWindow, refresh: () => void): Menu {
  return Menu.buildFromTemplate([
    {
      label: t('trayOpen'),
      click: () => {
        show(win);
      }
    },
    { label: t('trayRefresh'), click: refresh },
    { type: 'separator' },
    { label: t('trayQuit'), click: quit }
  ]);
}

// The app shows one local page: no web contents may navigate, open windows or embed a
// webview. Applied to every web contents the app creates, not only to the known window.
function lockDownWebContents(): void {
  app.on('web-contents-created', (_event, contents) => {
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-navigate', event => {
      event.preventDefault();
    });
    contents.on('will-attach-webview', event => {
      event.preventDefault();
    });
  });
}

function watchFolder(dir: string, onChange: () => void): () => void {
  let timer: NodeJS.Timeout | undefined;
  let watcher: fs.FSWatcher;
  try {
    watcher = fs.watch(dir, () => {
      clearTimeout(timer);
      timer = setTimeout(onChange, FOLDER_CHANGE_DEBOUNCE_MS);
    });
  } catch {
    // A folder that cannot be watched leaves the sign-in to the regular refresh.
    return () => undefined;
  }
  watcher.on('error', () => {
    watcher.close();
  });
  return () => {
    clearTimeout(timer);
    watcher.close();
  };
}

function loginItem(): LoginItem {
  return { supported: LOGIN_ITEM_SUPPORTED, enabled: LOGIN_ITEM_SUPPORTED && app.getLoginItemSettings(LOGIN_ITEM).openAtLogin };
}

function setLoginItem(enabled: boolean): LoginItem {
  if (LOGIN_ITEM_SUPPORTED) app.setLoginItemSettings({ ...LOGIN_ITEM, openAtLogin: enabled });
  return loginItem();
}

// Windows starts at login the copy that turned it on. A copy run since from another folder (a
// newer download) takes the entry over, so an old copy never starts at login again. An entry the
// user turned off in Task Manager stays off.
function followLoginItem(): void {
  if (!LOGIN_ITEM_SUPPORTED || process.platform !== 'win32') return;
  const { openAtLogin, launchItems } = app.getLoginItemSettings(LOGIN_ITEM);
  if (!openAtLogin && launchItems.some(item => item.scope === 'user' && item.enabled)) setLoginItem(true);
}

// The main thread runs the window: blocked for 5 s, Windows reports the app as not responding.
// Each block of 2 s or more is kept for the diagnostics. Timers stop while the system sleeps, so
// a far longer gap is that, not a block.
const STALL_CHECK_MS = 500;
const STALL_REPORT_MS = 2000;
const STALL_SLEEP_MS = 5 * DURATION_MS.MINUTE;
function watchMainThread(faults: Pick<FaultLog, 'stall'>): void {
  let last = performance.now();
  setInterval(() => {
    const now = performance.now();
    const blocked = now - last - STALL_CHECK_MS;
    if (blocked >= STALL_REPORT_MS && blocked < STALL_SLEEP_MS) faults.stall(blocked);
    last = now;
  }, STALL_CHECK_MS).unref();
}

interface NotificationAction {
  text: string;
  run: () => void;
}

// Windows shows tray balloons as system notifications without the Start menu shortcut that
// its toast notifications require, which a portable zip does not install. A balloon has no
// buttons: clicking it opens the window, where the same action waits as a suggestion.
function notify(tray: Tray, win: BrowserWindow, { title, body }: { title: string; body: string }, action?: NotificationAction): void {
  if (process.platform === 'win32') {
    tray.displayBalloon({ title, content: body, iconType: 'info' });
    return;
  }
  if (!Notification.isSupported()) return;
  const shown = new Notification({ title, body, actions: action ? [{ type: 'button', text: action.text }] : [] });
  notifications.add(shown);
  shown.on('click', () => {
    show(win);
  });
  shown.on('action', () => {
    action?.run();
  });
  shown.on('close', () => {
    notifications.delete(shown);
  });
  shown.show();
}

// The ring at each display scale, built from one percentage.
function trayImage(percent: number | null, lowPercent: number): NativeImage {
  const image = nativeImage.createEmpty();
  for (const scaleFactor of TRAY_ICON_SCALES) {
    const size = Math.round(TRAY_ICON_SIZE * scaleFactor);
    image.addRepresentation({ scaleFactor, width: size, height: size, buffer: ringIcon(size, percent, lowPercent) });
  }
  return image;
}

// A check that gets no answer (GitHub's rate limit, an outage) has not found "nothing new": it failed.
const fetchJson = async (url: string, accept: string): Promise<unknown> => {
  const response = await net.fetch(url, {
    headers: { Accept: accept, 'User-Agent': APP_NAME },
    signal: AbortSignal.timeout(CHECK_REQUEST_TIMEOUT_MS)
  });
  if (!response.ok) throw new Error(`${new URL(url).host} answered ${response.status}`);
  return response.json();
};

// The feed is fixed to the app's repository, with no prerelease or older version. The app
// downloads a release itself once its check finds one (see fetchUpdate); it is installed only
// when the user restarts into it, never on quit.
function releaseUpdater(): UpdaterBackend {
  const { autoUpdater } = electronUpdater;
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.allowPrerelease = false;
  autoUpdater.allowDowngrade = false;
  autoUpdater.logger = null;
  const [owner = '', repo = ''] = APP_REPOSITORY.split('/');
  autoUpdater.setFeedURL({ provider: 'github', owner, repo });
  return autoUpdater;
}

// The page needs no browser permission (camera, web notifications, …): deny both the prompt and
// the silent check.
function denyPermissions(): void {
  session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => {
    callback(false);
  });
  session.defaultSession.setPermissionCheckHandler(() => false);
}

async function start(): Promise<void> {
  denyPermissions();
  followLoginItem();
  const faults = createFaultLog();
  watchMainThread(faults);
  // The tools are looked up on PATH, which a GUI-launched copy on macOS or Linux has only in part.
  if (process.platform === 'darwin' || process.platform === 'linux') {
    const folders = await loginShellPath();
    if (folders.length) process.env.PATH = mergePath(folders, process.env.PATH);
  }
  const dataDir = app.getPath('userData');
  // Writes cut short by a crash or power loss leave their temporary files behind.
  void removeAbandonedWrites(dataDir);
  const homeDir = os.homedir();
  // Set once the window can show a change; until then there is nothing to tell.
  let changed = (): void => undefined;
  const monitor = await createResetMonitor({ dataDir, deviceFile, faults });
  const service = await createService({
    ...monitor?.options,
    onChange: () => {
      changed();
    },
    settingsPath: settingsPath(dataDir),
    measurementsPath: path.join(dataDir, MEASUREMENTS_FILE),
    renewSignIn: {
      claude: account => renewClaudeSignIn(account, { dataDir, home: homeDir })
    },
    startWindow: { claude: account => startClaudeWindow(account) }
  });
  const history = await createHistory({ dataDir });
  const tokenUsage = await createTokenUsage({ dataDir, homeDir });
  const continuity = await createContinuity({
    homeDir,
    dataDir,
    launch: { dataDir, homeDir, platform: process.platform },
    getCurrentSnapshot: () => service.syncSettings(),
    onFault: error => {
      faults.record('continuity', error);
      console.error('continuity', error);
    }
  });
  quitContinuity = () => {
    continuity.quit();
  };
  // macOS and Linux quit the app as the system shuts down: that is the system ending it, not the user.
  powerMonitor.on('shutdown', () => {
    quitContinuity = undefined;
  });
  const t: Translate = (key, params) => translator(service.snapshot().settings.language)(key, params);
  const format = (): FormatContext => ({ t, locale: service.snapshot().settings.language });
  startupT = t;
  const win = createWindow(service.snapshot().settings, service);
  // The ring with nothing read yet, until the first snapshot fills it.
  const tray = new Tray(trayImage(null, service.snapshot().settings.lowQuotaPercent));
  // Replaced by each tool's quota once the first snapshot is published.
  tray.setToolTip(APP_NAME);
  // The ring last drawn, by its percentage and low line.
  let trayDrawn: string | undefined;
  let update: UpdateInfo | undefined;
  let serviceIssues: ServiceIssue[] = [];
  let antigravityBackup = false;
  const refreshAntigravityBackup = async (): Promise<void> => {
    antigravityBackup = await hasAntigravityBackup();
    send(view());
  };
  const unsupported = await updateSupport({ packaged: app.isPackaged, platform: process.platform, execPath: process.execPath });
  const installer = createInstaller(unsupported ?? releaseUpdater(), () => {
    send(view());
  });
  const watchLow = createQuotaWatch();
  // Quiet hours hold back every notification; the window still shows what happened.
  const quiet = (): boolean => inQuietHours(service.snapshot().settings.quietHours, new Date());
  const showAlert = (quotaAlert: QuotaAlert): void => {
    notify(tray, win, describeAlert(quotaAlert, format()));
  };

  const alerts = await createResetAlerts({
    dataDir,
    faults,
    clock: Date.now,
    snapshot: () => service.snapshot(),
    changed: () => {
      send(view());
    },
    notify({ platform, targetAt }) {
      const { locale } = format();
      notify(tray, win, {
        title: t('resetAnnounced', { name: providerById(platform).name }),
        body: targetAt === null ? t('resetUnknown') : t('resetTarget', { date: formatDate(new Date(targetAt), locale) })
      });
    }
  });

  // The snapshot as the window shows it: with forecasts, suggestions and a newer release.
  const view = (): Snapshot => ({
    ...withSmartOrder(history.annotate(service.snapshot())),
    appVersion: app.getVersion(),
    suggestions: continuity.suggestions(),
    resetAlerts: alerts.current(),
    ...(antigravityBackup ? { antigravityBackup: true } : {}),
    ...(serviceIssues.length ? { serviceIssues } : {}),
    ...(update ? { update, updateInstall: installer.state() } : {})
  });
  const send = (snapshot: Snapshot): void => {
    if (!win.isDestroyed()) win.webContents.send(SNAPSHOT_EVENT, snapshot);
  };
  // The first tool of the window's order, as a ring that fills with its best quota left.
  const updateTray = (snapshot: Snapshot): void => {
    tray.setToolTip(trayTooltip(snapshot, format()));
    const tool = trayTool(snapshot);
    if (!tool) return;
    const percent = tool.percent === null ? null : Math.round(tool.percent);
    const { lowQuotaPercent } = snapshot.settings;
    // Drawn again when its percentage or the low line that colours it changed.
    const drawn = `${percent}:${lowQuotaPercent}`;
    if (drawn === trayDrawn) return;
    trayDrawn = drawn;
    tray.setImage(trayImage(percent, lowQuotaPercent));
    if (process.platform === 'darwin') tray.setTitle(percent === null ? '' : `${percent}%`);
  };
  const showNotice = (notice: Notice, notifySuggestions: boolean): void => {
    const described = describeNotice(notice, format(), service.snapshot().settings.accounts);
    if (notice.kind !== 'suggested') {
      notify(tray, win, described);
      return;
    }
    if (!notifySuggestions) return;
    const { id, kind, accountId } = notice.suggestion;
    notify(tray, win, described, {
      text: t(SUGGESTION_BUTTONS[kind]),
      // Started from the notification, a failure is told the same way, as nothing else shows it.
      run: () => {
        handlers
          .continueWork(id)
          .catch((error: unknown) => {
            const from = service
              .snapshot()
              .providers.flatMap(p => p.accounts)
              .find(a => a.id === accountId);
            const code = error instanceof AppError ? error.code : 'unexpected';
            if (from) showNotice({ kind: 'failed', from, code, ...(kind === 'low' ? {} : { attempt: kind }) }, notifySuggestions);
          })
          .finally(publish);
      }
    });
  };

  // Every change of state passes here: the window, the tray and the notifications follow.
  const publish: MainContext['publish'] = () => {
    const current = service.snapshot();
    history.record(current);
    const snapshot = view();
    send(snapshot);
    updateTray(snapshot);
    // A suggestion replaces the plain low-quota notification for its account.
    // The CLI can change automation preferences while an earlier observation is still running.
    // Both settings and quota edges are read when this serialized observation actually starts.
    let low: readonly QuotaAlert[] = [];
    void continuity
      .observe(() => service.syncSettings(), {
        low: current => {
          low = watchLow(current);
          return low;
        }
      })
      .then(notices => {
        // Re-ranking an existing suggestion changes its target without creating a new notice.
        if (notices.length || !isDeepStrictEqual(snapshot.suggestions, continuity.suggestions())) send(view());
        if (quiet()) return;
        const { notifications } = service.snapshot().settings;
        const suggested = new Set(notices.flatMap(n => (n.kind === 'suggested' ? [n.suggestion.accountId] : [])));
        if (notifications) low.filter(a => !suggested.has(a.account.id)).forEach(showAlert);
        for (const notice of notices) showNotice(notice, notifications);
      })
      // A look that failed (its state could not be written) is taken again with the next snapshot.
      .catch(() => undefined);
    return snapshot;
  };
  changed = () => {
    publish();
  };
  let lastRefreshAt = 0;
  const refresh: MainContext['refresh'] = async (providerId, options) => {
    lastRefreshAt = Date.now();
    const pending = service.refresh(providerId, { skipHidden: true, ...options });
    publish();
    try {
      await pending;
    } finally {
      publish();
    }
    return view();
  };
  const refreshInBackground = (): void => {
    refresh().catch(() => undefined);
  };
  // The timer, a window shown again and a wake from sleep read only the accounts whose reading no
  // longer holds (read-schedule.ts); the user's own refresh above reads them all.
  const refreshDue = (): void => {
    refresh(undefined, { due: true }).catch(() => undefined);
  };
  const schedule = (): void => {
    clearInterval(poll);
    poll = setInterval(refreshDue, service.snapshot().settings.intervalSeconds * 1000);
    if (monitor) void service.pollStarted();
  };
  const buildTrayMenu = (): void => {
    tray.setContextMenu(trayMenu(t, win, refreshInBackground));
  };
  const applyCompact = (compact: boolean): void => {
    win.setMinimumSize(WINDOW.minWidth, compact ? WINDOW.compactMinHeight : WINDOW.minHeight);
    if (compact) return;
    const [width = WINDOW.defaultWidth] = win.getContentSize();
    win.setContentSize(width, Math.max(service.snapshot().settings.window?.height ?? WINDOW.defaultHeight, WINDOW.minHeight));
  };
  // A copy that can install a release downloads it as soon as it is found, then says once that a
  // restart installs it (again at the next check when quiet hours held that back).
  let announcedUpdate: string | undefined;
  const fetchUpdate = (): void => {
    void installer.download().then(() => {
      const ready = installer.state();
      if (ready.state !== 'downloaded' || ready.version === announcedUpdate || quiet()) return;
      announcedUpdate = ready.version;
      notify(
        tray,
        win,
        { title: APP_NAME, body: t('updateReady', { version: ready.version }) },
        {
          text: t('updateRestart'),
          run: () => {
            installer.install();
          }
        }
      );
    });
  };
  // A copy that cannot install it opens this machine's installer in the browser instead.
  const downloadUpdate = (): Promise<void> => {
    if (installer.state().state !== 'unsupported') return installer.download();
    if (isReleaseDownload(update?.download)) void shell.openExternal(update.download);
    return Promise.resolve();
  };
  const checkUpdates = (delayMs = UPDATE_FIRST_CHECK_DELAY_MS): void => {
    clearTimeout(updateTimer);
    if (!service.snapshot().settings.checkUpdates) {
      update = undefined;
      send(view());
      return;
    }
    updateTimer = setTimeout(() => {
      checkForUpdate(app.getVersion(), url => fetchJson(url, MEDIA_TYPE.githubJson), manualInstallerSuffix(process.platform, process.arch))
        .then(found => {
          if (!service.snapshot().settings.checkUpdates) return;
          update = found ?? undefined;
          send(view());
          if (found) fetchUpdate();
        })
        .catch(() => undefined)
        .finally(() => {
          checkUpdates(UPDATE_CHECK_INTERVAL_MS);
        });
    }, delayMs);
  };

  // A status read is under way, and a change since it began asks for another when it ends.
  let statusReading = false;
  let statusAskedAgain = false;
  const checkStatus = (delayMs = STATUS_FIRST_CHECK_DELAY_MS): void => {
    clearTimeout(statusTimer);
    if (!service.snapshot().settings.checkServiceStatus) {
      serviceIssues = [];
      send(view());
      return;
    }
    statusTimer = setTimeout(() => {
      statusReading = true;
      const shown = visibleProviders(service.snapshot().settings);
      checkServiceStatus(
        url => fetchJson(url, MEDIA_TYPE.json),
        STATUS_PROVIDER_IDS.filter(id => shown.includes(id))
      )
        .then(reading => {
          if (!service.snapshot().settings.checkServiceStatus) return;
          serviceIssues = mergeServiceIssues(serviceIssues, reading);
          send(view());
        })
        // The read itself cannot fail (a page that does not answer is a result); this is the app's own fault, so it is told.
        .catch((error: unknown) => {
          console.error(error);
        })
        .finally(() => {
          statusReading = false;
          checkStatus(statusAskedAgain ? STATUS_FIRST_CHECK_DELAY_MS : STATUS_CHECK_INTERVAL_MS);
          statusAskedAgain = false;
        });
    }, delayMs);
  };
  // Another read is asked for now, or right after the one under way: it covers the tools shown now.
  const recheckStatus = (): void => {
    if (statusReading) statusAskedAgain = true;
    else checkStatus();
  };

  const handlers = createHandlers({
    openResetPage: url => shell.openExternal(url),
    openClaudeUsage: () => shell.openExternal('https://claude.ai/settings/usage'),
    service,
    faults,
    dataDir,
    homeDir,
    platform: process.platform,
    publish,
    view,
    refresh,
    continuity,
    history,
    tokenUsage,
    installer: {
      download: downloadUpdate,
      install: () => {
        installer.install();
      }
    },
    openUpdate() {
      if (update && isReleasePage(update.url)) void shell.openExternal(update.url);
    },
    fitHeight(height) {
      if (!service.snapshot().settings.compact) return;
      const [width = WINDOW.defaultWidth] = win.getContentSize();
      win.setContentSize(width, Math.round(Math.min(Math.max(height, WINDOW.compactMinHeight), WINDOW.compactMaxHeight)));
    },
    settingsChanged(before, after) {
      const hiddenChanged =
        after.hiddenProviders.some(id => !before.hiddenProviders.includes(id)) ||
        before.hiddenProviders.some(id => !after.hiddenProviders.includes(id));
      if (after.pinned !== before.pinned) win.setAlwaysOnTop(after.pinned);
      if (after.language !== before.language) buildTrayMenu();
      if (after.intervalSeconds !== before.intervalSeconds) schedule();
      // A tool shown again has had no fresh reading while it was hidden.
      if (hiddenChanged) refreshInBackground();
      if (after.compact !== before.compact) applyCompact(after.compact);
      if (after.checkUpdates !== before.checkUpdates) checkUpdates();
      if (after.checkServiceStatus !== before.checkServiceStatus || hiddenChanged) recheckStatus();
    },
    hideWindow: () => {
      win.hide();
    },
    loginItem: { get: loginItem, set: setLoginItem },
    async chooseDirectory(titleKey, defaultPath) {
      const choice = await dialog.showOpenDialog(win, {
        title: t(titleKey),
        properties: ['openDirectory', 'createDirectory'],
        ...(defaultPath ? { defaultPath } : {})
      });
      return choice.canceled ? null : (choice.filePaths[0] ?? null);
    },
    probe: createToolProbe({ homeDir }),
    appVersion: app.getVersion(),
    async copyText(text) {
      await clipboard.writeText(text);
    },
    async chooseFile(mode, titleKey, defaultName) {
      const extension = defaultName ? path.extname(defaultName).slice(1) : 'json';
      const filters = [{ name: extension.toUpperCase(), extensions: [extension] }];
      if (mode === 'save') {
        const choice = await dialog.showSaveDialog(win, {
          title: t(titleKey),
          filters,
          ...(defaultName ? { defaultPath: defaultName } : {})
        });
        return choice.canceled ? null : choice.filePath;
      }
      const choice = await dialog.showOpenDialog(win, { title: t(titleKey), filters, properties: ['openFile'] });
      return choice.canceled ? null : (choice.filePaths[0] ?? null);
    },
    async confirm(messageKey, actionKey) {
      const { response } = await dialog.showMessageBox(win, {
        type: 'warning',
        buttons: [t(actionKey), t('cancel')],
        defaultId: 1,
        cancelId: 1,
        message: t(messageKey)
      });
      return response === 0;
    },
    async confirmWarnings(warnings) {
      if (!warnings.length) return true;
      const { response } = await dialog.showMessageBox(win, {
        type: 'warning',
        buttons: [t('launchAnyway'), t('cancel')],
        defaultId: 0,
        cancelId: 1,
        title: t('launchWarningTitle'),
        message: warnings.map(w => t(w.key, w.params)).join('\n\n')
      });
      return response === 0;
    },
    setTimeout,
    watchFolder,
    antigravitySwitch: {
      switchAccount: (account, keepBackup) => switchAntigravityAccount(account, { keepBackup }),
      restoreBackup: () => restoreAntigravityBackup(),
      refreshBackup: refreshAntigravityBackup
    }
  });
  for (const [channel, handler] of Object.entries(handlers)) {
    ipcMain.handle(`${IPC_PREFIX}${channel}`, (event, ...args: unknown[]) =>
      envelope(
        () => {
          assertSender(event, EXPECTED_URL);
          return handler(...args);
        },
        error => {
          faults.record(channel, error);
          console.error(channel, error);
        }
      )
    );
  }

  signInCheck = setInterval(() => {
    if (!win.isVisible()) return;
    service
      .checkActiveSignIns()
      .then(changed => {
        if (changed) publish();
      })
      .catch(() => undefined);
  }, ACTIVE_SIGN_IN_CHECK_MS);
  tray.on('click', () => {
    if (win.isVisible()) win.hide();
    else show(win);
  });
  win.on('focus', () => {
    dismissNotifications();
    if (Date.now() - lastRefreshAt > FOCUS_REFRESH_MIN_AGE_MS) refreshDue();
  });
  tray.on('balloon-click', () => {
    show(win);
  });
  buildTrayMenu();
  app.on('second-instance', () => {
    show(win);
  });
  // Timers do not run while the system sleeps: read fresh quota once it is awake again.
  let monitoring: ReturnType<NonNullable<typeof monitor>['start']> | undefined;
  let publicFeed: ReturnType<typeof alerts.startPublic> | undefined;
  powerMonitor.on('resume', () => {
    void publicFeed?.resume();
    send(view());
    monitoring?.resume();
    schedule();
    clearTimeout(resumeTimer);
    resumeTimer = setTimeout(refreshDue, RESUME_REFRESH_DELAY_MS);
  });
  app.on('before-quit', () => {
    alerts.stop();
    monitoring?.stop();
  });
  app.on('will-quit', () => {
    service.dispose();
    void history.flush();
    void tokenUsage.flush();
  });
  await win.loadFile(HTML);
  if (!openedAtLogin()) show(win);
  void refreshAntigravityBackup().catch(() => undefined);
  checkUpdates();
  checkStatus();
  schedule();
  // Reserve the full startup read before the first announcement can request
  // a due-only refresh. Concurrent requests then join the full read.
  const initial = refresh();
  if (!quitting) {
    if (monitor)
      monitoring = monitor.start(
        service,
        platform => refresh(platform, { due: true }),
        list => void alerts.accept(list)
      );
    else publicFeed = alerts.startPublic();
  }
  await initial;
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app
    .whenReady()
    .then(start)
    .catch((error: unknown) => {
      console.error(error);
      dialog.showErrorBox(APP_NAME, startupT('startupFailed'));
      quit();
    });
}
// Not emitted when Windows shuts down, restarts or signs out: the app then ends with the system.
app.on('before-quit', () => {
  quitting = true;
  quitContinuity?.();
  clearInterval(poll);
  clearInterval(signInCheck);
  clearTimeout(boundsTimer);
  clearTimeout(resumeTimer);
  clearTimeout(updateTimer);
  clearTimeout(statusTimer);
});
// The app lives in the tray: closing the window never quits it.
app.on('window-all-closed', () => undefined);
