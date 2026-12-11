import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { isUnstarted } from '../src/core/model.ts';
import { lightestModel } from '../src/core/model-families.ts';
import { createService, type Service } from '../src/core/service.ts';
import type { FetchResult, ProviderAdapter } from '../src/providers/types.ts';
import type { Account, MeasuredAccount } from '../src/shared/types.ts';
import { account, tempDir } from './helpers/fixtures.ts';

const NOW = Date.parse('2026-12-11T17:00:00.000Z');
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const at = (ms: number): string => new Date(NOW + ms).toISOString();

test('a window is not started while it is full and has no reset, or one a whole window after the reading', () => {
  const fiveHours = { id: 'w', usedPercent: 0, remainingPercent: 100, durationMinutes: 300 };
  assert.equal(isUnstarted({ ...fiveHours, resetsAt: null }, NOW), true, 'Antigravity: no reset until first use');
  assert.equal(isUnstarted({ ...fiveHours, resetsAt: at(5 * HOUR - 2_000) }, NOW), true, 'Codex: now + 5 hours until first use');
  assert.equal(isUnstarted({ ...fiveHours, resetsAt: at(4 * HOUR) }, NOW), false, 'started an hour ago, nothing spent yet');
  assert.equal(isUnstarted({ ...fiveHours, usedPercent: 1, remainingPercent: 99, resetsAt: null }, NOW), false, 'in use');
  const spentWeek = { id: 'week', scope: 'Gemini', usedPercent: 100, remainingPercent: 0, resetsAt: at(40 * HOUR), durationMinutes: 10080 };
  const paused = { ...fiveHours, scope: 'Gemini', resetsAt: null, active: false };
  assert.equal(isUnstarted(paused, NOW, [paused, spentWeek]), false, 'Antigravity pauses it while the week is spent');
  assert.equal(isUnstarted({ ...fiveHours, resetsAt: null, active: false }, NOW), true, 'Claude marks a limit that does not bind inactive');
  assert.equal(
    isUnstarted({ id: 'monthly', usedPercent: 0, remainingPercent: 100, resetsAt: null }, NOW),
    false,
    'a limit without a length'
  );
});

interface Codex {
  service: Service;
  starts: string[];
  changed: () => Promise<void>;
  setWorking(used: number): void;
}

// Two Codex accounts: `work` in use or not, `spare` idle until its window is started.
async function codex(
  t: TestContext,
  {
    stored = {},
    fail = false,
    spareWeekly = 80,
    injected = false
  }: { stored?: object; fail?: boolean; spareWeekly?: number; injected?: boolean } = {}
): Promise<Codex> {
  const settingsPath = path.join(await tempDir(t, 'vibe-idle-'), 'settings.json');
  await fs.writeFile(settingsPath, JSON.stringify({ pinned: false, intervalSeconds: 120, accounts: [], ...stored }));
  const starts: string[] = [];
  let workUsed = 30;
  let spareStarted = false;
  const reading = (a: Account): FetchResult =>
    a.id === 'codex:work'
      ? {
          windows: [
            { id: 'five', remainingPercent: 100 - workUsed, resetsAt: workUsed ? at(2 * HOUR) : at(5 * HOUR), durationMinutes: 300 },
            { id: 'week', remainingPercent: 60, resetsAt: at(90 * HOUR), durationMinutes: 10080 }
          ]
        }
      : {
          windows: [
            // Codex reports "now + 5 hours" for both: just started, and not started.
            { id: 'five', remainingPercent: spareStarted ? 99 : 100, resetsAt: at(5 * HOUR), durationMinutes: 300 },
            { id: 'week', remainingPercent: spareWeekly, resetsAt: at(120 * HOUR), durationMinutes: 10080 }
          ]
        };
  let notify: () => void = () => undefined;
  const adapter: ProviderAdapter = {
    id: 'codex',
    discover: () =>
      Promise.resolve([
        account({ id: 'codex:work', providerId: 'codex', label: 'work', primary: true }),
        account({ id: 'codex:spare', providerId: 'codex', label: 'spare', primary: false })
      ]),
    fetch: a => Promise.resolve(reading(a))
  };
  const start = (a: Account): Promise<void> => {
    starts.push(a.id);
    if (fail) return Promise.reject(new Error('codex exec failed'));
    spareStarted = true;
    return Promise.resolve();
  };
  if (!injected) adapter.startWindow = start;
  const service = await createService({
    settingsPath,
    providers: [adapter],
    ...(injected ? { startWindow: { codex: start } } : {}),
    clock: () => NOW,
    onChange: () => {
      notify();
    }
  });
  return {
    service,
    starts,
    changed: () => new Promise(resolve => (notify = resolve)),
    setWorking: used => {
      workUsed = used;
    }
  };
}

