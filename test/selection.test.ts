import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { loadClaudeSettingsFiles } from '../src/core/launch.ts';
import {
  chooseSuccessor,
  continuationCapacity,
  claudeLaunchWarnings,
  headroomPercent,
  isAccountEligible,
  isMeasurementFresh,
  isReadingCurrent,
  QUOTA_FLOOR_PERCENT,
  selectAccount,
  selectProvider,
  tightestWindow,
  usableModel,
  withSmartOrder,
  type QuotaState
} from '../src/core/selection.ts';
import { defaultSettings } from '../src/core/settings.ts';
import { moveAccount } from '../src/shared/account-state.ts';
import { PROVIDER_IDS, type ProviderId } from '../src/shared/catalog.ts';
import type { AccountStatus, MeasuredAccount, QuotaWindow } from '../src/shared/types.ts';
import { account, measuredAccount, quotaWindow, tempDir } from './helpers/fixtures.ts';

const NOW = Date.parse('2026-10-16T20:00:00Z');
const fresh = new Date(NOW - 60 * 1000).toISOString();
const general = (five: number | null, week: number | null): QuotaWindow[] => [
  quotaWindow({ id: 'five_hour', remainingPercent: five }),
  quotaWindow({ id: 'seven_day', remainingPercent: week })
];

function measured(
  windows: QuotaWindow[],
  { status = 'ok', fetchedAt = fresh }: { status?: AccountStatus; fetchedAt?: string } = {}
): MeasuredAccount {
  return measuredAccount({ status, fetchedAt, windows });
}

interface Fixture {
  id: string;
  providerId: ProviderId;
  primary: boolean;
  windows: QuotaWindow[];
}

function snapshot(fixtures: Fixture[], providerOrder: ProviderId[] = [...PROVIDER_IDS]): QuotaState {
  const accounts = fixtures.map(({ id, providerId, primary }) => account({ id, providerId, primary }));
  const providers = [...new Set(fixtures.map(f => f.providerId))].map(id => ({
    id,
    status: 'ok' as const,
    accounts: fixtures.filter(f => f.providerId === id).map(f => ({ ...measured(f.windows), id: f.id, providerId: id, primary: f.primary }))
  }));
  return { settings: { providerOrder, accounts }, providers };
}

test('eligibility needs a fresh, complete measurement above the floor', () => {
  const ok = measured(general(40, 60));
  const eligible = (a: MeasuredAccount): boolean => isAccountEligible(a, { now: NOW });
  assert.equal(eligible(ok), true);
  assert.equal(eligible({ ...ok, status: 'stale' }), false);
  assert.equal(eligible({ ...ok, fetchedAt: new Date(NOW - 10 * 60 * 1000).toISOString() }), false, 'too old');
  assert.equal(eligible({ ...ok, fetchedAt: new Date(NOW + 1).toISOString() }), false, 'a future reading is not fresh');
  assert.equal(eligible({ ...ok, fetchedAt: new Date(NOW).toISOString() }), true, 'a reading from now is fresh');
  assert.equal(eligible(measured(general(40, null))), false, 'unknown weekly');
  assert.equal(eligible(measured(general(QUOTA_FLOOR_PERCENT, 60))), false, 'at the floor');
  assert.equal(eligible(measured([])), false);
  assert.equal(eligible(measured([...general(40, 60), quotaWindow({ remainingPercent: 50, stale: true })])), false);
  assert.equal(isAccountEligible(null, { now: NOW }), false);
});

