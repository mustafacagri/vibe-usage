import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { ProviderError } from '../src/core/errors.ts';
import { createService, SIGN_IN_WINDOW_MS, type Service } from '../src/core/service.ts';
import { defaultSettings, saveSettings, transactSettings } from '../src/core/settings.ts';
import { moveAccount } from '../src/shared/account-state.ts';
import { chooseSuccessor, isAccountEligible, selectAccount, withSmartOrder } from '../src/core/selection.ts';
import { createClaudeProvider } from '../src/providers/claude.ts';
import type { Clock } from '../src/providers/common.ts';
import type { DiscoveredAccount, FetchResult, ProviderAdapter, RefreshContext } from '../src/providers/types.ts';
import type { ProviderId } from '../src/shared/catalog.ts';
import type { Account, MeasuredAccount } from '../src/shared/types.ts';
import { account, tempDir } from './helpers/fixtures.ts';

const window = (id: string, fields: { remainingPercent?: number; usedPercent?: number } = {}) => ({ id, ...fields });
const healthy = (): Promise<FetchResult> => Promise.resolve({ windows: [window('5h', { remainingPercent: 90 })] });

function adapter(
  id: ProviderId,
  discover: () => DiscoveredAccount[] | Promise<DiscoveredAccount[]>,
  fetch: (account: Account) => Promise<FetchResult> = healthy
): ProviderAdapter {
  return { id, discover: async () => discover(), fetch };
}

const found = (id: string, fields: Partial<DiscoveredAccount> = {}): DiscoveredAccount =>
  account({ id, providerId: 'claude', label: id, primary: false, ...fields });

interface Setup {
  providers: ProviderAdapter[];
  stored?: object;
  clock?: Clock;
  file?: string;
}

async function start(
  t: TestContext,
  { providers, stored, clock, file = 'settings.json' }: Setup
): Promise<{ service: Service; settingsPath: string }> {
  const settingsPath = path.join(await tempDir(t, 'vibe-service-'), file);
  if (stored) await fs.writeFile(settingsPath, JSON.stringify({ pinned: false, intervalSeconds: 120, ...stored }));
  return { service: await createService({ settingsPath, providers, ...(clock ? { clock } : {}) }), settingsPath };
}

const ids = (service: Service): string[] => service.snapshot().settings.accounts.map(a => a.id);
const settingsAccount = (service: Service, id: string): Account | undefined => service.snapshot().settings.accounts.find(a => a.id === id);
function measured(service: Service, providerId: ProviderId, index = 0): MeasuredAccount {
  const result = service.snapshot().providers.find(p => p.id === providerId)?.accounts[index];
  assert.ok(result, `${providerId} account ${index} measured`);
  return result;
}
async function discoverTimes(service: Service, times: number): Promise<void> {
  for (let i = 0; i < times; i++) await service.reconcileDiscovery();
}

test('a single-provider refresh never makes a concurrent full refresh skip providers', async t => {
  const fetched = new Set<ProviderId>();
  const { service } = await start(t, {
    providers: [
      adapter(
        'claude',
        () => [found('claude:default', { primary: true })],
        async () => {
          await new Promise(resolve => setTimeout(resolve, 20));
          fetched.add('claude');
          return { windows: [window('five_hour', { remainingPercent: 80 })] };
        }
      ),
      adapter(
        'codex',
        () => [found('codex:default', { providerId: 'codex', primary: true })],
        () => {
          fetched.add('codex');
          return Promise.resolve({ windows: [window('primary', { remainingPercent: 70 })] });
        }
      )
    ]
  });
  await Promise.all([service.refresh('claude'), service.refresh()]);
  assert.deepEqual([...fetched].sort(), ['claude', 'codex']);
  assert.equal(measured(service, 'codex').status, 'ok');
  assert.equal(measured(service, 'claude').status, 'ok');
});

test('discovery adds new profiles and removes a vanished one only after repeated misses', async t => {
  let discovered = [found('claude:default', { primary: true }), found('claude:secondary')];
  const { service } = await start(t, { providers: [adapter('claude', () => discovered)] });
  assert.equal(ids(service).length, 2);
  discovered = [found('claude:default', { primary: true })];
  await discoverTimes(service, 2);
  assert.equal(ids(service).length, 2, 'two misses keep the account');
  await service.reconcileDiscovery();
  assert.deepEqual(ids(service), ['claude:default']);
});

test('provider-scoped generations keep concurrent refresh results', async t => {
  const claude = Promise.withResolvers<FetchResult>();
  const codex = Promise.withResolvers<FetchResult>();
  const { service } = await start(t, {
    providers: [
      adapter(
        'claude',
        () => [found('claude:default', { primary: true })],
        () => claude.promise
      ),
      adapter(
        'codex',
        () => [found('codex:default', { providerId: 'codex', primary: true })],
        () => codex.promise
      )
    ]
  });
  const claudeRefresh = service.refresh('claude');
  const codexRefresh = service.refresh('codex');
  claude.resolve({ windows: [window('five_hour', { remainingPercent: 88 })] });
  await claudeRefresh;
  assert.deepEqual([measured(service, 'claude').status, measured(service, 'claude').windows[0]?.remainingPercent], ['ok', 88]);
  codex.resolve({ windows: [window('primary', { remainingPercent: 72 })] });
  await codexRefresh;
  assert.deepEqual([measured(service, 'codex').status, measured(service, 'codex').windows[0]?.remainingPercent], ['ok', 72]);
});

test('a fetch finishing after the account was removed does not resurrect it', async t => {
  const reads = new Map([
    ['claude:a', Promise.withResolvers<FetchResult>()],
    ['claude:b', Promise.withResolvers<FetchResult>()]
  ]);
  const a = found('claude:a', { configDir: path.resolve('/dir/a'), primary: true });
  const { service } = await start(t, {
    providers: [
      adapter(
        'claude',
        () => [a, found('claude:b', { configDir: path.resolve('/dir/b') })],
        target => reads.get(target.id)?.promise ?? Promise.reject(new Error('unknown'))
      )
    ]
  });
  const refresh = service.refresh('claude');
  await service.updateSettings({ accounts: [a] });
  assert.deepEqual(ids(service), ['claude:a']);
  reads.get('claude:a')?.resolve({ windows: [window('five_hour', { remainingPercent: 95 })] });
  reads.get('claude:b')?.resolve({ windows: [window('five_hour', { remainingPercent: 10 })] });
  await refresh;
  assert.deepEqual(ids(service), ['claude:a']);
  const accounts = service.snapshot().providers.find(p => p.id === 'claude')?.accounts ?? [];
  assert.deepEqual(
    accounts.map(m => [m.id, m.status]),
    [['claude:a', 'ok']]
  );
});

test('failed discovery never counts as a miss and keeps user customizations', async t => {
  let failing = false;
  let discovered = [found('claude:a', { primary: true }), found('claude:b')];
  const { service } = await start(t, {
    providers: [
      adapter('claude', () => {
        if (failing) throw new Error('EACCES: keychain locked');
        return discovered;
      })
    ]
  });
  await service.updateSettings({ accounts: [found('claude:a', { primary: true }), found('claude:b', { label: 'Custom User Label B' })] });
  assert.equal(settingsAccount(service, 'claude:b')?.origin, 'user', 'renaming makes an account user-managed');

  failing = true;
  await discoverTimes(service, 5);
  assert.equal(ids(service).length, 2, 'failed discoveries delete nothing');

  failing = false;
  discovered = [];
  await discoverTimes(service, 2);
  assert.equal(ids(service).length, 2);
  await service.reconcileDiscovery();
  assert.deepEqual(ids(service), ['claude:b'], 'only the untouched discovered account goes');
  assert.equal(settingsAccount(service, 'claude:b')?.label, 'Custom User Label B');
});