const spare = (service: Service): MeasuredAccount => {
  const found = service.snapshot().providers[0]?.accounts.find(a => a.id === 'codex:spare');
  assert.ok(found);
  return found;
};
const session = (a: MeasuredAccount) => a.windows.find(w => w.id === 'five');
// Lets a start that runs beside the refresh finish (it is not awaited by the refresh).
const settle = () => new Promise(resolve => setTimeout(resolve, 20));

test('an idle account’s window is started while another account works, once, and then shows running', async t => {
  const { service, starts, changed } = await codex(t);
  const told = changed();
  await service.refresh();
  assert.equal(session(spare(service))?.startsOnUse, true, 'not started: no countdown');
  assert.equal(session(spare(service))?.resetsAt, null);
  await told;
  assert.deepEqual(starts, ['codex:spare']);
  assert.equal(session(spare(service))?.startsOnUse, undefined, 'read again: running');
  await service.refresh();
  await settle();
  assert.deepEqual(starts, ['codex:spare'], 'started once');
});

test('a window is started while nobody works too; never when turned off, or for an account with a spent limit', async t => {
  const idle = await codex(t);
  idle.setWorking(0);
  await idle.service.refresh();
  await settle();
  assert.deepEqual(idle.starts.sort(), ['codex:spare', 'codex:work'], 'its clock runs while nobody works');

  const off = await codex(t, { stored: { startIdleWindows: false } });
  await off.service.refresh();
  await settle();
  assert.deepEqual(off.starts, [], 'turned off in Settings');

  const spent = await codex(t, { spareWeekly: 0 });
  await spent.service.refresh();
  await settle();
  assert.deepEqual(spent.starts, [], 'its week is spent: a started window would not help');
});

test('a start the app passes in (Claude’s) starts the window too', async t => {
  const { service, starts, changed } = await codex(t, { injected: true });
  const told = changed();
  await service.refresh();
  await told;
  assert.deepEqual(starts, ['codex:spare']);
});

test('a failed start is not tried again within the hour', async t => {
  const { service, starts } = await codex(t, { fail: true });
  await service.refresh();
  await settle();
  await service.refresh();
  await settle();
  assert.deepEqual(starts, ['codex:spare']);
  assert.equal(session(spare(service))?.startsOnUse, true, 'still not started');
});

test('the lightest model is the fast tier’s, else the balanced one’s, at its lowest effort; else the tool’s first', () => {
  assert.equal(lightestModel(['gpt-6.2-sol', 'gpt-6-luna', 'gpt-5.6-luna']), 'gpt-6-luna', 'the tool’s order breaks a tie');
  assert.equal(
    lightestModel(['gemini-4-neon-low', 'gemini-pro-orchestrator-neon', 'gemini-4-hydrogen-high', 'gemini-4-hydrogen-low']),
    'gemini-4-hydrogen-low'
  );
  assert.equal(lightestModel(['claude-opus-5-5-low', 'claude-sonnet-5-5-medium', 'claude-sonnet-5-5-low']), 'claude-sonnet-5-5-low');
  assert.equal(lightestModel(['gemini-4-carbon-high', 'gemini-4-carbon-low']), 'gemini-4-carbon-low', '"gemini" is not "mini"');
  assert.equal(lightestModel(['new-model-x', 'new-model-y']), 'new-model-x', 'unknown names: the tool’s first');
  assert.equal(lightestModel([]), undefined);
});

