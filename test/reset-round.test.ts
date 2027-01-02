import assert from 'node:assert/strict';
import { createHmac, generateKeySync } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { isObject, parseJson } from '../src/core/files.ts';
import { ProviderError } from '../src/core/errors.ts';
import { createService } from '../src/core/service.ts';
import { createResetHistory } from '../src/core/reset-history.ts';
import { createResetTracking } from '../src/core/reset-tracking.ts';
import type { FetchResult } from '../src/providers/types.ts';
import { parseCodexRateLimits } from '../src/providers/codex.ts';
import { parseClaudeUsage } from '../src/providers/claude.ts';
import { parseAgyUsage } from '../src/providers/antigravity.ts';
import type { AddableProviderId } from '../src/shared/catalog.ts';
import { account, tempDir } from './helpers/fixtures.ts';

const start = Date.parse('2027-01-01T01:07:23Z');
const first = start + 120_000;
const follow = first + 120_000;
const deadline = start + 3_600_000;
const key = '6cacb845-0686-445b-b9be-698fbf723cca';
const other = '5de15ac1-dbdc-4b6b-b1ed-32aa8ef27993';
const weekly = { minutes: 10080, group: null, plan: null };
const announcement = {
  key,
  platform: 'codex',
  announcedAt: first,
  expiresAt: first + 86_400_000,
  targetAt: null,
  status: 'announced',
  scope: weekly
};

function codex(id: string, used: number, resetsAt = deadline) {
  return {
    ...parseCodexRateLimits({
      rateLimits: { planType: 'plus', secondary: { usedPercent: used, windowDurationMins: 10080, resetsAt: resetsAt / 1000 } },
      rateLimitResetCredits: { availableCount: 2 }
    }),
    accountKey: id
  };
}
const spent = [codex('a', 91), codex('b', 100)];
const full = ['a', 'b'].map(id => codex(id, 0, deadline + 500_000));

async function setup(t: TestContext, platform: AddableProviderId, baseline: FetchResult[], post?: typeof fetch) {
  let now = start;
  let elapsed = 0;
  const clock = () => now;
  const dir = await tempDir(t, 'reset-round-');
  const file = path.join(dir, 'history.json');
  const state = path.join(dir, 'tracking.json');
  const history = await createResetHistory(file, clock);
  let revision = 0;
  let events: unknown[] = [];
  let offline = false;
  const reopen = () =>
    createResetTracking(state, clock, (url, options) => {
      if (options?.method === 'POST') {
        if (!post) throw new Error('Unexpected post');
        return post(url, options);
      }
      if (offline) return Promise.reject(new Error('private outage'));
      return Promise.resolve(Response.json({ epoch: 1, revision, count: events.length, events }));
    });
  const tracking = await reopen();
  const accounts = baseline.map((_, i) =>
    account({ providerId: platform, id: `${platform}:private-${String(i)}`, primary: i === 0, configDir: path.join(dir, String(i)) })
  );
  const reads: number[] = [];
  let results: (FetchResult | Error)[] = baseline;
  const errors: string[] = [];
  const service = await createService({
    onResetError(reason) {
      errors.push(reason);
    },
    settingsPath: path.join(dir, 'settings.json'),
    clock,
    resetHistory: history,
    resetTracking: tracking,
    providers: [
      {
        id: platform,
        discover: () => Promise.resolve(accounts),
        fetch(profile) {
          const index = accounts.findIndex(a => a.id === profile.id);
          reads.push(index);
          now += elapsed;
          const result = results[index];
          if (result instanceof Error) return Promise.reject(result);
          return result ? Promise.resolve(result) : Promise.reject(new Error('private failure'));
        }
      }
    ]
  });
  await service.refresh();
  async function round(at: number, input: (FetchResult | Error)[]) {
    now = at;
    reads.length = 0;
    results = input;
    await service.refresh(platform, { due: true });
    return [...reads];
  }
  async function announce(at: number, ...list: unknown[]) {
    now = at;
    events = list;
    revision++;
    return tracking.poll();
  }
  function advance(step: number) {
    elapsed = step;
  }
  async function outage(at: number) {
    now = at;
    offline = true;
    return tracking.poll();
  }
  return { round, announce, outage, tracking, reopen, file, state, errors, service, advance };
}

test('a partial routine round immediately reads the spent sibling once, then confirms both and stops across restart', async t => {
  const { round, tracking, reopen, file } = await setup(t, 'codex', spent);
  assert.deepEqual(await round(first, full), [0, 1]);
  assert.equal(tracking.nextRead('codex'), follow);
  assert.deepEqual(await round(follow - 1, full), []);
  assert.deepEqual(await round(follow, full), [0, 1]);
  assert.equal(tracking.nextRead('codex'), null);
  assert.equal((await reopen()).nextRead('codex'), null);
  const expected = {
    provider: 'codex',
    minutes: 10080,
    samples: [
      { at: start, expectedAt: deadline, credits: 2 },
      { at: first, expectedAt: deadline + 500_000, credits: 2 },
      { at: follow, expectedAt: deadline + 500_000, credits: 2 }
    ]
  };
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), [expected, expected]);
});

test('a manual credit debit does not wake the spent account', async t => {
  const { round, tracking } = await setup(t, 'codex', spent);
  assert.deepEqual(
    await round(
      first,
      full.map(r => ({ ...r, resetCredits: 1 }))
    ),
    [0]
  );
  assert.equal(tracking.nextRead('codex'), null);
});

test('an unreadable account keeps the independent anomaly alive after withdrawal until it confirms', async t => {
  const { round, tracking, announce } = await setup(t, 'codex', [...spent, codex('c', 100)]);
  await announce(first, announcement);
  await round(first, full);
  await announce(first + 1);
  assert.equal(tracking.nextRead('codex'), follow);
  const recovered = [...full, codex('c', 0, deadline + 500_000)];
  await round(follow, recovered);
  assert.equal(tracking.nextRead('codex'), follow + 120_000);
  await round(follow + 120_000, recovered);
  assert.equal(tracking.nextRead('codex'), null);
});

