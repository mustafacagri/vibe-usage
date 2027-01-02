import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { createFaultLog } from '../src/core/faults.ts';
import { parseList } from '../src/core/reset-announcements.ts';
import { defaultSettings } from '../src/core/settings.ts';
import { createResetAlerts } from '../src/main/reset-alerts.ts';
import type { Snapshot } from '../src/shared/types.ts';
import { measuredAccount, quotaWindow, tempDir } from './helpers/fixtures.ts';

const at = Date.parse('2027-01-01T01:10:43.271Z');
const day = 86_400_000;
const event = {
  key: '6cacb845-0686-445b-b9be-698fbf723cca',
  platform: 'claude',
  scope: { minutes: 10080, group: null, plan: 'max' },
  status: 'announced',
  announcedAt: at,
  targetAt: null,
  expiresAt: at + day
};
const weekly = quotaWindow({ id: 'week', durationMinutes: 10080, remainingPercent: 72.5, active: false });
const account = measuredAccount({
  id: 'private-identity',
  plan: 'Max',
  signedInAs: 'private@example.com',
  fetchedAt: new Date(at).toISOString(),
  windows: [quotaWindow({ durationMinutes: 300, remainingPercent: 2 }), weekly]
});
function feed(revision: number, events: unknown[], epoch = 1) {
  return parseList({ epoch, revision, count: events.length, events });
}

async function setup(t: TestContext) {
  const dataDir = await tempDir(t, 'reset-alerts-');
  let now = at;
  const clock = () => now;
  const snapshot: Snapshot = {
    settings: { ...defaultSettings(), notifications: true },
    refreshing: false,
    providers: [{ id: 'claude', status: 'ok', accounts: [account] }]
  };
  const notices: unknown[] = [];
  const log = createFaultLog(clock);
  const failed = Promise.withResolvers<undefined>();
  const faults = {
    ...log,
    record(action: string, error: unknown) {
      log.record(action, error);
      failed.resolve(undefined);
    }
  };
  const open = () =>
    createResetAlerts({
      dataDir,
      clock,
      faults,
      snapshot: () => snapshot,
      notify: notice => notices.push(notice),
      changed: () => undefined
    });
  const alerts = await open();
  function advance(ms: number) {
    now = at + ms;
  }
  return { dataDir, faults, failed: failed.promise, snapshot, notices, open, alerts, advance };
}

test('only public events reach storage and system alerts, the matching live weekly quota stays in the window', async t => {
  const { alerts, notices, dataDir, snapshot } = await setup(t);
  await alerts.accept(feed(42, [event]));
  assert.deepEqual(notices, [{ platform: 'claude', targetAt: null }]);
  assert.deepEqual(alerts.current()[0]?.quota, { minutes: 10080, remainingPercent: 72.5, group: null, account: null });
  const provider = snapshot.providers[0];
  assert.ok(provider);
  provider.accounts = [{ ...account, windows: [{ ...weekly, remainingPercent: 0 }] }];
  assert.equal(alerts.current()[0]?.quota?.remainingPercent, 0);
  const files = await fs.readdir(dataDir);
  assert.deepEqual(files, ['reset-alerts.json']);
  const saved = await fs.readFile(path.join(dataDir, 'reset-alerts.json'), 'utf8');
  assert.doesNotMatch(saved, /private|example|percent|72\.5|identity/i);
});

test('an epoch change, a restart and a repeated watch do not notify twice or undo a correction', async t => {
  const { alerts, notices, open, faults } = await setup(t);
  await alerts.accept(feed(42, [event]));
  await alerts.accept(feed(43, [{ ...event, status: 'completed' }]));
  assert.deepEqual(alerts.current(), []);
  const restarted = await open();
  await restarted.accept(feed(1, [event], 2));
  assert.equal(restarted.current().length, 1);
  await restarted.accept(feed(2, [{ ...event, status: 'corrected' }], 2));
  await restarted.accept(feed(44, [event]));
  await restarted.accept(feed(2, [event], 2));
  assert.deepEqual(restarted.current(), []);
  assert.equal(notices.length, 1);
  assert.deepEqual(
    faults.list().map(f => f.action),
    ['resetFeed', 'resetFeed']
  );
});

