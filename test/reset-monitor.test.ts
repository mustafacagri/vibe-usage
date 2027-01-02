import assert from 'node:assert/strict';
import { randomBytes, createHmac, createSecretKey } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { createFaultLog } from '../src/core/faults.ts';
import { isObject, parseJson } from '../src/core/files.ts';
import { createService } from '../src/core/service.ts';
import { createResetMonitor } from '../src/main/reset-monitor.ts';
import { account, tempDir } from './helpers/fixtures.ts';

const at = Date.parse('2027-01-01T01:10:43Z');
const announcement = {
  key: '6cacb845-0686-445b-b9be-698fbf723cca',
  platform: 'codex',
  scope: { minutes: 10080, group: null, plan: null },
  status: 'announced',
  announcedAt: at,
  targetAt: null,
  expiresAt: at + 86_400_000
};

function feed(...events: unknown[]) {
  return Response.json({ epoch: 1, revision: 1, count: events.length, events });
}

async function device(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: at });
  const dataDir = await tempDir(t, 'reset-monitor-');
  const deviceFile = path.join(dataDir, 'private-key');
  const secret = randomBytes(32);
  await fs.writeFile(deviceFile, `17:${secret.toString('hex')}\n`, { mode: 0o600 });
  return { dataDir, deviceFile, faults: createFaultLog(), secret };
}

test('without a device even unreadable state is ignored and no monitoring files or requests are made', async t => {
  const dataDir = await tempDir(t, 'ordinary-');
  const faults = createFaultLog();
  await fs.writeFile(path.join(dataDir, 'reset-tracking.json'), 'bad state');
  const request = t.mock.fn(() => Promise.reject(new Error('unexpected')));
  assert.equal(await createResetMonitor({ dataDir, deviceFile: undefined, faults, request }), undefined);
  assert.deepEqual(faults.list(), []);
  assert.equal(request.mock.callCount(), 0);
  assert.deepEqual(await fs.readdir(dataDir), ['reset-tracking.json']);
});

for (const invalid of ['relative path', 'missing', 'bad version', 'wrong size', 'nonhex', 'corrupt state', 'corrupt history']) {
  test(`a device with ${invalid} fails closed without exposing the error or blocking the app`, async t => {
    const config = await device(t);
    const { dataDir, deviceFile, secret, faults } = config;
    if (invalid === 'relative path') config.deviceFile = 'private-key';
    if (invalid === 'missing') config.deviceFile = path.join(dataDir, 'missing');
    if (invalid === 'bad version') await fs.writeFile(deviceFile, `9007199254740992:${secret.toString('hex')}`);
    if (invalid === 'wrong size') await fs.writeFile(deviceFile, `17:${secret.toString('hex')}00`);
    if (invalid === 'nonhex') await fs.writeFile(deviceFile, `17:${'z'.repeat(64)}`);
    if (invalid === 'corrupt state') await fs.writeFile(path.join(dataDir, 'reset-tracking.json'), 'private@example.com');
    if (invalid === 'corrupt history') await fs.writeFile(path.join(dataDir, 'reset-history.json'), 'private@example.com');
    assert.equal(await createResetMonitor(config), undefined);
    assert.deepEqual(faults.list(), [{ action: 'resetSetup', error: 'Error', at }]);
  });
}

if (process.getuid) {
  test('the private device file must not be shared with other users', async t => {
    const config = await device(t);
    await fs.chmod(config.deviceFile, 0o640);
    assert.equal(await createResetMonitor(config), undefined);
    assert.deepEqual(config.faults.list(), [{ action: 'resetSetup', error: 'Error', at }]);
  });
}

async function desktop(t: TestContext, request: typeof fetch) {
  const config = await device(t);
  const reported = Promise.withResolvers<undefined>();
  const feedFault = Promise.withResolvers<undefined>();
  const faults = {
    ...config.faults,
    record(action: string, error: unknown) {
      config.faults.record(action, error);
      reported.resolve(undefined);
      if (action === 'resetFeed') feedFault.resolve(undefined);
    }
  };
  const monitor = await createResetMonitor({ ...config, faults, request });
  assert.ok(monitor);
  const startMonitor = monitor.start.bind(monitor);
  const reads: number[] = [];
  const service = await createService({
    ...monitor.options,
    settingsPath: path.join(config.dataDir, 'settings.json'),
    providers: [
      {
        id: 'codex',
        discover: () => Promise.resolve([account({ id: 'codex:private', providerId: 'codex' })]),
        fetch() {
          reads.push(Date.now());
          return Promise.resolve({
            accountKey: 'private-identity',
            signedInAs: 'private@example.com',
            plan: 'plus',
            completeness: 'complete',
            windows: [{ id: 'secondary', durationMinutes: 10080, usedPercent: 83.25, resetsAt: new Date(at + 3_600_000).toISOString() }]
          });
        }
      }
    ]
  });
  const lists: unknown[] = [];
  function start() {
    const running = startMonitor(
      service,
      platform => service.refresh(platform, { due: true }),
      list => lists.push(list)
    );
    t.after(() => {
      running.stop();
    });
    return running;
  }
  return { ...config, service, reads, lists, start, reported: reported.promise, feedFault: feedFault.promise };
}