test('a confirmed week cannot complete a concurrent five-hour announcement or reopen after removal', async t => {
  const { round, tracking, announce, reopen } = await setup(t, 'codex', spent);
  const short = { ...announcement, key: other, scope: { ...weekly, minutes: 300 } };
  await announce(first, announcement, short);
  await round(first, full);
  await round(follow, full);
  assert.equal(tracking.nextRead('codex'), follow + 120_000);
  await announce(follow + 1, announcement);
  assert.equal(tracking.nextRead('codex'), null);
  assert.equal((await reopen()).nextRead('codex'), null);
});

function claude(used: number, plan = 'max') {
  return {
    ...parseClaudeUsage({ five_hour: null, seven_day: { utilization: used, resets_at: new Date(deadline).toISOString() } }),
    plan,
    signedInAs: `${plan}@example.com`
  };
}

const max = { ...announcement, platform: 'claude', scope: { ...weekly, plan: 'max' } };
test('only the Max account must corroborate a Max weekly Claude announcement', async t => {
  const { round, announce, tracking } = await setup(t, 'claude', [claude(70), claude(55, 'pro')]);
  await announce(first, max);
  const readings = [claude(0), claude(55, 'pro')];
  await round(first, readings);
  await round(follow, readings);
  assert.equal(tracking.nextRead('claude'), null);
});

test('withdrawal before confirmation leaves the Claude anomaly without a publishable confirmation', async t => {
  const { round, announce, tracking } = await setup(t, 'claude', [claude(70)]);
  await announce(first, max);
  await round(first, [claude(0)]);
  await announce(first + 1, { ...max, status: 'corrected' });
  await round(follow, [claude(0)]);
  assert.equal(tracking.nextRead('claude'), follow + 120_000);
});

function gemini(index: number, models: number, pro: number): FetchResult {
  const groups = ['Gemini Models', 'Gemini Pro'].map((name, i) => ({
    name,
    buckets: [{ window: 'weekly', remaining_fraction: i === 0 ? models : pro, reset_time: new Date(deadline).toISOString() }]
  }));
  return {
    plan: 'ultra',
    signedInAs: `${String(index)}@example.com`,
    completeness: 'complete',
    windows: parseAgyUsage(JSON.stringify({ status: 'SUCCESS', command: { data: { groups } } }))
  };
}

test('simultaneous Gemini groups stay separate until every affected group confirms', async t => {
  const { round, tracking } = await setup(t, 'antigravity', [gemini(1, 0.2, 0.2), gemini(2, 0, 0)]);
  const mixed = [gemini(1, 1, 1), gemini(2, 1, 0)];
  await round(first, mixed);
  await round(follow, mixed);
  assert.equal(tracking.nextRead('antigravity'), follow + 120_000);
  const both = [gemini(1, 1, 1), gemini(2, 1, 1)];
  await round(follow + 120_000, both);
  await round(follow + 240_000, both);
  assert.equal(tracking.nextRead('antigravity'), null);
});

test('a single Claude refill cannot choose between overlapping Max announcements', async t => {
  const { round, announce, tracking } = await setup(t, 'claude', [claude(70)]);
  await announce(first, max, { ...max, key: other });
  await round(first, [claude(0)]);
  await round(follow, [claude(0)]);
  assert.equal(tracking.nextRead('claude'), follow + 120_000);
  await announce(follow + 1, max);
  await round(follow + 120_000, [claude(0)]);
  assert.equal(tracking.nextRead('claude'), null);
});

test('a late list can match an earlier first reading, but a later announcement cannot claim it', async t => {
  const { round, announce, tracking } = await setup(t, 'claude', [claude(70)]);
  await round(first, [claude(0)]);
  await announce(first + 1, { ...max, announcedAt: first + 1, expiresAt: first + 86_400_001 });
  await round(follow, [claude(0)]);
  assert.equal(tracking.nextRead('claude'), follow + 120_000);
  await announce(follow + 1, max);
  await round(follow + 120_000, [claude(0)]);
  assert.equal(tracking.nextRead('claude'), null);
});

test('a failed schedule write retains the first signal for a later round and does not prevent history or quota updates', async t => {
  const { round, tracking, file, state, errors, service } = await setup(t, 'codex', spent);
  await fs.rename(state, `${state}.saved`);
  await fs.mkdir(state);
  await round(first, full);
  assert.deepEqual(errors, ['tracking']);
  assert.equal(service.snapshot().providers[0]?.fetchedAt, new Date(first).toISOString());
  assert.ok((await fs.readFile(file, 'utf8')).includes(String(first)));
  await fs.rmdir(state);
  await fs.rename(`${state}.saved`, state);
  await round(follow, full);
  assert.equal(tracking.nextRead('codex'), null);
  assert.ok((await fs.readFile(state, 'utf8')).includes(String(first)));
});

test('a failed confirmation write is retried without disclosing the storage path', async t => {
  const { round, tracking, state, errors } = await setup(t, 'codex', spent);
  await round(first, full);
  await fs.rename(state, `${state}.saved`);
  await fs.mkdir(state);
  await round(follow, full);
  assert.deepEqual(errors, ['tracking']);
  assert.equal(tracking.nextRead('codex'), follow + 120_000);
  await fs.rmdir(state);
  await fs.rename(`${state}.saved`, state);
  await round(follow + 120_000, full);
  assert.equal(tracking.nextRead('codex'), null);
});

test('a failed history save leaves the normal provider status current and reports no private fields', async t => {
  const { round, file, errors, service } = await setup(t, 'codex', spent);
  await fs.rename(file, `${file}.saved`);
  await fs.mkdir(file);
  await round(first, []);
  assert.deepEqual(errors, ['history']);
  assert.equal(service.snapshot().providers[0]?.status, 'stale');
});

