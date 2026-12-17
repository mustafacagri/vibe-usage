import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { ProviderError } from '../src/core/errors.ts';
import {
  ANTIGRAVITY_CLI_SUBDIR,
  ANTIGRAVITY_UNIFIED_TOKEN_FILE,
  antigravityProfile,
  antigravityProfileFolders,
  antigravityTokenPath,
  createAntigravityProfileFolder,
  createAntigravityProvider,
  isSignedInAntigravityProfile,
  parseAgyGroupFamilies,
  parseAgyModels,
  parseAntigravityTokenDocument,
  type AntigravityProviderOptions,
  type LanguageServer
} from '../src/providers/antigravity.ts';
import { QUOTA_ENDPOINTS, type PostJson, type RunOptions } from '../src/providers/common.ts';
import { account, tempDir } from './helpers/fixtures.ts';

const server = (pid: number, csrfToken: string, ports: number[]): LanguageServer => ({ pid, csrfToken, ports });
const status = (email: string | null) => ({ userStatus: { email } });
const context = () => ({ deadline: Date.now() + 30_000, signal: new AbortController().signal });

// What `agy usage --json` prints (agy 1.5.28), with the given Gemini weekly fraction.
const agyUsage = (geminiWeekly: number, reset = '2026-12-13T04:46:57Z'): string =>
  JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              {
                id: 'gemini-weekly',
                name: 'Weekly Limit Remaining',
                window: 'weekly',
                remaining_fraction: geminiWeekly,
                reset_time: reset
              },
              { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', disabled: true, remaining_fraction: 1 }
            ]
          },
          {
            name: 'Claude and GPT models',
            buckets: [{ id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 1 }]
          }
        ]
      }
    }
  });

async function signedInProfile(home: string, email: string): Promise<string> {
  const dir = await createAntigravityProfileFolder(home, async d => !(await isSignedInAntigravityProfile(d)));
  await fs.writeFile(
    antigravityTokenPath(dir),
    JSON.stringify({
      token: { access_token: `access-${email}`, refresh_token: `refresh-${email}`, expiry: '2099-01-01T00:00:00Z' },
      id_token_email: email,
      auth_method: 'consumer'
    })
  );
  return dir;
}

interface AgyCall {
  args: readonly string[];
  env: Record<string, string> | undefined;
}

// A provider whose `agy usage` answers per profile folder from `usage`; the app is closed unless `extra` says otherwise.
function provider(home: string, usage: (dir: string) => Promise<string>, extra: Partial<AntigravityProviderOptions> = {}) {
  const calls: AgyCall[] = [];
  const postJson: PostJson = endpoint =>
    endpoint === QUOTA_ENDPOINTS.antigravityLoadCodeAssist
      ? Promise.resolve({ cloudaicompanionProject: 'proj-1', paidTier: { id: 'g1-pro-tier' } })
      : Promise.reject(new Error(`unexpected endpoint ${endpoint}`));
  const adapter = createAntigravityProvider({
    home,
    postJson,
    discoverAntigravityServers: () => Promise.reject(new ProviderError('app_closed')),
    agyCommand: () => Promise.resolve({ binary: '/opt/agy', args: [] }),
    random: () => 0,
    runAgy: (binary: string, args: readonly string[], options?: RunOptions) => {
      assert.equal(binary, '/opt/agy');
      calls.push({ args, env: options?.env });
      return usage(args.find(arg => arg.startsWith('--gemini_dir='))?.slice('--gemini_dir='.length) ?? '');
    },
    ...extra
  });
  return { adapter, calls };
}