test('the first list gates delivery, each real round sends immediately and the next check follows the desktop timer', async t => {
  const list = Promise.withResolvers<Response>();
  const sent = Promise.withResolvers<undefined>();
  const requests: Request[] = [];
  const { dataDir, service, start, secret, faults } = await desktop(t, (url, options) => {
    requests.push(new Request(url, options));
    if (options?.method === 'GET') return list.promise;
    sent.resolve(undefined);
    return Promise.resolve(new Response(null, { status: 204 }));
  });
  t.mock.timers.tick(13_000);
  await service.pollStarted();
  start();
  await service.refresh();
  assert.deepEqual(
    requests.map(r => r.method),
    ['GET']
  );
  list.resolve(feed());
  await sent.promise;
  const packet = requests[1];
  assert.ok(packet);
  const body = await packet.text();
  assert.deepEqual(parseJson(body), {
    event: 'check',
    platform: 'codex',
    at: at + 13000,
    lastSuccessAt: at + 13000,
    nextCheckAt: at + 133000,
    checked: 1,
    unchecked: 0
  });
  assert.equal(packet.headers.get('x-reset-version'), '17');
  const input = ['POST', '/api/v1/measurements', '17', String(at + 13000), packet.headers.get('x-reset-nonce'), body].join('\n');
  assert.equal(packet.headers.get('x-reset-signature'), createHmac('sha256', secret).update(input).digest('hex'));
  const files = await Promise.all(['reset-history.json', 'reset-tracking.json'].map(file => fs.readFile(path.join(dataDir, file), 'utf8')));
  const output = JSON.stringify([files, body, faults.list(), Object.fromEntries(packet.headers)]);
  assert.doesNotMatch(output, /private|percent|83\.25|plus|example.com/i);
  assert.ok(!output.includes(secret.toString('hex')));
  t.mock.timers.tick(1000);
  await service.refresh('codex');
  assert.deepEqual(
    requests.map(r => r.method),
    ['GET', 'POST', 'POST']
  );
});

test('the next minute retries an interrupted post without a quota read or private diagnostics', async t => {
  const methods: string[] = [];
  const retried = Promise.withResolvers<undefined>();
  const { start, service, faults, reads, reported } = await desktop(t, (_url, options) => {
    methods.push(options?.method ?? '');
    if (options?.method === 'GET') return Promise.resolve(feed());
    if (methods.length === 2) return Promise.reject(new Error('private@example.com'));
    retried.resolve(undefined);
    return Promise.resolve(new Response(null, { status: 204 }));
  });
  await service.refresh();
  start();
  await reported;
  assert.deepEqual(faults.list(), [{ at, action: 'resetInterrupted', error: 'Error' }]);
  t.mock.timers.tick(59999);
  assert.deepEqual(methods, ['GET', 'POST']);
  t.mock.timers.tick(1);
  await retried.promise;
  assert.deepEqual(methods, ['GET', 'POST', 'GET', 'POST']);
  assert.deepEqual(reads, [at]);
});

test('a platform hidden outside the app before a feed check keeps queued packets private', async t => {
  const methods: string[] = [];
  const { start, service, reads, faults, reported, dataDir } = await desktop(t, (_url, options) => {
    methods.push(options?.method ?? '');
    if (options?.method === 'POST') return Promise.resolve(new Response(null, { status: 204 }));
    return Promise.reject(new Error('private@example.com'));
  });
  await service.refresh();
  const writer = await createService({ settingsPath: path.join(dataDir, 'settings.json'), providers: [] });
  await writer.updateSettings({ hiddenProviders: ['codex'] });
  const running = start();
  await reported;
  assert.deepEqual(faults.list(), [{ at, action: 'resetFeed', error: 'Error' }]);
  assert.deepEqual(methods, ['GET']);
  assert.deepEqual(reads, [at]);
  running.stop();
  running.resume();
  t.mock.timers.tick(180000);
  assert.deepEqual(methods, ['GET']);
});