test('quota monitoring writes nothing to provider files', async t => {
  const writes: string[] = [];
  t.mock.method(fs, 'writeFile', (file: string) => {
    writes.push(file);
    return Promise.resolve();
  });
  t.mock.method(fs, 'appendFile', (file: string) => {
    writes.push(file);
    return Promise.resolve();
  });
  const provider = createClaudeProvider({
    home: await tempDir(t, 'vibe-claude-home-'),
    platform: 'darwin',
    readCredentials: () => Promise.resolve({ claudeAiOauth: { accessToken: 'mock-token', expiresAt: Date.now() + 3600000 } }),
    getJson: () => Promise.resolve({ five_hour: { utilization: 10 } })
  });
  const result = await provider.fetch(account({ id: 'claude:default', configDir: '/tmp/.claude' }));
  assert.equal(result.windows.length, 2);
  assert.deepEqual(writes, []);
});

test('a closed Antigravity app never deletes its account', async t => {
  let running = true;
  const { service } = await start(t, {
    providers: [
      adapter('antigravity', () => {
        if (!running) throw new ProviderError('app_closed');
        return [found('antigravity:a1b2', { providerId: 'antigravity', label: 'work@corp.com', email: 'work@corp.com', primary: true })];
      })
    ]
  });
  assert.deepEqual(ids(service), ['antigravity:a1b2']);
  running = false;
  await discoverTimes(service, 5);
  assert.deepEqual(ids(service), ['antigravity:a1b2']);
});

test('discovery and settings updates are serialized and dismissals hold', async t => {
  const { service } = await start(t, { providers: [adapter('claude', () => [found('claude:a', { primary: true }), found('claude:b')])] });
  await Promise.all([service.dismissAccount('claude:b'), service.reconcileDiscovery()]);
  assert.deepEqual(ids(service), ['claude:a']);
  assert.ok(service.snapshot().settings.dismissedAccountIds.includes('claude:b'));
  await service.reconcileDiscovery();
  assert.deepEqual(ids(service), ['claude:a'], 'a dismissed account is not discovered again');
});

test('user-managed and disabled accounts survive restarts and discovery', async t => {
  let discovered = [found('claude:a', { primary: true }), found('claude:b')];
  const provider = adapter('claude', () => discovered);
  const { service, settingsPath } = await start(t, { providers: [provider] });
  await service.updateSettings({
    accounts: [found('claude:a', { primary: true }), found('claude:b', { label: 'My Disabled Account B', enabled: false })]
  });
  assert.deepEqual([settingsAccount(service, 'claude:b')?.origin, settingsAccount(service, 'claude:b')?.enabled], ['user', false]);

  discovered = [];
  const restarted = await createService({ settingsPath, providers: [provider] });
  const b = settingsAccount(restarted, 'claude:b');
  assert.deepEqual([b?.origin, b?.enabled, b?.label], ['user', false, 'My Disabled Account B']);
  await discoverTimes(restarted, 3);
  assert.deepEqual(ids(restarted), ['claude:b']);
});

test('an added account waits for its sign-in until its time is up, also across restarts', async t => {
  let now = Date.parse('2026-10-19T10:00:00Z');
  const clock = (): number => now;
  let discovered = [found('claude:default', { primary: true })];
  const provider = adapter('claude', () => discovered);
  const { service, settingsPath } = await start(t, { providers: [provider], clock });
  const pending = (id: string): Omit<DiscoveredAccount, 'primary'> => ({ id, providerId: 'claude', labelKey: 'newAccount', enabled: true });

  await service.dismissAccount('claude:default');
  await service.addPendingAccount(pending('claude:default'));
  assert.deepEqual(service.snapshot().settings.dismissedAccountIds, [], 'adding a folder again undoes its dismissal');
  await service.addPendingAccount(pending('claude:waiting'));
  await service.addPendingAccount(pending('claude:signed'));
  const origins = (s: Service): (string | undefined)[][] => s.snapshot().settings.accounts.map(a => [a.id, a.origin]);
  await discoverTimes(service, 3);
  assert.equal(settingsAccount(service, 'claude:waiting')?.signInUntil, now + SIGN_IN_WINDOW_MS);
  // A user edit elsewhere in the list keeps the time; it never comes from the client.
  const edited = service.snapshot().settings.accounts.map(a => (a.id === 'claude:waiting' ? { ...a, signInUntil: 0 } : a));
  await service.updateSettings({ accounts: edited });
  assert.equal(settingsAccount(service, 'claude:waiting')?.signInUntil, now + SIGN_IN_WINDOW_MS);

  discovered = [...discovered, found('claude:signed')];
  await service.reconcileDiscovery();
  assert.deepEqual(
    [settingsAccount(service, 'claude:signed')?.origin, settingsAccount(service, 'claude:signed')?.signInUntil],
    ['user', undefined],
    'found signed in: the user’s from now on'
  );

  // The time is kept: a restart while the sign-in is open keeps the account.
  now += SIGN_IN_WINDOW_MS - 1;
  const restarted = await createService({ settingsPath, providers: [provider], clock });
  assert.equal(settingsAccount(restarted, 'claude:waiting')?.origin, 'pending');
  // Opening its sign-in again gives it another full window.
  await restarted.signInOpened('claude:waiting');
  now += SIGN_IN_WINDOW_MS - 1;
  await restarted.reconcileDiscovery();
  assert.equal(settingsAccount(restarted, 'claude:waiting')?.origin, 'pending');
  now += 1;
  await restarted.reconcileDiscovery();
  assert.deepEqual(origins(restarted), [
    ['claude:default', 'user'],
    ['claude:signed', 'user']
  ]);
  await assert.rejects(restarted.addPendingAccount(pending('claude:signed')), /invalid_account/, 'an id is added once');
});

