import assert from 'node:assert/strict';
import test from 'node:test';
import {
  aggregateProviderStatus,
  compactLines,
  defaultShownAccount,
  displayAccounts,
  isSignedOut,
  needsSignIn,
  orderWindowsByCadence,
  standInWindow,
  toolNotFound,
  visibleAccountWindows
} from '../src/shared/account-state.ts';
import type { AccountStatus, MeasuredAccount, ProviderState, QuotaWindow } from '../src/shared/types.ts';
import { measuredAccount, quotaWindow } from './helpers/fixtures.ts';

const HOUR = 60;

function only<T>(items: readonly T[], index = 0): T {
  const item = items[index];
  assert.ok(item);
  return item;
}
const limit = (id: string, remaining: number, fields: Partial<QuotaWindow> = {}): QuotaWindow =>
  quotaWindow({ id, remainingPercent: remaining, usedPercent: 100 - remaining, ...fields });
const reading = (fields: Partial<MeasuredAccount>): MeasuredAccount =>
  measuredAccount({ id: 'claude:a', status: 'ok', fetchedAt: '2026-10-17T12:00:00.000Z', windows: [], ...fields });
const tool = (accounts: MeasuredAccount[]): ProviderState => ({ id: 'claude', status: 'ok', accounts });

test('Codex displays Business profiles first while keeping their relative account priority', () => {
  const accounts = [
    reading({ id: 'codex:free', providerId: 'codex', plan: 'free', primary: true }),
    reading({ id: 'codex:legacy', providerId: 'codex', plan: 'team' }),
    reading({ id: 'codex:plus', providerId: 'codex', plan: 'plus' }),
    reading({ id: 'codex:business', providerId: 'codex', plan: 'business' })
  ];
  const smartOrder = ['codex:plus', 'codex:business', 'codex:free', 'codex:legacy'];
  assert.deepEqual(
    displayAccounts({ id: 'codex', status: 'ok', accounts, smartOrder }).map(a => a.id),
    ['codex:business', 'codex:legacy', 'codex:plus', 'codex:free']
  );
  assert.equal(accounts[0]?.primary, true);
});

test('compact view does not advertise retained quota after its reset has passed', () => {
  const now = Date.parse('2026-11-09T12:00:00Z');
  const account = reading({
    status: 'stale',
    windows: [limit('five_hour', 100, { resetsAt: '2026-11-04T08:30:00Z' })]
  });
  const line = only(compactLines(tool([account]), now));
  assert.equal(line.stale, true);
  assert.ok(line.note, 'no number to show: a note says why');
});

test('signing in is offered when the source asks for it or a read keeps failing, not while waiting', () => {
  const never = (status: AccountStatus) => needsSignIn(reading({ status, windows: [] }));
  assert.equal(never('auth_expired'), true);
  assert.equal(never('app_closed'), true);
  assert.equal(never('invalid_response'), true, 'never read, and it does not pass by itself');
  assert.equal(never('rate_limited'), false);
  assert.equal(never('transport_error'), false);
  assert.equal(never('pending'), false);
  assert.equal(needsSignIn(reading({ status: 'stale', windows: [limit('five_hour', 50)] })), false);
  assert.equal(
    needsSignIn(reading({ status: 'stale', messageCode: 'auth_missing', windows: [limit('five_hour', 50)] })),
    true,
    'a past reading of an account signed out now still offers its sign-in'
  );
  assert.equal(
    needsSignIn(reading({ status: 'no_limits_reported', plan: 'free', windows: [] })),
    false,
    'a verified Free account is already signed in'
  );
});

test('a tool that is not found is not signed in to: the window sends the user to the diagnostics', () => {
  for (const status of ['binary_missing', 'invalid_binary'] as const) {
    const account = reading({ status, windows: [] });
    assert.equal(toolNotFound(account), true);
    assert.equal(needsSignIn(account), false);
    assert.equal(only(compactLines(tool([account]))).note, 'notFound');
  }
  assert.equal(toolNotFound({ status: 'auth_missing' }), false);
  // A program the system will not start is there: it is blocked, and that is no sign-in matter either.
  const blocked = reading({ status: 'process_blocked', windows: [] });
  assert.deepEqual([toolNotFound(blocked), needsSignIn(blocked), only(compactLines(tool([blocked]))).note], [false, false, 'blocked']);
  assert.equal(toolNotFound({ status: 'unavailable' }), false);
});