test('a visible announcement reads once and a hidden platform skips both the resumed read and the retry', async t => {
  const methods: string[] = [];
  const { start, service, reads, lists, faults, reported, feedFault } = await desktop(t, (_url, options) => {
    methods.push(options?.method ?? '');
    if (options?.method === 'POST') return Promise.resolve(new Response(null, { status: 403 }));
    if (methods.length > 1) return Promise.reject(new Error('private feed fault'));
    return Promise.resolve(feed(announcement));
  });
  const running = start();
  await reported;
  assert.deepEqual(faults.list(), [{ at, action: 'resetBlocked', error: 'Error' }]);
  assert.deepEqual(reads, [at]);
  await service.updateSettings({ hiddenProviders: ['codex'] });
  t.mock.timers.setTime(at + 130000);
  running.resume();
  await feedFault;
  assert.deepEqual(methods, ['GET', 'POST', 'GET']);
  assert.deepEqual(lists, [{ epoch: 1, revision: 1, count: 1, events: [announcement] }]);
  assert.deepEqual(reads, [at]);
});

test('a stopped transport aborts delivery, keeping the unacknowledged check for restart', async t => {
  const posting = Promise.withResolvers<Request>();
  const { start, service, dataDir, faults } = await desktop(t, (url, init) => {
    if (init?.method === 'GET') return Promise.resolve(feed());
    const req = new Request(url, init);
    posting.resolve(req);
    return new Promise((_resolve, reject) => {
      req.signal.addEventListener(
        'abort',
        () => {
          reject(new Error('private'));
        },
        { once: true }
      );
    });
  });
  await service.refresh();
  const running = start();
  const req = await posting.promise;
  running.stop();
  assert.equal(req.signal.aborted, true);
  const saved = await fs.readFile(path.join(dataDir, 'reset-tracking.json'), 'utf8');
  assert.match(saved, /"event":"check"/);
  assert.deepEqual(faults.list(), []);
});

test('quit aborts a pending feed and never dispatches work after a late answer', async t => {
  const list = Promise.withResolvers<Response>();
  const calls: Request[] = [];
  const { start, reads, faults } = await desktop(t, (url, options) => {
    calls.push(new Request(url, options));
    return list.promise;
  });
  const running = start();
  running.stop();
  assert.equal(calls[0]?.signal.aborted, true);
  list.resolve(feed(announcement));
  t.mock.timers.tick(180000);
  assert.equal(calls.length, 1);
  assert.deepEqual(reads, []);
  assert.deepEqual(faults.list(), []);
});

for (const change of ['none', 'login', 'plan', 'credit', 'key']) {
  test(`only a verified follow-up can resume an early refill after a desktop restart (change=${change})`, async t => {
    const config = await device(t);
    const accounts = ['one', 'two'].map((name, i) =>
      account({ id: `codex:private-${name}`, providerId: 'codex', primary: i === 0, configDir: path.join(config.dataDir, name) })
    );
    const packets: unknown[] = [];
    const request: typeof fetch = (_url, options) => {
      if (typeof options?.body === 'string') {
        const body: unknown = JSON.parse(options.body);
        if (body && typeof body === 'object' && 'event' in body && body.event === 'observation') packets.push(body);
      }
      return Promise.resolve(new Response(null, { status: 204 }));
    };
    async function open(restart: boolean) {
      const monitor = await createResetMonitor({ ...config, request });
      assert.ok(monitor);
      const service = await createService({
        ...monitor.options,
        settingsPath: path.join(config.dataDir, 'settings.json'),
        providers: [
          {
            id: 'codex',
            discover: () => Promise.resolve(accounts),
            fetch(profile) {
              const changed = restart && profile.id === accounts[1]?.id;
              const baseline = Date.now() === at;
              return Promise.resolve({
                accountKey: changed && change === 'login' ? 'other-private' : profile.id,
                signedInAs: 'private@example.com',
                plan: changed && change === 'plan' ? 'pro' : 'plus',
                resetCredits: changed && change === 'credit' ? 1 : 2,
                completeness: 'complete',
                windows: [
                  {
                    id: 'secondary',
                    durationMinutes: 10080,
                    usedPercent: baseline ? 83.25 : 0,
                    resetsAt: new Date(at + (baseline ? 3_600_000 : 4_800_000)).toISOString()
                  }
                ]
              });
            }
          }
        ]
      });
      return { service, tracking: monitor.options.resetTracking };
    }
    const initial = await open(false);
    await initial.service.refresh();
    t.mock.timers.tick(120_000);
    await initial.service.refresh();
    initial.service.dispose();
    for (const name of ['reset-history.json', 'reset-tracking.json']) {
      const saved = await fs.readFile(path.join(config.dataDir, name), 'utf8');
      assert.doesNotMatch(saved, /private|percent|83\.25|plus|example.com/i);
      assert.ok(!saved.includes(config.secret.toString('hex')));
    }
    if (change === 'key') await fs.writeFile(config.deviceFile, `18:${randomBytes(32).toString('hex')}\n`);
    t.mock.timers.tick(120_000);
    const restarted = await open(true);
    await restarted.service.refresh();
    await restarted.tracking.deliver({ version: 17, key: createSecretKey(config.secret) });
    assert.deepEqual(config.faults.list(), []);
    assert.equal(packets.length, change === 'none' ? 1 : 0);
    if (change === 'none') {
      assert.equal(restarted.tracking.watching('codex'), false);
      assert.partialDeepStrictEqual(packets[0], { firstSeenAt: at + 120_000, lastSeenAt: at + 120_000, seen: 2, checked: 2 });
    }
    restarted.service.dispose();
  });
}