test('a previously measured weekly limit missing from the current response remains unchecked', async t => {
  const { round, tracking } = await setup(t, 'codex', [...spent, codex('c', 99)]);
  const short = { ...codex('c', 70), windows: [{ id: 'codex:primary', durationMinutes: 300, usedPercent: 70 }] };
  await round(first, [...full, short]);
  await round(follow, [...full, short]);
  assert.equal(tracking.nextRead('codex'), follow + 120_000);
});

test('a locally completed event in the current list cannot block a later reset of the same limit', async t => {
  const { round, announce, tracking } = await setup(t, 'claude', [claude(70)]);
  await announce(first, max);
  await round(first, [claude(0)]);
  await round(follow, [claude(0)]);
  assert.equal(tracking.nextRead('claude'), null);
  await round(follow + 120_000, [claude(55)]);
  const later = follow + 240_000;
  await announce(later, max, { ...max, key: other, announcedAt: later, expiresAt: later + 86_400_000 });
  await round(later, [claude(0)]);
  assert.equal(tracking.nextRead('claude'), later + 120_000);
  await round(later + 120_000, [claude(0)]);
  assert.equal(tracking.nextRead('claude'), null);
});

test('another account in the same unresolved rollout cannot extend its original 24-hour window', async t => {
  const { round, tracking } = await setup(t, 'codex', [...spent, codex('c', 88)]);
  const partial = [codex('a', 0, deadline + 500_000), codex('b', 100), codex('c', 88)];
  await round(first, partial);
  const later = [...full, codex('c', 88)];
  await round(follow, later);
  await round(follow + 120_000, later);
  const end = first + 86_400_000;
  await round(end, later);
  assert.equal(tracking.watching('codex'), false);
});

test('different response times in a batch cannot slide the next deadline beyond the first anomaly', async t => {
  const { round, tracking, advance } = await setup(t, 'codex', spent);
  advance(3200);
  await round(first, full);
  assert.equal(tracking.nextRead('codex'), follow + 3200);
});

const device = { version: 27, key: generateKeySync('hmac', { length: 256 }) };
const observed = {
  event: 'observation',
  platform: 'codex',
  announcement: null,
  at: follow,
  firstSeenAt: first,
  lastSeenAt: first,
  seen: 2,
  checked: 2,
  unused: 0,
  unchecked: 0
};

async function receiver(t: TestContext, ...codes: number[]) {
  const attempts: unknown[] = [];
  const packets: { body: string; headers: Record<string, string> }[] = [];
  const allPackets: typeof packets = [];
  const checkCodes: number[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      body += chunk;
    });
    req.on('end', () => {
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) if (typeof value === 'string') headers.set(name, value);
      const packet = { body, headers: Object.fromEntries(headers) };
      allPackets.push(packet);
      const entry = parseJson(body);
      const observation = isObject(entry) && entry.event === 'observation';
      if (observation) packets.push(packet);
      attempts.push([req.method, req.url]);
      const status = (observation ? codes : checkCodes).shift() ?? 204;
      if (!status) {
        res.destroy();
        return;
      }
      res.writeHead(status, { location: '/unexpected' });
      res.end('private@example.com');
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const post: typeof fetch = (url, options) => {
    attempts.push([url, options?.credentials, options?.redirect, options?.cache, options?.signal instanceof AbortSignal]);
    return fetch(`http://127.0.0.1:${addr.port}${new URL(url instanceof Request ? url.url : url).pathname}`, options);
  };
  t.after(() => {
    assert.doesNotMatch(JSON.stringify(allPackets), /private|account|email|percent|example.com|plus|credits|cookie|authorization|@/i);
    assert.ok(!JSON.stringify(allPackets).includes(device.key.export().toString('hex')));
    for (const { body, headers } of allPackets) {
      const input = [
        'POST',
        '/api/v1/measurements',
        headers['x-reset-version'],
        headers['x-reset-time'],
        headers['x-reset-nonce'],
        body
      ].join('\n');
      assert.equal(headers['x-reset-signature'], createHmac('sha256', device.key).update(input).digest('hex'));
    }
  });
  return { post, attempts, packets, allPackets, checkCodes };
}

test('a confirmed reset and completion survive a restart together, with a signed aggregate as the only payload', async t => {
  const { post, packets, attempts } = await receiver(t);
  const { round, tracking, reopen, state } = await setup(t, 'codex', spent, post);
  await round(first, full);
  assert.equal(await tracking.deliver(device), 'current');
  assert.deepEqual(packets, []);
  await round(follow, full);
  const saved = await fs.readFile(state, 'utf8');
  assert.doesNotMatch(saved, /private|percent|account|plus|email|credits|signature|nonce|secret/i);
  const restarted = await reopen();
  assert.equal(restarted.nextRead('codex'), null);
  assert.deepEqual(await Promise.all([restarted.deliver(device), restarted.deliver(device)]), ['current', 'current']);
  assert.equal(await (await reopen()).deliver(device), 'current');
  assert.deepEqual(
    attempts,
    Array.from({ length: 6 }, () => [
      ['https://resetlanded.com/api/v1/measurements', 'omit', 'error', 'no-store', true],
      ['POST', '/api/v1/measurements']
    ]).flat()
  );
  const [packet] = packets;
  assert.ok(packet);
  const { body, headers } = packet;
  const parsed: unknown = JSON.parse(body);
  assert.ok(parsed && typeof parsed === 'object' && 'rollout' in parsed && typeof parsed.rollout === 'string');
  assert.match(parsed.rollout, /^[a-f0-9-]{36}$/);
  assert.deepEqual(parsed, { ...observed, rollout: parsed.rollout });
  assert.ok(saved.includes(body));
  assert.equal(headers['content-type'], 'application/json');
  assert.equal(headers['x-reset-version'], '27');
  assert.equal(headers['x-reset-time'], String(follow));
  const nonce = headers['x-reset-nonce'];
  assert.ok(nonce);
  assert.match(nonce, /^[a-f0-9-]{36}$/);
  const input = ['POST', '/api/v1/measurements', '27', String(follow), nonce, body].join('\n');
  assert.equal(headers['x-reset-signature'], createHmac('sha256', device.key).update(input).digest('hex'));
  assert.doesNotMatch(JSON.stringify(headers), /cookie|authorization|account|percent|private|@/i);
  assert.ok(!JSON.stringify(headers).includes(device.key.export().toString('hex')));
});