test('profile folders are created, recognized by their sign-in and named by its e-mail', async t => {
  const home = await tempDir(t, 'vibe-agy-profiles-');
  // Sibling backup folders are ignored; numbered profile folders are created and reused when free.
  await fs.mkdir(path.join(home, '.antigravity-backup'));
  const dir2 = await createAntigravityProfileFolder(home, () => Promise.resolve(true));
  assert.equal(path.basename(dir2), '.antigravity-2');
  assert.equal(await isSignedInAntigravityProfile(dir2), false);
  const tokenDoc = {
    token: { access_token: 'fixture-access-token', refresh_token: 'fixture-refresh-token', expiry: '2026-10-20T13:00:00Z' },
    id_token_email: 'Work@Example.com',
    auth_method: 'consumer'
  };
  await fs.writeFile(antigravityTokenPath(dir2), JSON.stringify(tokenDoc));
  assert.equal(await isSignedInAntigravityProfile(dir2), true);
  assert.equal(parseAntigravityTokenDocument(tokenDoc)?.email, 'work@example.com');
  assert.deepEqual(await antigravityProfileFolders(home), [dir2]);
  const dir3 = await createAntigravityProfileFolder(home, async d => !(await isSignedInAntigravityProfile(d)));
  assert.equal(path.basename(dir3), '.antigravity-3');
  const profile = antigravityProfile(dir2, 'work@example.com');
  assert.deepEqual([profile.label, profile.email, profile.configDir], ['work@example.com', 'work@example.com', dir2]);
});

test('each profile is read with agy usage in its own folder, isolated from the device login', async t => {
  const home = await tempDir(t, 'vibe-agy-read-');
  const work = await signedInProfile(home, 'work@example.com');
  const personal = await signedInProfile(home, 'personal@example.com');
  const { adapter, calls } = provider(home, dir => Promise.resolve(dir === work ? agyUsage(0) : agyUsage(0.5, '2026-12-13T10:56:05Z')));

  const discovery = await adapter.discover();
  assert.ok(!Array.isArray(discovery) && discovery.kind === 'complete', 'a closed app does not make discovery partial');
  assert.deepEqual(
    discovery.accounts.map(a => `${a.configDir} ${a.email}`).sort(),
    [`${personal} personal@example.com`, `${work} work@example.com`].sort()
  );

  const workAccount = antigravityProfile(work, 'work@example.com');
  const personalAccount = antigravityProfile(personal, 'personal@example.com');
  const readings = await adapter.fetchAll?.([workAccount, personalAccount], context());
  const workReading = readings?.get(workAccount.id);
  const personalReading = readings?.get(personalAccount.id);
  assert.ok(workReading?.kind === 'complete' && personalReading?.kind === 'complete');
  const geminiWeekly = (r: typeof workReading) => r.result.windows.find(w => w.scope === 'Gemini Models' && w.labelKey === 'labelWeekly');
  // A spent weekly limit is read as 0 with its reset, not left out.
  assert.deepEqual([geminiWeekly(workReading)?.remainingPercent, geminiWeekly(workReading)?.resetsAt], [0, '2026-12-13T04:46:57.000Z']);
  assert.equal(geminiWeekly(personalReading)?.remainingPercent, 50);
  assert.deepEqual([workReading.result.signedInAs, workReading.result.plan], ['work@example.com', 'pro']);

  const usageRuns = calls.filter(c => c.args.at(-2) === 'usage');
  assert.equal(usageRuns.length, 2, 'one usage run per profile');
  // Every run, the daily model list's included, keeps to the profile's own storage.
  for (const call of calls) {
    if (call.args.at(-1) !== 'models') assert.deepEqual(call.args.slice(-2), ['usage', '--json']);
    // No log file per read piles up in the profile folder.
    if (process.platform !== 'win32') assert.ok(call.args.includes('--log-file=/dev/null'));
    // File storage: the run never reads or writes the OS keyring the app signs in with.
    assert.equal(call.env?.WSL_INTEROP, '1');
    assert.equal(call.env.AGY_CLI_DISABLE_AUTO_UPDATE, '1');
  }
  assert.deepEqual(
    usageRuns.map(c => c.args.find(arg => arg.startsWith('--gemini_dir='))).sort(),
    [`--gemini_dir=${personal}`, `--gemini_dir=${work}`].sort()
  );
});

test('a profile without a sign-in is not run, and a failed agy run fails only its own account', async t => {
  const home = await tempDir(t, 'vibe-agy-fail-');
  const broken = await signedInProfile(home, 'broken@example.com');
  const fine = await signedInProfile(home, 'fine@example.com');
  const empty = await createAntigravityProfileFolder(home, () => Promise.resolve(false));
  const { adapter, calls } = provider(home, dir =>
    dir === broken ? Promise.reject(new ProviderError('process_failed')) : Promise.resolve(agyUsage(0.3))
  );
  const accounts = [
    antigravityProfile(empty),
    antigravityProfile(broken, 'broken@example.com'),
    antigravityProfile(fine, 'fine@example.com')
  ];
  const readings = await adapter.fetchAll?.(accounts, context());
  const outcome = (id: string) => {
    const reading = readings?.get(id);
    return reading?.kind === 'failed' && reading.error instanceof ProviderError ? reading.error.code : reading?.kind;
  };
  assert.deepEqual(
    accounts.map(a => outcome(a.id)),
    ['auth_missing', 'process_failed', 'complete']
  );
  assert.equal(
    calls.some(c => c.args.includes(`--gemini_dir=${empty}`)),
    false,
    'a folder with no sign-in is not handed to agy'
  );
});

