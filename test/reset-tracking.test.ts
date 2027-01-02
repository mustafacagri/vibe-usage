import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { createResetTracking } from '../src/core/reset-tracking.ts';
import { tempDir } from './helpers/fixtures.ts';

const start = Date.parse('2027-01-01T01:10:43.000Z');
const day = 86_400_000;
const event = {
  key: '6cacb845-0686-445b-b9be-698fbf723cca',
  platform: 'codex',
  scope: { minutes: 10080, group: null, plan: null },
  status: 'announced',
  announcedAt: start,
  targetAt: null,
  expiresAt: start + day
} as const;
const second = { ...event, key: '5de15ac1-dbdc-4b6b-b1ed-32aa8ef27993' };
const distant = { ...event, targetAt: start + 2 * day, expiresAt: start + 3 * day };

function feed(epoch: number, revision: number, events: unknown[]) {
  return { epoch, revision, count: events.length, events };
}

async function setup(t: TestContext) {
  const file = path.join(await tempDir(t, 'tracking-'), 'state.json');
  let now = start;
  let answer: unknown = feed(1, 42, [event]);
  const open = () =>
    createResetTracking(
      file,
      () => now,
      () => {
        if (answer instanceof Error) return Promise.reject(answer);
        return Promise.resolve(answer instanceof Response ? answer : Response.json(answer));
      }
    );
  function advance(ms: number) {
    now = start + ms;
  }
  function respond(input: unknown) {
    answer = input;
  }
  const tracking = await open();
  return { file, tracking, open, advance, respond };
}