for (const code of [0, 307, 429, 503]) {
  test(`delivery failure ${String(code)} retains the exact observation across restart and signs it again`, async t => {
    const { post, packets } = await receiver(t, code);
    const { round, tracking, reopen, announce } = await setup(t, 'codex', spent, post);
    await announce(first, announcement);
    await round(first, full);
    await round(follow, full);
    assert.equal(await tracking.deliver(device), 'interrupted');
    assert.equal(await tracking.deliver(device), 'interrupted');
    assert.equal(packets.length, 1);
    await announce(follow + 600_000, announcement);
    assert.equal(await (await reopen()).deliver(device), 'current');
    assert.equal(packets.length, 2);
    const [a, b] = packets;
    assert.ok(a && b);
    assert.equal(a.body, b.body);
    const retry = parseJson(b.body);
    assert.ok(isObject(retry));
    assert.equal(retry.announcement, key);
    assert.equal(retry.at, follow);
    assert.equal(b.headers['x-reset-time'], String(follow + 600_000));
    assert.notEqual(a.headers['x-reset-nonce'], b.headers['x-reset-nonce']);
    assert.notEqual(a.headers['x-reset-signature'], b.headers['x-reset-signature']);
  });
}

test('revoked signing credentials stop delivery until a restart with a new version', async t => {
  const { post, packets } = await receiver(t, 403);
  const { round, tracking, reopen, announce } = await setup(t, 'codex', spent, post);
  await round(first, full);
  await round(follow, full);
  assert.equal(await tracking.deliver(device), 'blocked');
  await announce(follow + 600_000);
  assert.equal(await tracking.deliver(device), 'blocked');
  assert.equal(packets.length, 1);
  assert.equal(await (await reopen()).deliver({ ...device, version: 28 }), 'current');
  assert.equal(packets[1]?.headers['x-reset-version'], '28');
});

test('a later Claude correction cancels a pending retry even after restart', async t => {
  const { post, packets } = await receiver(t, 503);
  const { round, tracking, reopen, announce } = await setup(t, 'claude', [claude(75)], post);
  await announce(first, max);
  await round(first, [claude(0)]);
  await round(follow, [claude(0)]);
  assert.equal(await tracking.deliver(device), 'interrupted');
  await announce(follow + 120_000, { ...max, status: 'corrected' });
  assert.equal(await (await reopen()).deliver(device), 'current');
  assert.equal(packets.length, 1);
  assert.doesNotMatch(JSON.stringify(packets), /example.com|max|private|account|percent/i);
});

test('partial and completed counts share a rollout and a delayed response cannot erase the update', async t => {
  const waiting = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<undefined>();
  const bodies: string[] = [];
  const { round, tracking, reopen } = await setup(t, 'codex', [...spent, codex('c', 95)], (_url, options) => {
    if (typeof options?.body !== 'string') throw new Error('Expected JSON text');
    const entry = parseJson(options.body);
    if (isObject(entry) && entry.event !== 'observation') return Promise.resolve(new Response(null, { status: 204 }));
    bodies.push(options.body);
    started.resolve(undefined);
    return bodies.length === 1 ? waiting.promise : Promise.resolve(new Response(null, { status: 204 }));
  });
  await round(first, [...full, codex('c', 95)]);
  const all = [...full, codex('c', 0, deadline + 500_000)];
  await round(follow, all);
  const sending = tracking.deliver(device);
  await started.promise;
  await round(follow + 120_000, all);
  waiting.resolve(new Response(null, { status: 204 }));
  await sending;
  await (await reopen()).deliver(device);
  const [a, b] = bodies;
  assert.ok(a && b);
  const initial = parseJson(a);
  assert.ok(isObject(initial));
  const { rollout } = initial;
  assert.deepEqual(
    bodies.map(body => parseJson(body)),
    [
      { ...observed, rollout, checked: 3 },
      { ...observed, rollout, at: follow + 120_000, lastSeenAt: follow, seen: 3, checked: 3 }
    ]
  );
});

test('an unexpected private field in a stored observation cannot reach the network or an error message', async t => {
  const { round, reopen, state } = await setup(t, 'codex', spent);
  await round(first, full);
  await round(follow, full);
  const saved = await fs.readFile(state, 'utf8');
  await fs.writeFile(state, saved.replace('"seen":2', '"seen":2,"email":"private@example.com"'));
  await assert.rejects(reopen(), { message: 'Invalid reset tracking state' });
});

test('a generic endpoint removal is not a durable acknowledgement of an unannounced observation', async t => {
  const { post, packets } = await receiver(t, 410);
  const { round, tracking, reopen } = await setup(t, 'codex', spent, post);
  await round(first, full);
  await round(follow, full);
  assert.equal(await tracking.deliver(device), 'blocked');
  assert.equal(await (await reopen()).deliver(device), 'current');
  assert.equal(packets.length, 2);
  assert.equal(packets[0]?.body, packets[1]?.body);
});