test('an account without a folder of its own is never read through the app', async t => {
  const home = await tempDir(t, 'vibe-agy-folderless-');
  let appAsked = 0;
  const { adapter, calls } = provider(home, () => Promise.resolve(agyUsage(1)), {
    discoverAntigravityServers: () => {
      appAsked++;
      return Promise.resolve([server(501, 'tok', [5101])]);
    },
    requestLocalJson: () => {
      appAsked++;
      return Promise.resolve(status('device@example.com'));
    }
  });
  const folderless = account({ id: 'antigravity:0123456789abcdef', providerId: 'antigravity', email: 'device@example.com' });
  const reading = (await adapter.fetchAll?.([folderless], context()))?.get(folderless.id);
  assert.ok(reading?.kind === 'failed' && reading.error instanceof ProviderError);
  assert.equal(reading.error.code, 'auth_missing', 'it needs a sign-in of its own');
  assert.deepEqual([calls.length, appAsked], [0, 0]);
  // Discovery lists folders only: an app signed in as someone else adds no account.
  const discovery = await adapter.discover();
  assert.ok(!Array.isArray(discovery));
  assert.deepEqual(discovery.accounts, []);
});

test('the app reports the sign-ins it runs with apart from any quota reading', async t => {
  const home = await tempDir(t, 'vibe-agy-active-');
  const activeOf = async (extra: Partial<AntigravityProviderOptions>): Promise<string[]> => {
    const { adapter, calls } = provider(home, () => Promise.resolve(agyUsage(0.5)), extra);
    const active = await adapter.activeSignIns?.();
    assert.equal(calls.length, 0, 'asking the app never runs agy');
    return [...(active ?? [])];
  };
  const appAs = (email: string | null): Partial<AntigravityProviderOptions> => ({
    discoverAntigravityServers: () => Promise.resolve([server(501, 'tok', [5101])]),
    requestLocalJson: () => Promise.resolve(status(email))
  });
  assert.deepEqual(await activeOf(appAs('Work@Example.com')), ['work@example.com']);
  assert.deepEqual(await activeOf(appAs(null)), [], 'an unidentified service proves nothing');
  assert.deepEqual(await activeOf({}), [], 'no running service, no active login');
  assert.deepEqual(
    await activeOf({
      discoverAntigravityServers: () => Promise.resolve([server(501, 'tok', [5101]), server(502, 'tok2', [5102])]),
      requestLocalJson: target => Promise.resolve(status(target.pid === 501 ? 'work@example.com' : null))
    }),
    [],
    'one window signed out beside it: the app could be running with anyone'
  );
  assert.deepEqual(
    await activeOf({
      discoverAntigravityServers: () => Promise.resolve([server(501, 'tok', [5101])]),
      requestLocalJson: () => Promise.reject(new ProviderError('local_service_unavailable'))
    }),
    []
  );
  // Newer agy hubs (lsVersion 2.41+) serve HTTP only: HTTPS fails with transport_error, then HTTP succeeds.
  const triedProtocols: (string | undefined)[] = [];
  assert.deepEqual(
    await activeOf({
      discoverAntigravityServers: () => Promise.resolve([server(501, 'tok', [5101])]),
      requestLocalJson: (_target, _port, _method, options) => {
        triedProtocols.push(options?.protocol);
        return options?.protocol === 'http'
          ? Promise.resolve(status('HttpOnly@Example.com'))
          : Promise.reject(new ProviderError('transport_error'));
      }
    }),
    ['httponly@example.com']
  );
  assert.deepEqual(triedProtocols, ['https', 'http']);
});