test('model scopes: an unknown scoped limit is never assumed available; `active` is a headline mark, not a limit', () => {
  const withScope = (scope: Partial<QuotaWindow>): MeasuredAccount => measured([...general(40, 60), quotaWindow({ id: 's', ...scope })]);
  assert.equal(isAccountEligible(measured(general(40, 60)), { model: 'fable', now: NOW }), false, 'Fable needs its own scope');
  // Claude reports its weekly rows inactive (not the headline) while they still bind.
  assert.equal(
    isAccountEligible(withScope({ scope: 'Fable', active: false, remainingPercent: 100 }), { model: 'fable', now: NOW }),
    true,
    'a scope reported inactive still says what is left'
  );
  assert.equal(isAccountEligible(withScope({ scope: 'Fable', active: false, remainingPercent: 0 }), { model: 'fable', now: NOW }), false);
  assert.equal(isAccountEligible(withScope({ scope: 'Sonnet', remainingPercent: 0 }), { now: NOW }), false, 'no model: every scope counts');
  assert.equal(
    isAccountEligible(withScope({ scope: 'Fable', active: false, remainingPercent: 0 }), { now: NOW }),
    false,
    'no model: a spent inactive scope counts too'
  );
  assert.equal(isAccountEligible(withScope({ scope: 'Sonnet', remainingPercent: null }), { model: 'custom-model', now: NOW }), false);
  assert.equal(
    isAccountEligible(withScope({ scope: 'Sonnet', remainingPercent: 0 }), { model: 'opus', now: NOW }),
    true,
    'other families do not matter'
  );
});

test('account selection prefers the primary, skips exhausted ones and honours an explicit choice', () => {
  const accounts = (primaryWindows: QuotaWindow[]): QuotaState =>
    snapshot([
      { id: 'claude:a', providerId: 'claude', primary: true, windows: primaryWindows },
      { id: 'claude:b', providerId: 'claude', primary: false, windows: general(30, 30) }
    ]);
  assert.equal(selectAccount(accounts(general(20, 40)), 'claude', { now: NOW })?.id, 'claude:a');
  assert.equal(selectAccount(accounts(general(0, 40)), 'claude', { now: NOW })?.id, 'claude:b');
  assert.equal(selectAccount(accounts(general(0, 40)), 'claude', { accountId: 'claude:a', now: NOW })?.id, 'claude:a');
  assert.throws(() => selectAccount(accounts(general(20, 40)), 'claude', { accountId: 'claude:x', now: NOW }), /account_not_found/);
  const exhausted = snapshot([{ id: 'claude:a', providerId: 'claude', primary: true, windows: general(0, 0) }]);
  assert.equal(selectAccount(exhausted, 'claude', { now: NOW }), null);
});

test('provider selection follows the user order and never fabricates quota', () => {
  const claude: Fixture = { id: 'claude:a', providerId: 'claude', primary: true, windows: general(45, 80) };
  const codex: Fixture = {
    id: 'codex:default',
    providerId: 'codex',
    primary: true,
    windows: [quotaWindow({ id: 'codex:primary', remainingPercent: 90 })]
  };
  const first = selectProvider(snapshot([claude, codex]), { now: NOW });
  assert.deepEqual([first.providerId, first.verified, first.isFallback, first.headroomPercent], ['claude', true, false, 45]);

  const userOrder = selectProvider(snapshot([claude, codex], ['codex', 'claude', 'cursor', 'antigravity']), { now: NOW });
  assert.deepEqual([userOrder.providerId, userOrder.isFallback], ['codex', false]);

  const exhausted = selectProvider(snapshot([{ ...claude, windows: general(0, 80) }, codex]), { now: NOW });
  assert.deepEqual([exhausted.providerId, exhausted.isFallback], ['codex', true]);

  // A provider that reads "ok" but has no measured account is not evidence of quota.
  const none = selectProvider(
    {
      settings: { providerOrder: ['cursor', 'claude'], accounts: [account({ id: 'cursor:default', providerId: 'cursor' })] },
      providers: [{ id: 'cursor', status: 'ok', accounts: [] }]
    },
    { now: NOW }
  );
  assert.deepEqual([none.providerId, none.verified, none.headroomPercent, none.account?.id], ['cursor', false, null, 'cursor:default']);

  assert.equal(selectProvider(snapshot([claude, codex], ['claude', 'codex']), { exclude: 'claude', now: NOW }).providerId, 'codex');
});