for (const status of ['unverified', 'credit', 'completed', 'corrected']) {
  test(`no alert for ${status}`, async t => {
    const { notices, alerts } = await setup(t);
    await alerts.accept(feed(1, [{ ...event, status }]));
    assert.deepEqual(alerts.current(), []);
    assert.deepEqual(notices, []);
  });
}

for (const targetAt of [null, at + day]) {
  test(`the deadline is exclusive even after sleep, target ${String(targetAt)}`, async t => {
    const { alerts, advance, notices } = await setup(t);
    const expiresAt = (targetAt ?? at) + day;
    const list = feed(1, [{ ...event, targetAt, expiresAt }]);
    advance(expiresAt - at - 1);
    await alerts.accept(list);
    assert.equal(alerts.current().length, 1);
    advance(expiresAt - at);
    assert.deepEqual(alerts.current(), []);
    await alerts.accept(feed(2, [{ ...event, key: '5de15ac1-dbdc-4b6b-b1ed-32aa8ef27993', targetAt, expiresAt }]));
    assert.equal(notices.length, 1);
  });
}

test('quiet or disabled notifications leave an in-app alert and never produce a delayed toast', async t => {
  const { alerts, snapshot, notices } = await setup(t);
  snapshot.settings.quietHours = { start: '00:00', end: '23:59' };
  await alerts.accept(feed(1, [event]));
  assert.equal(alerts.current().length, 1);
  delete snapshot.settings.quietHours;
  snapshot.settings.notifications = false;
  const list = feed(2, [{ ...event, key: '5de15ac1-dbdc-4b6b-b1ed-32aa8ef27993' }]);
  await alerts.accept(list);
  snapshot.settings.notifications = true;
  await alerts.accept(list);
  assert.deepEqual(notices, []);
  assert.equal(alerts.current().length, 1);
});

test('hidden tools and model groups cannot raise alerts', async t => {
  const { alerts, snapshot, notices } = await setup(t);
  snapshot.settings.hiddenProviders = ['claude'];
  await alerts.accept(feed(1, [event]));
  assert.deepEqual(alerts.current(), []);
  snapshot.settings.hiddenProviders = [];
  snapshot.settings.hiddenLimitGroups = ['claude:opus'];
  await alerts.accept(feed(2, [{ ...event, scope: { ...event.scope, group: 'Opus' } }]));
  assert.deepEqual(alerts.current(), []);
  assert.deepEqual(notices, []);
});

test('no percentage is invented for a stale reading, a different plan or a missing limit', async t => {
  const { alerts, snapshot, advance } = await setup(t);
  await alerts.accept(feed(1, [event]));
  const provider = snapshot.providers[0];
  assert.ok(provider);
  for (const change of [{ plan: 'pro' }, { windows: [] }, { windows: [{ ...weekly, stale: true }] }, { enabled: false }]) {
    provider.accounts = [{ ...account, ...change }];
    assert.equal(alerts.current()[0]?.quota, null);
  }
  provider.accounts = [account];
  advance(300_001);
  assert.equal(alerts.current()[0]?.quota, null);
});

test('Antigravity uses only active matching weekly Gemini limits, keeping the account label local', async t => {
  const { alerts, snapshot } = await setup(t);
  const first = measuredAccount({
    ...account,
    providerId: 'antigravity',
    label: 'Work',
    windows: [
      { ...weekly, active: true, scope: 'Claude', remainingPercent: 2 },
      { ...weekly, active: true, scope: 'Gemini Pro', remainingPercent: 49 },
      { ...weekly, scope: 'Gemini Flash', remainingPercent: 7 }
    ]
  });
  snapshot.providers = [{ id: 'antigravity', status: 'ok', accounts: [{ ...first, primary: false, label: 'Other' }, first] }];
  await alerts.accept(feed(1, [{ ...event, platform: 'antigravity', scope: { group: null, minutes: null, plan: null } }]));
  assert.deepEqual(alerts.current()[0]?.quota, { minutes: 10080, remainingPercent: 49, group: 'Gemini Pro', account: 'Work' });
});