test('several accounts start their agy runs apart; one alone starts at once', async t => {
  const home = await tempDir(t, 'vibe-agy-stagger-');
  const dirs = [await signedInProfile(home, 'a@example.com'), await signedInProfile(home, 'b@example.com')];
  const started: number[] = [];
  const begin = Date.now();
  const { adapter } = provider(
    home,
    () => {
      started.push(Date.now() - begin);
      return Promise.resolve(agyUsage(1));
    },
    { random: () => 0.02 }
  );
  const profiles = dirs.map((dir, i) => antigravityProfile(dir, i ? 'b@example.com' : 'a@example.com'));
  await adapter.fetchAll?.(profiles, context());
  assert.ok(
    started.every(ms => ms >= 100),
    `each waited about 120 ms: ${started.join(', ')}`
  );
  const [first] = profiles;
  assert.ok(first);
  const alone = Date.now();
  await adapter.fetchAll?.([first], context());
  assert.ok(Date.now() - alone < 100, 'one account alone does not wait');
});

test("a profile's own old agy logs go, at most once a day; nothing else in the folder is touched", async t => {
  const home = await tempDir(t, 'vibe-agy-logs-');
  const dir = await signedInProfile(home, 'a@example.com');
  const logs = path.join(dir, 'antigravity-cli', 'log');
  await fs.mkdir(logs, { recursive: true });
  const old = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
  const write = async (name: string, at?: Date): Promise<void> => {
    await fs.writeFile(path.join(logs, name), 'x');
    if (at) await fs.utimes(path.join(logs, name), at, at);
  };
  await write('cli-20261101_120000.log', old);
  await write('cli-20261209_120000.log');
  await write('notes.log', old);
  await fs.writeFile(path.join(home, 'outside.log'), 'keep');
  await fs.symlink(path.join(home, 'outside.log'), path.join(logs, 'cli-20261102_120000.log'));
  const { adapter } = provider(home, () => Promise.resolve(agyUsage(1)));
  await adapter.fetchAll?.([antigravityProfile(dir, 'a@example.com')], context());
  let left: string[] = [];
  for (let i = 0; i < 50; i++) {
    left = (await fs.readdir(logs)).sort();
    if (!left.includes('cli-20261101_120000.log')) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.deepEqual(left, ['cli-20261102_120000.log', 'cli-20261209_120000.log', 'notes.log']);
  assert.equal(await fs.readFile(path.join(home, 'outside.log'), 'utf8'), 'keep');
});

test("each account's models are listed by agy at most once a day and carried with its reading", async t => {
  const home = await tempDir(t, 'vibe-agy-models-');
  const dir = await signedInProfile(home, 'a@example.com');
  const listing =
    'Fetching available models...\ngemini-4-hydrogen-high\tGemini 4 Hydrogen (High)\ngemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)\n';
  const { adapter, calls } = provider(home, () => Promise.resolve(agyUsage(1)), {
    runAgy: (_binary: string, args: readonly string[]) => {
      calls.push({ args, env: undefined });
      return Promise.resolve(args.includes('models') ? listing : agyUsage(1));
    }
  });
  const read = async (): Promise<readonly string[] | undefined> => {
    const readings = await adapter.fetchAll?.([antigravityProfile(dir, 'a@example.com')], context());
    const reading = [...(readings?.values() ?? [])][0];
    return reading?.kind === 'complete' ? reading.result.models : undefined;
  };
  assert.deepEqual(await read(), ['gemini-4-hydrogen-high', 'gemini-4-hydrogen-low']);
  assert.deepEqual(await read(), ['gemini-4-hydrogen-high', 'gemini-4-hydrogen-low'], 'the same list, not asked again');
  assert.equal(calls.filter(c => c.args.includes('models')).length, 1);
  assert.equal(calls.filter(c => c.args.includes('usage')).length, 2);
});

test('a changed plan lists the models again at once; output of another shape gives no list', async t => {
  const home = await tempDir(t, 'vibe-agy-models-plan-');
  const dir = await signedInProfile(home, 'a@example.com');
  let tier = 'free-tier';
  let listing = 'gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)\n';
  const { adapter, calls } = provider(home, () => Promise.resolve(agyUsage(1)), {
    postJson: () => Promise.resolve({ cloudaicompanionProject: 'proj-1', paidTier: { id: tier } }),
    runAgy: (_binary: string, args: readonly string[]) => {
      calls.push({ args, env: undefined });
      return Promise.resolve(args.includes('models') ? listing : agyUsage(1));
    }
  });
  const read = async (): Promise<readonly string[] | undefined> => {
    const readings = await adapter.fetchAll?.([antigravityProfile(dir, 'a@example.com')], context());
    const reading = [...(readings?.values() ?? [])][0];
    return reading?.kind === 'complete' ? reading.result.models : undefined;
  };
  assert.deepEqual(await read(), ['gemini-4-hydrogen-low']);
  // Upgraded: the next read lists again, not a day later.
  tier = 'g1-pro-tier';
  listing = 'gemini-4-neon-high\tGemini 4 Neon (High)\ngemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)\n';
  assert.deepEqual(await read(), ['gemini-4-neon-high', 'gemini-4-hydrogen-low']);
  assert.equal(calls.filter(c => c.args.includes('models')).length, 2);

  assert.deepEqual(parseAgyModels('Fetching available models...\nmodel-a\tA\n'), ['model-a']);
  // A row of another shape means agy's output changed: no list rather than part of one.
  assert.deepEqual(parseAgyModels('model-a\tA\nModel B (new)\tB\n'), []);
  assert.deepEqual(parseAgyModels('{"models":["model-a"]}'), []);
  assert.deepEqual(parseAgyModels(''), []);
});

const CONVERSATION = '65fe8af4-d9b6-4386-bb71-cbf64afef804';
const describedUsage = (): string => {
  const usage = JSON.parse(agyUsage(0.5)) as { command: { data: { groups: { description?: string }[] } } };
  const [gemini, other] = usage.command.data.groups;
  if (gemini) gemini.description = 'Models within this group: Gemini 4 Neon, Gemini 4 Hydrogen, Orchestrator (Neon)';
  if (other) other.description = 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5';
  return JSON.stringify(usage);
};

test('a group lists its model families from its description', () => {
  assert.deepEqual(
    [...parseAgyGroupFamilies(describedUsage())],
    [
      ['Gemini Models', ['gemini-4-neon', 'gemini-4-hydrogen', 'orchestrator-neon']],
      ['Claude and GPT models', ['claude-opus-5-5', 'claude-sonnet-5-5']]
    ]
  );
  assert.deepEqual([...parseAgyGroupFamilies(agyUsage(0.5))], [], 'no description, no families');
  assert.deepEqual([...parseAgyGroupFamilies('not json')], []);
});

test('an idle group window is started with its lightest model, from an empty folder, and its conversation is deleted', async t => {
  const home = await tempDir(t, 'vibe-agy-start-');
  const dir = await signedInProfile(home, 'work@example.com');
  const brain = path.join(dir, 'antigravity-cli', 'brain', CONVERSATION);
  const prompts: { args: readonly string[]; cwd: string | undefined }[] = [];
  const cleaned: string[] = [];
  const { adapter } = provider(home, () => Promise.resolve(describedUsage()), {
    runAgy: async (_binary: string, args: readonly string[], options?: RunOptions) => {
      if (args.includes('models'))
        return 'Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\ngemini-4-hydrogen-high\tGemini 4 Hydrogen (High)\ngemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)\ngemini-pro-orchestrator-neon\tOrchestrator (Neon)\nclaude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)\n';
      if (args.includes('-p')) {
        prompts.push({ args, cwd: options?.cwd });
        assert.deepEqual(await fs.readdir(options?.cwd ?? ''), [], 'an empty folder');
        await fs.mkdir(brain, { recursive: true });
        return JSON.stringify({ status: 'SUCCESS', conversation_id: CONVERSATION, response: 'OK' });
      }
      if (args.includes('conversations')) {
        cleaned.push(args.slice(args.indexOf('conversations')).join(' '));
        return '';
      }
      return describedUsage();
    }
  });
  const discovery = await adapter.discover();
  const [profile] = Array.isArray(discovery) ? discovery : discovery.accounts;
  const startWindow = adapter.startWindow?.bind(adapter);
  assert.ok(profile && startWindow);
  const context = { deadline: Date.now() + 60_000, signal: AbortSignal.timeout(60_000) };
  await assert.rejects(startWindow(profile, context, 'Gemini Models'), 'no reading yet: its models are unknown');
  await adapter.fetch(profile, context);
  await startWindow(profile, context, 'Gemini Models');
  const [prompt] = prompts;
  assert.ok(prompt);
  assert.equal(prompt.args[prompt.args.indexOf('--model') + 1], 'gemini-4-hydrogen-low', 'the lightest model of the group');
  assert.equal(prompt.args[prompt.args.indexOf('--mode') + 1], 'plan');
  assert.ok(prompt.args.includes(`--gemini_dir=${dir}`));
  await assert.rejects(fs.stat(prompt.cwd ?? ''), 'its folder is removed');
  assert.deepEqual(cleaned, [`conversations clean --yes ${CONVERSATION}`]);
  await assert.rejects(fs.stat(brain), 'the brain folder agy leaves is removed');
  await assert.rejects(startWindow(profile, context, 'Unknown group'), 'a group without known models is not started');
});

test('unified OAuth token files from newer agy sign-ins are discovered, read and preferred over legacy files', async t => {
  const home = await tempDir(t, 'vibe-agy-unified-');
  const unifiedDir = await createAntigravityProfileFolder(home, async d => !(await isSignedInAntigravityProfile(d)));
  const unifiedFile = path.join(unifiedDir, ANTIGRAVITY_CLI_SUBDIR, ANTIGRAVITY_UNIFIED_TOKEN_FILE);
  await fs.writeFile(
    unifiedFile,
    JSON.stringify({
      token: { access_token: 'unified-access', refresh_token: 'unified-refresh', expiry: '2099-01-01T00:00:00Z' },
      auth_method: 'consumer',
      unified: true,
      id_token_email: 'unified@example.com'
    })
  );
  assert.equal(await isSignedInAntigravityProfile(unifiedDir), true);

  const bothDir = await createAntigravityProfileFolder(home, async d => !(await isSignedInAntigravityProfile(d)));
  await fs.writeFile(
    antigravityTokenPath(bothDir),
    JSON.stringify({
      token: { access_token: 'legacy-access', refresh_token: 'legacy-refresh', expiry: '2099-01-01T00:00:00Z' },
      id_token_email: 'legacy@example.com'
    })
  );
  await fs.writeFile(
    path.join(bothDir, ANTIGRAVITY_CLI_SUBDIR, ANTIGRAVITY_UNIFIED_TOKEN_FILE),
    JSON.stringify({
      token: { access_token: 'newer-unified', refresh_token: 'newer-refresh', expiry: '2099-01-01T00:00:00Z' },
      unified: true,
      id_token_email: 'newer@example.com'
    })
  );

  const { adapter } = provider(home, () => Promise.resolve(agyUsage(0.8)));
  const discovery = await adapter.discover();
  assert.ok(!Array.isArray(discovery) && discovery.kind === 'complete');
  assert.deepEqual(
    discovery.accounts.map(a => `${a.configDir} ${a.email}`).sort(),
    [`${bothDir} newer@example.com`, `${unifiedDir} unified@example.com`].sort()
  );

  const readings = await adapter.fetchAll?.(discovery.accounts, context());
  const unifiedAccount = discovery.accounts.find(a => a.configDir === unifiedDir);
  assert.ok(unifiedAccount);
  const reading = readings?.get(unifiedAccount.id);
  assert.ok(reading?.kind === 'complete');
  assert.deepEqual([reading.result.signedInAs, reading.result.plan], ['unified@example.com', 'pro']);

  // An empty/corrupt unified file falls back to a valid legacy file rather than hiding the account.
  const fallbackDir = await createAntigravityProfileFolder(home, async d => !(await isSignedInAntigravityProfile(d)));
  await fs.writeFile(path.join(fallbackDir, ANTIGRAVITY_CLI_SUBDIR, ANTIGRAVITY_UNIFIED_TOKEN_FILE), '');
  await fs.writeFile(
    antigravityTokenPath(fallbackDir),
    JSON.stringify({
      token: { access_token: 'fallback-access', refresh_token: 'fallback-refresh', expiry: '2099-01-01T00:00:00Z' },
      id_token_email: 'fallback@example.com'
    })
  );
  assert.equal(await isSignedInAntigravityProfile(fallbackDir), true);
  const afterFallback = await adapter.discover();
  assert.ok(!Array.isArray(afterFallback) && afterFallback.kind === 'complete');
  assert.ok(afterFallback.accounts.some(a => a.configDir === fallbackDir && a.email === 'fallback@example.com'));
});
