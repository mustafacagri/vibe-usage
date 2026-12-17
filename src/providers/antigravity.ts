import { constants } from 'node:fs';
import fsp from 'node:fs/promises';
import http, { type ClientRequest, type IncomingMessage } from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { cleanEnvironment, type Environment } from '../core/environment.ts';
import { AppError, ProviderError, systemErrorCode } from '../core/errors.ts';
import { attemptSync, field, isObject, parseJson } from '../core/files.ts';
import { MODEL_ID } from '../core/measurements.ts';
import { lightestModel } from '../core/model-families.ts';
import { hasControlChars, isoFromUnixSeconds, normalizeEmail, normalizeWindow, safeEmail, safePlan, safeText } from '../core/model.ts';
import { accountId, APP_SLUG, durationLabel, isOneOf, MAX_LABEL_LENGTH, MEDIA_TYPE, MINUTES, type PeriodLabel } from '../shared/catalog.ts';
import type { Account, QuotaWindow } from '../shared/types.ts';
import {
  findCommand,
  isExpired,
  jwtClaims,
  MAX_RESPONSE_BYTES,
  postJson as defaultPostJson,
  QUOTA_ENDPOINTS,
  readCredentialFile,
  readJsonResponse,
  remainingTimeout,
  runProcess as defaultRunProcess,
  settleOnce,
  START_WINDOW_PROMPT,
  sha256Prefix,
  unpackedPath,
  windowsPowerShell,
  type Clock,
  type PostJson,
  type RunProcess,
  type ToolCommand
} from './common.ts';
import { isRegularFile } from './profiles.ts';
import {
  providerReading,
  type DiscoveredAccount,
  type Discovery,
  type FetchResult,
  type ProviderAdapter,
  type ProviderReading,
  type RefreshContext
} from './types.ts';

const MAX_SERVERS = 4;
const MAX_PORTS_PER_SERVER = 4;
const LOCAL_REQUEST_TIMEOUT_MS = 3000;
const DISCOVERY_BUDGET_MS = 6000;
// `agy usage` answers in about three seconds; one stuck run must not hold the whole refresh.
const AGY_USAGE_TIMEOUT_MS = 20_000;
// Accounts read together do not all ask Google at the same moment: each `agy usage` starts after
// a random wait up to this long, so their requests come apart, as one person's would.
const AGY_STAGGER_MS = 6000;
// agy writes a log file into the profile folder at every run and never removes one. The run sends
// it to the null device where that is known to work (not yet on Windows); either way the profile's
// own old ones go after this many days, checked once a day.
const AGY_LOG_KEEP_MS = 30 * 24 * 60 * 60 * 1000;
const AGY_LOG_PRUNE_EVERY_MS = 24 * 60 * 60 * 1000;
const AGY_LOG_NAME = /^cli-\d{8}_\d{6}\.log$/;

// The models an account may use change with its plan: they are listed again when the plan or the
// signed-in account changed, and otherwise once a day.
const AGY_MODELS_EVERY_MS = 24 * 60 * 60 * 1000;
const MODELS_BUDGET_MS = 6000;

// The plan name is asked after agy, and given up after this long: it is a side detail.
const PLAN_BUDGET_MS = 4000;
// The run's own steps besides agy and the plan: finding agy, reading the token file.
const READ_SLACK_MS = 2000;
// agy writes a log file per run into the profile folder and never removes old ones: a read every
// two minutes would leave hundreds a day. The null device takes them (verified with agy 1.5.28 on
// Linux; on Windows `NUL` is untried, so agy keeps its own log there).
const AGY_QUIET_LOG: readonly string[] = process.platform === 'win32' ? [] : [`--log-file=${os.devNull}`];
// Telling which sign-in the local service runs with is a side question to the quota reads; it never holds them up for longer.
const HUB_IDENTITY_BUDGET_MS = 6000;
const WINDOWS_DISCOVERY_TIMEOUT_MS = 12000;
const MAC_PROCESS_TIMEOUT_MS = 4000;
const ID_HASH_LENGTH = 24;
// The local service is asked only who it is signed in as, never for quota.
const RPC_METHODS = { status: 'GetUserStatus' } as const;
type RpcMethod = (typeof RPC_METHODS)[keyof typeof RPC_METHODS];
const RPC_METHOD_NAMES: ReadonlySet<string> = new Set(Object.values(RPC_METHODS));
const RPC_PATH_PREFIX = '/exa.language_server_pb.LanguageServerService/';
const FIVE_HOUR_CADENCE = /^(5h|session|5-hour|five hour|five-hour)$/;
const WEEKLY_CADENCE = 'weekly';
// What discover-antigravity.ps1 reports as its `outcome`; the script writes the same values.
export const DISCOVERY_OUTCOMES = ['success', 'app_closed', 'local_service_unavailable'] as const;
const DISCOVERY_SCRIPT = unpackedPath(path.resolve(import.meta.dirname, '../launchers/discover-antigravity.ps1'));

// Reset times arrive as an ISO string or as epoch seconds in a decimal string.
function rawReset(value: unknown): unknown {
  return typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value) ? isoFromUnixSeconds(Number(value)) : value;
}

const fractionPercent = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value * 100 : null);

// The first non-blank string among the values, as a stable identity component.
function sourceKey(...values: unknown[]): string {
  const value = values.find((v): v is string => typeof v === 'string' && v.trim() !== '');
  return value?.trim().normalize('NFC') ?? '';
}

function stableWindowId(kind: string, ...parts: string[]): string {
  return `${kind}:${sha256Prefix(JSON.stringify(parts), ID_HASH_LENGTH)}`;
}

// The language server has reported the signed-in e-mail under several shapes.
function extractEmail(raw: unknown): string | null {
  const email = [
    field(field(raw, 'userStatus'), 'email'),
    field(field(field(raw, 'response'), 'userStatus'), 'email'),
    field(raw, 'userEmail'),
    field(raw, 'email'),
    field(field(raw, 'user'), 'email')
  ].find(value => typeof value === 'string' && value.trim());
  return typeof email === 'string' ? normalizeEmail(email) : null;
}

function cadenceLabel(cadence: string, fallbackName: string): PeriodLabel | { label: string } {
  if (FIVE_HOUR_CADENCE.test(cadence)) return durationLabel(MINUTES.FIVE_HOURS);
  if (cadence === WEEKLY_CADENCE) return durationLabel(MINUTES.WEEK);
  return { label: fallbackName };
}

// Uniquely identified windows: a repeated identity means the response is not understood.
function addUnique(ids: Set<string>, id: string): string {
  if (ids.has(id)) throw new ProviderError('invalid_response');
  ids.add(id);
  return id;
}