test('provider selection says why each tool ahead of the choice was passed over', () => {
  const order: ProviderId[] = ['claude', 'codex', 'cursor', 'antigravity', 'copilot'];
  const state = snapshot(
    [
      { id: 'claude:a', providerId: 'claude', primary: true, windows: [] },
      { id: 'codex:a', providerId: 'codex', primary: true, windows: general(3, 80) },
      { id: 'antigravity:a', providerId: 'antigravity', primary: true, windows: general(70, 70) }
    ],
    order
  );
  const claude = state.providers.find(p => p.id === 'claude')?.accounts[0];
  assert.ok(claude);
  Object.assign(claude, { status: 'auth_missing', messageCode: 'auth_missing' });
  const choice = selectProvider(state, { now: NOW });
  assert.deepEqual([choice.providerId, choice.isFallback], ['antigravity', true]);
  assert.deepEqual(choice.passedOver, [
    { providerId: 'claude', reason: { kind: 'status', code: 'auth_missing' } },
    { providerId: 'codex', reason: { kind: 'low', percent: 3 } },
    { providerId: 'cursor', reason: { kind: 'no_account' } }
  ]);

  // A reading older than a few minutes verifies nothing, so every tool is passed over.
  const old = new Date(NOW - 10 * 60 * 1000).toISOString();
  for (const provider of state.providers) for (const account of provider.accounts) if (account.status === 'ok') account.fetchedAt = old;
  const none = selectProvider(state, { now: NOW });
  assert.equal(none.verified, false);
  assert.deepEqual(
    none.passedOver.map(p => [p.providerId, p.reason.kind]),
    [
      ['claude', 'status'],
      ['codex', 'unverified'],
      ['cursor', 'no_account'],
      ['antigravity', 'unverified']
    ]
  );
});

test('headroom is the tightest relevant limit', () => {
  assert.equal(headroomPercent(measured([...general(45, 30), quotaWindow({ id: 's', scope: 'Opus', remainingPercent: 10 })])), 10);
  assert.equal(headroomPercent(measured([quotaWindow()])), null);
  assert.equal(tightestWindow(measured([...general(45, 30), quotaWindow({ id: 's', scope: 'Opus', remainingPercent: 10 })]))?.id, 's');
  assert.equal(tightestWindow(measured(general(30, 30)))?.id, 'five_hour', 'the first of equally tight windows');
});

test('Claude launch warnings flag credential overrides and unverified or exhausted quota', () => {
  const state = snapshot([{ id: 'claude:a', providerId: 'claude', primary: true, windows: general(50, 50) }]);
  const chosen = account({ id: 'claude:a' });
  assert.deepEqual(claudeLaunchWarnings(state, chosen, { settingsFiles: { 'p.json': {} }, now: NOW }), []);
  const keys = (files: Record<string, unknown>, model?: string, s = state): string[] =>
    claudeLaunchWarnings(s, chosen, { settingsFiles: files, model, now: NOW }).map(w => w.key);
  assert.deepEqual(keys({ 'p.json': { env: { ANTHROPIC_API_KEY: 'x' } } }), ['warnSettingsEnvOverride']);
  assert.deepEqual(keys({ 'p.json': { env: { UNRELATED: 'x' } }, 'u.json': { apiKeyHelper: '/bin/helper' } }), ['warnApiKeyHelper']);
  assert.deepEqual(keys({}, 'fable'), ['warnQuotaUnverified']);
  const exhausted = snapshot([{ id: 'claude:a', providerId: 'claude', primary: true, windows: general(0, 50) }]);
  assert.deepEqual(keys({}, undefined, exhausted), ['warnQuotaUnverified', 'warnQuotaExhausted']);
});