test('a pending account waits for its sign-in through edits, stale lists and a look begun before it closed', async t => {
  let now = Date.parse('2026-10-19T10:00:00Z');
  const discovered = [found('claude:default', { primary: true })];
  // A look takes a while: its sign-in window can close while it runs.
  let lookTakes = 0;
  const provider = adapter('claude', () => {
    const seen = discovered;
    now += lookTakes;
    return seen;
  });
  const { service } = await start(t, { providers: [provider], clock: () => now });
  const pending = (id: string): Omit<DiscoveredAccount, 'primary'> => ({ id, providerId: 'claude', labelKey: 'newAccount', enabled: true });

  // The window's list from before the add: saving it (another account made primary) keeps it.
  const stale = service.snapshot().settings.accounts;
  await service.addPendingAccount(pending('claude:new'));
  await service.updateSettings({ accounts: stale.map(a => ({ ...a, label: 'Main' })) });
  assert.deepEqual(
    service.snapshot().settings.accounts.map(a => [a.id, a.origin]),
    [
      ['claude:default', 'user'],
      ['claude:new', 'pending']
    ]
  );
  // Renamed and made primary before its sign-in finished: still pending, with its time.
  const until = settingsAccount(service, 'claude:new')?.signInUntil;
  await service.updateSettings({
    accounts: service
      .snapshot()
      .settings.accounts.map(a => ({ ...a, primary: a.id === 'claude:new', ...(a.id === 'claude:new' ? { label: 'Spare' } : {}) }))
  });
  assert.deepEqual(
    [settingsAccount(service, 'claude:new')?.origin, settingsAccount(service, 'claude:new')?.signInUntil],
    ['pending', until]
  );

  // A look that began before the sign-in closed says nothing about a sign-in finished since.
  now = (until ?? 0) - 1;
  lookTakes = 2;
  await service.reconcileDiscovery();
  assert.equal(settingsAccount(service, 'claude:new')?.origin, 'pending');
  lookTakes = 0;
  await service.reconcileDiscovery();
  assert.equal(settingsAccount(service, 'claude:new'), undefined, 'a look made after it closed withdraws it');
  assert.equal(settingsAccount(service, 'claude:default')?.primary, true, 'its primary role goes back');

  await service.addPendingAccount(pending('claude:failed'));
  await service.withdrawPendingAccount('claude:failed');
  await service.withdrawPendingAccount('claude:default');
  assert.deepEqual(ids(service), ['claude:default'], 'only a pending account is withdrawn');
});

test('an imported account is kept only when its folder is a profile folder of this computer', async t => {
  const home = await tempDir(t, 'vibe-import-home-');
  const elsewhere = await tempDir(t, 'vibe-import-elsewhere-');
  await fs.mkdir(path.join(home, '.claude-work'));
  const settingsPath = path.join(await tempDir(t, 'vibe-import-'), 'settings.json');
  const service = await createService({ settingsPath, providers: [adapter('claude', () => [])], home });
  const imported = (id: string, configDir: string): Account =>
    account({ id, label: id, configDir, configDirExplicit: true, primary: false });
  await service.importSettings({
    ...service.exportSettings(),
    accounts: [
      imported('claude:work', path.join(home, '.claude-work')),
      // A folder named by the file: another computer's, or one a sender controls.
      imported('claude:shared', path.join(elsewhere, '.claude-shared')),
      imported('claude:missing', path.join(home, '.claude-gone')),
      account({ id: 'cursor:default', providerId: 'cursor', primary: true })
    ]
  });
  assert.deepEqual(ids(service), ['claude:work', 'cursor:default']);
});

test('a fresh refresh waits for a read begun after it, rather than joining one under way', async t => {
  let signedIn = false;
  let reads = 0;
  let release: () => void = () => undefined;
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  const provider = adapter(
    'claude',
    () => [found('claude:a', { primary: true })],
    async () => {
      const sawSignIn = signedIn;
      if (reads++ === 0) await gate;
      return sawSignIn ? healthy() : Promise.reject(new ProviderError('auth_missing'));
    }
  );
  const { service } = await start(t, { providers: [provider] });
  // A read starts signed out; the sign-in is written while it is under way.
  const under = service.refresh('claude');
  signedIn = true;
  const joined = service.refresh('claude');
  const fresh = service.refresh('claude', { fresh: true });
  release();
  await Promise.all([under, joined, fresh]);
  assert.deepEqual([measured(service, 'claude').status, reads], ['ok', 2]);
});

test("a read gets as long as its adapter's own limits allow", async t => {
  const slow = (fetchTimeoutMs: number): ProviderAdapter => ({
    ...adapter(
      'claude',
      () => [found('claude:a', { primary: true })],
      async () => {
        await new Promise(resolve => setTimeout(resolve, 60));
        return healthy();
      }
    ),
    fetchTimeoutMs
  });
  const patient = await start(t, { providers: [slow(500)] });
  await patient.service.refresh();
  assert.equal(measured(patient.service, 'claude').status, 'ok');
  const hasty = await start(t, { providers: [slow(20)] });
  await hasty.service.refresh();
  assert.equal(measured(hasty.service, 'claude').status, 'request_timeout');
});

test('dismissed accounts stay dismissed across restarts', async t => {
  const provider = adapter('claude', () => [found('claude:acc1', { primary: true }), found('claude:acc2')]);
  const { service, settingsPath } = await start(t, { providers: [provider] });
  await service.dismissAccount('claude:acc2');
  assert.deepEqual(ids(service), ['claude:acc1']);
  const restarted = await createService({ settingsPath, providers: [provider] });
  assert.deepEqual(ids(restarted), ['claude:acc1']);
  assert.ok(restarted.snapshot().settings.dismissedAccountIds.includes('claude:acc2'));
  await discoverTimes(restarted, 3);
  assert.deepEqual(ids(restarted), ['claude:acc1']);
});

test('an Antigravity account once read through the app takes over the folder signed in with its e-mail', async t => {
  const folder = path.join(os.tmpdir(), 'vibe-adopt', '.antigravity-3');
  const otherFolder = path.join(os.tmpdir(), 'vibe-adopt', '.antigravity-2');
  const appRead = (id: string, email: string, primary: boolean) => ({
    id,
    providerId: 'antigravity',
    label: email === 'Main@Example.com' ? 'MAIN' : 'SECOND',
    email,
    origin: 'user',
    primary,
    enabled: true
  });
  const { service } = await start(t, {
    stored: {
      accounts: [
        appRead('antigravity:aaaaaaaaaaaaaaaa', 'Main@Example.com', true),
        appRead('antigravity:bbbbbbbbbbbbbbbb', 'second@example.com', false)
      ],
      // The user had hidden the folder while it showed the same person twice.
      dismissedAccountIds: ['antigravity:profile-333333333333']
    },
    providers: [
      adapter('antigravity', () => [
        found('antigravity:profile-333333333333', {
          providerId: 'antigravity',
          label: 'main@example.com',
          email: 'main@example.com',
          configDir: folder
        }),
        found('antigravity:profile-222222222222', {
          providerId: 'antigravity',
          label: 'other@example.com',
          email: 'other@example.com',
          configDir: otherFolder
        })
      ])
    ]
  });
  await discoverTimes(service, 2);
  // The account keeps its id (its history), name and place; the folder is not listed again.
  assert.deepEqual(ids(service), ['antigravity:aaaaaaaaaaaaaaaa', 'antigravity:bbbbbbbbbbbbbbbb', 'antigravity:profile-222222222222']);
  const main = settingsAccount(service, 'antigravity:aaaaaaaaaaaaaaaa');
  assert.deepEqual([main?.label, main?.configDir, main?.configDirExplicit, main?.primary], ['MAIN', folder, true, true]);
  // No folder signed in as the second account: it stays without one, waiting for a sign-in.
  assert.equal(settingsAccount(service, 'antigravity:bbbbbbbbbbbbbbbb')?.configDir, undefined);
});

