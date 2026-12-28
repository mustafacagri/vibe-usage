// Starts provider tools for the user: a CLI in a new terminal window, or a desktop app.
// Arguments are always passed as arrays; nothing is concatenated into a shell command line.
import { spawn, type SpawnOptions } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ANTIGRAVITY_ISOLATION_ENV } from '../providers/antigravity.ts';
import {
  findBinary,
  findCommand,
  findLinuxApp,
  macAppBundles,
  TOOL_INSTALLS,
  unpackedPath,
  windowsAppPath,
  windowsPowerShell,
  type DesktopApp,
  type ToolCommand
} from '../providers/common.ts';
import { CLAUDE_FILES, DEFAULT_ACCOUNT_ID as CLAUDE_DEFAULT_ACCOUNT_ID } from '../providers/claude.ts';
import { findCursorAgent } from '../providers/cursor.ts';
import {
  CLAUDE_EFFORT_LEVELS,
  CLAUDE_PERMISSION_MODES,
  isOneOf,
  MODEL_ID_PATTERN,
  PROFILE_DIRS,
  PROFILE_ENV,
  providerById,
  type ClaudeEffortLevel,
  type ClaudePermissionMode,
  type ProviderId
} from '../shared/catalog.ts';
import type { LaunchMode } from '../shared/ipc.ts';
import type { Account, Snapshot } from '../shared/types.ts';
import { prepareClaudeProfile } from './claude-profile.ts';
import { applyEnvironment, environmentChanges, type Environment, type EnvironmentChanges, type EnvironmentRequest } from './environment.ts';
import { AppError, isStartRefused, ProviderError, reportableCode } from './errors.ts';
import { claudeLaunchWarnings, type LaunchWarning } from './selection.ts';
import { isDirectory, isFile, readJson, writeFileAtomic } from './files.ts';
import { hasControlChars } from './model.ts';
import { validateConfigDir } from './settings.ts';

// The part of a started process a launch waits on (a ChildProcess, or a fake in tests).
export interface SpawnedProcess {
  once(event: 'spawn', listener: () => void): unknown;
  once(event: 'error', listener: (error: Error) => void): unknown;
  unref(): void;
}
export type SpawnProcess = (command: string, args: readonly string[], options: SpawnOptions) => SpawnedProcess;

const LAUNCHER_DIR = 'launchers';
const MAC_OPEN = '/usr/bin/open';
const TERMINAL_SCRIPT = unpackedPath(path.resolve(import.meta.dirname, '../launchers/terminal.ps1'));
const DETACHED: SpawnOptions = { shell: false, detached: true, stdio: 'ignore' };