test('a transient outage backs off between attempts and an unchanged partial observation is sent only once', async t => {
  const { post, packets } = await receiver(t, 503, 503);
  const { round, tracking, announce } = await setup(t, 'codex', [...spent, codex('c', 60)], post);
  const partial = [...full, codex('c', 60)];
  await round(first, partial);
  await round(follow, partial);
  assert.equal(await tracking.deliver(device), 'interrupted');
  await announce(follow + 60_000);
  assert.equal(await tracking.deliver(device), 'interrupted');
  await round(follow + 120_000, partial);
  await announce(follow + 179_999);
  assert.equal(await tracking.deliver(device), 'interrupted');
  assert.equal(packets.length, 2);
  await announce(follow + 180_000);
  assert.equal(await tracking.deliver(device), 'current');
  assert.equal(packets.length, 3);
  assert.equal(new Set(packets.map(p => p.body)).size, 1);
});

test('a queued Claude observation expires before first delivery even without another list fetch', async t => {
  const { post, packets } = await receiver(t);
  const { round, tracking, announce, reopen } = await setup(t, 'claude', [claude(70)], post);
  await announce(first, max);
  await round(first, [claude(0)]);
  await round(follow, [claude(0)]);
  await round(max.expiresAt, []);
  assert.equal(await tracking.deliver(device), 'current');
  await (await reopen()).deliver(device);
  assert.deepEqual(packets, []);
});

test('delivery refuses a malformed device version or short signing key without losing the observation', async t => {
  const { post, packets, allPackets } = await receiver(t);
  const { round, tracking } = await setup(t, 'codex', spent, post);
  await round(first, full);
  await round(follow, full);
  assert.equal(await tracking.deliver({ ...device, version: -1 }), 'blocked');
  assert.equal(await tracking.deliver({ ...device, key: generateKeySync('hmac', { length: 128 }) }), 'blocked');
  assert.deepEqual(allPackets, []);
  assert.equal(await tracking.deliver(device), 'current');
  assert.equal(packets.length, 1);
});

test('simultaneously confirmed Gemini groups have distinct anonymous rollout keys', async t => {
  const { post, packets } = await receiver(t);
  const { round, tracking } = await setup(t, 'antigravity', [gemini(1, 0.2, 0.4), gemini(2, 0.6, 0.8)], post);
  const all = [gemini(1, 1, 1), gemini(2, 1, 1)];
  await round(first, all);
  await round(follow, all);
  assert.equal(await tracking.deliver(device), 'current');
  const rollouts = new Set<string>();
  for (const { body } of packets) {
    const entry = parseJson(body);
    assert.ok(isObject(entry) && typeof entry.rollout === 'string');
    assert.deepEqual(entry, { ...observed, platform: 'antigravity', rollout: entry.rollout });
    rollouts.add(entry.rollout);
  }
  assert.equal(rollouts.size, 2);
});

test('late plan-specific Claude announcements split simultaneous candidates into distinct rollouts', async t => {
  const { post, packets } = await receiver(t);
  const { round, tracking, announce } = await setup(t, 'claude', [claude(70), claude(80, 'pro')], post);
  const both = [claude(0), claude(0, 'pro')];
  await round(first, both);
  await announce(first + 1, max, { ...max, key: other, scope: { ...weekly, plan: 'pro' } });
  await round(follow, both);
  assert.equal(await tracking.deliver(device), 'current');
  const rollouts = new Map<string, string>();
  for (const { body } of packets) {
    const entry = parseJson(body);
    assert.ok(isObject(entry) && typeof entry.announcement === 'string' && typeof entry.rollout === 'string');
    rollouts.set(entry.announcement, entry.rollout);
  }
  assert.deepEqual(new Set(rollouts.keys()), new Set([key, other]));
  assert.notEqual(rollouts.get(key), rollouts.get(other));
});

const initialCheck = {
  event: 'check',
  platform: 'codex',
  at: start,
  lastSuccessAt: start,
  nextCheckAt: first,
  checked: 2,
  unchecked: 0
};

test('one signed check joins both batches, skips a cached poll and restores routine timing after confirmation', async t => {
  const { post, allPackets: packets } = await receiver(t);
  const { round, reopen, advance } = await setup(t, 'codex', spent, post);
  advance(3200);
  await round(first, full);
  await round(follow, full);
  advance(0);
  await round(follow + 3200, full);
  assert.equal(await (await reopen()).deliver(device), 'current');
  assert.deepEqual(
    packets.map(p => parseJson(p.body)).filter(p => isObject(p) && p.event !== 'observation'),
    [
      initialCheck,
      { event: 'frequent', platform: 'codex', at: first + 6400, nextCheckAt: follow + 3200 },
      { ...initialCheck, at: first + 6400, lastSuccessAt: first + 6400, nextCheckAt: follow + 3200 },
      { event: 'routine', platform: 'codex', at: follow + 3200, nextCheckAt: follow + 120_000 },
      { ...initialCheck, at: follow + 3200, lastSuccessAt: follow + 3200, nextCheckAt: follow + 120_000 }
    ]
  );
});

test('a spent sibling waiting for its regular read is neither a new success nor a failed attempt', async t => {
  const { post, allPackets: packets } = await receiver(t);
  const { round, tracking } = await setup(t, 'codex', spent, post);
  await round(first, [codex('a', 88)]);
  await round(follow, []);
  await round(follow + 120_000, [codex('a', 66)]);
  await tracking.deliver(device);
  assert.deepEqual(
    packets.map(p => parseJson(p.body)),
    [
      initialCheck,
      { ...initialCheck, at: first, lastSuccessAt: first, nextCheckAt: follow, checked: 1 },
      { ...initialCheck, at: follow, lastSuccessAt: first, nextCheckAt: follow + 120_000, checked: 0, unchecked: 1 },
      { ...initialCheck, at: follow + 120_000, lastSuccessAt: follow + 120_000, nextCheckAt: follow + 240_000, checked: 1 }
    ]
  );
});