test('Claude settings files are read from disk and named for the warning', async t => {
  const projectDir = await tempDir(t, 'vibe-warn-proj-');
  const configDir = await tempDir(t, 'vibe-warn-cfg-');
  await fs.mkdir(path.join(projectDir, '.claude'));
  await fs.writeFile(path.join(projectDir, '.claude', 'settings.json'), JSON.stringify({ env: { AWS_ACCESS_KEY_ID: 'x' } }));
  await fs.writeFile(path.join(configDir, 'settings.json'), JSON.stringify({ apiKeyHelper: '/usr/local/bin/helper' }));
  const files = await loadClaudeSettingsFiles(projectDir, configDir);
  assert.deepEqual(files['.claude/settings.json'], { env: { AWS_ACCESS_KEY_ID: 'x' } });
  assert.equal(files['.claude/settings.local.json'], null);
  const state = snapshot([{ id: 'claude:a', providerId: 'claude', primary: true, windows: general(50, 50) }]);
  const warnings = claudeLaunchWarnings(state, account({ id: 'claude:a' }), { settingsFiles: files, now: NOW });
  assert.deepEqual(
    warnings.map(w => [w.key, w.params.file]),
    [
      ['warnSettingsEnvOverride', '.claude/settings.json'],
      ['warnApiKeyHelper', `${path.basename(configDir)}/settings.json`]
    ]
  );
});

test('a spent limit on part of the account stops only the models it covers; secondary totals never decide', () => {
  const cursor = (auto: number) =>
    measured([
      quotaWindow({ id: 'plan:auto', remainingPercent: auto }),
      quotaWindow({ id: 'plan:api', remainingPercent: 0, partial: true, except: ['auto'] }),
      quotaWindow({ id: 'plan:spend', remainingPercent: null, section: 'details' })
    ]);
  const eligible = (model?: string) => isAccountEligible(cursor(76), { now: NOW, model });
  assert.equal(eligible('auto'), true, 'Auto goes on with the API pool spent');
  assert.equal(eligible('AUTO'), true);
  assert.equal(eligible('gpt-5.6-sol'), false, 'an API-priced model is in the spent pool');
  assert.equal(eligible(), false, 'an unknown model may be one the pool covers');
  assert.deepEqual(usableModel(cursor(76), 'gpt-5.6-sol', NOW), { model: 'auto' }, 'Auto instead');
  assert.deepEqual(usableModel(cursor(76), undefined, NOW), { model: 'auto' });
  assert.equal(usableModel(cursor(3), 'gpt-5.6-sol', NOW), null, 'Auto itself spent');
  const unnamed = measured([
    quotaWindow({ id: 'plan:auto', remainingPercent: 76 }),
    quotaWindow({ id: 'plan:api', remainingPercent: 0, partial: true })
  ]);
  assert.equal(isAccountEligible(unnamed, { now: NOW, model: 'auto' }), false, 'a partial limit that names no models always counts');
});

test('choosing a tool with a spent partial pool moves to the model it does not cover, and says so', () => {
  const state = snapshot(
    [
      { id: 'claude:a', providerId: 'claude', primary: true, windows: general(0, 50) },
      {
        id: 'cursor:a',
        providerId: 'cursor',
        primary: true,
        windows: [
          quotaWindow({ id: 'plan:auto', remainingPercent: 76 }),
          quotaWindow({ id: 'plan:api', remainingPercent: 0, partial: true, except: ['auto'] })
        ]
      }
    ],
    ['claude', 'cursor', 'codex', 'antigravity']
  );
  const choice = selectProvider(state, { now: NOW, models: { cursor: 'gpt-5.6-sol' } });
  assert.deepEqual([choice.providerId, choice.model, choice.verified, choice.headroomPercent], ['cursor', 'auto', true, 76]);
  const claude = state.settings.accounts.find(a => a.id === 'claude:a');
  assert.ok(claude);
  assert.deepEqual(chooseSuccessor(state, claude, 'tools', { now: NOW, models: { cursor: 'gpt-5.6-sol' } }), {
    providerId: 'cursor',
    account: state.settings.accounts.find(a => a.id === 'cursor:a'),
    model: 'auto'
  });
  const planned = selectProvider(snapshot([{ id: 'codex:a', providerId: 'codex', primary: true, windows: general(60, 60) }]), {
    now: NOW,
    models: { codex: 'gpt-5.6-sol' }
  });
  assert.equal(planned.model, 'gpt-5.6-sol', 'a model with quota stays as planned');
});