export function shellQuote(value: string): string {
  if (hasControlChars(value)) throw new AppError('invalid_argument');
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

// A program's file name, the part of its path the user knows it by.
const programName = (file: string): string => file.split(/[\\/]/).at(-1) || file;

// Why a program could not be started, naming it: refused by the system, or failed with its code.
function startError(command: string, error: unknown): AppError {
  const program = programName(command);
  if (isStartRefused(error)) return new AppError('start_blocked', { program }, { cause: error });
  return new AppError('start_failed', { program, code: reportableCode(error) ?? 'UNKNOWN' }, { cause: error });
}

// Starts a program the launch does not wait on. spawn throws some failures (Windows' refusal
// among them) and reports others as an event; both end as the same coded error.
function startProcess(spawnProcess: SpawnProcess, command: string, args: readonly string[], options: SpawnOptions): Promise<void> {
  let child: SpawnedProcess;
  try {
    child = spawnProcess(command, args, options);
  } catch (error) {
    return Promise.reject(startError(command, error));
  }
  return new Promise((resolve, reject) => {
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
    child.once('error', error => {
      reject(startError(command, error));
    });
  });
}

interface PosixLauncher {
  cwd: string;
  command: readonly [string, ...string[]];
  changes: EnvironmentChanges;
  title: string | undefined;
  dataDir: string;
  shell: string;
  extension: string;
  hostPath: string | undefined;
}

// Desktop terminals (ptyxis, gnome-terminal, macOS Terminal) often run launcher scripts under
// the graphical session's minimal PATH, missing version managers (fnm, nvm, volta, Homebrew).
// Prepending the tool's folder and valid host PATH entries lets shebang CLIs (`#!/usr/bin/env node`)
// resolve their runtime without mutating any relative or non-POSIX PATH entries.
function posixPathPrefix(binary: string, hostPath: string | undefined): string[] {
  const binaryDir = path.posix.isAbsolute(binary) ? path.posix.dirname(binary) : '';
  const directories = [binaryDir, ...(hostPath ?? '').split(':')].filter(
    dir => dir.length > 0 && path.posix.isAbsolute(dir) && !hasControlChars(dir)
  );
  return [...new Set(directories)];
}

// A one-off script a POSIX terminal runs; it removes itself once started, so none accumulate.
async function writePosixLauncher({ cwd, command, changes, title, dataDir, shell, extension, hostPath }: PosixLauncher): Promise<string> {
  const dir = path.join(dataDir, LAUNCHER_DIR);
  const script = path.join(dir, `${path.basename(command[0])}-${randomBytes(6).toString('hex')}.${extension}`);
  const pathPrefix = Object.hasOwn(changes.set, 'PATH') ? [] : posixPathPrefix(command[0], hostPath);
  const lines = [
    `#!${shell}`,
    `rm -f -- ${shellQuote(script)}`,
    `cd -- ${shellQuote(cwd)} || exit 1`,
    changes.unset.length ? `unset ${changes.unset.join(' ')}` : '',
    pathPrefix.length ? `export PATH=${shellQuote(pathPrefix.join(':'))}\${PATH:+":$PATH"}` : '',
    ...Object.entries(changes.set).map(([name, value]) => `export ${name}=${shellQuote(value)}`),
    title ? `printf '%s\\n' ${shellQuote(title)}` : '',
    `exec ${command.map(shellQuote).join(' ')}`
  ].filter(Boolean);
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(script, `${lines.join('\n')}\n`, { mode: 0o700 });
  return script;
}

interface LinuxTerminalSpec {
  readonly name: string;
  readonly args: (script: string) => readonly string[];
}

// Known Linux terminal emulators and the exact argv each expects to execute a script directly.
const LINUX_TERMINALS: readonly LinuxTerminalSpec[] = [
  { name: 'ptyxis', args: script => ['--new-window', '--', script] },
  { name: 'gnome-terminal', args: script => ['--', script] },
  { name: 'konsole', args: script => ['-e', script] },
  { name: 'xfce4-terminal', args: script => ['-x', script] },
  { name: 'kitty', args: script => ['--', script] },
  { name: 'alacritty', args: script => ['-e', script] },
  { name: 'wezterm', args: script => ['start', '--', script] },
  { name: 'foot', args: script => ['--', script] },
  { name: 'xterm', args: script => ['-e', script] }
];

const LINUX_TERMINAL_ARGS = new Map<string, (script: string) => readonly string[]>(LINUX_TERMINALS.map(spec => [spec.name, spec.args]));

export async function findLinuxTerminal(
  env: Environment = process.env,
  home = os.homedir()
): Promise<{ binary: string; args: (script: string) => readonly string[] } | null> {
  // Prefer the system's configured `x-terminal-emulator` (Debian/Ubuntu alternatives), resolving its
  // symlink so terminals like `ptyxis` get their native flag instead of `-e`.
  const preferred = await findBinary('x-terminal-emulator', { env, home, platform: 'linux' }).catch(() => null);
  if (preferred) {
    const resolved = await fsp.realpath(preferred).catch(() => preferred);
    const known = LINUX_TERMINAL_ARGS.get(path.basename(resolved));
    return { binary: preferred, args: known ?? (script => ['-e', script]) };
  }
  for (const spec of LINUX_TERMINALS) {
    const binary = await findBinary(spec.name, { env, home, platform: 'linux' }).catch(() => null);
    if (binary) return { binary, args: spec.args };
  }
  return null;
}

export interface TerminalCommand {
  binary: string;
  args: readonly string[];
  env: EnvironmentRequest;
}

export interface TerminalLaunch extends TerminalCommand {
  cwd: string;
  title?: string | undefined;
  // A file the tab watches for its next command (Windows): the tab stays with the session.
  handoff?: string | undefined;
  dataDir: string;
  platform?: NodeJS.Platform | undefined;
  hostEnv?: Environment | undefined;
  home?: string | undefined;
  spawnProcess?: SpawnProcess | undefined;
}

// NUL cannot occur inside an argument, so it separates them unambiguously.
const encodeArguments = (args: readonly string[]): string => Buffer.from(args.join('\0'), 'utf8').toString('base64');

// Opens `binary args…` in a new terminal window inside `cwd`.
export async function openInTerminal({
  cwd,
  binary,
  args,
  env,
  title,
  handoff,
  dataDir,
  platform = process.platform,
  hostEnv = process.env,
  home = os.homedir(),
  spawnProcess = spawn
}: TerminalLaunch): Promise<void> {
  if (args.some(arg => arg.includes('\0'))) throw new AppError('invalid_argument');
  const changes = environmentChanges(env);
  if (platform === 'darwin') {
    const script = await writePosixLauncher({
      cwd,
      command: [binary, ...args],
      changes,
      title,
      dataDir,
      shell: '/bin/zsh',
      extension: 'command',
      hostPath: hostEnv.PATH
    });
    return startProcess(spawnProcess, MAC_OPEN, ['-a', 'Terminal', script], DETACHED);
  }
  if (platform === 'linux') {
    const terminal = await findLinuxTerminal(hostEnv, home);
    if (!terminal) throw new AppError('launch_failed');
    const script = await writePosixLauncher({
      cwd,
      command: [binary, ...args],
      changes,
      title,
      dataDir,
      shell: '/bin/sh',
      extension: 'sh',
      hostPath: hostEnv.PATH
    });
    return startProcess(spawnProcess, terminal.binary, terminal.args(script), DETACHED);
  }
  if (platform === 'win32') {
    // A detached process gets no console, and PowerShell exits without one; the hidden
    // script opens the tool's window itself (see terminal.ps1 -NewWindow).
    const psArgs = [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      TERMINAL_SCRIPT,
      '-WorkingDirectory',
      cwd,
      '-Executable',
      binary,
      ...(title ? ['-Title', title] : []),
      ...(args.length ? ['-ArgumentsBase64', encodeArguments(args)] : []),
      '-EnvironmentBase64',
      Buffer.from(JSON.stringify(changes), 'utf8').toString('base64'),
      ...(handoff ? ['-Handoff', handoff] : []),
      '-NewWindow'
    ];
    return startProcess(spawnProcess, windowsPowerShell(), psArgs, {
      shell: false,
      stdio: 'ignore',
      windowsHide: true,
      env: applyEnvironment(changes, process.env, platform)
    });
  }
  throw new AppError('unsupported_platform');
}

export interface AppLaunch {
  providerId: ProviderId;
  cwd?: string;
  platform?: NodeJS.Platform | undefined;
  env?: Environment;
  home?: string;
  spawnProcess?: SpawnProcess | undefined;
}

// Resolves which macOS bundle name is installed when an app has aliases (e.g. Cursor / Grok Build).
async function resolveMacAppName(app: DesktopApp, home: string): Promise<string> {
  const names = macAppBundles(app);
  if (names.length <= 1) return app.mac;
  const roots = ['/Applications', path.join(home, 'Applications')];
  for (const name of names) {
    if ((await Promise.all(roots.map(dir => isDirectory(path.join(dir, `${name}.app`))))).some(Boolean)) return name;
  }
  return app.mac;
}

// Opens the tool's desktop app, on the project folder when there is one.
export async function openDesktopApp({
  providerId,
  cwd,
  platform = process.platform,
  env = process.env,
  home = os.homedir(),
  spawnProcess = spawn
}: AppLaunch): Promise<void> {
  const { app } = TOOL_INSTALLS[providerId];
  if (!app) throw new AppError('unsupported_platform');
  const project = cwd ? [cwd] : [];
  if (platform === 'darwin') return startProcess(spawnProcess, MAC_OPEN, ['-a', await resolveMacAppName(app, home), ...project], DETACHED);
  if (platform === 'win32') {
    const executable = windowsAppPath(app, env, home);
    if (!(await isFile(executable))) throw new AppError('app_not_found', { app: app.mac });
    return startProcess(spawnProcess, executable, project, DETACHED);
  }
  if (platform === 'linux') {
    const executable = await findLinuxApp(app, env, home);
    if (!executable) throw new AppError('app_not_found', { app: app.mac });
    return startProcess(spawnProcess, executable, project, DETACHED);
  }
  throw new AppError('unsupported_platform');
}

// The environment that points a tool at the account's profile folder, for launches and
// sign-ins alike. The default Claude profile must run with CLAUDE_CONFIG_DIR unset: setting
// it, even to the default directory, selects a different Keychain entry on macOS.
// Resuming a long session idle for over an hour, Claude Code asks whether to compact it or go
// on. A session the app resumes may do so unattended, so for it that threshold is moved out
// of reach (ten years). The user's own resumes keep the question.
export const CLAUDE_RESUME_THRESHOLD_ENV = 'CLAUDE_CODE_RESUME_THRESHOLD_MINUTES';
export const RESUME_WITHOUT_QUESTION = String(10 * 365 * 24 * 60);

export function profileEnvironment(account: Account): EnvironmentRequest {
  if (account.providerId === 'claude') {
    const isDefault = account.id === CLAUDE_DEFAULT_ACCOUNT_ID || account.configDirExplicit === false;
    return isDefault ? { unset: [PROFILE_ENV.claude] } : { set: { [PROFILE_ENV.claude]: validateConfigDir(account.configDir) } };
  }
  if (account.providerId === 'codex' && account.configDir) return { set: { [PROFILE_ENV.codex]: validateConfigDir(account.configDir) } };
  return {};
}

export interface LaunchOptions {
  account?: Account | null | undefined;
  model?: string | null | undefined;
  prompt?: string | undefined;
  // A session of the tool to continue instead of starting a new one (Claude Code only).
  resume?: string | undefined;
  // How a continued Claude Code session was running: its permission mode and effort level.
  permissionMode?: ClaudePermissionMode | undefined;
  effort?: ClaudeEffortLevel | undefined;
}

// Session ids are UUIDs; anything else (a flag, say) never reaches the command line.
const SESSION_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,127}$/;