// The quota `agy usage --json` reports (agy 1.5.28): `{status, command: {data: {groups: [{name,
// buckets: [{id, name, window, remaining_fraction, reset_time?, disabled?}]}]}}}`. Unlike the
// cloud's own quota summary, it keeps a group whose weekly limit is spent: 0, with its reset.
// Window ids hash the same group, bucket and window as before, so a limit keeps its history.
// `agy models` prints one model a line: its id, a tab, its name; lines without a tab are its
// messages. All or nothing: when any listed line is not that shape, agy's output changed and the
// list is unknown (empty), never a partial one that would leave models out.
export function parseAgyModels(output: string): string[] {
  const rows = output.split(/\r?\n/).filter(line => line.includes('\t'));
  const ids = rows.map(line => line.split('\t')[0]?.trim() ?? '');
  if (!ids.length || ids.some(id => !MODEL_ID.test(id))) return [];
  return [...new Set(ids)];
}

// The model families of each group, by its window scope: `agy usage --json` describes a group as
// "Models within this group: Gemini 4 Neon, Gemini 4 Hydrogen, …", and a model's id starts with its
// family's name in id form ("gemini-4-hydrogen-low"). A group without that description has none.
const GROUP_MODELS_PREFIX = /^\s*models within this group:\s*/i;
export function parseAgyGroupFamilies(output: string): Map<string, string[]> {
  const groups = attemptSync(() => field(field(field(parseJson(output), 'command'), 'data'), 'groups'));
  const families = new Map<string, string[]>();
  for (const group of Array.isArray(groups) ? groups : []) {
    const description = field(group, 'description');
    if (typeof description !== 'string' || !GROUP_MODELS_PREFIX.test(description)) continue;
    const names = description.replace(GROUP_MODELS_PREFIX, '').split(',');
    const ids = names.map(name =>
      name
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9.]+/g, '-')
        .replace(/\./g, '-')
        .replace(/^-|-$/g, '')
    );
    families.set(safeText(sourceKey(field(group, 'name'))), ids.filter(Boolean));
  }
  return families;
}

export function parseAgyUsage(output: string): QuotaWindow[] {
  let raw: unknown;
  try {
    raw = parseJson(output);
  } catch {
    throw new ProviderError('invalid_response');
  }
  if (field(raw, 'status') !== 'SUCCESS') throw new ProviderError('invalid_response');
  const groups = field(field(field(raw, 'command'), 'data'), 'groups');
  if (!Array.isArray(groups) || !groups.every(isObject)) throw new ProviderError('invalid_response');
  const windows: QuotaWindow[] = [];
  const ids = new Set<string>();
  for (const group of groups) {
    if (!Array.isArray(group.buckets) || !group.buckets.every(isObject)) throw new ProviderError('invalid_response');
    const groupKey = sourceKey(group.name);
    for (const bucket of group.buckets) {
      const bucketKey = sourceKey(bucket.id, bucket.window, bucket.name);
      if (!bucketKey) throw new ProviderError('invalid_response');
      const cadence = safeText(sourceKey(bucket.window, bucket.name) || bucketKey).toLowerCase();
      windows.push(
        normalizeWindow({
          id: addUnique(ids, stableWindowId('quota', groupKey, bucketKey, sourceKey(bucket.window))),
          ...cadenceLabel(cadence, safeText(sourceKey(bucket.name) || bucketKey)),
          scope: safeText(groupKey),
          remainingPercent: fractionPercent(bucket.remaining_fraction),
          resetsAt: rawReset(bucket.reset_time),
          active: typeof bucket.disabled === 'boolean' ? !bucket.disabled : undefined
        })
      );
    }
  }
  if (!windows.length) throw new ProviderError('invalid_response');
  return windows;
}

const MAX_TOKEN_LENGTH = 512;
const START_WINDOW_TIMEOUT_MS = 90_000;
const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_LSOF_BYTES = 64 * 1024;
const MAX_PS_BYTES = 4 * 1024 * 1024;
const MAX_TCP_PORT = 65535;

export interface LanguageServer {
  pid: number;
  csrfToken: string;
  ports: number[];
}

const isPositiveInteger = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value > 0;
const isPort = (value: unknown): value is number => isPositiveInteger(value) && value <= MAX_TCP_PORT;
const isPid = isPositiveInteger;
// The CSRF token is sent as a header; it must be a single visible token.
const isSafeToken = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= MAX_TOKEN_LENGTH && !hasControlChars(value) && !value.includes(' ');

function validateServers(value: unknown): LanguageServer[] {
  if (!Array.isArray(value)) throw new ProviderError('local_service_unavailable');
  return value
    .slice(0, MAX_SERVERS)
    .filter(isObject)
    .flatMap(server => {
      const { pid, csrfToken, ports } = server;
      if (!isPid(pid) || !isSafeToken(csrfToken) || !Array.isArray(ports)) return [];
      const owned = [...new Set(ports.filter(isPort))].slice(0, MAX_PORTS_PER_SERVER);
      return owned.length ? [{ pid, csrfToken, ports: owned }] : [];
    });
}