test('a sign-in started for an Antigravity account without a folder becomes that account', async t => {
  const folder = path.join(os.tmpdir(), 'vibe-adopt', '.antigravity-4');
  let signedIn = false;
  const { service } = await start(t, {
    stored: {
      accounts: [
        {
          id: 'antigravity:bbbbbbbbbbbbbbbb',
          providerId: 'antigravity',
          label: 'SECOND',
          email: 'second@example.com',
          origin: 'user',
          primary: true,
          enabled: true
        }
      ]
    },
    providers: [
      adapter('antigravity', () =>
        signedIn
          ? [
              found('antigravity:profile-444444444444', {
                providerId: 'antigravity',
                label: 'second@example.com',
                email: 'second@example.com',
                configDir: folder
              })
            ]
          : []
      )
    ]
  });
  await service.addPendingAccount({
    id: 'antigravity:profile-444444444444',
    providerId: 'antigravity',
    labelKey: 'newAccount',
    configDir: folder,
    enabled: true
  });
  assert.equal(ids(service).length, 2);
  signedIn = true;
  await discoverTimes(service, 1);
  assert.deepEqual(ids(service), ['antigravity:bbbbbbbbbbbbbbbb'], 'the pending folder entry is folded into the account');
  assert.equal(settingsAccount(service, 'antigravity:bbbbbbbbbbbbbbbb')?.configDir, folder);
  await discoverTimes(service, 2);
  assert.deepEqual(ids(service), ['antigravity:bbbbbbbbbbbbbbbb'], 'a folder an account holds is never listed twice');
});

test('servers with unreadable identity never delete existing accounts', async t => {
  const targetId = 'antigravity:0123456789abcdef';
  const { service } = await start(t, {
    stored: {
      intervalSeconds: 60,
      accounts: [
        {
          id: targetId,
          providerId: 'antigravity',
          label: 'dev@company.com',
          email: 'dev@company.com',
          origin: 'discovered',
          primary: true,
          enabled: true
        }
      ]
    },
    providers: [
      adapter('antigravity', () => {
        throw new ProviderError('local_service_unavailable');
      })
    ]
  });
  await discoverTimes(service, 5);
  assert.deepEqual(ids(service), [targetId]);
});

test('settings updates never infer deletions; dismissal is explicit', async t => {
  const { service } = await start(t, { providers: [adapter('claude', () => [found('claude:a', { primary: true }), found('claude:b')])] });
  // The UI saves from an older snapshot that only had account A.
  await service.updateSettings({ accounts: [found('claude:a', { label: 'Claude A Custom Label', primary: true })] });
  assert.equal(service.snapshot().settings.dismissedAccountIds.includes('claude:b'), false);
  await service.reconcileDiscovery();
  assert.deepEqual(ids(service).sort(), ['claude:a', 'claude:b'], 'discovery attaches the account again');
  await service.dismissAccount('claude:b');
  await service.reconcileDiscovery();
  assert.deepEqual(ids(service), ['claude:a']);
});

test('Antigravity accounts are never removed for being absent', async t => {
  const { service } = await start(t, {
    stored: {
      accounts: [
        {
          id: 'antigravity:1234567890abcdef',
          providerId: 'antigravity',
          label: 'Antigravity IDE',
          primary: true,
          enabled: true,
          origin: 'discovered'
        },
        {
          id: 'claude:profile1',
          providerId: 'claude',
          configDir: path.resolve('/missing/profile'),
          label: 'Claude Old',
          primary: false,
          enabled: true,
          origin: 'discovered'
        }
      ]
    },
    providers: [adapter('antigravity', () => []), adapter('claude', () => [])]
  });
  await discoverTimes(service, 3);
  assert.deepEqual(ids(service), ['antigravity:1234567890abcdef']);
});

test('dismissal validates ids, caps the list and can be undone', async t => {
  const { service } = await start(t, { providers: [adapter('claude', () => [found('claude:valid1', { primary: true })])] });
  await assert.rejects(service.dismissAccount('invalid account with spaces!'), /invalid_argument/);
  await assert.rejects(service.dismissAccount('claude:unknown'), /account_not_found/);
  assert.equal(settingsAccount(service, 'claude:valid1')?.origin, 'discovered');

  await service.dismissAccount('claude:valid1');
  assert.ok(service.snapshot().settings.dismissedAccountIds.includes('claude:valid1'));
  assert.deepEqual(ids(service), []);

  await service.updateSettings({ dismissedAccountIds: Array.from({ length: 110 }, (_, i) => `claude:id_${i}`) });
  assert.equal(service.snapshot().settings.dismissedAccountIds.length, 100);

  // Adding a profile again takes it off the dismissal list.
  await service.updateSettings({
    dismissedAccountIds: service.snapshot().settings.dismissedAccountIds.filter(id => id !== 'claude:valid1'),
    accounts: [found('claude:valid1', { label: 'Valid 1 Restored', primary: true })]
  });
  assert.equal(service.snapshot().settings.dismissedAccountIds.includes('claude:valid1'), false);
  assert.deepEqual(ids(service), ['claude:valid1']);
});

test('saving settings without touching an account keeps it discovered', async t => {
  const { service } = await start(t, { providers: [adapter('claude', () => [found('claude:disc1', { label: 'D1', primary: true })])] });
  assert.equal(settingsAccount(service, 'claude:disc1')?.origin, 'discovered');
  await service.updateSettings({ accounts: [found('claude:disc1', { label: 'D1', primary: true })] });
  assert.equal(settingsAccount(service, 'claude:disc1')?.origin, 'discovered');
  await service.updateSettings({
    accounts: [{ ...found('claude:disc1', { label: 'D1', primary: true, configDirExplicit: true }), origin: 'user' }]
  });
  const account = settingsAccount(service, 'claude:disc1');
  assert.deepEqual(
    [account?.origin, account?.configDirExplicit],
    ['discovered', undefined],
    'origin and configDirExplicit never come from the client'
  );
});

test('dismissing the primary account promotes the next one', async t => {
  const { service } = await start(t, {
    stored: {
      accounts: [
        { id: 'claude:1', providerId: 'claude', label: 'Primary Claude', primary: true, enabled: true, origin: 'discovered' },
        { id: 'claude:2', providerId: 'claude', label: 'Backup Claude', primary: false, enabled: true, origin: 'discovered' }
      ]
    },
    providers: [adapter('claude', () => [])]
  });
  await service.dismissAccount('claude:1');
  assert.deepEqual(
    service.snapshot().settings.accounts.map(a => [a.id, a.primary]),
    [['claude:2', true]]
  );
});

test('clearing dismissals lets discovery restore accounts', async t => {
  const { service } = await start(t, {
    stored: { accounts: [], dismissedAccountIds: ['antigravity:test_account'] },
    providers: [adapter('antigravity', () => [found('antigravity:test_account', { providerId: 'antigravity', primary: true })])]
  });
  await service.reconcileDiscovery();
  assert.deepEqual(ids(service), []);
  await service.updateSettings({ dismissedAccountIds: [] });
  await service.reconcileDiscovery();
  assert.deepEqual(ids(service), ['antigravity:test_account']);
});

test('restoring dismissed accounts takes effect immediately', async t => {
  let now = 100000;
  const { service } = await start(t, {
    clock: () => now,
    stored: {
      accounts: [
        {
          id: 'antigravity:test_account',
          providerId: 'antigravity',
          label: 'Antigravity Dev',
          primary: true,
          enabled: true,
          origin: 'discovered'
        }
      ]
    },
    providers: [adapter('antigravity', () => [found('antigravity:test_account', { providerId: 'antigravity', primary: true })])]
  });
  await service.dismissAccount('antigravity:test_account');
  assert.deepEqual(service.snapshot().settings.dismissedAccountIds, ['antigravity:test_account']);
  now += 10000;
  await service.refresh();
  assert.deepEqual(ids(service), [], 'a refresh inside the discovery interval does not rediscover');
  await service.restoreDismissedAccounts();
  assert.deepEqual(ids(service), ['antigravity:test_account']);
  assert.deepEqual(service.snapshot().settings.dismissedAccountIds, []);
});