test('selection ignores Antigravity model groups hidden in settings', () => {
  const state = snapshot(
    [
      {
        id: 'antigravity:a',
        providerId: 'antigravity',
        primary: true,
        windows: [
          quotaWindow({ id: 'gemini-5h', scope: 'Gemini Models', remainingPercent: 60, usedPercent: 40 }),
          quotaWindow({ id: 'claude-week', scope: 'Claude and GPT models', remainingPercent: 2, usedPercent: 98 })
        ]
      }
    ],
    ['antigravity']
  );
  assert.equal(selectProvider(state, { now: NOW }).verified, false, '2% Claude/GPT blocks selection when visible');
  const withHidden = { ...state, settings: { ...state.settings, hiddenLimitGroups: ['antigravity:claude and gpt models'] } };
  const choice = selectProvider(withHidden, { now: NOW });
  assert.deepEqual([choice.providerId, choice.verified, choice.headroomPercent], ['antigravity', true, 60]);
});

test('a spent reading holds until its reset; one within its chosen wait is current but not proof of room', () => {
  const now = Date.parse('2026-12-10T12:00:00Z');
  const minutes = (n: number): string => new Date(now - n * 60_000).toISOString();
  const roomy = [quotaWindow({ remainingPercent: 60, resetsAt: new Date(now + 3_600_000).toISOString() })];
  const spent = [quotaWindow({ remainingPercent: 0, resetsAt: new Date(now + 86_400_000).toISOString() })];
  assert.equal(isMeasurementFresh(measuredAccount({ fetchedAt: minutes(3), windows: roomy }), now), true);
  assert.equal(isMeasurementFresh(measuredAccount({ fetchedAt: minutes(30), windows: roomy }), now), false);
  // Room left may be used up elsewhere meanwhile: an old reading is the latest word on the account,
  // but only a fresh one says it can take work.
  const chosen = measuredAccount({ fetchedAt: minutes(30), windows: roomy, readEveryMinutes: 60 });
  assert.equal(isMeasurementFresh(chosen, now), false);
  assert.equal(isReadingCurrent(chosen, now), true);
  assert.equal(isReadingCurrent({ ...chosen, fetchedAt: minutes(80) }, now), false, 'past its wait');
  assert.equal(isMeasurementFresh(measuredAccount({ fetchedAt: minutes(600), windows: spent }), now), true, 'spent until its reset');
  const passed = [quotaWindow({ remainingPercent: 0, resetsAt: minutes(5) })];
  assert.equal(
    isMeasurementFresh(measuredAccount({ fetchedAt: minutes(30), windows: passed, readEveryMinutes: 1440 }), now),
    false,
    'its reset came since'
  );
});