// Antigravity's language server is recognized by its executable name, the app bundle it runs
// from and its app-data flag; only ports that the same PID listens on are trusted.
const LANGUAGE_SERVER = /(?:^|[/\\])language(?:_|-)server(?:[_-][a-z0-9]+)*(?:\.exe)?(?:["\s]|$)/;
const ANTIGRAVITY_BUNDLE = /\/(?:antigravity|antigravity ide|gemini)\.app\//;
const APP_DATA_DIR_FLAG = /(?:^|\s)--app_data_dir(?:=|\s)/;
const CSRF_FLAG = /(?:^|\s)--csrf_token(?:=|\s+)(?:"([^"\r\n]+)"|([^\s]+))/;
const PS_LINE = /^\s*(\d+)\s+(\d+)\s+(.+)$/;

type ProcessEntry = Omit<LanguageServer, 'ports'>;

export function parseMacProcessList(output: string, currentUid: unknown): ProcessEntry[] {
  if (typeof currentUid !== 'number' || !Number.isInteger(currentUid) || currentUid < 0) return [];
  const servers: ProcessEntry[] = [];
  for (const line of output.split(/\r?\n/)) {
    const [, pid, uid, command = ''] = PS_LINE.exec(line) ?? [];
    if (Number(uid) !== currentUid) continue;
    const lower = command.toLowerCase();
    const ownedByAntigravity =
      ANTIGRAVITY_BUNDLE.test(lower) || lower.includes('/antigravity/') || (APP_DATA_DIR_FLAG.test(lower) && lower.includes('antigravity'));
    // Only the running app's servers carry a CSRF token; tokenless CLI processes are skipped.
    if (!LANGUAGE_SERVER.test(lower) || !ownedByAntigravity) continue;
    const csrf = CSRF_FLAG.exec(command);
    const csrfToken = csrf?.[1] ?? csrf?.[2];
    if (isSafeToken(csrfToken)) servers.push({ pid: Number(pid), csrfToken });
    if (servers.length >= MAX_SERVERS) break;
  }
  return servers;
}

const LSOF_OWNER = /^\S+\s+(\d+)\s+\S+\s+\S+\s+IPv4\s+/;
// Requests go to exactly 127.0.0.1. A LAN address, another 127/8 address or an IPv6-only
// socket does not prove ownership of that target.
const LSOF_LISTENER = /\bTCP\s+(?:127\.0\.0\.1|0\.0\.0\.0|\*):(\d+)\s+\(LISTEN\)\s*$/;

export function parseListeningPorts(output: string, expectedPid: unknown): number[] {
  if (!isPid(expectedPid)) return [];
  const ports = new Set<number>();
  for (const line of output.split(/\r?\n/)) {
    const owner = LSOF_OWNER.exec(line.trim());
    if (Number(owner?.[1]) !== expectedPid) continue;
    const port = Number(LSOF_LISTENER.exec(line)?.[1]);
    if (isPort(port)) ports.add(port);
  }
  return [...ports].sort((a, b) => a - b);
}

async function discoverWindowsServers(run: RunProcess, env: Environment, context: Partial<RefreshContext>): Promise<unknown> {
  let output: unknown;
  try {
    const stdout = await run(
      windowsPowerShell(env),
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', DISCOVERY_SCRIPT],
      { timeoutMs: WINDOWS_DISCOVERY_TIMEOUT_MS, maxBytes: MAX_LSOF_BYTES, ...context }
    );
    output = parseJson(stdout);
  } catch (error) {
    throw error instanceof ProviderError ? error : new ProviderError('local_service_unavailable', { cause: error });
  }
  const outcome = field(output, 'outcome');
  if (!isOneOf(DISCOVERY_OUTCOMES, outcome)) throw new ProviderError('local_service_unavailable');
  // The other outcomes are the provider errors of the same name.
  if (outcome !== 'success') throw new ProviderError(outcome);
  return field(output, 'servers');
}

async function discoverMacServers(run: RunProcess, currentUid: number | undefined, context: Partial<RefreshContext>): Promise<unknown> {
  if (currentUid === undefined) throw new ProviderError('local_service_unavailable');
  const processes = await run('/bin/ps', ['-ax', '-o', 'pid=,uid=,command='], {
    timeoutMs: MAC_PROCESS_TIMEOUT_MS,
    maxBytes: MAX_PS_BYTES,
    ...context
  });
  const entries = parseMacProcessList(processes, currentUid);
  if (!entries.length) throw new ProviderError('app_closed');
  // A server whose ports cannot be listed is dropped: there is no fallback to unowned ports.
  const listed = await Promise.all(
    entries.map(entry =>
      run('/usr/sbin/lsof', ['-nP', '-i4TCP', '-sTCP:LISTEN', '-a', '-p', String(entry.pid)], {
        timeoutMs: MAC_PROCESS_TIMEOUT_MS,
        maxBytes: MAX_LSOF_BYTES,
        ...context
      }).then(
        output => ({ ...entry, ports: parseListeningPorts(output, entry.pid) }),
        () => null
      )
    )
  );
  return listed.filter(Boolean);
}

const AGY_EXECUTABLE = /(?:^|\/)agy(?:\.[^/\s]*)?$/;
const AGY_HUB_FLAG = /(?:^|\s)--hub(?:\s|$)/;
const MAX_HUB_DESCRIPTORS = 64;
const MAX_DESCRIPTOR_BYTES = 4096;
const MAX_LINUX_CANDIDATES = 32;
const LINUX_START_TIME_INDEX = 19;
const SS_LISTENER = /^LISTEN\s+\d+\s+\d+\s+(?:127\.0\.0\.1|0\.0\.0\.0|\*):(\d+)\s+\S+\s+(users:\(.+\))\s*$/;
const SS_PID = /\bpid=(\d+)\b/g;

export interface LinuxProcessEntry {
  pid: number;
  kind: 'agy' | 'language_server';
  csrfToken?: string;
}

export interface LinuxProcessInfo {
  uid: number;
  exe: string;
  startTime: string;
}

export type InspectLinuxProcess = (pid: number) => Promise<LinuxProcessInfo | null>;

function commandExecutable(command: string): string {
  const trimmed = command.trimStart();
  if (trimmed.startsWith('"')) return trimmed.slice(1, trimmed.indexOf('"', 1));
  return trimmed.split(/\s+/, 1)[0] ?? '';
}

export function parseLinuxProcessList(output: string, currentUid: unknown): LinuxProcessEntry[] {
  if (typeof currentUid !== 'number' || !Number.isInteger(currentUid) || currentUid < 0) return [];
  const servers: LinuxProcessEntry[] = [];
  for (const line of output.split(/\r?\n/)) {
    const [, pid, uid, command = ''] = PS_LINE.exec(line) ?? [];
    if (Number(uid) !== currentUid) continue;
    const executable = commandExecutable(command);
    const csrf = CSRF_FLAG.exec(command);
    const csrfToken = csrf?.[1] ?? csrf?.[2];
    if (AGY_EXECUTABLE.test(executable) && AGY_HUB_FLAG.test(command)) {
      if (csrfToken !== undefined && !isSafeToken(csrfToken)) continue;
      servers.push({ pid: Number(pid), kind: 'agy', ...(csrfToken ? { csrfToken } : {}) });
    } else {
      const lower = command.toLowerCase();
      const ownedByAntigravity =
        lower.includes('/antigravity/') ||
        lower.includes('/antigravity-ide/') ||
        (APP_DATA_DIR_FLAG.test(lower) && lower.includes('antigravity'));
      if (!LANGUAGE_SERVER.test(lower) || !ownedByAntigravity || !isSafeToken(csrfToken)) continue;
      servers.push({ pid: Number(pid), kind: 'language_server', csrfToken });
    }
    if (servers.length >= MAX_LINUX_CANDIDATES) break;
  }
  return servers;
}

export function parseLinuxListeningPorts(output: string, expectedPid: unknown): number[] {
  if (!isPid(expectedPid)) return [];
  const ports = new Set<number>();
  for (const line of output.split(/\r?\n/)) {
    const match = SS_LISTENER.exec(line.trim());
    if (!match) continue;
    const port = Number(match[1]);
    const users = match[2] ?? '';
    if (!isPort(port)) continue;
    for (const pidMatch of users.matchAll(SS_PID)) {
      if (Number(pidMatch[1]) === expectedPid) {
        ports.add(port);
        break;
      }
    }
  }
  return [...ports].sort((a, b) => a - b);
}

// Removes the kernel's in-place update suffix before matching trusted install paths.
const stripDeletedSuffix = (exe: string): string => (exe.endsWith(' (deleted)') ? exe.slice(0, -' (deleted)'.length) : exe);

function isTrustedLinuxExecutable(exe: string, kind: LinuxProcessEntry['kind'], home: string): boolean {
  const clean = stripDeletedSuffix(exe);
  if (!clean.startsWith('/')) return false;
  if (kind === 'agy') {
    const allowed = [path.posix.join(home, '.gemini/bin/agy'), path.posix.join(home, '.local/bin/agy')];
    return allowed.some(target => clean === target || (clean.startsWith(`${target}.`) && !clean.slice(target.length).includes('/')));
  }
  const lower = clean.toLowerCase();
  return LANGUAGE_SERVER.test(lower) && (lower.includes('/antigravity/') || lower.includes('/antigravity-ide/'));
}

export async function inspectLinuxProcess(pid: number): Promise<LinuxProcessInfo | null> {
  if (!isPid(pid)) return null;
  const procDir = `/proc/${pid}`;
  try {
    const [stat, exe, rawStat] = await Promise.all([
      fsp.stat(procDir),
      fsp.readlink(`${procDir}/exe`),
      fsp.readFile(`${procDir}/stat`, 'utf8')
    ]);
    const commEnd = rawStat.lastIndexOf(')');
    if (commEnd < 0) return null;
    const startTime = rawStat
      .slice(commEnd + 1)
      .trim()
      .split(/\s+/)[LINUX_START_TIME_INDEX];
    if (!startTime || !/^\d+$/.test(startTime)) return null;
    return { uid: stat.uid, exe, startTime };
  } catch {
    return null;
  }
}

interface HubDescriptor {
  csrfToken: string;
  httpsPort?: number;
  httpPort?: number;
}

async function readHubDescriptor(
  daemonDir: string,
  pid: number,
  ports: readonly number[],
  currentUid: number
): Promise<HubDescriptor | null> {
  const entries = (await fsp.readdir(daemonDir).catch(() => []))
    .filter(name => name.startsWith('hub_') && name.endsWith('.json'))
    .slice(0, MAX_HUB_DESCRIPTORS);
  for (const name of entries) {
    const file = path.join(daemonDir, name);
    let parsed: unknown;
    let handle: fsp.FileHandle | undefined;
    try {
      // O_NOFOLLOW + fstat on the open descriptor prevents symlink swaps and oversized reads.
      handle = await fsp.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > MAX_DESCRIPTOR_BYTES || (process.platform === 'linux' && stat.uid !== currentUid)) continue;
      parsed = parseJson(await handle.readFile('utf8'));
    } catch {
      continue;
    } finally {
      await handle?.close().catch(() => undefined);
    }
    if (!isObject(parsed) || parsed.pid !== pid) continue;
    const httpPort = isPort(parsed.httpPort) ? parsed.httpPort : undefined;
    const httpsPort = isPort(parsed.httpsPort) ? parsed.httpsPort : undefined;
    const matchesPort = (httpPort !== undefined && ports.includes(httpPort)) || (httpsPort !== undefined && ports.includes(httpsPort));
    if (!matchesPort || !isSafeToken(parsed.csrfToken)) continue;
    return {
      csrfToken: parsed.csrfToken,
      ...(httpsPort !== undefined && ports.includes(httpsPort) ? { httpsPort } : {}),
      ...(httpPort !== undefined && ports.includes(httpPort) ? { httpPort } : {})
    };
  }
  return null;
}