test('windows order shorter cadences (5h) before longer ones (Weekly) and hidden Antigravity groups stay out of view', () => {
  const weekly = limit('gemini-week', 57, { scope: 'Gemini Models', durationMinutes: 7 * 24 * HOUR });
  const session = limit('gemini-5h', 36, { scope: 'Gemini Models', durationMinutes: 5 * HOUR });
  const claudeWeek = limit('claude-week', 8, { scope: 'Claude and GPT models', durationMinutes: 7 * 24 * HOUR });
  const claudeSession = limit('claude-5h', 100, { scope: 'Claude and GPT models', durationMinutes: 5 * HOUR });
  const unknown = limit('model-x', 90, { scope: 'Gemini Models' });
  assert.deepEqual(
    orderWindowsByCadence([weekly, unknown, session]).map(w => w.id),
    ['gemini-5h', 'gemini-week', 'model-x']
  );

  const legacyWeekly = limit('legacy-week', 76, { scope: 'Gemini Models', labelKey: 'labelWeekly' });
  const legacyFiveHour = limit('legacy-5h', 60, { scope: 'Gemini Models', labelKey: 'labelNHours', labelParams: { n: 5 } });
  const legacyDays = limit('legacy-2d', 50, { labelKey: 'labelNDays', labelParams: { n: 2 } });
  const legacyMins = limit('legacy-30m', 40, { labelKey: 'labelNMins', labelParams: { n: 30 } });
  assert.deepEqual(
    orderWindowsByCadence([legacyWeekly, unknown, legacyDays, legacyFiveHour, legacyMins]).map(w => w.id),
    ['legacy-30m', 'legacy-5h', 'legacy-2d', 'legacy-week', 'model-x'],
    'older persisted readings without durationMinutes still order shortest cadence first'
  );

  const agyAccount = reading({
    id: 'antigravity:a',
    providerId: 'antigravity',
    windows: [weekly, session, claudeWeek, claudeSession]
  });
  assert.deepEqual(
    visibleAccountWindows(agyAccount, ['antigravity:Claude and GPT models']).map(w => w.id),
    ['gemini-week', 'gemini-5h'],
    'matching is case-insensitive'
  );
  const hiddenOnlyAccount = reading({
    id: 'antigravity:hidden-only',
    providerId: 'antigravity',
    windows: [claudeWeek, claudeSession]
  });
  assert.deepEqual(
    visibleAccountWindows(hiddenOnlyAccount, ['antigravity:claude and gpt models']),
    [],
    'an account with only hidden-group windows never resurrects the hidden group in compare or compact views'
  );

  const agyState: ProviderState = { id: 'antigravity', status: 'ok', accounts: [agyAccount] };
  assert.equal(only(compactLines(agyState)).account.windows.length, 4, 'without hiding, every group is shown');
  const filteredLine = only(compactLines(agyState, Date.now(), ['antigravity:claude and gpt models']));
  assert.deepEqual(
    [filteredLine.account.windows.map(w => w.id), filteredLine.note],
    [['gemini-week', 'gemini-5h'], null],
    'hiding Claude and GPT models keeps compact mode focused on Gemini Models'
  );

  const staleHiddenOnly = reading({
    id: 'antigravity:stale-hidden',
    providerId: 'antigravity',
    status: 'stale',
    windows: [claudeWeek, claudeSession]
  });
  assert.equal(
    only(
      compactLines({ id: 'antigravity', status: 'stale', accounts: [staleHiddenOnly] }, Date.now(), ['antigravity:claude and gpt models'])
    ).note,
    'noData',
    'hiding the only model group on a stale account shows No data rather than Sign in'
  );
});

test('a line without a number says why: reading, waiting, signing in, the app, or no limits', () => {
  const notes = compactLines(
    tool([
      reading({ id: 'a', status: 'pending' }),
      reading({ id: 'b', status: 'rate_limited' }),
      reading({ id: 'c', status: 'auth_expired' }),
      reading({ id: 'd', status: 'app_closed' }),
      reading({ id: 'e', status: 'no_limits_reported' }),
      reading({ id: 'f', status: 'stale', windows: [limit('five_hour', 40)] })
    ])
  ).map(line => [line.account.id, line.note, line.stale]);
  assert.deepEqual(notes, [
    ['a', 'reading', false],
    ['b', 'waiting', false],
    ['c', 'signIn', false],
    ['d', 'openApp', false],
    ['e', 'noLimits', false],
    ['f', null, true]
  ]);
});