test('only complete measured limits count, with no invented first success or cached success on failure', async t => {
  const { post, allPackets: packets } = await receiver(t);
  const { round, tracking } = await setup(
    t,
    'codex',
    [
      { ...codex('a', 88), completeness: 'partial' },
      { windows: [], completeness: 'complete', status: 'no_limits_reported' },
      { ...codex('c', 90), windows: [{ id: 'unknown', durationMinutes: 10080 }] }
    ],
    post
  );
  await round(first, [codex('a', 88)]);
  await round(follow, []);
  await tracking.deliver(device);
  assert.deepEqual(
    packets.map(p => parseJson(p.body)),
    [
      { ...initialCheck, checked: 0, unchecked: 3, lastSuccessAt: null },
      { ...initialCheck, at: first, checked: 1, unchecked: 2, lastSuccessAt: first, nextCheckAt: follow },
      { ...initialCheck, at: follow, checked: 0, unchecked: 3, lastSuccessAt: first, nextCheckAt: follow + 120_000 }
    ]
  );
});

test('an interval change, announcement and withdrawal update the schedule without crediting another read', async t => {
  const { post, allPackets: packets } = await receiver(t);
  const { announce, tracking, service } = await setup(t, 'codex', spent, post);
  await announce(start + 52_000);
  await service.updateSettings({ intervalSeconds: 600 });
  await announce(first, announcement);
  await announce(first + 500, announcement);
  await announce(first + 1000);
  await tracking.deliver(device);
  assert.deepEqual(
    packets.map(p => parseJson(p.body)),
    [
      initialCheck,
      { event: 'routine', platform: 'codex', at: start + 52_000, nextCheckAt: start + 652_000 },
      { event: 'frequent', platform: 'codex', at: first, nextCheckAt: first },
      { event: 'routine', platform: 'codex', at: first + 1000, nextCheckAt: start + 652_000 }
    ]
  );
});

test('a custom daily wait ends at the first regular poll after an earlier reported reset', async t => {
  const { post, allPackets: packets } = await receiver(t);
  const { service, tracking } = await setup(t, 'codex', [codex('a', 91, start + 310_000)], post);
  const accounts = service.snapshot().settings.accounts.map(a => ({ ...a, readEveryMinutes: 1440 }));
  await service.updateSettings({ accounts });
  await tracking.deliver(device);
  assert.deepEqual(
    packets.map(p => parseJson(p.body)),
    [
      { ...initialCheck, checked: 1 },
      { event: 'routine', platform: 'codex', at: start, nextCheckAt: start + 360_000 }
    ]
  );
});

test('Claude check delivery survives a missing announcement and a transient failure without advancing its clocks', async t => {
  const { post, allPackets: packets, checkCodes } = await receiver(t);
  checkCodes.push(503);
  const { announce, tracking, reopen } = await setup(t, 'claude', [claude(82)], post);
  assert.equal(await tracking.deliver(device), 'interrupted');
  await announce(first + 13_000);
  assert.equal(await (await reopen()).deliver(device), 'current');
  assert.deepEqual(
    packets.map(p => parseJson(p.body)),
    Array(2).fill({ ...initialCheck, platform: 'claude', checked: 1 })
  );
  assert.notEqual(packets[0]?.headers['x-reset-signature'], packets[1]?.headers['x-reset-signature']);
});

for (const [reason, change] of [
  ['private data', { email: 'private@example.com' }],
  ['success after the round', { lastSuccessAt: start + 1 }],
  ['missing success', { lastSuccessAt: null }],
  ['fractional count', { unchecked: 1.2 }],
  ['negative count', { checked: -1 }],
  ['empty check', { checked: 0 }],
  ['next control before the check', { nextCheckAt: start - 1 }],
  ['next control beyond 28 hours', { nextCheckAt: start + 100_800_001 }],
  ['unknown event', { event: 'bogus' }]
] as const) {
  test(`a stored check with ${reason} cannot be delivered`, async t => {
    const { state, reopen } = await setup(t, 'codex', spent);
    await fs.writeFile(state, JSON.stringify({ list: null, watches: [], outbox: [{ ...initialCheck, ...change }] }));
    await assert.rejects(reopen(), { message: 'Invalid reset tracking state' });
  });
}

test('a failed second batch cannot advance the successful timestamp to the end of the round', async t => {
  const { post, allPackets } = await receiver(t);
  const { round, advance, tracking } = await setup(t, 'codex', spent, post);
  advance(1700);
  await round(first, [codex('a', 0, deadline + 500_000)]);
  await tracking.deliver(device);
  assert.deepEqual(parseJson(allPackets.at(-1)?.body ?? ''), {
    ...initialCheck,
    at: first + 3400,
    lastSuccessAt: first + 1700,
    nextCheckAt: follow + 1700,
    checked: 1,
    unchecked: 1
  });
});

test('a rate-limited sibling stays unchecked in the next all-account round without a second request', async t => {
  const { post, allPackets } = await receiver(t);
  const { announce, round, tracking } = await setup(t, 'codex', spent, post);
  await announce(first, announcement);
  await round(first, [codex('a', 80), new ProviderError('rate_limited', { retryAfterSeconds: 180 })]);
  assert.deepEqual(await round(follow, spent), [0]);
  await tracking.deliver(device);
  assert.deepEqual(parseJson(allPackets.at(-1)?.body ?? ''), {
    ...initialCheck,
    at: follow,
    lastSuccessAt: follow,
    nextCheckAt: follow + 120_000,
    checked: 1,
    unchecked: 1
  });
});

test('a list outage cannot extend frequent monitoring after expiry', async t => {
  const { post, allPackets } = await receiver(t);
  const { announce, outage, tracking } = await setup(t, 'codex', spent, post);
  await announce(first, announcement);
  assert.equal(await outage(announcement.expiresAt), 'interrupted');
  await tracking.deliver(device);
  assert.deepEqual(parseJson(allPackets.at(-1)?.body ?? ''), {
    event: 'routine',
    platform: 'codex',
    at: announcement.expiresAt,
    nextCheckAt: announcement.expiresAt + 120_000
  });
});