test('account ranks apply immediately to launch and optionally to continuation, within one tool', () => {
  const state = snapshot(
    [
      { id: 'codex:main', providerId: 'codex', primary: true, windows: general(0, 70) },
      { id: 'claude:a', providerId: 'claude', primary: true, windows: general(0, 0) },
      { id: 'codex:b', providerId: 'codex', primary: false, windows: general(90, 90) },
      { id: 'codex:c', providerId: 'codex', primary: false, windows: general(45, 20) }
    ],
    ['codex', 'claude']
  );
  const { settings } = state;
  const [main, other, b, c] = settings.accounts;
  assert.ok(main && b && c && other);
  const next = () => chooseSuccessor(state, main, 'accounts', { now: NOW })?.account?.id;
  assert.equal(next(), b.id);
  settings.accounts = moveAccount(settings.accounts, c, 1);
  assert.deepEqual(settings.accounts, [main, other, c, b]);
  assert.equal(selectAccount(state, 'codex', { now: NOW })?.id, c.id);
  assert.equal(selectProvider(state, { now: NOW }).account?.id, c.id);
  assert.equal(next(), b.id, 'most quota remains the default');
  settings.accountStrategy = { codex: 'order' };
  assert.equal(next(), c.id, 'the chosen backup has less room but meets the threshold');
  assert.equal(chooseSuccessor(state, other, 'tools', { now: NOW })?.account?.id, c.id);
  assert.equal(chooseSuccessor(state, main, 'accounts', { now: NOW, prefer: { accountId: b.id } })?.account?.id, b.id);
  const target = state.providers[0]?.accounts.find(a => a.id === c.id);
  assert.ok(target);
  target.windows = general(90, 19);
  assert.equal(next(), b.id, 'a nearly spent week still rules the account out');
  target.windows = general(90, 0);
  assert.equal(selectAccount(state, 'codex', { now: NOW })?.id, b.id);
  target.windows = general(90, 90);
  target.status = 'stale';
  assert.equal(next(), b.id);
  target.status = 'ok';
  settings.accounts = moveAccount(settings.accounts, b, 0);
  assert.deepEqual(
    settings.accounts.filter(a => a.primary).map(a => a.id),
    [b.id, other.id]
  );
  assert.equal(next(), b.id);
  settings.accounts = settings.accounts.map(a => (a.id === b.id ? { ...a, enabled: false } : a));
  assert.equal(next(), c.id);
});

test('a Codex profile that shares the spent quota cannot take over even with a higher reading', () => {
  const state = snapshot([
    { id: 'codex:main', providerId: 'codex', primary: true, windows: general(0, 80) },
    { id: 'codex:copy', providerId: 'codex', primary: false, windows: general(90, 90) },
    { id: 'codex:other', providerId: 'codex', primary: false, windows: general(30, 40) }
  ]);
  const [main, copy, other] = state.providers[0]?.accounts ?? [];
  assert.ok(main && copy && other);
  main.accountKey = copy.accountKey = 'shared';
  for (const ordered of [false, true]) {
    state.settings.accountStrategy = ordered ? { codex: 'order' } : {};
    assert.equal(chooseSuccessor(state, main, 'accounts', { now: NOW })?.account?.id, other.id);
  }
});

test('the current Codex login leaves the star, fallback order and hard overrides alone', () => {
  const state = snapshot([
    { id: 'codex:main', providerId: 'codex', primary: true, windows: general(50, 60) },
    { id: 'codex:backup', providerId: 'codex', primary: false, windows: general(40, 40) },
    { id: 'codex:choice', providerId: 'codex', primary: false, windows: general(70, 70) }
  ]);
  const [main, backup, choice] = state.settings.accounts;
  assert.ok(main && backup && choice);
  state.settings.accountStrategy = { codex: 'order' };
  const active = state.providers[0]?.accounts[2];
  assert.ok(active);
  active.activeLogin = true;
  assert.equal(selectProvider(state, { now: NOW }).account?.id, main.id);
  assert.equal(selectAccount(state, 'codex', { now: NOW })?.id, main.id);
  assert.equal(selectProvider(state, { now: NOW, prefer: { accountId: backup.id } }).account?.id, backup.id);
  assert.equal(selectAccount(state, 'codex', { now: NOW, accountId: main.id })?.id, main.id);
  assert.equal(chooseSuccessor(state, main, 'accounts', { now: NOW })?.account?.id, backup.id);
  assert.equal(main.primary, true);
  const reading = state.providers[0]?.accounts[2];
  assert.ok(reading);
  reading.windows = general(80, 0);
  assert.equal(selectAccount(state, 'codex', { now: NOW })?.id, main.id);
  assert.equal(selectProvider(state, { now: NOW }).account?.id, main.id);
  reading.windows = general(80, 80);
  assert.equal(selectAccount(state, 'codex', { now: NOW })?.id, main.id);
});