test('a signed-out sibling beside a healthy account keeps the provider ok and defaults the card to the live account', () => {
  const live = reading({ id: 'antigravity:live', providerId: 'antigravity', primary: false, status: 'ok' });
  const signedOutFresh = measuredAccount({
    id: 'antigravity:out',
    providerId: 'antigravity',
    primary: true,
    status: 'auth_missing',
    messageCode: 'auth_missing',
    windows: []
  });
  const signedOutStale = reading({
    id: 'antigravity:stale',
    providerId: 'antigravity',
    primary: true,
    status: 'stale',
    messageCode: 'auth_missing',
    windows: [limit('five_hour', 100, { resetsAt: '2026-10-16T08:00:00Z' })]
  });
  const broken = reading({
    id: 'antigravity:err',
    providerId: 'antigravity',
    primary: false,
    status: 'stale',
    messageCode: 'transport_error'
  });

  assert.equal(isSignedOut(signedOutFresh), true);
  assert.equal(isSignedOut(signedOutStale), true);
  assert.equal(isSignedOut(broken), false);
  assert.equal(isSignedOut(live), false);

  assert.equal(aggregateProviderStatus([live, signedOutFresh]), 'ok');
  assert.equal(aggregateProviderStatus([signedOutStale, live]), 'ok');
  assert.equal(aggregateProviderStatus([live, broken]), 'stale');
  assert.equal(aggregateProviderStatus([signedOutFresh]), 'auth_missing');
  assert.equal(aggregateProviderStatus([signedOutStale, signedOutFresh]), 'stale');
  assert.equal(aggregateProviderStatus([]), 'unavailable');

  assert.equal(defaultShownAccount([signedOutStale, live])?.id, live.id, 'prefers the live account when primary is signed out');
  assert.equal(defaultShownAccount([signedOutFresh, signedOutStale])?.id, signedOutFresh.id, 'falls back to primary when none is live');

  // An expired stale reading whose failure was auth_missing shows Sign in, not No data.
  const now = Date.parse('2026-10-17T12:00:00Z');
  const lines = compactLines(tool([signedOutStale, live]), now);
  assert.equal(only(lines, 0).note, 'signIn');
});

test('a hidden model group is one tool’s: hiding Claude’s Fable leaves another tool’s group of that name', () => {
  const fable = limit('fable-week', 98, { scope: 'Fable', durationMinutes: 7 * 24 * HOUR });
  const week = limit('seven_day', 85, { durationMinutes: 7 * 24 * HOUR });
  const claude = reading({ id: 'claude:a', providerId: 'claude', windows: [week, fable] });
  const other = reading({ id: 'antigravity:a', providerId: 'antigravity', windows: [fable] });
  assert.deepEqual(
    visibleAccountWindows(claude, ['claude:fable']).map(w => w.id),
    ['seven_day']
  );
  assert.deepEqual(
    visibleAccountWindows(other, ['claude:fable']).map(w => w.id),
    ['fable-week']
  );
  const line = only(compactLines(tool([claude]), Date.now(), ['claude:fable']));
  assert.deepEqual(
    line.account.windows.map(w => w.id),
    ['seven_day'],
    'nor shown in the compact table'
  );
});

test("a plan's only limit stands in its account's box when the others have 5 hours and a week", () => {
  const month = limit('codex:primary:43200', 94, { durationMinutes: 43200 });
  const five = limit('codex:primary', 100, { durationMinutes: 300 });
  const week = limit('codex:secondary', 0, { durationMinutes: 10080 });
  const free = reading({ id: 'codex:free', windows: [month] });
  const plus = reading({ id: 'codex:plus', windows: [five, week] });
  const empty = reading({ id: 'codex:out', status: 'auth_missing', windows: [] });
  const all = [free, plus, empty];
  assert.equal(standInWindow(free, all), month);
  assert.equal(standInWindow(plus, all), undefined);
  assert.equal(standInWindow(empty, all), undefined);
  assert.equal(standInWindow(free, [free, empty]), undefined, 'with nothing else to compare by, 30 days keeps its own row');
  const both = reading({ id: 'codex:both', windows: [week, month] });
  assert.equal(standInWindow(both, [both, plus]), undefined, 'a limit beside a common one keeps its row');
  assert.equal(standInWindow(free, [free, both]), undefined, 'and an account with only that limit is shown in that row, once');
});