async function runLinuxSockets(run: RunProcess, context: Partial<RefreshContext>): Promise<string> {
  const args = ['-H', '-4', '-t', '-l', '-n', '-p'];
  const options = { timeoutMs: MAC_PROCESS_TIMEOUT_MS, maxBytes: MAX_PS_BYTES, ...context };
  try {
    return await run('/usr/bin/ss', args, options);
  } catch (error) {
    if (error instanceof ProviderError && error.code === 'binary_missing') return run('/bin/ss', args, options);
    throw error;
  }
}

async function discoverLinuxServers(
  run: RunProcess,
  currentUid: number | undefined,
  home: string,
  inspect: InspectLinuxProcess,
  context: Partial<RefreshContext>
): Promise<unknown> {
  if (currentUid === undefined) throw new ProviderError('local_service_unavailable');
  const processes = await run('/bin/ps', ['-eww', '-o', 'pid=,uid=,args='], {
    timeoutMs: MAC_PROCESS_TIMEOUT_MS,
    maxBytes: MAX_PS_BYTES,
    ...context
  });
  const candidates = parseLinuxProcessList(processes, currentUid);
  if (!candidates.length) throw new ProviderError('app_closed');
  const verifiedBefore = await Promise.all(
    candidates.map(async entry => {
      const before = await inspect(entry.pid);
      if (before?.uid !== currentUid || !isTrustedLinuxExecutable(before.exe, entry.kind, home)) return null;
      return { entry, before };
    })
  );
  const trusted = verifiedBefore.filter((item): item is NonNullable<typeof item> => item !== null);
  if (!trusted.length) throw new ProviderError('app_closed');
  const sockets = await runLinuxSockets(run, context);
  const daemonDir = path.join(home, '.gemini', 'antigravity', 'daemon');
  const servers = await Promise.all(
    trusted.map(async ({ entry, before }) => {
      const ports = parseLinuxListeningPorts(sockets, entry.pid);
      if (!ports.length) return null;
      let csrfToken = entry.csrfToken;
      let orderedPorts = ports;
      if (!csrfToken) {
        // Only a descriptor naming this exact PID and one of the ports this PID listens on is trusted.
        const descriptor = await readHubDescriptor(daemonDir, entry.pid, ports, currentUid);
        if (!descriptor) return null;
        csrfToken = descriptor.csrfToken;
        const preferred = [descriptor.httpsPort, descriptor.httpPort].filter((port): port is number => port !== undefined);
        if (preferred.length) {
          orderedPorts = [...new Set([...preferred, ...ports])];
        }
      }
      // Recheck identity after querying sockets so a recycled PID cannot inherit this server's capability.
      const after = await inspect(entry.pid);
      if (after?.uid !== currentUid || after.exe !== before.exe || after.startTime !== before.startTime) return null;
      return { pid: entry.pid, csrfToken, ports: orderedPorts };
    })
  );
  return servers.filter(Boolean);
}

export interface DiscoveryOptions extends Partial<RefreshContext> {
  runProcess?: RunProcess;
  platform?: NodeJS.Platform;
  env?: Environment;
  home?: string;
  currentUid?: number;
  inspectLinuxProcess?: InspectLinuxProcess;
}

