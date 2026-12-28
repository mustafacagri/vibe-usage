import { createHash } from 'node:crypto';
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { cleanEnvironment, type Environment } from '../core/environment.ts';
import { ProviderError } from '../core/errors.ts';
import { attemptSync, isObject, parseJson, writeFileAtomic } from '../core/files.ts';
import { MODEL_ID } from '../core/measurements.ts';
import { EFFORT_ORDER, lightestModel } from '../core/model-families.ts';
import { isoFromUnixSeconds, normalizeWindow, safeEmail, safePlan, safeText } from '../core/model.ts';
import type { QuotaWindow } from '../shared/types.ts';
import { isCodexBusinessPlan } from '../shared/account-state.ts';
import { accountId, APP_NAME, APP_SLUG, DEFAULT_ACCOUNT_KEY, durationLabel, MINUTES, PROFILE_ENV } from '../shared/catalog.ts';
import {
  APP_VERSION,
  findCommand,
  isExpired,
  jwtClaims,
  MAX_RESPONSE_BYTES,
  processStartError,
  readCredentialFile,
  remainingTimeout,
  runProcess as defaultRunProcess,
  START_WINDOW_PROMPT,
  type BinaryLocation,
  type RunProcess,
  type Clock,
  type ToolCommand
} from './common.ts';
import { defaultProfileDir, isRegularFile, profileAccountId, profileFolders, profileLabel } from './profiles.ts';
import { type Discovery, type DiscoveredAccount, type ParsedQuota, type ProviderAdapter, type RefreshContext } from './types.ts';

export const DEFAULT_ACCOUNT_ID = accountId('codex', DEFAULT_ACCOUNT_KEY);
const AUTH_FILE = 'auth.json';
const WORKSPACE_ID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
// Where a Codex home keeps its session rollouts, by date.
export const CODEX_SESSIONS_DIR = 'sessions';
const RPC_TIMEOUT_MS = 10000;
const SHUTDOWN_GRACE_MS = 2000;
// The app server's requests in a read, one after the other (see probeAccount).
const PROBE_REQUESTS = 3;
// The default bucket is the account-wide limit; other buckets are model-specific scopes.
const DEFAULT_BUCKET = 'codex';
const WINDOW_SLOTS = ['primary', 'secondary'] as const;

// A limit's id names its length, not its slot: a Free plan's 30-day limit comes in the slot the
// paid plans use for 5 hours, and two limits with one id would be compared as the same one.
// The usual lengths keep the names of their usual slots, so their stored history stays theirs.
function windowId(bucketId: string, slot: (typeof WINDOW_SLOTS)[number], minutes: unknown): string {
  if (minutes === MINUTES.FIVE_HOURS) return `${bucketId}:primary`;
  if (minutes === MINUTES.WEEK) return `${bucketId}:secondary`;
  return typeof minutes === 'number' && minutes > 0 ? `${bucketId}:${slot}:${minutes}` : `${bucketId}:${slot}`;
}

export function parseCodexRateLimits(response: unknown): ParsedQuota {
  if (!isObject(response) || !(isObject(response.rateLimitsByLimitId) || isObject(response.rateLimits)))
    throw new ProviderError('invalid_response');
  const buckets = isObject(response.rateLimitsByLimitId) ? response.rateLimitsByLimitId : { [DEFAULT_BUCKET]: response.rateLimits };
  const windows: QuotaWindow[] = [];
  for (const [bucketId, value] of Object.entries(buckets)) {
    if (value !== null && !isObject(value)) throw new ProviderError('invalid_response');
    for (const slot of WINDOW_SLOTS) {
      const raw = isObject(value) ? value[slot] : undefined;
      if (raw !== undefined && raw !== null && !isObject(raw)) throw new ProviderError('invalid_response');
      if (!isObject(raw)) continue;
      const id = windowId(bucketId, slot, raw.windowDurationMins);
      windows.push(
        normalizeWindow({
          // Two limits of one length in a bucket still need an id each.
          id: windows.some(w => w.id === id) ? `${id}:${slot}` : id,
          ...durationLabel(raw.windowDurationMins),
          usedPercent: raw.usedPercent,
          resetsAt: isoFromUnixSeconds(raw.resetsAt),
          ...(bucketId === DEFAULT_BUCKET ? {} : { scope: safeText(bucketId) })
        })
      );
    }
  }
  const reset = isObject(response.rateLimitResetCredits) ? response.rateLimitResetCredits.availableCount : undefined;
  const credits = typeof reset === 'number' && Number.isSafeInteger(reset) && reset >= 0 ? { resetCredits: reset } : {};
  // The plan these limits belong to. The sign-in's own plan can be an old one: it is recorded at
  // sign-in, so an account that has since dropped to Free still says Plus there.
  const plan = [response.rateLimits, buckets[DEFAULT_BUCKET]]
    .map(bucket => (isObject(bucket) ? safePlan(bucket.planType) : undefined))
    .find(p => p && p !== 'unknown');
  const facts = { completeness: 'complete' as const, ...(plan ? { plan } : {}), ...credits };
  return windows.length ? { windows, ...facts } : { windows, status: 'no_limits_reported', ...facts };
}