const optional = (flag: string, value: string | null | undefined): string[] => (value ? [flag, value] : []);
const trailing = (value: string | undefined): string[] => (value ? [value] : []);

// The tool's command-line program. One that is not installed is named, with the command, so the
// user knows what to install.
async function toolCommand(providerId: ProviderId, name: string): Promise<ToolCommand> {
  return findCommand(name).catch((error: unknown) => {
    if (error instanceof ProviderError && error.code === 'binary_missing')
      throw new AppError('cli_not_found', { tool: providerById(providerId).name, command: name });
    throw error;
  });
}

// How each provider's CLI starts with an optional model and initial prompt; null when the
// provider only exists as a desktop app.
const LAUNCHERS: Record<ProviderId, (options: LaunchOptions) => Promise<TerminalCommand | null>> = {
  async claude({ account, model, prompt, resume, permissionMode, effort }) {
    if (!account?.configDir) throw new AppError('account_not_found');
    const env = profileEnvironment(account);
    const command = await toolCommand('claude', 'claude');
    return {
      binary: command.binary,
      args: [
        ...command.args,
        ...optional('--resume', resume),
        ...optional('--model', model),
        ...optional('--permission-mode', permissionMode),
        ...optional('--effort', effort),
        ...trailing(prompt)
      ],
      env: resume ? { ...env, set: { ...env.set, [CLAUDE_RESUME_THRESHOLD_ENV]: RESUME_WITHOUT_QUESTION } } : env
    };
  },
  async codex({ account, model, prompt }) {
    const command = await toolCommand('codex', 'codex');
    return {
      binary: command.binary,
      args: [...command.args, ...optional('-m', model), ...trailing(prompt)],
      env: account ? profileEnvironment(account) : {}
    };
  },
  async cursor({ model, prompt }) {
    // Only the Cursor Agent CLI runs a task in a terminal; without it the app is opened.
    const agent = await findCursorAgent();
    // Selecting a folder does not grant trust to its code. Cursor asks the user itself.
    return agent ? { binary: agent.binary, args: [...agent.args, ...optional('--model', model), ...trailing(prompt)], env: {} } : null;
  },
  antigravity: () => Promise.resolve(null),
  copilot: () => Promise.resolve(null)
};