test('the dismissal list keeps the newest entries when full', async t => {
  const { service } = await start(t, {
    stored: {
      accounts: [{ id: 'claude:target', providerId: 'claude', label: 'Target', primary: true, enabled: true, origin: 'discovered' }],
      dismissedAccountIds: Array.from({ length: 100 }, (_, i) => `claude:old_${i}`)
    },
    providers: [adapter('claude', () => [])]
  });
  await service.dismissAccount('claude:target');
  const dismissed = service.snapshot().settings.dismissedAccountIds;
  assert.equal(dismissed.length, 100);
  assert.equal(dismissed.at(-1), 'claude:target');
  assert.equal(dismissed.includes('claude:old_0'), false);
});

test('a response without windows or status is invalid, not limit-free', async t => {
  const { service } = await start(t, {
    providers: [
      adapter(
        'claude',
        () => [found('claude:acc1', { primary: true })],
        () => Promise.resolve({ windows: [] })
      )
    ]
  });
  await service.refresh();
  assert.equal(measured(service, 'claude').status, 'invalid_response');
});

test('account status carries a code and clears after a successful read', async t => {
  let failing = true;
  const { service } = await start(t, {
    providers: [
      adapter(
        'codex',
        () => [found('codex:default', { providerId: 'codex', primary: true })],
        () =>
          failing
            ? Promise.reject(new ProviderError('transport_error'))
            : Promise.resolve({ windows: [window('w', { remainingPercent: 50 })] })
      )
    ]
  });
  await service.refresh();
  assert.equal(measured(service, 'codex').messageCode, 'transport_error');
  failing = false;
  await service.refresh();
  assert.equal(measured(service, 'codex').messageCode, undefined);
});

test('window settings saved during refresh do not detach accounts from results', async t => {
  const response = Promise.withResolvers<FetchResult>();
  const { service } = await start(t, {
    providers: [
      adapter(
        'claude',
        () => [found('claude:default', { primary: true })],
        () => response.promise
      )
    ]
  });
  const refresh = service.refresh();
  await service.updateSettings({ window: { x: 0, y: 0, width: 430, height: 800 } });
  response.resolve({ windows: [window('five_hour', { usedPercent: 20 })] });
  await refresh;
  assert.deepEqual([measured(service, 'claude').status, measured(service, 'claude').windows[0]?.remainingPercent], ['ok', 80]);
});

test('changing an account e-mail by import invalidates its live and persisted quota without dropping display-only edits', async t => {
  const dir = await tempDir(t, 'vibe-service-source-');
  const configDir = path.join(dir, '.claude');
  await fs.mkdir(configDir);
  const settingsPath = path.join(dir, 'settings.json');
  const measurementsPath = path.join(dir, 'measurements.json');
  const a = account({ configDir, configDirExplicit: false, email: 'first@example.com', origin: 'user' });
  const b = account({ id: 'claude:b', configDir, email: 'spare@example.com', primary: false, origin: 'user' });
  await saveSettings(settingsPath, { ...defaultSettings(), accounts: [a, b] });
  const provider = adapter(
    'claude',
    () => [],
    () => Promise.resolve({ windows: [{ id: 'five', remainingPercent: 91 }] })
  );
  const service = await createService({ settingsPath, measurementsPath, providers: [provider], home: dir });
  await service.refresh();
  const before = measured(service, 'claude');
  await service.updateSettings({
    accounts: [
      { ...b, primary: true },
      { ...a, label: 'Renamed', primary: false, email: ' FIRST@EXAMPLE.COM ' }
    ]
  });
  const renamed = service.snapshot().providers[0]?.accounts.find(entry => entry.id === a.id);
  assert.ok(renamed);
  assert.deepEqual([renamed.status, renamed.fetchedAt, renamed.windows], [before.status, before.fetchedAt, before.windows]);
  assert.equal(isAccountEligible(renamed), true, 'label, order, primary and canonical-equivalent email keep the reading');
  const exported = service.exportSettings();
  await service.importSettings({
    ...exported,
    accounts: exported.accounts.map(entry => (entry.id === a.id ? { ...entry, email: 'second@example.com' } : entry))
  });
  const changed = service.snapshot().providers[0]?.accounts.find(entry => entry.id === a.id);
  assert.ok(changed);
  assert.deepEqual([changed.status, changed.windows, changed.fetchedAt], ['pending', [], undefined]);
  assert.equal(isAccountEligible(changed), false);
  const restarted = await createService({ settingsPath, measurementsPath, providers: [provider], home: dir });
  const restored = restarted.snapshot().providers[0]?.accounts.find(entry => entry.id === a.id);
  assert.deepEqual(restored?.windows, [], 'the previous source cannot be restored from the measurement cache');
});

test('an external e-mail change aborts the old read and never applies its late success or failure to the new source', async t => {
  const dir = await tempDir(t, 'vibe-service-source-flight-');
  const settingsPath = path.join(dir, 'settings.json');
  const measurementsPath = path.join(dir, 'measurements.json');
  await saveSettings(settingsPath, { ...defaultSettings(), accounts: [account({ email: 'first@example.com', origin: 'user' })] });
  const began = Promise.withResolvers<undefined>();
  const response = Promise.withResolvers<FetchResult>();
  let delayed = false;
  let oldContext: RefreshContext | undefined;
  const provider: ProviderAdapter = {
    id: 'claude',
    discover: () => Promise.resolve([]),
    fetch: (target, context) => {
      if (delayed && target.email === 'first@example.com') {
        oldContext = context;
        began.resolve(undefined);
        return response.promise;
      }
      return Promise.resolve({ windows: [{ id: 'five', remainingPercent: target.email === 'first@example.com' ? 91 : 31 }] });
    }
  };
  const service = await createService({ settingsPath, measurementsPath, providers: [provider] });
  await service.refresh();
  delayed = true;
  const pending = service.refresh();
  await began.promise;
  await transactSettings(settingsPath, async transaction => {
    await transaction.save({
      ...transaction.settings,
      accounts: transaction.settings.accounts.map(entry => ({ ...entry, email: 'second@example.com' }))
    });
  });
  await service.syncSettings();
  assert.ok(oldContext?.signal.aborted);
  response.resolve({ windows: [{ id: 'five', remainingPercent: 99 }] });
  await pending;
  assert.deepEqual([measured(service, 'claude').status, measured(service, 'claude').windows], ['pending', []]);
  await service.refresh();
  assert.deepEqual([measured(service, 'claude').status, measured(service, 'claude').windows[0]?.remainingPercent], ['ok', 31]);
});

