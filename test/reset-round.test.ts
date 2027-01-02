import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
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

async function setup(t: TestContext, platform: AddableProviderId, baseline: FetchResult[]) {
  let now = start;
  let elapsed = 0;
  const clock = () => now;
  const dir = await tempDir(t, 'reset-round-');
  const file = path.join(dir, 'history.json');
  const state = path.join(dir, 'tracking.json');
  const history = await createResetHistory(file, clock);
  let revision = 0;
  let events: unknown[] = [];
  const reopen = () =>
    createResetTracking(state, clock, () => Promise.resolve(Response.json({ epoch: 1, revision, count: events.length, events })));
  const tracking = await reopen();
  const accounts = baseline.map((_, i) =>
    account({ providerId: platform, id: `${platform}:private-${String(i)}`, primary: i === 0, configDir: path.join(dir, String(i)) })
  );
  const reads: number[] = [];
  let results = baseline;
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
          return result ? Promise.resolve(result) : Promise.reject(new Error('private failure'));
        }
      }
    ]
  });
  await service.refresh();
  async function round(at: number, input: FetchResult[]) {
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
  return { round, announce, tracking, reopen, file, state, errors, service, advance };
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
  await fs.mkdir(state);
  await round(first, full);
  assert.deepEqual(errors, ['tracking']);
  assert.equal(service.snapshot().providers[0]?.fetchedAt, new Date(first).toISOString());
  assert.ok((await fs.readFile(file, 'utf8')).includes(String(first)));
  await fs.rmdir(state);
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