export async function discoverAntigravityServers({
  runProcess = defaultRunProcess,
  platform = process.platform,
  env = process.env,
  home = os.homedir(),
  currentUid = process.geteuid?.(),
  inspectLinuxProcess: inspect = inspectLinuxProcess,
  ...context
}: DiscoveryOptions = {}): Promise<LanguageServer[]> {
  let raw: unknown;
  if (platform === 'win32') raw = await discoverWindowsServers(runProcess, env, context);
  else if (platform === 'darwin') raw = await discoverMacServers(runProcess, currentUid, context);
  else if (platform === 'linux') raw = await discoverLinuxServers(runProcess, currentUid, home, inspect, context);
  else throw new ProviderError('unsupported_platform');
  const servers = validateServers(raw);
  if (!servers.length) throw new ProviderError('local_service_unavailable');
  return servers;
}

function isAllowedTarget(server: LanguageServer, port: number, method: string): boolean {
  return isPid(server.pid) && isPort(port) && server.ports.includes(port) && isSafeToken(server.csrfToken) && RPC_METHOD_NAMES.has(method);
}

const STATUS_BODY = JSON.stringify({
  metadata: { ideName: 'antigravity', extensionName: 'antigravity', locale: 'en', ideVersion: 'unknown' }
});

const LOCAL_PROTOCOLS = ['https', 'http'] as const;
type LocalProtocol = (typeof LOCAL_PROTOCOLS)[number];
type LocalRequest = (options: https.RequestOptions, callback: (response: IncomingMessage) => void) => ClientRequest;

export interface LocalRequestOptions extends Partial<RefreshContext> {
  timeoutMs?: number;
  maxBytes?: number;
  protocol?: LocalProtocol;
  request?: LocalRequest;
}

export type RequestLocalJson = (server: LanguageServer, port: number, method: RpcMethod, options?: LocalRequestOptions) => Promise<unknown>;

// The local language server listens on 127.0.0.1 with a self-signed certificate (or plain HTTP
// on agy hubs with lsVersion 2.41+, where httpsPort is 0); access is scoped by the per-process
// CSRF token and the PID-owned port, not by TLS identity.
export const requestLocalJson: RequestLocalJson = (server, port, method, options = {}) =>
  new Promise((resolve, reject) => {
    if (!isAllowedTarget(server, port, method)) {
      reject(new ProviderError('endpoint_not_allowed'));
      return;
    }
    let timeoutMs: number;
    try {
      timeoutMs = remainingTimeout(Math.min(options.timeoutMs ?? LOCAL_REQUEST_TIMEOUT_MS, LOCAL_REQUEST_TIMEOUT_MS), options);
    } catch (error) {
      reject(error instanceof Error ? error : new ProviderError('request_timeout'));
      return;
    }
    const maxBytes = Math.min(options.maxBytes ?? MAX_RESPONSE_BYTES, MAX_RESPONSE_BYTES);
    const protocol: unknown = options.protocol ?? 'https';
    if (!isOneOf(LOCAL_PROTOCOLS, protocol)) {
      reject(new ProviderError('endpoint_not_allowed'));
      return;
    }
    const send: LocalRequest = options.request ?? (protocol === 'http' ? http.request : https.request);
    const body = STATUS_BODY;
    const settle = settleOnce<unknown>(resolve, reject, timeoutMs, options.signal);
    try {
      const request = settle.attach(
        send(
          {
            hostname: '127.0.0.1',
            port,
            path: `${RPC_PATH_PREFIX}${method}`,
            method: 'POST',
            agent: false,
            ...(protocol === 'https' ? { rejectUnauthorized: false } : {}),
            timeout: timeoutMs,
            headers: {
              'Content-Type': MEDIA_TYPE.json,
              'Content-Length': Buffer.byteLength(body),
              'Connect-Protocol-Version': '1',
              'X-Codeium-Csrf-Token': server.csrfToken
            }
          },
          response => {
            readJsonResponse(settle.attach(response), settle, maxBytes);
          }
        )
      );
      request.on('error', () => {
        settle.fail(new ProviderError('transport_error'));
      });
      request.on('timeout', () => {
        settle.fail(new ProviderError('request_timeout'));
      });
      request.end(body);
    } catch {
      settle.fail(new ProviderError('transport_error'));
    }
  });

const timeLeft = (deadline: number): number => remainingTimeout(LOCAL_REQUEST_TIMEOUT_MS, { deadline });
const asProviderError = (error: unknown): ProviderError =>
  error instanceof ProviderError ? error : new ProviderError('local_service_unavailable', { cause: error });

async function resolveServerEmails(servers: LanguageServer[], read: RequestLocalJson): Promise<PromiseSettledResult<string | null>[]> {
  const deadline = Date.now() + DISCOVERY_BUDGET_MS;
  return Promise.allSettled(
    servers.map(async server => {
      let lastError: ProviderError | null = null;
      for (const port of server.ports) {
        for (const protocol of ['https', 'http'] as const) {
          try {
            const email = extractEmail(await read(server, port, RPC_METHODS.status, { timeoutMs: timeLeft(deadline), protocol }));
            if (email) return email;
            break;
          } catch (error) {
            lastError = asProviderError(error);
            // Newer agy hubs (lsVersion 2.41+) serve loopback HTTP only (httpsPort: 0); fall back
            // to HTTP only when TLS transport failed, not on HTTP/timeout/auth rejections.
            if (protocol === 'https' && lastError.code === 'transport_error') continue;
            break;
          }
        }
      }
      if (lastError) throw lastError;
      return null;
    })
  );
}

const fulfilled = <T>(results: PromiseSettledResult<T>[]): T[] =>
  results.flatMap(result => (result.status === 'fulfilled' ? [result.value] : []));

export const ANTIGRAVITY_PROFILE_PREFIX = '.antigravity';
export const ANTIGRAVITY_CLI_SUBDIR = 'antigravity-cli';
export const ANTIGRAVITY_TOKEN_FILE = 'antigravity-oauth-token';
export const ANTIGRAVITY_UNIFIED_TOKEN_FILE = 'antigravity-oauth-token-unified';
// agy 1.5.32+ writes the unified token file on new sign-ins and prefers it over the legacy file.
export const ANTIGRAVITY_TOKEN_FILES: readonly string[] = [ANTIGRAVITY_UNIFIED_TOKEN_FILE, ANTIGRAVITY_TOKEN_FILE];
// Triggers `agy`'s built-in file-based token storage (`composite_token_storage.go` / `wslDetector`)
// so isolated profile folders never read or overwrite Windows Credential Manager (`gemini:antigravity`)
// or macOS Keychain. Verified on Windows with agy 1.5.13 (`--gemini_dir=<profile>`).
export const ANTIGRAVITY_ISOLATION_ENV = {
  WSL_INTEROP: '1',
  AGY_CLI_DISABLE_AUTO_UPDATE: '1'
} as const;
const PROFILE_ID_HASH_LENGTH = 12;
const FIRST_NEW_PROFILE = 2;
const MAX_NEW_PROFILE = 99;
const PROFILE_NAME = /^[a-zA-Z0-9_-]+$/;
const COPY_NAME = /(?:^|[-_])(backup|backups|history|old|archive|copy|bak)(?:[-_]|$)/i;
// cloudcode-pa rejects non-Antigravity User-Agents on consumer accounts with UNSUPPORTED_CLIENT
// and omits cloudaicompanionProject.
const ANTIGRAVITY_CLOUD_USER_AGENT = 'antigravity/1.5.14';
const PLAN_TIERS: Readonly<Record<string, string>> = {
  'free-tier': 'free',
  'standard-tier': 'standard',
  'g1-pro-tier': 'pro',
  'g1-ultra-tier': 'ultra'
};