test('provider and credential selector changes invalidate the source and reset its generation', async t => {
  const dir = await tempDir(t, 'vibe-service-selector-');
  const settingsPath = path.join(dir, 'settings.json');
  await saveSettings(settingsPath, { ...defaultSettings(), accounts: [account({ configDirExplicit: false, origin: 'user' })] });
  const providers = [adapter('claude', () => []), adapter('codex', () => [])];
  const service = await createService({ settingsPath, providers });
  for (let i = 0; i < 3; i++) await service.refresh('claude');
  await transactSettings(settingsPath, async transaction => {
    await transaction.save({
      ...transaction.settings,
      accounts: transaction.settings.accounts.map(entry => ({ ...entry, configDirExplicit: true }))
    });
  });
  await service.syncSettings();
  assert.deepEqual([measured(service, 'claude').status, measured(service, 'claude').windows], ['pending', []]);
  await service.refresh('claude');
  await transactSettings(settingsPath, async transaction => {
    await transaction.save({
      ...transaction.settings,
      accounts: transaction.settings.accounts.map(entry => ({ ...entry, providerId: 'codex' }))
    });
  });
  await service.syncSettings();
  assert.deepEqual([measured(service, 'codex').status, measured(service, 'codex').windows], ['pending', []]);
  await service.refresh('codex');
  assert.equal(measured(service, 'codex').status, 'ok', 'the old provider generation does not suppress the new provider reading');
});

test('the service isolates accounts, deduplicates refresh, keeps the last good reading and hides raw errors', async t => {
  let failing = false;
  let calls = 0;
  let now = 100000;
  const { service } = await start(t, {
    clock: () => now,
    providers: [
      adapter(
        'claude',
        () => [found('claude:default', { primary: true }), found('claude:secondary')],
        async target => {
          calls++;
          await new Promise(resolve => setTimeout(resolve, 5));
          if (failing) throw new Error('secret-token-raw-response');
          return { plan: 'pro', windows: [{ id: 'session', label: '5 hours', usedPercent: target.primary ? 90 : 0 }] };
        }
      )
    ]
  });
  const [first] = await Promise.all([service.refresh(), service.refresh()]);
  assert.equal(calls, 2, 'concurrent refreshes share one read per account');
  const firstProvider = first.providers[0];
  assert.deepEqual(
    firstProvider?.accounts.map(a => a.windows[0]?.remainingPercent),
    [10, 100]
  );
  failing = true;
  now += 1000;
  const second = (await service.refresh()).providers[0];
  assert.equal(second?.status, 'stale');
  assert.equal(second.fetchedAt, firstProvider.fetchedAt);
  assert.deepEqual([second.accounts[0]?.status, second.accounts[0]?.windows[0]?.remainingPercent], ['stale', 10]);
  assert.equal(JSON.stringify(second).includes('secret-token'), false);

  const copy = service.snapshot();
  copy.settings.pinned = true;
  assert.equal(service.snapshot().settings.pinned, false, 'snapshots are copies');
  await service.updateSettings({ pinned: true, intervalSeconds: 60 });
  assert.equal(service.snapshot().settings.pinned, true);
  await assert.rejects(service.updateSettings({ intervalSeconds: 1 }), /invalid_interval/);
});

test('a rate-limited account waits for the bounded back-off without being called exhausted', async t => {
  let now = 100000;
  let calls = 0;
  const { service } = await start(t, {
    clock: () => now,
    providers: [
      adapter(
        'cursor',
        () => [found('cursor:default', { providerId: 'cursor', primary: true })],
        () => {
          calls++;
          return Promise.reject(new ProviderError('rate_limited', { retryAfterSeconds: 90 }));
        }
      )
    ]
  });
  await service.refresh();
  await service.refresh();
  assert.equal(calls, 1);
  assert.equal(measured(service, 'cursor').status, 'rate_limited');
  now += 91000;
  await service.refresh();
  assert.equal(calls, 2);
});

test('only configured adapters can be refreshed', async t => {
  const { service } = await start(t, { providers: [adapter('claude', () => [])] });
  await assert.rejects(service.refresh('codex'), /invalid_provider/);
});

test('the signed-in e-mail follows the latest reading and never reaches the settings file', async t => {
  let signedInAs: string | undefined = 'first@example.com';
  const { service, settingsPath } = await start(t, {
    providers: [
      adapter(
        'codex',
        () => [found('codex:default', { providerId: 'codex', primary: true })],
        () => Promise.resolve({ windows: [{ id: 'w', remainingPercent: 50 }], ...(signedInAs ? { signedInAs } : {}) })
      )
    ]
  });
  await service.refresh();
  assert.equal(measured(service, 'codex').signedInAs, 'first@example.com');
  signedInAs = undefined;
  await service.refresh();
  assert.equal(measured(service, 'codex').signedInAs, undefined, 'a signed-out reading drops it');
  assert.equal((await fs.readFile(settingsPath, 'utf8')).includes('@example.com'), false);
});

test('a window that never had a value is not kept when a reading leaves it out', async t => {
  let windows: FetchResult['windows'] = [window('five_hour', { remainingPercent: 80 }), { id: 'seven_day' }];
  const { service } = await start(t, {
    providers: [
      adapter(
        'claude',
        () => [found('claude:a', { primary: true })],
        () => Promise.resolve({ windows })
      )
    ]
  });
  await service.refresh();
  windows = [window('five_hour', { remainingPercent: 70 })];
  await service.refresh();
  assert.deepEqual(
    measured(service, 'claude').windows.map(w => w.id),
    ['five_hour']
  );
});

test('a refresh of every tool leaves out the hidden ones only when asked to; one asked for by name is read', async t => {
  const fetched: ProviderId[] = [];
  const reading = (id: ProviderId) => (): Promise<FetchResult> => {
    fetched.push(id);
    return healthy();
  };
  const { service } = await start(t, {
    stored: { accounts: [], hiddenProviders: ['codex'] },
    providers: [
      adapter('claude', () => [found('claude:default', { primary: true })], reading('claude')),
      adapter('codex', () => [found('codex:default', { providerId: 'codex', primary: true })], reading('codex'))
    ]
  });
  await service.refresh(undefined, { skipHidden: true });
  assert.deepEqual(fetched, ['claude'], 'a hidden tool is not read');
  await service.refresh();
  assert.deepEqual(fetched.sort(), ['claude', 'claude', 'codex'], 'the command line and handover still read every tool');
  fetched.length = 0;
  await service.refresh('codex');
  assert.deepEqual(fetched, ['codex'], 'a tool named on its own is read, hidden or not');
});

test('a signed-out secondary account does not degrade a healthy provider to stale', async t => {
  let activeEmail = 'primary@example.com';
  let failSecondaryWith: 'auth_missing' | 'transport_error' = 'auth_missing';
  const primary = found('antigravity:a1', {
    providerId: 'antigravity',
    email: 'primary@example.com',
    label: 'primary@example.com',
    primary: true
  });
  const secondary = found('antigravity:a2', {
    providerId: 'antigravity',
    email: 'secondary@example.com',
    label: 'secondary@example.com',
    primary: false
  });
  const { service } = await start(t, {
    stored: { accounts: [primary, secondary] },
    providers: [
      adapter(
        'antigravity',
        () => [],
        target => {
          if (target.email === activeEmail) return healthy();
          return Promise.reject(new ProviderError(target.id === secondary.id ? failSecondaryWith : 'auth_missing'));
        }
      )
    ]
  });

  // Primary is live, secondary was never signed in -> provider stays ok.
  const first = (await service.refresh('antigravity')).providers[0];
  assert.equal(first?.status, 'ok');
  assert.ok(first.fetchedAt);
  assert.deepEqual(
    first.accounts.map(a => [a.id, a.status, a.messageCode]),
    [
      [primary.id, 'ok', undefined],
      [secondary.id, 'auth_missing', 'auth_missing']
    ]
  );

  // Switch active account to secondary: primary keeps its retained reading (stale + auth_missing),
  // secondary is now live -> provider still stays ok.
  activeEmail = 'secondary@example.com';
  const second = (await service.refresh('antigravity')).providers[0];
  assert.equal(second?.status, 'ok');
  assert.deepEqual(
    second.accounts.map(a => [a.id, a.status, a.messageCode]),
    [
      [primary.id, 'stale', 'auth_missing'],
      [secondary.id, 'ok', undefined]
    ]
  );

  // A real failure (transport_error) on a secondary account still degrades the provider to stale.
  activeEmail = 'primary@example.com';
  failSecondaryWith = 'transport_error';
  const third = (await service.refresh('antigravity')).providers[0];
  assert.equal(third?.status, 'stale');
  assert.equal(third.accounts[1]?.messageCode, 'transport_error');

  // When every account is signed out, the provider is no longer ok.
  activeEmail = 'nobody@example.com';
  failSecondaryWith = 'auth_missing';
  const fourth = (await service.refresh('antigravity')).providers[0];
  assert.equal(fourth?.status, 'stale');
});