test('the public list request has no identity, cookies, query, request body or redirect', async t => {
  const requests: unknown[] = [];
  const server = createServer((req, res) => {
    requests.push([req.method, req.url, req.headers.cookie, req.headers.authorization, req.headers['content-length']]);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(feed(1, 1, [event])));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const file = path.join(await tempDir(t, 'tracking-'), 'state.json');
  const tracking = await createResetTracking(
    file,
    () => start,
    (url, options) => {
      requests.push([url, options?.credentials, options?.redirect, options?.cache, options?.signal instanceof AbortSignal]);
      return fetch(`http://127.0.0.1:${addr.port}${new URL(url instanceof Request ? url.url : url).pathname}`, options);
    }
  );
  assert.equal(await tracking.poll(), 'current');
  assert.deepEqual(requests, [
    ['https://resetlanded.com/api/v1/announcements', 'omit', 'error', 'no-store', true],
    ['GET', '/api/v1/announcements', undefined, undefined, undefined]
  ]);
  assert.deepEqual(tracking.active(), [event]);
});

test('a new recovery epoch overrides revision 42 and a late old epoch cannot revive a withdrawal after restart', async t => {
  const { tracking, open, respond } = await setup(t);
  await tracking.poll();
  respond(feed(1, 40, []));
  assert.equal(await tracking.poll(), 'stale');
  assert.deepEqual(tracking.active(), [event]);
  respond(feed(2, 1, [second]));
  assert.equal(await tracking.poll(), 'current');
  const restarted = await open();
  respond(feed(1, 43, [event]));
  assert.equal(await restarted.poll(), 'stale');
  assert.deepEqual(restarted.active(), [second]);
  respond(feed(2, 2, []));
  await restarted.poll();
  assert.deepEqual((await open()).active(), []);
});

test('a delayed concurrent response cannot roll back a newer full list', async t => {
  const { file } = await setup(t);
  const waiting = Promise.withResolvers<Response>();
  let first = true;
  const tracking = await createResetTracking(
    file,
    () => start,
    () => {
      if (!first) return Promise.resolve(Response.json(feed(1, 43, [second])));
      first = false;
      return waiting.promise;
    }
  );
  const slow = tracking.poll();
  assert.equal(await tracking.poll(), 'current');
  waiting.resolve(Response.json(feed(1, 42, [event])));
  assert.equal(await slow, 'stale');
  assert.deepEqual(tracking.active(), [second]);
});

for (const [reason, input] of [
  ['network failure', new Error('private@example.com')],
  ['HTTP failure', new Response('private', { status: 503 })],
  ['invalid JSON', new Response('private')],
  ['oversized body', new Response(' '.repeat(1_048_577) + JSON.stringify(feed(1, 43, [])))],
  ['missing list', { epoch: 1, revision: 43 }],
  ['truncated list', { ...feed(1, 43, []), count: 1 }],
  ['same version, different list', feed(1, 42, [])],
  ['fractional version', feed(1, 42.1, [])],
  ['unsafe epoch', feed(2 ** 53, 1, [])],
  ['duplicate event key', feed(1, 43, [second, second])],
  ['unknown platform', feed(1, 43, [{ ...second, platform: 'cursor' }])],
  ['unknown state', feed(1, 43, [{ ...second, status: 'pending' }])],
  ['malformed key', feed(1, 43, [{ ...second, key: 'private@example.com' }])],
  ['unknown scope', feed(1, 43, [{ ...second, scope: { ...event.scope, minutes: 10 } }])],
  ['extra scope field', feed(1, 43, [{ ...second, scope: { ...event.scope, email: 'private' } }])],
  ['unrelated data', feed(1, 43, [{ ...second, usedPercent: 70 }])],
  ['wrong expiry', feed(1, 43, [{ ...second, expiresAt: start + day + 1 }])],
  ['invalid target', feed(1, 43, [{ ...second, targetAt: 'now' }])],
  ['one broken item', feed(1, 43, [second, {}])]
] as const) {
  test(`${reason} retains the last valid list and reports interruption`, async t => {
    const { tracking, respond, file, open } = await setup(t);
    await tracking.poll();
    const saved = await fs.readFile(file, 'utf8');
    respond(input);
    assert.equal(await tracking.poll(), 'interrupted');
    assert.deepEqual(tracking.active(), [event]);
    assert.equal(await fs.readFile(file, 'utf8'), saved);
    respond(feed(1, 42, [event]));
    assert.equal(await (await open()).poll(), 'current');
  });
}

test('a damaged local version is never treated as a first launch or echoed', async t => {
  const { file, open } = await setup(t);
  await fs.writeFile(file, 'private@example.com');
  await assert.rejects(open(), { message: 'Invalid reset tracking state' });
});

for (const item of [event, distant]) {
  test(`expiry is exclusive at ${item.expiresAt} even during sleep and outage`, async t => {
    const { tracking, respond, advance } = await setup(t);
    respond(feed(1, 1, [item]));
    await tracking.poll();
    respond(new Error('offline'));
    advance(item.expiresAt - start - 1);
    await tracking.poll();
    assert.deepEqual(tracking.active(), [item]);
    advance(item.expiresAt - start);
    assert.deepEqual(tracking.active(), []);
    assert.equal(tracking.nextRead('codex'), null);
  });
  test(`delivery 25 hours after the reference clock ${item.targetAt ?? item.announcedAt} cannot start a watch`, async t => {
    const { tracking, respond, advance } = await setup(t);
    advance(item.expiresAt - start + 3_600_000);
    respond(feed(1, 1, [item]));
    await tracking.poll();
    assert.deepEqual(tracking.active(), []);
    assert.equal(tracking.nextRead('codex'), null);
  });
}

test('only confirmed live announcements schedule immediate checks and two-minute repeats', async t => {
  const { tracking, respond, advance } = await setup(t);
  for (const [revision, status] of ['unverified', 'credit', 'corrected', 'completed'].entries()) {
    respond(feed(1, revision, [{ ...event, status }]));
    assert.equal(await tracking.poll(), 'current');
    assert.equal(tracking.nextRead('codex'), null);
    assert.deepEqual(tracking.active(), []);
  }
  respond(feed(1, 4, [event]));
  await tracking.poll();
  assert.equal(tracking.nextRead('codex'), start);
  assert.equal(tracking.nextRead('claude'), null);
  tracking.read('codex', start);
  advance(60_000);
  await tracking.poll();
  assert.equal(tracking.nextRead('codex'), start + 120_000);
  advance(day - 1);
  tracking.read('codex', start + day - 1);
  assert.equal(tracking.nextRead('codex'), null);
});

test('a remote target gets a second bounded watch without extending the first across restart or recovery', async t => {
  const { tracking, open, advance, respond } = await setup(t);
  respond(feed(1, 43, [distant]));
  await tracking.poll();
  advance(day - 1);
  respond(feed(2, 1, [distant]));
  await tracking.poll();
  const restarted = await open();
  assert.equal(restarted.nextRead('codex'), start);
  advance(day);
  const next = start + 2 * day - 120_000;
  assert.equal(restarted.nextRead('codex'), next);
  advance(2 * day - 120_000);
  assert.equal(restarted.nextRead('codex'), next);
  restarted.read('codex', next);
  assert.equal(restarted.nextRead('codex'), start + 2 * day);
  advance(3 * day - 120_000);
  assert.equal(restarted.nextRead('codex'), null);
});

test('corrections cancel pending watches and removal cancels active ones independently', async t => {
  const { tracking, respond, advance, open } = await setup(t);
  respond(feed(1, 42, [distant]));
  await tracking.poll();
  tracking.read('codex', start);
  advance(70_000);
  respond(feed(1, 43, [distant, second]));
  await tracking.poll();
  assert.equal(tracking.nextRead('codex'), start + 70_000);
  respond(feed(1, 44, [{ ...distant, status: 'corrected' }, second]));
  await tracking.poll();
  assert.deepEqual(tracking.active(), [second]);
  assert.equal(tracking.nextRead('codex'), start + 70_000);
  respond(feed(1, 45, []));
  await tracking.poll();
  assert.equal(tracking.nextRead('codex'), null);
  advance(day + 1);
  assert.equal((await open()).nextRead('codex'), null);
});

test('completion stops only its own schedule, including after restart and repeated lists', async t => {
  const { tracking, respond, advance, open } = await setup(t);
  await tracking.poll();
  advance(120_000);
  await tracking.complete({ key: event.key, since: start });
  const restarted = await open();
  respond(feed(1, 43, [event]));
  await restarted.poll();
  assert.equal(restarted.nextRead('codex'), null);
  respond(feed(1, 44, [event, second]));
  await restarted.poll();
  assert.equal(restarted.nextRead('codex'), start + 120_000);
});

test('independent anomalies survive withdrawal, deduplicate across restart and expire individually', async t => {
  const { tracking, open, respond, advance } = await setup(t);
  await tracking.poll();
  advance(60_000);
  await tracking.candidate('codex', start + 60_000);
  respond(feed(1, 43, []));
  await tracking.poll();
  const restarted = await open();
  assert.equal(restarted.nextRead('codex'), start + 60_000);
  advance(180_000);
  await restarted.candidate('codex', start + 60_000);
  await restarted.candidate('codex', start + 180_000);
  advance(day + 60_000);
  assert.equal(restarted.nextRead('codex'), start + 180_000);
  await restarted.complete({ platform: 'codex', since: start + 180_000 });
  const again = await open();
  await again.candidate('codex', start + 180_000);
  assert.equal(again.nextRead('codex'), null);
  await again.candidate('codex', start + 60_000);
  assert.equal(again.nextRead('codex'), null);
});

for (const completed of [false, true]) {
  test(`adding a target at hour 23 preserves the original watch across restart (completed=${String(completed)})`, async t => {
    const { tracking, open, advance, respond } = await setup(t);
    await tracking.poll();
    if (completed) await tracking.complete({ key: event.key, since: start });
    advance(day - 3_600_000);
    respond(feed(1, 43, [distant]));
    await tracking.poll();
    advance(day);
    const restarted = await open();
    assert.equal(restarted.nextRead('codex'), completed ? null : start + 2 * day - 120_000);
  });
}