const timed = (five: number, week: number, hours: number): QuotaWindow[] => [
  quotaWindow({ id: 'five', durationMinutes: 300, remainingPercent: five, resetsAt: new Date(NOW + hours * 3600000).toISOString() }),
  quotaWindow({ id: 'week', durationMinutes: 10080, remainingPercent: week, resetsAt: new Date(NOW + 86400000).toISOString() })
];

test('smart Codex order discounts only the weekly share under 17 and bounds the reset bonus', () => {
  const state = snapshot([
    { id: 'codex:spent', providerId: 'codex', primary: true, windows: timed(0, 90, 1) },
    { id: 'codex:soon', providerId: 'codex', primary: false, windows: timed(80, 17, 1) },
    { id: 'codex:full', providerId: 'codex', primary: false, windows: timed(100, 100, 5) }
  ]);
  state.settings.accountStrategy = { codex: 'smart' };
  const [spent, soon, full] = state.providers[0]?.accounts ?? [];
  assert.ok(spent && soon && full);
  const launch = () => selectProvider(state, { now: NOW }).account?.id;
  const move = () => chooseSuccessor(state, spent, 'accounts', { now: NOW })?.account?.id;
  for (const week of [17, 20, 80, 100]) {
    soon.windows = timed(80, week, 1);
    assert.equal(continuationCapacity(state, soon), 80);
    assert.equal(launch(), soon.id);
    assert.equal(move(), soon.id);
  }
  soon.windows = timed(80, 8.5, 1);
  assert.equal(continuationCapacity(state, soon), 40);
  assert.equal(launch(), full.id);
  full.windows = timed(57, 100, 5);
  assert.equal(move(), full.id, '40 × 1.4 falls just short of 57');
  full.windows = timed(55, 100, 5);
  assert.equal(move(), soon.id);
  soon.windows = timed(30, 100, 0.01);
  assert.equal(launch(), full.id, 'a reset within a minute cannot rescue a small quota');
  for (const clock of [{ startsOnUse: true }, { resetsAt: null }, { resetsAt: 'invalid' }]) {
    soon.windows = timed(50, 100, 0.5);
    assert.ok(soon.windows[0]);
    Object.assign(soon.windows[0], clock);
    assert.equal(launch(), full.id);
  }
  soon.windows = timed(100, 100, 0);
  assert.equal(launch(), full.id, 'the reset invalidates even a recent reading');
  soon.windows = timed(55, 17, 5);
  assert.equal(launch(), soon.id, 'the manual order breaks ties');
  soon.windows = timed(100, 0, 1);
  assert.equal(launch(), full.id);
});

test('Codex weekly discount never applies to another tool or a standalone weekly quota', () => {
  const state = snapshot([]);
  state.settings.accountStrategy = { claude: 'smart', codex: 'smart' };
  const a = measured(timed(80, 20, 1));
  assert.equal(continuationCapacity(state, a), 20);
  assert.equal(continuationCapacity(state, { ...a, providerId: 'codex', windows: a.windows.slice(1) }), 20);
});