for (const announced of [false, true]) {
  test(`a partial rollout survives a restart and timeout without losing its scope or first time (announced=${String(announced)})`, async t => {
    const config = await device(t);
    const accounts = ['a', 'b', 'c', 'd'].map((name, i) =>
      account({ id: `codex:private-${name}`, providerId: 'codex', primary: i === 0, configDir: path.join(config.dataDir, name) })
    );
    const packets: unknown[] = [];
    const request: typeof fetch = (_url, options) => {
      if (options?.method === 'GET') return Promise.resolve(feed({ ...announcement, scope: { ...announcement.scope, plan: 'plus' } }));
      if (typeof options?.body === 'string') {
        const body = parseJson(options.body);
        if (isObject(body) && body.event === 'observation') packets.push(body);
      }
      return Promise.resolve(new Response(null, { status: 204 }));
    };
    async function open() {
      const monitor = await createResetMonitor({ ...config, request });
      assert.ok(monitor);
      const service = await createService({
        ...monitor.options,
        settingsPath: path.join(config.dataDir, 'settings.json'),
        providers: [
          {
            id: 'codex',
            discover: () => Promise.resolve(accounts),
            fetch(profile) {
              const step = (Date.now() - at) / 120_000;
              const i = accounts.findIndex(a => a.id === profile.id);
              if (step === 4 && i === 0) return Promise.reject(new Error('timeout'));
              const refill = [1, 2, 2, 4][i];
              assert.ok(refill);
              const used = step < refill;
              return Promise.resolve({
                accountKey: profile.id,
                plan: 'plus',
                resetCredits: 2,
                completeness: 'complete',
                windows: [
                  {
                    id: 'secondary',
                    durationMinutes: 10080,
                    usedPercent: used ? 23 : 0,
                    resetsAt: new Date(at + (used ? 3_600_000 : 4_800_000)).toISOString()
                  }
                ]
              });
            }
          }
        ]
      });
      return { service, tracking: monitor.options.resetTracking };
    }
    const initial = await open();
    if (announced) assert.equal(await initial.tracking.poll(), 'current');
    for (let i = 0; i < 4; i++) {
      await initial.service.refresh();
      t.mock.timers.tick(120_000);
    }
    initial.service.dispose();
    const restarted = await open();
    await restarted.service.refresh();
    t.mock.timers.tick(120_000);
    await restarted.service.refresh();
    await restarted.tracking.deliver({ version: 17, key: createSecretKey(config.secret) });
    assert.deepEqual(config.faults.list(), []);
    assert.equal(packets.length, 2);
    const first = packets[0];
    assert.ok(isObject(first));
    const eventKey = announced ? announcement.key : null;
    assert.partialDeepStrictEqual(first, { announcement: eventKey, seen: 3, firstSeenAt: at + 120_000, lastSeenAt: at + 240_000 });
    assert.partialDeepStrictEqual(packets[1], {
      announcement: eventKey,
      seen: 4,
      firstSeenAt: at + 120_000,
      lastSeenAt: at + 480_000,
      rollout: first.rollout
    });
    assert.equal(restarted.tracking.watching('codex'), false);
    restarted.service.dispose();
  });
}