// Model ids come from settings, the UI or the command line, so they are checked here,
// synchronously, before anything is looked up.
export function launchPlan(providerId: ProviderId, options: LaunchOptions): Promise<TerminalCommand | null> {
  if (options.model && !MODEL_ID_PATTERN.test(options.model)) throw new AppError('invalid_argument');
  if (options.resume !== undefined && (providerId !== 'claude' || !SESSION_ID_PATTERN.test(options.resume)))
    throw new AppError('invalid_argument');
  if (options.permissionMode !== undefined && (providerId !== 'claude' || !isOneOf(CLAUDE_PERMISSION_MODES, options.permissionMode)))
    throw new AppError('invalid_argument');
  if (options.effort !== undefined && (providerId !== 'claude' || !isOneOf(CLAUDE_EFFORT_LEVELS, options.effort)))
    throw new AppError('invalid_argument');
  return LAUNCHERS[providerId](options);
}

export interface ToolLaunch extends LaunchOptions {
  providerId: ProviderId;
  cwd: string;
  dataDir: string;
  title?: string;
  platform?: NodeJS.Platform | undefined;
  spawnProcess?: SpawnProcess | undefined;
  // The user's accounts: what the user answered in one Claude Code profile (folder trust,
  // first-run setup) is carried into the one launched.
  accounts?: readonly Account[] | undefined;
  homeDir?: string | undefined;
  handoff?: string | undefined;
}