test('live smart order keeps near-empty profiles above exhausted ones and waits for the last blocking reset', () => {
  const state = snapshot([
    { id: 'main', providerId: 'codex', primary: true, windows: timed(59, 15, 4.3) },
    { id: 'weekly-out', providerId: 'codex', primary: false, windows: timed(100, 0, 5) },
    { id: 'low', providerId: 'codex', primary: false, windows: timed(4, 54, 3.9) },
    { id: 'both-out', providerId: 'codex', primary: false, windows: timed(0, 0, 0.1) },
    { id: 'short-out', providerId: 'codex', primary: false, windows: timed(0, 52, 3.33) },
    { id: 'full', providerId: 'codex', primary: false, windows: timed(100, 69, 3.83) },
    { id: 'shared', providerId: 'codex', primary: false, windows: timed(59, 15, 4.3) }
  ]);
  const settings = { ...defaultSettings(), ...state.settings, accountStrategy: { codex: 'smart' as const } };
  const view = { settings, providers: state.providers, refreshing: false };
  const ranked = () => withSmartOrder(view, NOW).providers[0]?.smartOrder;
  const [main, week, low, both, short, full, shared] = state.providers[0]?.accounts ?? [];
  assert.ok(main && week && low && both && short && full && shared);
  main.accountKey = shared.accountKey = 'same';
  const weekly = week.windows[1];
  assert.ok(weekly);
  weekly.resetsAt = new Date(NOW + 68 * 3600000).toISOString();
  assert.deepEqual(ranked(), ['full', 'main', 'shared', 'low', 'short-out', 'both-out', 'weekly-out']);
  full.windows = timed(15, 69, 3.82);
  assert.deepEqual(ranked()?.slice(0, 3), ['main', 'shared', 'full']);
  for (const a of [main, shared, full]) a.windows = timed(0, 70, 5);
  assert.equal(ranked()?.[0], 'low');
  assert.equal(selectAccount(view, 'codex', { now: NOW }), null, 'low and exhausted accounts never qualify for auto launch');
  week.windows = timed(100, 100, 5);
  assert.equal(ranked()?.[0], 'weekly-out');
  assert.equal(selectAccount(view, 'codex', { now: NOW })?.id, 'weekly-out');
});

test('smart order weighs what is left by the size of the plan and puts Free after every paid account', () => {
  const state = snapshot([
    { id: 'free', providerId: 'codex', primary: true, windows: [quotaWindow({ id: 'codex:primary:43200', remainingPercent: 100 })] },
    { id: 'plus', providerId: 'codex', primary: false, windows: timed(100, 100, 5) },
    { id: 'pro', providerId: 'codex', primary: false, windows: [quotaWindow({ id: 'codex:secondary', remainingPercent: 30 })] },
    { id: 'plus-spent', providerId: 'codex', primary: false, windows: timed(0, 60, 2) }
  ]);
  const settings = { ...defaultSettings(), ...state.settings, accountStrategy: { codex: 'smart' as const } };
  const view = { settings, providers: state.providers, refreshing: false };
  const ranked = () => withSmartOrder(view, NOW).providers[0]?.smartOrder;
  const [free, plus, pro, spent] = state.providers[0]?.accounts ?? [];
  assert.ok(free && plus && pro && spent);
  Object.assign(free, { plan: 'free' });
  Object.assign(plus, { plan: 'plus' });
  Object.assign(pro, { plan: 'pro' });
  Object.assign(spent, { plan: 'plus' });
  assert.deepEqual(ranked(), ['pro', 'plus', 'plus-spent', 'free'], '30% of a Pro plan is more than all of a Plus one');
  pro.planSize = 2;
  assert.deepEqual(ranked(), ['plus', 'pro', 'plus-spent', 'free'], 'the size an account reports wins over the estimate');
  assert.equal(selectAccount(view, 'codex', { now: NOW })?.id, 'plus');
  plus.windows = timed(0, 60, 2);
  pro.windows = [quotaWindow({ id: 'codex:secondary', remainingPercent: 0 })];
  assert.equal(ranked()?.at(-1), 'free');
  assert.equal(selectAccount(view, 'codex', { now: NOW })?.id, 'free', 'Free still takes the work when no paid account can');
  Object.assign(settings, { accountStrategy: { codex: 'order' } });
  assert.equal(selectAccount(view, 'codex', { now: NOW })?.id, 'free', "the user's own order is left alone");
});