interface RpcServer {
  request(method: string, params?: object): Promise<unknown>;
  notify(method: string): void;
  stop(): Promise<void>;
}

interface Pending {
  resolve(value: unknown): void;
  reject(error: ProviderError): void;
}

// Minimal JSON-RPC client over the Codex app server's stdio transport.
type ServerProcess = Pick<ChildProcess, 'on' | 'once' | 'kill' | 'exitCode' | 'signalCode'> & { stdin: Writable; stdout: Readable };
export type SpawnAppServer = (binary: string, args: readonly string[], options: SpawnOptions) => ServerProcess;
const spawnAppServer: SpawnAppServer = (binary, args, options) => spawn(binary, args, { ...options, stdio: ['pipe', 'pipe', 'ignore'] });

function startAppServer(
  command: ToolCommand,
  configDir: string,
  spawnProcess: SpawnAppServer,
  fileBacked: boolean,
  context?: RefreshContext
): RpcServer {
  remainingTimeout(RPC_TIMEOUT_MS, context);
  let child: ServerProcess;
  try {
    child = spawnProcess(
      command.binary,
      [...command.args, 'app-server', '--listen', 'stdio://', ...(fileBacked ? ['--config', 'cli_auth_credentials_store="file"'] : [])],
      {
        shell: false,
        windowsHide: true,
        env: cleanEnvironment({ [PROFILE_ENV.codex]: configDir }),
        stdio: ['pipe', 'pipe', 'ignore']
      }
    );
  } catch (error) {
    throw processStartError(error, 'server_closed');
  }
  const pending = new Map<number, Pending>();
  let buffer = '';
  let closed = false;
  let serial = 0;

  function rejectAll(error = new ProviderError('server_closed')): void {
    closed = true;
    for (const item of pending.values()) item.reject(error);
    pending.clear();
  }

  function receive(line: string): void {
    let packet: unknown;
    try {
      packet = JSON.parse(line);
    } catch {
      return;
    }
    if (!isObject(packet) || typeof packet.id !== 'number') return;
    const item = pending.get(packet.id);
    if (!item) return;
    pending.delete(packet.id);
    if (packet.error) item.reject(new ProviderError('rpc_error'));
    else item.resolve(packet.result);
  }

  child.on('error', error => {
    rejectAll(processStartError(error, 'server_closed'));
  });
  child.on('close', () => {
    rejectAll();
  });
  const abort = (): void => {
    rejectAll(new ProviderError('request_timeout'));
    child.kill('SIGKILL');
  };
  context?.signal.addEventListener('abort', abort, { once: true });
  if (context?.signal.aborted) abort();
  // Writing to a server that already exited fails with EPIPE; `close` reports that instead.
  child.stdin.on('error', () => undefined);
  child.stdout.on('data', (chunk: Buffer) => {
    buffer += chunk.toString();
    if (buffer.length > MAX_RESPONSE_BYTES) {
      rejectAll();
      child.kill();
      return;
    }
    for (let newline = buffer.indexOf('\n'); newline !== -1; newline = buffer.indexOf('\n')) {
      receive(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
    }
  });

  const send = (message: object): void => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  };

  return {
    request: (method, params) =>
      new Promise((resolve, reject) => {
        if (closed) {
          reject(new ProviderError('server_closed'));
          return;
        }
        const id = ++serial;
        const timeout = setTimeout(
          () => {
            pending.delete(id);
            reject(new ProviderError('rpc_timeout'));
          },
          remainingTimeout(RPC_TIMEOUT_MS, context)
        );
        pending.set(id, {
          resolve: value => {
            clearTimeout(timeout);
            resolve(value);
          },
          reject: error => {
            clearTimeout(timeout);
            reject(error);
          }
        });
        send({ id, method, ...(params ? { params } : {}) });
      }),
    notify: method => {
      remainingTimeout(RPC_TIMEOUT_MS, context);
      send({ method });
    },
    async stop() {
      child.stdin.end();
      child.kill();
      if (child.exitCode === null && child.signalCode === null) {
        await new Promise<void>(resolve => {
          const timer = setTimeout(() => {
            child.kill('SIGKILL');
            resolve();
          }, SHUTDOWN_GRACE_MS);
          child.once('close', () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
      context?.signal.removeEventListener('abort', abort);
      rejectAll();
    }
  };
}

async function withAccountServer<T>(
  command: ToolCommand,
  configDir: string,
  spawnProcess: SpawnAppServer,
  fileBacked: boolean,
  run: (server: RpcServer, account: Record<string, unknown>) => Promise<T>,
  context?: RefreshContext
): Promise<T> {
  const server = startAppServer(command, configDir, spawnProcess, fileBacked, context);
  try {
    await server.request('initialize', {
      // The app server takes a client name as an identifier with underscores.
      clientInfo: { name: APP_SLUG.replaceAll('-', '_'), title: APP_NAME, version: APP_VERSION },
      capabilities: { experimentalApi: false }
    });
    server.notify('initialized');
    const read = await server.request('account/read', { refreshToken: false });
    const account = isObject(read) ? read.account : undefined;
    if (!isObject(account)) throw new ProviderError('auth_missing');
    return await run(server, account);
  } finally {
    await server.stop();
  }
}

// The signed-in e-mail from the local auth file, failing fast on a locally expired token. A
// missing auth file is left to the app server, which reports the signed-out state itself.
async function readLocalSignIn(
  configDir: string,
  clock?: Clock,
  context?: RefreshContext
): Promise<{ email: string | undefined; key: string | undefined }> {
  const auth = await readCredentialFile(path.join(configDir, AUTH_FILE), context).catch((error: unknown) => {
    if (error instanceof ProviderError && error.code === 'auth_missing') return null;
    throw error;
  });
  const tokens = isObject(auth?.tokens) ? auth.tokens : {};
  if (typeof tokens.access_token === 'string') {
    const { exp } = jwtClaims(tokens.access_token);
    if (typeof exp === 'number' && isExpired(exp * 1000, clock)) throw new ProviderError('auth_expired');
  }
  const claims = attemptSync(() => jwtClaims(tokens.id_token));
  const email = safeEmail(claims?.email);
  const account = typeof tokens.account_id === 'string' ? tokens.account_id.trim() : '';
  const user = typeof claims?.sub === 'string' ? claims.sub.trim() : '';
  const key =
    account && user
      ? createHash('sha256')
          .update(JSON.stringify(['codex-account-v1', account, user]))
          .digest('hex')
      : undefined;
  return { email, key };
}

// The folder plain `codex` uses: CODEX_HOME when set, else `~/.codex`.
const codexDefaultDir = (home: string, env: Environment = process.env): string =>
  env[PROFILE_ENV.codex] ?? defaultProfileDir('codex', home);

function workspaceClaims(tokens: Record<string, unknown>): { id: string; plan: string | undefined } | undefined {
  const { access_token: token, account_id: accountId } = tokens;
  if (typeof token !== 'string' || typeof accountId !== 'string' || !WORKSPACE_ID.test(accountId)) return undefined;
  const claims = attemptSync(() => jwtClaims(token));
  const workspace = claims?.['https://api.openai.com/auth'];
  if (!isObject(workspace) || workspace.chatgpt_account_id !== accountId) return undefined;
  return { id: accountId, plan: safePlan(workspace.chatgpt_plan_type) };
}

export async function codexDefaultWorkspace(home: string, businessOnly = false): Promise<string | undefined> {
  const auth = await readCredentialFile(path.join(codexDefaultDir(home), AUTH_FILE));
  const workspace = isObject(auth.tokens) ? workspaceClaims(auth.tokens) : undefined;
  return workspace && (!businessOnly || isCodexBusinessPlan(workspace.plan)) ? workspace.id : undefined;
}

// Codex can clear a saved login before OAuth finishes when its workspace doesn't match.
// The caller opens OAuth in a private temporary home and commits only a checked result.
export async function stageCodexWorkspaceSignIn(configDir: string, workspace: string) {
  const target = path.join(configDir, AUTH_FILE);
  const previous = await readCredentialFile(target).catch((error: unknown) => {
    if (error instanceof ProviderError && error.code === 'auth_missing') return undefined;
    throw error;
  });
  const previousTokens = previous?.tokens;
  const original = isObject(previousTokens) ? attemptSync(() => jwtClaims(previousTokens.id_token)) : undefined;
  const email = safeEmail(original?.email);
  if (previous && !email) throw new ProviderError('auth_invalid');
  const config = await fs.mkdtemp(path.join(os.tmpdir(), `${APP_SLUG}-codex-sign-in-`));
  return {
    config,
    async commit(): Promise<boolean> {
      const next = await readCredentialFile(path.join(config, AUTH_FILE)).catch(() => undefined);
      const tokens = next?.tokens;
      if (!isObject(tokens)) return false;
      const user = safeEmail(attemptSync(() => jwtClaims(tokens.id_token))?.email);
      if (workspaceClaims(tokens)?.id !== workspace || !user || (email && user !== email)) throw new ProviderError('auth_invalid');
      // A different process can sign this profile in while the browser is open.
      const current = await readCredentialFile(target).catch((error: unknown) => {
        if (error instanceof ProviderError && error.code === 'auth_missing') return undefined;
        throw error;
      });
      if (JSON.stringify(current) !== JSON.stringify(previous)) throw new ProviderError('auth_invalid');
      await writeFileAtomic(target, JSON.stringify(next));
      return true;
    },
    dispose: () => fs.rm(config, { recursive: true, force: true })
  };
}

// The account a Codex home folder holds; Codex keeps one sign-in per folder.
export function codexProfile(configDir: string, home: string, env: Environment = process.env): DiscoveredAccount {
  const resolved = path.resolve(configDir);
  const isDefault = resolved === path.resolve(codexDefaultDir(home, env));
  return {
    id: isDefault ? DEFAULT_ACCOUNT_ID : profileAccountId('codex', resolved),
    providerId: 'codex',
    ...(isDefault ? { labelKey: 'defaultAccount' as const } : { label: profileLabel('codex', resolved) }),
    configDir: resolved,
    primary: isDefault,
    enabled: true
  };
}

// Whether a Codex home folder holds a sign-in.
export const isSignedInCodexHome = (root: string): Promise<boolean> => isRegularFile(path.join(root, AUTH_FILE));

// The default folder always counts: its app server reports a signed-out state itself. Other
// profile folders count once they hold a sign-in.
// A profile folder that cannot be inspected is unknown, not absent, and does not hide the others.
async function discoverCodexAccounts(home: string, env: Environment): Promise<Discovery> {
  const defaultDir = path.resolve(codexDefaultDir(home, env));
  const others: DiscoveredAccount[] = [];
  let complete = true;
  for (const root of await profileFolders('codex', home)) {
    try {
      if (path.resolve(root) !== defaultDir && (await isSignedInCodexHome(root))) others.push(codexProfile(root, home, env));
    } catch {
      complete = false;
    }
  }
  return {
    kind: complete ? 'complete' : 'unknown',
    accounts: [codexProfile(defaultDir, home, env), ...others.sort((a, b) => a.id.localeCompare(b.id))]
  };
}

export async function resetCodexQuota(configDir: string, accountKey: string, idempotencyKey: string, options: CodexProviderOptions = {}) {
  const before = await readLocalSignIn(configDir, options.clock);
  if (before.key !== accountKey || !before.email) throw new ProviderError('auth_invalid');
  return withAccountServer(
    await findCommand('codex', options),
    configDir,
    options.spawnProcess ?? spawnAppServer,
    true,
    async (server, account) => {
      const local = await readLocalSignIn(configDir, options.clock);
      if (local.key !== accountKey || !local.email || local.email !== safeEmail(account.email)) throw new ProviderError('auth_invalid');
      const result = await server.request('account/rateLimitResetCredit/consume', { idempotencyKey });
      const outcome = isObject(result) ? result.outcome : null;
      if (outcome === 'reset' || outcome === 'alreadyRedeemed') return true;
      if (outcome === 'noCredit' || outcome === 'nothingToReset') return false;
      throw new ProviderError('invalid_response');
    }
  );
}

export interface CodexProviderOptions extends BinaryLocation {
  clock?: Clock;
  spawnProcess?: SpawnAppServer;
  runProcess?: RunProcess;
}

// The one-line request that starts an idle account's window: `codex exec`, kept out of the
// account's session history (--ephemeral), without the user's config and rules (no MCP servers or
// hooks start), read-only, from an empty folder of its own, with the lightest model the account
// lists at its lowest reasoning effort. Its answer is not read; the next reading shows the window
// running.
const START_WINDOW_TIMEOUT_MS = 120_000;
const DEFAULT_START_EFFORT = 'low';

// The lightest model in the account's own model list (`models_cache.json`, the ones its picker
// lists) and that model's lowest reasoning effort; none when the list cannot be read.
export async function lightestCodexModel(configDir: string): Promise<{ model?: string; effort: string }> {
  const raw = await fs.readFile(path.join(configDir, 'models_cache.json'), 'utf8').catch(() => '');
  const listed = attemptSync(() => parseJson(raw));
  const models = (isObject(listed) && Array.isArray(listed.models) ? listed.models : []).filter(
    (m): m is Record<string, unknown> => isObject(m) && m.visibility === 'list' && typeof m.slug === 'string' && MODEL_ID.test(m.slug)
  );
  const model = lightestModel(models.map(m => String(m.slug)));
  const levels: unknown = models.find(m => m.slug === model)?.supported_reasoning_levels;
  const efforts = (Array.isArray(levels) ? levels : [])
    .map((level: unknown): unknown => (isObject(level) ? level.effort : level))
    .filter((effort): effort is string => typeof effort === 'string' && EFFORT_ORDER.includes(effort))
    .sort((p, q) => EFFORT_ORDER.indexOf(p) - EFFORT_ORDER.indexOf(q));
  return { ...(model ? { model } : {}), effort: efforts[0] ?? DEFAULT_START_EFFORT };
}

export async function startCodexWindow(configDir: string, context: RefreshContext, options: CodexProviderOptions = {}): Promise<void> {
  const signIn = await readLocalSignIn(configDir, options.clock, context);
  if (!signIn.key) throw new ProviderError('auth_missing');
  const command = await findCommand('codex', options);
  const { model, effort } = await lightestCodexModel(configDir);
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), `${APP_SLUG}-start-`));
  try {
    await (options.runProcess ?? defaultRunProcess)(
      command.binary,
      [
        ...command.args,
        'exec',
        '--ephemeral',
        '--ignore-user-config',
        '--ignore-rules',
        '--skip-git-repo-check',
        '--sandbox',
        'read-only',
        '--cd',
        folder,
        ...(model ? ['--model', model] : []),
        '--config',
        `model_reasoning_effort="${effort}"`,
        '--config',
        'approval_policy="never"',
        '--config',
        'cli_auth_credentials_store="file"',
        START_WINDOW_PROMPT
      ],
      { ...context, env: cleanEnvironment({ [PROFILE_ENV.codex]: configDir }), timeoutMs: START_WINDOW_TIMEOUT_MS }
    );
  } finally {
    await fs.rm(folder, { recursive: true, force: true });
  }
}

export function createCodexProvider(options: CodexProviderOptions = {}): ProviderAdapter {
  const home = options.home ?? os.homedir();
  const env = options.env ?? process.env;
  const defaultConfigDir = codexDefaultDir(home, env);
  return {
    id: 'codex',
    fetchTimeoutMs: PROBE_REQUESTS * RPC_TIMEOUT_MS + SHUTDOWN_GRACE_MS,
    discover: () => discoverCodexAccounts(home, env).catch((): Discovery => ({ kind: 'unknown', accounts: [] })),
    currentAccountKey: async (account, context) =>
      (await readLocalSignIn(account.configDir ?? defaultConfigDir, options.clock, context)).key,
    startWindow: (account, context) => startCodexWindow(account.configDir ?? defaultConfigDir, context, options),
    async fetch(account, context) {
      const configDir = account.configDir ?? defaultConfigDir;
      const before = await readLocalSignIn(configDir, options.clock, context);
      const result = await withAccountServer(
        await findCommand('codex', options),
        configDir,
        options.spawnProcess ?? spawnAppServer,
        Boolean(before.key),
        async (server, account) => {
          const quota = parseCodexRateLimits(await server.request('account/rateLimits/read'));
          const plan = quota.plan ?? safePlan(account.planType);
          const signedInAs = safeEmail(account.email);
          return { ...quota, ...(plan ? { plan } : {}), ...(signedInAs ? { signedInAs } : {}) };
        },
        context
      );
      const after = await readLocalSignIn(configDir, options.clock, context);
      if (
        before.key !== after.key ||
        before.email !== after.email ||
        (after.email && result.signedInAs && after.email !== result.signedInAs)
      )
        throw new ProviderError('auth_invalid');
      return after.key && after.email && result.signedInAs === after.email ? { ...result, accountKey: after.key } : result;
    }
  };
}