// A project folder from the user: a valid local path to an existing directory.
export async function projectDirectory(dir: string): Promise<string> {
  const directory = validateConfigDir(dir);
  if (!(await isDirectory(directory))) throw new AppError('folder_not_found');
  return directory;
}

async function preparedLaunch({ providerId, account, cwd, model, prompt, resume, permissionMode, effort, accounts, homeDir }: ToolLaunch) {
  const directory = await projectDirectory(cwd);
  const plan = await launchPlan(providerId, { account, model, prompt, resume, permissionMode, effort });
  // Unprepared, the session would wait at Claude Code's first-run questions; they can still
  // be answered there, so a failure to prepare it does not stop the launch.
  if (plan && providerId === 'claude' && account && accounts)
    await prepareClaudeProfile(account, accounts, directory, homeDir).catch(() => undefined);
  return { directory, plan };
}

export async function launchTool(launch: ToolLaunch): Promise<{ mode: LaunchMode }> {
  const { providerId, dataDir, title, platform, spawnProcess, handoff } = launch;
  const { directory, plan } = await preparedLaunch(launch);
  if (!plan) {
    await openDesktopApp({ providerId, cwd: directory, platform, spawnProcess });
    return { mode: 'app' };
  }
  await openInTerminal({ cwd: directory, ...plan, title, handoff, dataDir, platform, spawnProcess });
  return { mode: 'terminal' };
}

// Writes the command a tab opened with `handoff` runs next, once its tool exits (see
// terminal.ps1). False when the tool has no command line to run there.
export async function writeHandoff(file: string, launch: ToolLaunch): Promise<boolean> {
  const { directory, plan } = await preparedLaunch(launch);
  if (!plan) return false;
  if (plan.args.some(arg => arg.includes('\0'))) throw new AppError('invalid_argument');
  const { set, unset } = environmentChanges(plan.env);
  const next = {
    workingDirectory: directory,
    executable: plan.binary,
    title: launch.title,
    argumentsBase64: encodeArguments(plan.args),
    set,
    unset
  };
  await writeFileAtomic(file, JSON.stringify(next));
  return true;
}

// Sign-in flows: each CLI handles its own login; desktop apps sign in inside the app.
// Plain `claude` only asks to sign in when no credentials exist; expired ones open a session.
const LOGIN_ARGS: Partial<Record<ProviderId, readonly string[]>> = {
  claude: ['auth', 'login'],
  codex: ['login'],
  copilot: ['auth', 'login']
};