test('Antigravity matches scope group case-insensitively without crossing model families', async t => {
  const { alerts, snapshot } = await setup(t);
  const first = measuredAccount({
    ...account,
    providerId: 'antigravity',
    label: 'Work',
    windows: [
      { ...weekly, active: true, scope: 'Claude', remainingPercent: 2 },
      { ...weekly, active: true, scope: 'Gemini Pro', remainingPercent: 49 }
    ]
  });
  snapshot.providers = [{ id: 'antigravity', status: 'ok', accounts: [first] }];
  await alerts.accept(feed(1, [{ ...event, platform: 'antigravity', scope: { group: 'gemini pro', minutes: 10080, plan: null } }]));
  assert.deepEqual(alerts.current()[0]?.quota, { minutes: 10080, remainingPercent: 49, group: 'Gemini Pro', account: null });
});

test('a corrupt alert ledger fails closed and records only a safe diagnostic', async t => {
  const { dataDir, open, faults, notices } = await setup(t);
  await fs.writeFile(path.join(dataDir, 'reset-alerts.json'), 'private@example.com');
  const broken = await open();
  await broken.accept(feed(1, [event]));
  assert.deepEqual(broken.current(), []);
  assert.deepEqual(notices, []);
  assert.deepEqual(faults.list(), [{ action: 'resetAlerts', error: 'Error', at }]);
});

test('a failed ledger write hides a withdrawn event and cannot spend a new notification', async t => {
  const { dataDir, alerts, notices, faults } = await setup(t);
  await alerts.accept(feed(1, [event]));
  const file = path.join(dataDir, 'reset-alerts.json');
  await fs.rename(file, `${file}.old`);
  await fs.mkdir(file);
  const next = feed(2, [{ ...event, key: '5de15ac1-dbdc-4b6b-b1ed-32aa8ef27993' }]);
  await alerts.accept(next);
  assert.deepEqual(alerts.current(), []);
  assert.equal(notices.length, 1);
  assert.deepEqual(
    faults.list().map(f => f.action),
    ['resetAlerts']
  );
  await fs.rmdir(file);
  await alerts.accept(next);
  assert.equal(notices.length, 2);
});

test('ordinary desktop polls once a minute without credentials and cancels requests on wake and quit', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { alerts, notices, faults, failed } = await setup(t);
  const requests: Request[] = [];
  const delayed = Promise.withResolvers<Response>();
  const next = Promise.withResolvers<undefined>();
  const running = alerts.startPublic((url, init) => {
    const request = new Request(url, init);
    requests.push(request);
    if (requests.length === 1) return delayed.promise;
    if (requests.length === 2) return Promise.resolve(Response.json(feed(42, [event])));
    if (requests.length === 3) return Promise.reject(new Error('private@example.com'));
    next.resolve(undefined);
    return new Promise<Response>((_, reject) => {
      request.signal.addEventListener('abort', () => {
        reject(new Error('aborted'));
      });
    });
  });
  t.after(() => {
    alerts.stop();
  });
  await running.resume();
  assert.equal(requests[0]?.signal.aborted, true);
  delayed.resolve(Response.json(feed(41, [])));
  assert.equal(alerts.current().length, 1);
  t.mock.timers.tick(59_999);
  assert.equal(requests.length, 2);
  t.mock.timers.tick(1);
  assert.equal(requests.length, 3);
  await failed;
  assert.deepEqual(faults.list(), [{ action: 'resetFeed', error: 'Error', at }]);
  assert.equal(alerts.current().length, 1);
  t.mock.timers.tick(60_000);
  await next.promise;
  alerts.stop();
  t.mock.timers.tick(120_000);
  assert.equal(requests.length, 4);
  assert.equal(requests[3]?.signal.aborted, true);
  for (const request of requests) {
    assert.equal(request.url, 'https://resetlanded.com/api/v1/announcements');
    assert.equal(request.method, 'GET');
    assert.equal(request.body, null);
    assert.equal(request.credentials, 'omit');
    assert.equal(request.redirect, 'error');
    assert.deepEqual([...request.headers], []);
  }
  assert.deepEqual(notices, [{ platform: 'claude', targetAt: null }]);
});