export const antigravityTokenPath = (configDir: string): string => path.join(configDir, ANTIGRAVITY_CLI_SUBDIR, ANTIGRAVITY_TOKEN_FILE);
export const antigravityTokenPaths = (configDir: string): string[] =>
  ANTIGRAVITY_TOKEN_FILES.map(file => path.join(configDir, ANTIGRAVITY_CLI_SUBDIR, file));

async function isNonEmptyRegularFile(file: string): Promise<boolean> {
  const stat = await fsp.lstat(file).catch((error: unknown) => {
    if (systemErrorCode(error) === 'ENOENT') return null;
    throw error;
  });
  return stat !== null && stat.isFile() && stat.size > 0;
}

export async function findAntigravityTokenPath(
  configDir: string,
  isFile: (file: string) => Promise<boolean> = isNonEmptyRegularFile
): Promise<string | null> {
  for (const file of antigravityTokenPaths(configDir)) {
    if (await isFile(file)) return file;
  }
  return null;
}

export const antigravityProfileId = (configDir: string): string =>
  accountId('antigravity', `profile-${sha256Prefix(path.resolve(configDir), PROFILE_ID_HASH_LENGTH)}`);

export async function antigravityProfileFolders(home: string): Promise<string[]> {
  const entries = await fsp.readdir(home, { withFileTypes: true }).catch((error: unknown) => {
    if (systemErrorCode(error) === 'ENOENT') return [];
    throw error;
  });
  const prefix = `${ANTIGRAVITY_PROFILE_PREFIX}-`;
  return entries
    .filter(entry => {
      if (!entry.isDirectory() || !entry.name.startsWith(prefix)) return false;
      const suffix = entry.name.slice(prefix.length);
      return PROFILE_NAME.test(suffix) && !COPY_NAME.test(suffix);
    })
    .map(entry => path.join(home, entry.name));
}

export async function createAntigravityProfileFolder(home: string, isFree: (dir: string) => Promise<boolean>): Promise<string> {
  for (let n = FIRST_NEW_PROFILE; n <= MAX_NEW_PROFILE; n++) {
    const dir = path.join(home, `${ANTIGRAVITY_PROFILE_PREFIX}-${n}`);
    let chosen = false;
    try {
      await fsp.mkdir(dir, { mode: 0o700 });
      chosen = true;
    } catch (error) {
      if (systemErrorCode(error) !== 'EEXIST') throw error;
      if ((await fsp.lstat(dir)).isDirectory() && (await isFree(dir))) chosen = true;
    }
    if (chosen) {
      // Ensure the CLI subdir exists upfront so folder watching works immediately during sign-in.
      await fsp.mkdir(path.join(dir, ANTIGRAVITY_CLI_SUBDIR), { recursive: true, mode: 0o700 });
      return dir;
    }
  }
  throw new AppError('invalid_path');
}

export interface AntigravityTokenDocument {
  accessToken: string;
  refreshToken?: string;
  expiryMs?: number;
  email?: string;
  projectId?: string;
  authMethod?: string;
}

export function parseAntigravityTokenDocument(raw: unknown): AntigravityTokenDocument | null {
  if (!isObject(raw) || !isObject(raw.token)) return null;
  const accessToken = typeof raw.token.access_token === 'string' ? raw.token.access_token.trim() : '';
  const refreshToken = typeof raw.token.refresh_token === 'string' ? raw.token.refresh_token.trim() : '';
  if (!accessToken && !refreshToken) return null;
  const expiryRaw = typeof raw.token.expiry === 'string' ? Date.parse(raw.token.expiry) : Number.NaN;
  const expiryMs = Number.isFinite(expiryRaw) ? expiryRaw : undefined;
  const claimEmail = attemptSync(() => jwtClaims(raw.id_token).email);
  const email = safeEmail(raw.id_token_email) ?? safeEmail(claimEmail);
  const projectId = typeof raw.project_id === 'string' && raw.project_id.trim() ? raw.project_id.trim() : undefined;
  const authMethod = typeof raw.auth_method === 'string' && raw.auth_method.trim() ? raw.auth_method.trim() : undefined;
  return {
    accessToken,
    ...(refreshToken ? { refreshToken } : {}),
    ...(expiryMs === undefined ? {} : { expiryMs }),
    ...(email ? { email } : {}),
    ...(projectId ? { projectId } : {}),
    ...(authMethod ? { authMethod } : {})
  };
}

async function readAntigravityToken(configDir: string, context?: RefreshContext): Promise<AntigravityTokenDocument | null> {
  let lastError: Error | undefined;
  for (const file of antigravityTokenPaths(configDir)) {
    if (!(await isRegularFile(file))) continue;
    try {
      const doc = parseAntigravityTokenDocument(await readCredentialFile(file, context));
      if (doc) return doc;
    } catch (error) {
      if (error instanceof ProviderError && error.code === 'request_timeout') throw error;
      lastError = error instanceof Error ? error : new ProviderError('auth_invalid', { cause: error });
    }
  }
  if (lastError) throw lastError;
  return null;
}

export async function isSignedInAntigravityProfile(configDir: string): Promise<boolean> {
  return (await readAntigravityToken(configDir)) !== null;
}

export function antigravityProfile(configDir: string, email?: string): DiscoveredAccount {
  const resolved = path.resolve(configDir);
  const name = path.basename(resolved);
  const prefix = `${ANTIGRAVITY_PROFILE_PREFIX}-`;
  const suffix = name.startsWith(prefix) ? name.slice(prefix.length) : name;
  return {
    id: antigravityProfileId(resolved),
    providerId: 'antigravity',
    label: (email ?? (suffix || resolved)).slice(0, MAX_LABEL_LENGTH),
    ...(email ? { email } : {}),
    configDir: resolved,
    configDirExplicit: true,
    primary: false,
    enabled: true
  };
}

function tierPlan(response: unknown, authMethod?: string, projectId?: string): string | undefined {
  for (const candidate of [field(response, 'paidTier'), field(response, 'currentTier')]) {
    const id = typeof field(candidate, 'id') === 'string' ? String(field(candidate, 'id')).trim().toLowerCase() : '';
    if (id && PLAN_TIERS[id]) return PLAN_TIERS[id];
    const name = safePlan(field(candidate, 'name'));
    if (name) return name;
  }
  if (authMethod?.toLowerCase() === 'gcp' && projectId) return 'paygo';
  return undefined;
}