export interface SignIn {
  providerId: ProviderId;
  // The account to sign in; without one the tool's default profile.
  account?: Account | undefined;
  codexWorkspace?: string | undefined;
  dataDir: string;
  cwd: string;
  platform?: NodeJS.Platform | undefined;
  spawnProcess?: SpawnProcess | undefined;
}

// A sign-in the system would not let start can still be done in the user's own terminal, so the
// error says that, and which program was refused.
export async function openSignIn(signIn: SignIn): Promise<void> {
  try {
    await startSignIn(signIn);
  } catch (error) {
    if (error instanceof AppError && error.code === 'start_blocked')
      throw new AppError('sign_in_blocked', { ...error.params, tool: providerById(signIn.providerId).name }, { cause: error });
    throw error;
  }
}

async function startSignIn({
  providerId,
  account,
  codexWorkspace,
  dataDir,
  cwd,
  platform = process.platform,
  spawnProcess
}: SignIn): Promise<void> {
  // Recent Cursor Desktop builds encrypt their stored token with safeStorage, so when the
  // Agent CLI is installed we sign in with `cursor-agent login`, whose session can be read;
  // otherwise we fall back to opening the Cursor desktop app.
  if (providerId === 'cursor') {
    const agent = await findCursorAgent();
    if (agent)
      return openInTerminal({ cwd, binary: agent.binary, args: [...agent.args, 'login'], env: {}, dataDir, platform, spawnProcess });
    return openDesktopApp({ providerId, platform, spawnProcess });
  }
  // Isolated Antigravity profiles sign in via `agy --gemini_dir=<profile>` with file-based token
  // storage so Windows Credential Manager (`gemini:antigravity`) and macOS Keychain stay untouched.
  if (providerId === 'antigravity' && account?.configDir) {
    const command = await toolCommand('antigravity', 'agy');
    return openInTerminal({
      cwd,
      binary: command.binary,
      args: [...command.args, `--gemini_dir=${validateConfigDir(account.configDir)}`],
      env: { set: { ...ANTIGRAVITY_ISOLATION_ENV } },
      dataDir,
      platform,
      spawnProcess
    });
  }
  const args = LOGIN_ARGS[providerId];
  const [binaryName] = TOOL_INSTALLS[providerId].binaries;
  if (!args || !binaryName) return openDesktopApp({ providerId, platform, spawnProcess });
  const env = account ? profileEnvironment(account) : {};
  const command = await toolCommand(providerId, binaryName);
  return openInTerminal({
    cwd,
    binary: command.binary,
    args: [
      ...command.args,
      ...args,
      ...(providerId === 'codex' && account?.configDir ? ['--config', 'cli_auth_credentials_store="file"'] : []),
      ...(providerId === 'codex' && codexWorkspace ? ['--config', `forced_chatgpt_workspace_id=${JSON.stringify(codexWorkspace)}`] : [])
    ],
    env,
    dataDir,
    platform,
    spawnProcess
  });
}

// Claude settings files that can override the selected profile's identity, keyed by name.
export async function loadClaudeSettingsFiles(
  projectDir: string | undefined,
  configDir: string | undefined
): Promise<Record<string, unknown>> {
  const files: Record<string, unknown> = {};
  const read = async (dir: string, file: string): Promise<void> => {
    files[`${path.basename(dir)}/${file}`] = await readJson(path.join(dir, file));
  };
  if (projectDir) {
    const projectSettings = path.join(projectDir, PROFILE_DIRS.claude);
    await read(projectSettings, CLAUDE_FILES.settings);
    await read(projectSettings, CLAUDE_FILES.localSettings);
  }
  if (configDir) await read(configDir, CLAUDE_FILES.settings);
  return files;
}

// What to warn about before starting the tool signed in as `account` in `projectDir`. Only
// Claude Code has settings that can override the chosen profile.
export async function launchWarnings(
  snapshot: Snapshot,
  account: Account,
  { projectDir, model }: { projectDir: string; model?: string | undefined }
): Promise<LaunchWarning[]> {
  if (account.providerId !== 'claude') return [];
  return claudeLaunchWarnings(snapshot, account, { model, settingsFiles: await loadClaudeSettingsFiles(projectDir, account.configDir) });
}