// Two accounts of a tool with model groups: `work` works in some, `spare` is idle in all.
// `starter`: the tool's own start that knows groups, its own start that does not, or one passed in.
async function groupStarts(t: TestContext, stored: object, starter: 'groups' | 'plain' | 'injected' = 'groups'): Promise<string[]> {
  const injected = starter === 'injected';
  const settingsPath = path.join(await tempDir(t, 'vibe-idle-groups-'), 'settings.json');
  await fs.writeFile(
    settingsPath,
    JSON.stringify({ pinned: false, intervalSeconds: 120, accounts: [], hiddenLimitGroups: ['claude:Hidden models'], ...stored })
  );
  const group = (scope: string, used: number): FetchResult['windows'] => [
    { id: `${scope}-5h`, scope, remainingPercent: 100 - used, resetsAt: used ? at(2 * HOUR) : null, durationMinutes: 300 },
    { id: `${scope}-week`, scope, remainingPercent: 70, resetsAt: at(90 * HOUR), durationMinutes: 10080 }
  ];
  // A group with a weekly limit only (Claude's Fable): nothing short to start.
  const weeklyOnly = (used: number): FetchResult['windows'] => [
    { id: 'fable-week', scope: 'Fable', remainingPercent: 100 - used, resetsAt: used ? at(90 * HOUR) : null, durationMinutes: 10080 }
  ];
  const starts: string[] = [];
  const start = (a: Account, scope?: string): Promise<void> => {
    starts.push(`${a.id} ${scope ?? ''}`.trim());
    return Promise.resolve();
  };
  let notify: () => void = () => undefined;
  const told = new Promise<void>(resolve => (notify = resolve));
  const adapter: ProviderAdapter = {
    id: 'claude',
    discover: () =>
      Promise.resolve([
        account({ id: 'claude:work', providerId: 'claude', label: 'work', primary: true }),
        account({ id: 'claude:spare', providerId: 'claude', label: 'spare', primary: false })
      ]),
    fetch: a =>
      Promise.resolve({
        windows:
          a.id === 'claude:work'
            ? [...group('Main models', 40), ...group('Hidden models', 40), ...group('Quiet models', 0), ...weeklyOnly(30)]
            : [...group('Main models', 0), ...group('Hidden models', 0), ...group('Quiet models', 0), ...weeklyOnly(0)]
      }),
    ...(injected ? {} : { startWindow: (a, _context, scope) => start(a, scope) }),
    ...(starter === 'groups' ? { startsGroupWindows: true as const } : {})
  };
  const service = await createService({
    settingsPath,
    clock: () => NOW,
    onChange: () => {
      notify();
    },
    providers: [adapter],
    ...(injected ? { startWindow: { claude: (a: Account) => start(a) } } : {})
  });
  await service.refresh();
  await Promise.race([told, settle().then(settle)]);
  return starts.sort();
}

test('groups are started on their own: short windows only, hidden ones when asked', async t => {
  const shown = ['claude:spare Main models', 'claude:spare Quiet models', 'claude:work Quiet models'];
  assert.deepEqual(await groupStarts(t, {}), shown, 'not a hidden group, nor a weekly-only one');
  assert.deepEqual(await groupStarts(t, { startHiddenGroups: true }), ['claude:spare Hidden models', ...shown].sort());
  assert.deepEqual(await groupStarts(t, {}, 'plain'), [], 'a start that picks no group: only a window outside any');
  assert.deepEqual(await groupStarts(t, {}, 'injected'), [], 'a start passed in knows no groups: only a window outside any');
});