test('the active Antigravity login follows what the app reports, whatever the quota reading', async t => {
  let appAs = 'me@example.com';
  let fails = false;
  const { service, settingsPath } = await start(t, {
    providers: [
      {
        ...adapter(
          'antigravity',
          () => [found('antigravity:profile-1', { providerId: 'antigravity', primary: true })],
          () =>
            fails
              ? Promise.reject(new ProviderError('process_failed'))
              : Promise.resolve({ windows: [{ id: 'w', remainingPercent: 50 }], signedInAs: 'Me@example.com' })
        ),
        activeSignIns: () => Promise.resolve(new Set([appAs]))
      }
    ]
  });
  assert.equal(measured(service, 'antigravity').activeLoginKnown, undefined, 'before the app is asked, nobody knows');
  await service.refresh();
  assert.equal(measured(service, 'antigravity').activeLogin, true);
  appAs = 'other@example.com';
  await service.refresh();
  assert.equal(measured(service, 'antigravity').activeLogin, undefined, 'another login took over');
  assert.equal(measured(service, 'antigravity').activeLoginKnown, true, 'it is known not to be the one');
  appAs = 'me@example.com';
  fails = true;
  await service.refresh();
  assert.equal(measured(service, 'antigravity').activeLogin, true, 'a failed quota read says nothing about the app');
  assert.equal((await fs.readFile(settingsPath, 'utf8')).includes('activeLogin'), false, 'it is kept in memory only');
});

test('a background refresh reads only the accounts whose reading no longer holds; a full one reads all', async t => {
  let now = Date.parse('2026-12-10T12:00:00Z');
  const reads: string[] = [];
  const spent = { id: 'g', remainingPercent: 0, resetsAt: new Date(now + 86_400_000).toISOString() };
  const provider = adapter(
    'claude',
    () => [found('claude:a', { configDir: path.resolve('/a'), primary: true }), found('claude:b', { configDir: path.resolve('/b') })],
    a => {
      reads.push(a.id);
      return Promise.resolve({ windows: a.id === 'claude:a' ? [spent] : [window('5h', { remainingPercent: 90 })] });
    }
  );
  const { service } = await start(t, { providers: [provider], clock: () => now });
  await service.reconcileDiscovery();
  await service.refresh();
  assert.deepEqual(reads.sort(), ['claude:a', 'claude:b']);
  reads.length = 0;
  now += 5 * 60_000;
  await service.refresh(undefined, { due: true });
  assert.deepEqual(reads, ['claude:b'], 'the spent account waits for the hour');
  assert.equal(measured(service, 'claude', 0).status, 'ok', 'and keeps its reading');
  reads.length = 0;
  await service.refresh();
  assert.deepEqual(reads.sort(), ['claude:a', 'claude:b'], 'a refresh the user asks for reads every account');
});

test('the account the tool app runs with is asked on every refresh, also one that reads no account', async t => {
  let now = Date.parse('2026-12-10T12:00:00Z');
  let appAs = 'a@example.com';
  let reads = 0;
  const spent = { id: 'g', remainingPercent: 0, resetsAt: new Date(now + 86_400_000).toISOString() };
  const provider: ProviderAdapter = {
    ...adapter(
      'claude',
      () => [found('claude:a', { configDir: path.resolve('/a'), primary: true }), found('claude:b', { configDir: path.resolve('/b') })],
      a => {
        reads++;
        return Promise.resolve({ windows: [spent], signedInAs: a.id === 'claude:a' ? 'A@example.com' : 'b@example.com' });
      }
    ),
    activeSignIns: () => Promise.resolve(new Set([appAs]))
  };
  const { service } = await start(t, { providers: [provider], clock: () => now });
  await service.reconcileDiscovery();
  await service.refresh();
  assert.deepEqual([measured(service, 'claude', 0).activeLogin, measured(service, 'claude', 1).activeLogin], [true, undefined]);
  appAs = 'b@example.com';
  reads = 0;
  now += 5 * 60_000;
  await service.refresh(undefined, { due: true });
  assert.equal(reads, 0, 'both are spent: nothing is read');
  assert.deepEqual([measured(service, 'claude', 0).activeLogin, measured(service, 'claude', 1).activeLogin], [undefined, true]);
  // Between refreshes, the app alone is asked: a change is reported, no account is read.
  assert.equal(await service.checkActiveSignIns(), false, 'unchanged');
  appAs = 'a@example.com';
  assert.equal(await service.checkActiveSignIns(), true);
  assert.equal(reads, 0);
  assert.deepEqual([measured(service, 'claude', 0).activeLogin, measured(service, 'claude', 1).activeLogin], [true, undefined]);
});

test('a read interval set back to automatic takes effect at once', async t => {
  let now = Date.parse('2026-12-10T12:00:00Z');
  let reads = 0;
  const { service } = await start(t, {
    providers: [
      adapter(
        'claude',
        () => [found('claude:a', { configDir: path.resolve('/a'), primary: true })],
        () => {
          reads++;
          return healthy();
        }
      )
    ],
    clock: () => now
  });
  await service.reconcileDiscovery();
  const withWait = (minutes?: number): Account[] =>
    service.snapshot().settings.accounts.map(({ readEveryMinutes: _old, ...a }) => (minutes ? { ...a, readEveryMinutes: minutes } : a));
  await service.updateSettings({ accounts: withWait(1440) });
  await service.refresh();
  reads = 0;
  now += 10 * 60_000;
  await service.refresh(undefined, { due: true });
  assert.equal(reads, 0, 'read once a day');
  await service.updateSettings({ accounts: withWait() });
  assert.equal(measured(service, 'claude').readEveryMinutes, undefined);
  await service.refresh(undefined, { due: true });
  assert.equal(reads, 1, 'automatic again: the two-minute interval');
});