export interface AntigravityProviderOptions extends DiscoveryOptions {
  home?: string;
  clock?: Clock;
  postJson?: PostJson;
  discoverAntigravityServers?: (options: DiscoveryOptions) => Promise<LanguageServer[]>;
  requestLocalJson?: RequestLocalJson;
  // Runs `agy` for a profile's quota; separate from `runProcess`, which discovery uses.
  runAgy?: RunProcess;
  agyCommand?: () => Promise<ToolCommand>;
  // A number in [0, 1) for the wait before each account's run (Math.random by default).
  random?: () => number;
}

// Every account is read from its own profile folder with `agy usage`, never from the Antigravity
// app: the app holds one sign-in at a time, so reading through it shows at most one account and
// none while it is signed in as someone else. The app is asked only who it is signed in as.
export function createAntigravityProvider(options: AntigravityProviderOptions = {}): ProviderAdapter {
  const discoverServers = (context?: RefreshContext): Promise<LanguageServer[]> =>
    (options.discoverAntigravityServers ?? discoverAntigravityServers)({ ...options, ...context });
  const read = options.requestLocalJson ?? requestLocalJson;
  const post = options.postJson ?? defaultPostJson;
  const runAgy = options.runAgy ?? defaultRunProcess;
  const agyCommand = options.agyCommand ?? (() => findCommand('agy'));
  const profileHome = options.home ?? (options.discoverAntigravityServers ? undefined : os.homedir());
  const random = options.random ?? Math.random;
  // After agy's usage, the plan, then the model list, which depends on it.
  const fetchTimeoutMs = AGY_STAGGER_MS + AGY_USAGE_TIMEOUT_MS + PLAN_BUDGET_MS + MODELS_BUDGET_MS + READ_SLACK_MS;

  // The plan is a side detail: the reading stands without it. `agy usage` has just renewed the
  // folder's access token when it had expired, so the file holds a working one.
  async function readPlan(configDir: string, context: RefreshContext): Promise<string | undefined> {
    const token = await readAntigravityToken(configDir, context);
    if (!token?.accessToken || (token.expiryMs !== undefined && isExpired(token.expiryMs, options.clock))) return undefined;
    const response = await post(QUOTA_ENDPOINTS.antigravityLoadCodeAssist, {
      ...context,
      headers: { Authorization: `Bearer ${token.accessToken}`, 'User-Agent': ANTIGRAVITY_CLOUD_USER_AGENT, Accept: MEDIA_TYPE.json },
      body: {
        ...(token.projectId ? { cloudaicompanionProject: token.projectId } : {}),
        metadata: { ideType: 'ANTIGRAVITY', platform: 'PLATFORM_UNSPECIFIED', pluginType: 'GEMINI' }
      }
    });
    const project =
      typeof field(response, 'cloudaicompanionProject') === 'string' ? String(field(response, 'cloudaicompanionProject')) : '';
    return tierPlan(response, token.authMethod, project || token.projectId);
  }

  async function fetchProfileAccount(account: Account, context: RefreshContext): Promise<FetchResult> {
    if (!account.configDir) throw new ProviderError('auth_missing');
    const configDir = path.resolve(account.configDir);
    const token = await readAntigravityToken(configDir, context);
    if (!token) throw new ProviderError('auth_missing');
    const command = await agyCommand();
    const output = await runAgy(command.binary, [...command.args, ...AGY_QUIET_LOG, `--gemini_dir=${configDir}`, 'usage', '--json'], {
      ...context,
      env: cleanEnvironment({ ...ANTIGRAVITY_ISOLATION_ENV }),
      timeoutMs: AGY_USAGE_TIMEOUT_MS
    });
    const windows = parseAgyUsage(output);
    groupFamilies.set(configDir, parseAgyGroupFamilies(output));
    pruneAgyLogs(configDir);
    const plan = await withinMs(readPlan(configDir, context), PLAN_BUDGET_MS).catch(() => undefined);
    const models = await readModels(command, configDir, `${token.email ?? ''}|${plan ?? ''}`, context);
    return {
      windows,
      completeness: 'complete',
      ...(plan ? { plan } : {}),
      ...(models ? { models } : {}),
      ...(token.email ? { signedInAs: token.email } : {})
    };
  }

  async function discoverIsolatedProfiles(): Promise<{ accounts: DiscoveredAccount[]; complete: boolean }> {
    if (!profileHome) return { accounts: [], complete: true };
    const accounts: DiscoveredAccount[] = [];
    let complete = true;
    for (const dir of await antigravityProfileFolders(profileHome)) {
      try {
        const doc = await readAntigravityToken(dir);
        if (!doc) continue;
        accounts.push(antigravityProfile(dir, doc.email));
      } catch {
        complete = false;
      }
    }
    accounts.sort((a, b) => a.id.localeCompare(b.id));
    return { accounts, complete };
  }

  // The sign-ins the local service runs with now, and nothing else: no quota is read from it and any failure, or a
  // service that does not answer within a few seconds, only means the active login stays unknown.
  async function hubSignIns(): Promise<ReadonlySet<string>> {
    const none: ReadonlySet<string> = new Set();
    const context: RefreshContext = { deadline: Date.now() + HUB_IDENTITY_BUDGET_MS, signal: AbortSignal.timeout(HUB_IDENTITY_BUDGET_MS) };
    let timer: NodeJS.Timeout | undefined;
    const lookup = (async (): Promise<ReadonlySet<string>> => {
      const servers = await discoverServers(context);
      const emails = fulfilled(await resolveServerEmails(servers, read));
      // Fail closed: an unidentified server could belong to any account.
      const identified = emails.filter((email): email is string => email !== null);
      return servers.length && identified.length === servers.length ? new Set(identified.map(normalizeEmail)) : none;
    })().catch(() => none);
    const timeout = new Promise<ReadonlySet<string>>(resolve => {
      timer = setTimeout(() => {
        resolve(none);
      }, HUB_IDENTITY_BUDGET_MS);
    });
    try {
      return await Promise.race([lookup, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  // The account's models, listed by agy once a day, or at once when `listedFor` (the signed-in
  // account and its plan) changed. A failed listing waits a day too; the last list for the same
  // account and plan stands in meanwhile, and none for another.
  const modelLists = new Map<string, { at: number; listedFor: string; models: readonly string[] }>();
  async function readModels(
    command: { binary: string; args: readonly string[] },
    configDir: string,
    listedFor: string,
    context: RefreshContext
  ): Promise<readonly string[] | undefined> {
    const kept = modelLists.get(configDir);
    const last = kept?.listedFor === listedFor ? kept : undefined;
    if (last && Date.now() - last.at < AGY_MODELS_EVERY_MS) return last.models.length ? last.models : undefined;
    const output = await withinMs(
      runAgy(command.binary, [...command.args, ...AGY_QUIET_LOG, `--gemini_dir=${configDir}`, 'models'], {
        ...context,
        env: cleanEnvironment({ ...ANTIGRAVITY_ISOLATION_ENV }),
        timeoutMs: MODELS_BUDGET_MS
      }),
      MODELS_BUDGET_MS
    ).catch(() => undefined);
    const listed = output === undefined ? [] : parseAgyModels(output);
    const models = listed.length ? listed : last?.models;
    modelLists.set(configDir, { at: Date.now(), listedFor, models: models ?? [] });
    return models?.length ? models : undefined;
  }

  // Only agy's own log files (by name, regular files, not links) in the profile's log folder.
  const prunedAt = new Map<string, number>();
  function pruneAgyLogs(configDir: string): void {
    const now = Date.now();
    if (now - (prunedAt.get(configDir) ?? 0) < AGY_LOG_PRUNE_EVERY_MS) return;
    prunedAt.set(configDir, now);
    const dir = path.join(configDir, 'antigravity-cli', 'log');
    void (async () => {
      for (const name of (await fsp.readdir(dir)).filter(n => AGY_LOG_NAME.test(n))) {
        const file = path.join(dir, name);
        const stat = await fsp.lstat(file);
        if (stat.isFile() && now - stat.mtimeMs > AGY_LOG_KEEP_MS) await fsp.unlink(file);
      }
    })().catch(() => undefined);
  }

  // The value, or nothing once `ms` have passed.
  const withinMs = async <T>(work: Promise<T>, ms: number): Promise<T | undefined> => {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<undefined>(resolve => {
      timer = setTimeout(() => {
        resolve(undefined);
      }, ms);
    });
    try {
      return await Promise.race([work, late]);
    } finally {
      clearTimeout(timer);
    }
  };

  // A wait that ends early when the read is given up.
  const waitFor = (ms: number, signal: AbortSignal): Promise<void> =>
    new Promise(resolve => {
      if (ms <= 0 || signal.aborted) {
        resolve();
        return;
      }
      const timer = setTimeout(done, ms);
      function done(): void {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve();
      }
      signal.addEventListener('abort', done, { once: true });
    });

  // An account without a profile folder has no sign-in of its own to read: it signs in again into a folder.
  async function fetchAll(accounts: readonly Account[], provided?: RefreshContext): Promise<Map<string, ProviderReading>> {
    const context = provided ?? { deadline: Date.now() + fetchTimeoutMs, signal: new AbortController().signal };
    remainingTimeout(fetchTimeoutMs, context);
    const readings = await Promise.all(
      accounts.map(async account => {
        // One account alone waits for nothing; several start apart.
        if (accounts.length > 1) await waitFor(Math.floor(random() * AGY_STAGGER_MS), context.signal);
        const reading = await fetchProfileAccount(account, context).then(providerReading, (error: unknown): ProviderReading => ({
          kind: 'failed',
          error
        }));
        return [account.id, reading] as const;
      })
    );
    return new Map(readings);
  }

  // The one-line request that starts a group's idle window: `agy -p` with the lightest model of the
  // group the account lists, in plan mode, from an empty folder of its own. agy keeps every
  // conversation; this one is deleted afterwards (`agy conversations clean`, then its brain folder,
  // which that leaves).
  const groupFamilies = new Map<string, ReadonlyMap<string, readonly string[]>>();
  async function startProfileWindow(account: Account, context: RefreshContext, scope?: string): Promise<void> {
    if (!account.configDir || !scope) throw new ProviderError('auth_missing');
    const configDir = path.resolve(account.configDir);
    const families = groupFamilies.get(configDir)?.get(scope) ?? [];
    const model = lightestModel(
      (modelLists.get(configDir)?.models ?? []).filter(id => families.some(family => id === family || id.startsWith(`${family}-`)))
    );
    if (!model) throw new ProviderError('invalid_response');
    const command = await agyCommand();
    const env = cleanEnvironment({ ...ANTIGRAVITY_ISOLATION_ENV });
    const folder = await fsp.mkdtemp(path.join(os.tmpdir(), `${APP_SLUG}-start-`));
    try {
      const output = await runAgy(
        command.binary,
        [
          ...command.args,
          ...AGY_QUIET_LOG,
          `--gemini_dir=${configDir}`,
          '--model',
          model,
          '--mode',
          'plan',
          '--disable-slash-commands',
          '--print-timeout',
          `${START_WINDOW_TIMEOUT_MS / 1000}s`,
          '--output-format',
          'json',
          '-p',
          START_WINDOW_PROMPT
        ],
        { ...context, env, cwd: folder, timeoutMs: START_WINDOW_TIMEOUT_MS + READ_SLACK_MS }
      );
      const answer = attemptSync(() => parseJson(output));
      const conversation = field(answer, 'conversation_id');
      if (typeof conversation === 'string' && CONVERSATION_ID.test(conversation)) {
        await runAgy(
          command.binary,
          [...command.args, ...AGY_QUIET_LOG, `--gemini_dir=${configDir}`, 'conversations', 'clean', '--yes', conversation],
          {
            ...context,
            env,
            timeoutMs: AGY_USAGE_TIMEOUT_MS
          }
        ).catch(() => undefined);
        await fsp.rm(path.join(configDir, ANTIGRAVITY_CLI_SUBDIR, 'brain', conversation), { recursive: true, force: true });
      }
      if (field(answer, 'status') !== 'SUCCESS') throw new ProviderError('invalid_response');
    } finally {
      await fsp.rm(folder, { recursive: true, force: true });
    }
  }

  return {
    id: 'antigravity',
    // One `agy usage` per profile, run side by side.
    fetchTimeoutMs,
    discover: async (): Promise<Discovery> => {
      const isolated = await discoverIsolatedProfiles().catch((): { accounts: DiscoveredAccount[]; complete: boolean } => ({
        accounts: [],
        complete: false
      }));
      const [first] = isolated.accounts;
      if (!first) return { kind: isolated.complete ? 'complete' : 'unknown', accounts: [] };
      if (!isolated.accounts.some(a => a.primary)) first.primary = true;
      return { kind: isolated.complete ? 'complete' : 'unknown', accounts: isolated.accounts };
    },
    fetchAll,
    activeSignIns: hubSignIns,
    startWindow: startProfileWindow,
    startsGroupWindows: true,
    async fetch(account: Account, context?: RefreshContext) {
      const reading = (await fetchAll([account], context)).get(account.id);
      if (!reading) throw new ProviderError('invalid_response');
      if (reading.kind === 'failed') throw reading.error;
      return reading.result;
    }
  };
}