test('a hidden tool and duplicate profiles do not create extra successful checks', async t => {
  const { post, allPackets } = await receiver(t);
  const { tracking, service, round, announce } = await setup(t, 'codex', [codex('a', 86), codex('a', 86)], post);
  await service.updateSettings({ hiddenProviders: ['codex'] });
  await announce(first, announcement);
  await round(first, full);
  await tracking.deliver(device);
  assert.deepEqual(
    allPackets.map(p => parseJson(p.body)),
    [{ ...initialCheck, checked: 1 }]
  );
});

test('a stale window in a complete response does not prove a working quota read', async t => {
  const { post, allPackets } = await receiver(t);
  const input = codex('a', 70);
  const { tracking } = await setup(t, 'codex', [{ ...input, windows: input.windows.map(w => ({ ...w, stale: true })) }], post);
  await tracking.deliver(device);
  assert.deepEqual(
    allPackets.map(p => parseJson(p.body)),
    [{ ...initialCheck, checked: 0, unchecked: 1, lastSuccessAt: null }]
  );
});

test('a failed first round after restart keeps the last delivered success on disk', async t => {
  const { post, allPackets } = await receiver(t);
  const { tracking, service, reopen, announce, file } = await setup(t, 'codex', spent, post);
  await tracking.deliver(device);
  const accounts = service.snapshot().settings.accounts;
  service.dispose();
  await announce(first);
  const restarted = await reopen();
  const clock = () => first;
  const replacement = await createService({
    clock,
    settingsPath: path.join(path.dirname(file), 'settings.json'),
    resetHistory: await createResetHistory(file, clock),
    resetTracking: restarted,
    providers: [{ id: 'codex', discover: () => Promise.resolve(accounts), fetch: () => Promise.reject(new Error('private failure')) }]
  });
  await replacement.refresh();
  await restarted.deliver(device);
  assert.deepEqual(parseJson(allPackets.at(-1)?.body ?? ''), {
    ...initialCheck,
    at: first,
    nextCheckAt: follow,
    checked: 0,
    unchecked: 2
  });
});

test('unrelated preference changes cannot postpone an overdue check', async t => {
  const { post, allPackets } = await receiver(t);
  const { announce, service, tracking } = await setup(t, 'codex', spent, post);
  await announce(first + 31_000);
  await service.updateSettings({ pinned: !service.snapshot().settings.pinned });
  await tracking.deliver(device);
  assert.deepEqual(
    allPackets.map(p => parseJson(p.body)),
    [initialCheck]
  );
});

test('restarting the desktop interval after wake moves the next planned poll, without a fresh quota success', async t => {
  const { post, allPackets } = await receiver(t);
  const { announce, tracking, service } = await setup(t, 'codex', spent, post);
  await announce(start + 14_000);
  await service.pollStarted();
  await tracking.deliver(device);
  assert.deepEqual(
    allPackets.map(packet => parseJson(packet.body)),
    [initialCheck, { event: 'routine', platform: 'codex', at: start + 14_000, nextCheckAt: start + 134_000 }]
  );
});

test('a shutdown cancellation never creates a false outage in the durable queue', async t => {
  const { post, allPackets } = await receiver(t);
  const { tracking, service } = await setup(t, 'codex', spent, post);
  const pending = service.refresh();
  service.dispose();
  await pending;
  await tracking.deliver(device);
  assert.deepEqual(
    allPackets.map(packet => parseJson(packet.body)),
    [initialCheck]
  );
});

test('a queued hidden platform does not block another platform or lose its own check', async t => {
  const { post, allPackets } = await receiver(t);
  const { service, tracking, file } = await setup(t, 'codex', spent, post);
  service.dispose();
  const clock = () => start;
  const other = await createService({
    clock,
    settingsPath: path.join(path.dirname(file), 'settings.json'),
    resetHistory: await createResetHistory(file, clock),
    resetTracking: tracking,
    providers: [{ id: 'claude', discover: () => Promise.resolve([account()]), fetch: () => Promise.resolve(claude(70)) }]
  });
  await other.refresh();
  await tracking.deliver(device, platform => platform !== 'codex');
  const visible = { ...initialCheck, platform: 'claude', checked: 1 };
  assert.deepEqual(
    allPackets.map(packet => parseJson(packet.body)),
    [visible]
  );
  await tracking.deliver(device);
  assert.deepEqual(
    allPackets.map(packet => parseJson(packet.body)),
    [visible, initialCheck]
  );
});

test('two later refills cannot also complete an earlier rollout while the second announcement is ambiguous', async t => {
  const { post, packets } = await receiver(t);
  const { round, announce, tracking } = await setup(t, 'codex', [...spent, codex('c', 85)], post);
  await announce(first, announcement);
  const one = [codex('a', 0, deadline + 500_000), codex('b', 100), codex('c', 85)];
  await round(first, one);
  await round(follow, one);
  const later = follow + 120_000;
  const second = { ...announcement, key: other, announcedAt: later, expiresAt: later + 86_400_000 };
  await announce(later, announcement, second);
  const all = [...full, codex('c', 0, deadline + 500_000)];
  await round(later, all);
  await round(later + 120_000, all);
  await tracking.deliver(device);
  assert.deepEqual(
    packets.map(p => parseJson(p.body)),
    []
  );
  await announce(later + 180_000, second);
  await round(later + 240_000, all);
  await tracking.deliver(device);
  assert.equal(packets.length, 1);
  const packet = parseJson(packets[0]?.body ?? '');
  assert.ok(isObject(packet));
  assert.deepEqual(packet, {
    ...observed,
    rollout: packet.rollout,
    announcement: other,
    firstSeenAt: later,
    lastSeenAt: later,
    at: later + 240_000,
    checked: 2,
    unused: 1
  });
});