test('Codex priority keeps readings attached, survives restart and does not enable automation', async t => {
  const profiles = ['main', 'other', 'backup'].map((key, i) => found(`codex:${key}`, { providerId: 'codex', primary: i === 0 }));
  const [main, other, backup] = profiles;
  assert.ok(main && other && backup);
  const providers = [
    adapter(
      'codex',
      () => profiles,
      a =>
        Promise.resolve({
          windows: [window('five', { remainingPercent: a.id === main.id ? 0 : a.id === other.id ? 90 : 30 })]
        })
    )
  ];
  const { service, settingsPath } = await start(t, { providers });
  await service.refresh();
  const before = service.snapshot();
  const source = before.settings.accounts.find(a => a.id === main.id);
  const selected = before.settings.accounts.find(a => a.id === backup.id);
  assert.ok(source && selected);
  assert.equal(chooseSuccessor(before, source, 'accounts')?.account?.id, other.id);
  const after = await service.updateSettingsFrom({
    accounts: moveAccount(before.settings.accounts, selected, 1),
    accountStrategy: { codex: 'order' }
  });
  assert.equal(chooseSuccessor(after, source, 'accounts')?.account?.id, backup.id);
  assert.equal(measured(service, 'codex', 1).windows[0]?.remainingPercent, 30);
  const restarted = await createService({ settingsPath, providers });
  await restarted.refresh();
  assert.deepEqual(ids(restarted), [main.id, backup.id, other.id]);
  assert.equal(restarted.snapshot().settings.autoContinue, 'off');
  assert.equal(chooseSuccessor(restarted.snapshot(), source, 'accounts')?.account?.id, backup.id);
});

test('smart ranking reaches Vibe Usage order readers without replacing the manual order', async t => {
  const profiles = ['main', 'full', 'soon'].map((id, i) => found(`codex:${id}`, { providerId: 'codex', primary: i === 0 }));
  let weekly = 17;
  const providers = [
    adapter(
      'codex',
      () => profiles,
      a => {
        const soon = a.id === 'codex:soon';
        return Promise.resolve({
          windows: [
            {
              id: 'short',
              durationMinutes: 300,
              remainingPercent: soon ? 80 : a.primary ? 10 : 100,
              resetsAt: new Date(Date.now() + (soon ? 1 : 5) * 3600000).toISOString()
            },
            { id: 'weekly', durationMinutes: 10080, remainingPercent: soon ? weekly : 100 }
          ]
        });
      }
    )
  ];
  const { service, settingsPath } = await start(t, { providers });
  await service.refresh();
  const original = ids(service);
  const external = async () => {
    const doc = JSON.parse(await fs.readFile(settingsPath, 'utf8')) as { accounts: Account[]; continueInOrder: string[] };
    assert.deepEqual(doc.continueInOrder, ['codex']);
    assert.deepEqual(
      doc.accounts.map(a => a.primary),
      [true, false, false]
    );
    return doc.accounts.map(a => a.id);
  };
  await service.updateSettings({ accountStrategy: { codex: 'smart' } });
  assert.deepEqual(await external(), ['codex:soon', 'codex:full', 'codex:main']);
  weekly = 8;
  await service.refresh();
  assert.deepEqual(await external(), ['codex:full', 'codex:soon', 'codex:main']);
  const restarted = await createService({ settingsPath, providers });
  assert.deepEqual(ids(restarted), original);
  assert.equal(restarted.snapshot().settings.accounts[0]?.primary, true);
  await restarted.updateSettings({ accountStrategy: { codex: 'order' } });
  assert.deepEqual(await external(), original);
});

test('a changed Codex login replaces a spent reading before its reset, even on a slow profile', async t => {
  const id = 'codex:default';
  const home = found(id, { providerId: 'codex', primary: true, readEveryMinutes: 1440 });
  let key: string | undefined = 'a'.repeat(64);
  let reads = 0;
  const p = adapter(
    'codex',
    () => [home],
    () => {
      reads++;
      if (!key) return Promise.reject(new ProviderError('auth_missing'));
      return Promise.resolve(
        key.startsWith('a')
          ? {
              accountKey: key,
              plan: 'plus',
              signedInAs: 'a@example.com',
              resetCredits: 3,
              windows: [{ id: 'weekly', remainingPercent: 0, resetsAt: new Date(Date.now() + 86400000).toISOString() }]
            }
          : { accountKey: key, signedInAs: 'b@example.com', windows: [window('short', { remainingPercent: 83 })] }
      );
    }
  );
  p.currentAccountKey = () => Promise.resolve(key);
  const dir = await tempDir(t, 'vibe-switch-');
  const measurementsPath = path.join(dir, 'measurements.json');
  const service = await createService({ settingsPath: path.join(dir, 'settings.json'), measurementsPath, providers: [p] });
  await service.refresh();
  assert.equal(await service.checkActiveSignIns(), false);
  assert.equal(reads, 1);
  key = 'b'.repeat(64);
  assert.equal(await service.checkActiveSignIns(), true);
  const live = measured(service, 'codex');
  assert.equal(live.accountKey, key);
  assert.equal(live.plan, undefined);
  assert.equal(live.resetCredits, undefined);
  assert.deepEqual(
    live.windows.map(w => w.remainingPercent),
    [83]
  );
  const saved = await fs.readFile(measurementsPath, 'utf8');
  assert.ok(saved.includes(key) && !saved.includes('@') && !saved.includes('weekly'));
  key = undefined;
  await service.refresh('codex', { due: true });
  assert.equal(measured(service, 'codex').status, 'auth_missing');
  assert.deepEqual(measured(service, 'codex').windows, []);
  assert.ok(!(await fs.readFile(measurementsPath, 'utf8')).includes(id));
});

test('a monitored default login is readable but never a CLI candidate or an external worker', async t => {
  const main = found('codex:default', { providerId: 'codex', primary: true, configDir: path.resolve('.codex') });
  const other = found('codex:other', { providerId: 'codex' });
  const p = adapter(
    'codex',
    () => [main, other],
    a => Promise.resolve({ windows: [window('short', { remainingPercent: a.id === main.id ? 100 : 60 })] })
  );
  const { service, settingsPath } = await start(t, { providers: [p] });
  assert.equal(service.snapshot().settings.accounts.find(a => a.id === main.id)?.monitorOnly, true);
  await service.updateSettings({ accountStrategy: { codex: 'smart' } });
  const state = await service.refresh();
  assert.equal(measured(service, 'codex').windows[0]?.remainingPercent, 100);
  assert.equal(selectAccount(state, 'codex')?.id, other.id);
  assert.equal(chooseSuccessor(state, other, 'accounts'), null);
  assert.throws(() => selectAccount(state, 'codex', { accountId: main.id }), /account_not_found/);
  const external = JSON.parse(await fs.readFile(settingsPath, 'utf8')) as { accounts: Account[] };
  assert.equal(external.accounts.find(a => a.id === main.id)?.enabled, false);
  const again = await createService({ settingsPath, providers: [p] });
  assert.equal(again.snapshot().settings.accounts[0]?.monitorOnly, true);
  const off = await again.updateSettings({ accounts: [{ ...main, enabled: false, primary: false }, other] });
  assert.deepEqual(
    off.providers.find(p => p.id === 'codex')?.accounts.map(a => a.id),
    [other.id]
  );
  assert.equal(off.settings.accounts.find(a => a.id === other.id)?.primary, true);
  const on = await again.updateSettings({ accounts: [{ ...main, enabled: false, primary: false, monitorOnly: true }, other] });
  assert.deepEqual(withSmartOrder(on).providers.find(p => p.id === 'codex')?.smartOrder, [other.id]);
  await again.updateSettings({ accounts: [main, other] });
  assert.equal(selectAccount(await again.refresh(), 'codex')?.id, other.id);
});
