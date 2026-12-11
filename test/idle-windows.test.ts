import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { isUnstarted } from '../src/core/model.ts';
import { lightestModel } from '../src/providers/common.ts';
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
  assert.equal(isUnstarted({ ...fiveHours, resetsAt: null, active: false }, NOW), false, 'paused by the source');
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
  { stored = {}, fail = false, spareWeekly = 80 }: { stored?: object; fail?: boolean; spareWeekly?: number } = {}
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
    fetch: a => Promise.resolve(reading(a)),
    startWindow: a => {
      starts.push(a.id);
      if (fail) return Promise.reject(new Error('codex exec failed'));
      spareStarted = true;
      return Promise.resolve();
    }
  };
  const service = await createService({
    settingsPath,
    providers: [adapter],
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

test('nothing is started while no account works, when turned off, or for an account with a spent limit', async t => {
  const idle = await codex(t);
  idle.setWorking(0);
  await idle.service.refresh();
  await settle();
  assert.deepEqual(idle.starts, [], 'no account works');

  const off = await codex(t, { stored: { startIdleWindows: false } });
  await off.service.refresh();
  await settle();
  assert.deepEqual(off.starts, [], 'turned off in Settings');

  const spent = await codex(t, { spareWeekly: 0 });
  await spent.service.refresh();
  await settle();
  assert.deepEqual(spent.starts, [], 'its week is spent: a started window would not help');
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

test('the lightest model is picked by the words the tools name their light families with, then the lowest effort', () => {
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

test('groups are started on their own: only where another account works in that group, never a hidden one', async t => {
  const settingsPath = path.join(await tempDir(t, 'vibe-idle-groups-'), 'settings.json');
  await fs.writeFile(
    settingsPath,
    JSON.stringify({ pinned: false, intervalSeconds: 120, accounts: [], hiddenLimitGroups: ['antigravity:Hidden models'] })
  );
  const group = (scope: string, used: number): FetchResult['windows'] => [
    { id: `${scope}-5h`, scope, remainingPercent: 100 - used, resetsAt: used ? at(2 * HOUR) : null, durationMinutes: 300 },
    { id: `${scope}-week`, scope, remainingPercent: 70, resetsAt: at(90 * HOUR), durationMinutes: 10080 }
  ];
  const starts: string[] = [];
  let notify: () => void = () => undefined;
  const told = new Promise<void>(resolve => (notify = resolve));
  const service = await createService({
    settingsPath,
    clock: () => NOW,
    onChange: () => {
      notify();
    },
    providers: [
      {
        id: 'antigravity',
        discover: () =>
          Promise.resolve([
            account({ id: 'antigravity:work', providerId: 'antigravity', label: 'work', primary: true }),
            account({ id: 'antigravity:spare', providerId: 'antigravity', label: 'spare', primary: false })
          ]),
        fetch: a =>
          Promise.resolve({
            windows:
              a.id === 'antigravity:work'
                ? [...group('Gemini Models', 40), ...group('Hidden models', 40), ...group('Quiet models', 0)]
                : [...group('Gemini Models', 0), ...group('Hidden models', 0), ...group('Quiet models', 0)]
          }),
        startWindow: (a, _context, scope) => {
          starts.push(`${a.id} ${scope ?? ''}`);
          return Promise.resolve();
        }
      }
    ]
  });
  await service.refresh();
  await told;
  assert.deepEqual(starts, ['antigravity:spare Gemini Models']);
});