test('adding a target does not discard an undelivered Claude confirmation', async t => {
  const { post, packets } = await receiver(t);
  const { round, announce, tracking } = await setup(t, 'claude', [claude(70)], post);
  await announce(first, max);
  await round(first, [claude(0)]);
  await round(follow, [claude(0)]);
  await announce(follow + 1, { ...max, targetAt: follow, expiresAt: follow + 86_400_000 });
  await tracking.deliver(device);
  assert.equal(packets.length, 1);
  assert.equal(tracking.nextRead('claude'), null);
});

test('resolving an overlap in favor of the first announcement closes the shared candidate watch', async t => {
  const { post, packets } = await receiver(t);
  const { round, announce, tracking } = await setup(t, 'codex', spent, post);
  await announce(first, announcement);
  const one = [codex('a', 0, deadline + 500_000), codex('b', 100)];
  await round(first, one);
  await round(follow, one);
  const later = follow + 120_000;
  await announce(later, announcement, { ...announcement, key: other, announcedAt: later, expiresAt: later + 86_400_000 });
  await round(later, full);
  await round(later + 120_000, full);
  await announce(later + 180_000, announcement);
  await round(later + 240_000, full);
  await tracking.deliver(device);
  assert.equal(packets.length, 1);
  assert.equal(tracking.nextRead('codex'), null);
});

for (const proFirst of [false, true]) {
  test(`narrowing a rollout replaces the broader count under the same key (Pro first=${String(proFirst)})`, async t => {
    const { post, packets } = await receiver(t);
    const waiting = { ...codex('d', 60), plan: 'pro' };
    function roster(plus: FetchResult[], pro: FetchResult) {
      return proFirst ? [pro, ...plus, waiting] : [...plus, pro, waiting];
    }
    const baseline = roster(spent, { ...codex('c', 70), plan: 'pro' });
    const readings = roster(full, { ...codex('c', 0, deadline + 500_000), plan: 'pro' });
    const { round, announce, tracking } = await setup(t, 'codex', baseline, post);
    assert.equal(await announce(first, announcement), 'current');
    await round(first, readings);
    await round(follow, readings);
    assert.equal(await tracking.deliver(device), 'current');
    const initial = parseJson(packets[0]?.body ?? '');
    assert.ok(isObject(initial));
    assert.partialDeepStrictEqual(initial, { announcement: key, seen: 3, checked: 4 });
    assert.equal(await announce(follow + 1, { ...announcement, scope: { ...weekly, plan: 'plus' } }), 'current');
    await round(follow + 120_000, readings);
    assert.equal(await tracking.deliver(device), 'current');
    assert.deepEqual(
      packets.slice(1).map(p => parseJson(p.body)),
      [{ ...observed, rollout: initial.rollout, announcement: key, at: follow + 120_000 }]
    );
  });
}

for (const offline of [false, true]) {
  test(`expiry alone cannot assign an ambiguous refill to the announcement targeting the next day (offline=${String(offline)})`, async t => {
    const { post, packets } = await receiver(t);
    const { round, announce, tracking, outage } = await setup(t, 'codex', spent, post);
    const targetAt = Date.parse('2027-01-02T12:00:00Z');
    const second = { ...announcement, key: other, announcedAt: follow, targetAt, expiresAt: targetAt + 86_400_000 };
    assert.equal(await announce(first, announcement), 'current');
    assert.equal(await announce(follow, announcement, second), 'current');
    const refill = follow + 300_000;
    const readings = ['a', 'b'].map(id => codex(id, 0, refill + 604_800_000));
    await round(refill, readings);
    await round(refill + 120_000, readings);
    assert.equal(await tracking.deliver(device), 'current');
    assert.equal(packets.length, 0);
    const later = announcement.expiresAt + 60_000;
    if (offline) assert.equal(await outage(later), 'interrupted');
    else assert.equal(await announce(later, second), 'current');
    assert.deepEqual(await round(later, readings), [0, 1]);
    assert.equal(await tracking.deliver(device), 'current');
    assert.deepEqual(
      packets.map(p => parseJson(p.body)),
      []
    );
  });
}

test('a plan correction removes the obsolete undelivered aggregate before another delivery attempt', async t => {
  const { post, packets } = await receiver(t);
  const waiting = { ...codex('d', 60), plan: 'pro' };
  const { round, announce, tracking } = await setup(t, 'codex', [...spent, waiting], post);
  await announce(first, announcement);
  await round(first, [...full, waiting]);
  await round(follow, [...full, waiting]);
  await announce(follow + 1, { ...announcement, scope: { ...weekly, plan: 'plus' } });
  await tracking.deliver(device);
  assert.equal(packets.length, 0);
  await round(follow + 120_000, [...full, waiting]);
  await tracking.deliver(device);
  assert.partialDeepStrictEqual(parseJson(packets[0]?.body ?? ''), { announcement: key, seen: 2, checked: 2 });
});

test('an undelivered weekly count survives a scope correction from all windows to weekly only', async t => {
  const { post, packets } = await receiver(t);
  const waiting = codex('c', 60);
  const { round, announce, tracking } = await setup(t, 'codex', [...spent, waiting], post);
  await announce(first, { ...announcement, scope: { ...weekly, minutes: null } });
  await round(first, [...full, waiting]);
  await round(follow, [...full, waiting]);
  await announce(follow + 1, announcement);
  await round(follow + 120_000, [...full, waiting]);
  await tracking.deliver(device);
  assert.equal(packets.length, 1);
  assert.partialDeepStrictEqual(parseJson(packets[0]?.body ?? ''), { announcement: key, seen: 2, checked: 3 });
});
