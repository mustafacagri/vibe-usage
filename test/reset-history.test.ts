import assert from 'node:assert/strict';
import { generateKeySync } from 'node:crypto';
import { createRecovery } from '../src/core/reset-recovery.ts';
import test, { type TestContext } from 'node:test';
import path from 'node:path';
import fs from 'node:fs/promises';
import { createService } from '../src/core/service.ts';
import { createResetHistory } from '../src/core/reset-history.ts';
import { parseCodexRateLimits } from '../src/providers/codex.ts';
import { parseAgyUsage } from '../src/providers/antigravity.ts';
import { parseClaudeUsage } from '../src/providers/claude.ts';
import { account, tempDir } from './helpers/fixtures.ts';
import type { FetchResult, ProviderAdapter } from '../src/providers/types.ts';
import type { AddableProviderId } from '../src/shared/catalog.ts';

const start = Date.parse('2027-01-01T01:05:35Z');
const deadline = start + 3_600_000;
const next = start + 120_000 + 604_800_000;
const codex = { provider: 'codex', minutes: 10080 } as const;
const period = { since: start + 1, now: start + 240_000, announced: false };

function quota(key: string, used: number, reset: number): FetchResult {
  return {
    ...parseCodexRateLimits({
      rateLimits: { planType: 'plus', secondary: { usedPercent: used, windowDurationMins: 10080, resetsAt: reset / 1000 } },
      rateLimitResetCredits: { availableCount: 3 }
    }),
    accountKey: key,
    signedInAs: 'private@example.com'
  };
}

async function setup(t: TestContext, provider: AddableProviderId, count: number) {
  let now = start;
  const clock = () => now;
  const dir = await tempDir(t, 'reset-history-');
  const file = path.join(dir, 'resets.json');
  const history = await createResetHistory(file, clock);
  const profiles = Array.from({ length: count }, (_, i) =>
    account({
      providerId: provider,
      id: `${provider}:private-${i}`,
      label: 'private label',
      primary: i === 0,
      configDir: path.join(dir, String(i))
    })
  );
  let results = new Map<string, FetchResult>();
  const adapter: ProviderAdapter = {
    id: provider,
    discover: () => Promise.resolve(profiles),
    fetch(a) {
      const result = results.get(a.id);
      return result ? Promise.resolve(result) : Promise.reject(new Error('private failure'));
    }
  };
  const service = await createService({
    clock,
    settingsPath: path.join(dir, 'settings.json'),
    providers: [adapter],
    resetHistory: history
  });
  async function round(at: number, readings: FetchResult[]) {
    now = at;
    results = new Map(
      profiles.flatMap((profile, i) => {
        const reading = readings[i];
        return reading ? [[profile.id, reading] as const] : [];
      })
    );
    return service.refresh(provider);
  }
  function setTime(at: number) {
    now = at;
  }
  return { file, history, round, service, setTime };
}

test('service captures raw clocks before idle-window display changes and saves anonymous series only', async t => {
  const { history, file, round, service } = await setup(t, 'codex', 2);
  const keys = ['private-key-a', 'private-key-b'];
  await round(
    start,
    keys.map(k => quota(k, 87, deadline))
  );
  const full = keys.map(k => quota(k, 0, next));
  const snap = await round(start + 120_000, full);
  assert.equal(snap.providers[0]?.accounts[0]?.windows[0]?.resetsAt, null);
  assert.equal(history.summary(codex, period).candidateAt, start + 120_000);
  await service.refresh('codex', { due: true });
  assert.equal(history.summary(codex, period).observation, null);
  await round(period.now, full);
  assert.equal(history.summary(codex, period).observation?.seen, 2);
  await history.flush();
  const expected = {
    provider: 'codex',
    minutes: 10080,
    samples: [
      { at: start, expectedAt: deadline, credits: 3 },
      { at: start + 120_000, expectedAt: next, credits: 3 },
      { at: period.now, expectedAt: next, credits: 3 }
    ]
  };
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), [expected, expected]);
  const reopened = await createResetHistory(file, () => period.now);
  await reopened.flush();
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), [expected, expected]);
  assert.equal(reopened.summary(codex, period).candidateAt, null, 'anonymous records never identify the next login');
});

test('a shared Codex quota never supplies a second account or its own follow-up', async t => {
  const { history, round } = await setup(t, 'codex', 2);
  const old = quota('shared', 100, deadline);
  const refill = quota('shared', 0, next);
  await round(start, [old, old]);
  await round(start + 120_000, [refill, refill]);
  await round(period.now, [refill, refill]);
  const result = history.summary(codex, period);
  assert.equal(result.candidateAt, start + 120_000);
  assert.equal(result.observation, null);
});

test('switches, failed or partial reads, missing plan and unverified identity cannot confirm from cached UI facts', async t => {
  const { round, history } = await setup(t, 'codex', 6);
  await round(
    start,
    ['a', 'b', 'c', 'd', 'e', 'f'].map(k => quota(k, 80, deadline))
  );
  const missing = quota('c', 0, next);
  delete missing.plan;
  const unverified = quota('d', 0, next);
  delete unverified.accountKey;
  const full = [
    quota('a', 0, next),
    quota('new', 0, next),
    missing,
    unverified,
    { ...quota('e', 0, next), completeness: 'partial' as const }
  ];
  await round(start + 120_000, full);
  await round(period.now, full);
  const result = history.summary(codex, period);
  assert.equal(result.observation, null);
  assert.equal(result.unchecked, 5);
});

test('Gemini evidence stays within each weekly model group', async t => {
  const { round, history } = await setup(t, 'antigravity', 2);
  function gemini(first: number, second: number, email: string): FetchResult {
    const groups = ['Gemini Models', 'Gemini Pro', 'Claude and GPT models'].map((name, i) => ({
      name,
      buckets: ['weekly', '5h'].map(window => ({
        window,
        remaining_fraction: window === 'weekly' ? [first, second, 1][i] : 1,
        reset_time: new Date(deadline).toISOString()
      }))
    }));
    return {
      plan: 'ultra',
      signedInAs: email,
      completeness: 'complete',
      windows: parseAgyUsage(JSON.stringify({ status: 'SUCCESS', command: { data: { groups } } }))
    };
  }
  const emails = ['first@example.com', 'second@example.com'];
  await round(
    start,
    emails.map(email => gemini(0, 0, email))
  );
  const refill = emails.map((email, i) => gemini(1, i, email));
  await round(start + 120_000, refill);
  await round(period.now, refill);
  const scope = { provider: 'antigravity', minutes: 10080, group: 'Gemini Models' } as const;
  assert.equal(history.summary(scope, period).observation?.seen, 2);
  assert.equal(history.summary({ ...scope, group: 'Gemini Pro' }, period).observation, null);
  assert.equal(history.summary({ ...scope, group: 'Claude and GPT models' }, period).candidateAt, null);
});

test('Claude plan and limit scope narrow the announcement to one account', async t => {
  const { round, history } = await setup(t, 'claude', 2);
  function usage(used: number) {
    const window = { utilization: used, resets_at: new Date(deadline).toISOString() };
    return ['max', 'pro'].map(plan => ({
      ...parseClaudeUsage({ five_hour: null, seven_day: window }),
      plan,
      signedInAs: `${plan}@example.com`
    }));
  }
  await round(start, usage(93));
  await round(start + 120_000, usage(0));
  await round(period.now, usage(0));
  const scope = { provider: 'claude', minutes: 10080, plan: 'max' } as const;
  const announced = { ...period, announced: true };
  assert.equal(history.summary(scope, period).observation, null);
  assert.equal(history.summary(scope, announced).observation?.checked, 1);
  assert.equal(history.summary({ ...scope, minutes: 300 }, announced).observation, null);
});

test('saved evidence expires after a week and the disk parser never re-emits extra fields', async t => {
  const file = path.join(await tempDir(t, 'reset-prune-'), 'resets.json');
  const kept = { at: start, expectedAt: deadline };
  await fs.writeFile(
    file,
    JSON.stringify([
      {
        ...codex,
        name: 'private',
        samples: [
          { ...kept, at: start - 1 },
          { ...kept, usedPercent: 87 },
          { ...kept, at: start + 604_800_001 }
        ]
      }
    ])
  );
  const history = await createResetHistory(file, () => start + 604_800_000);
  await history.flush();
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), [{ ...codex, samples: [kept] }]);
});

test('an unreadable weekly limit stays unchecked even alongside a valid shorter window', async t => {
  const { history, round } = await setup(t, 'codex', 3);
  await round(
    start,
    ['a', 'b', 'c'].map(k => quota(k, 100, deadline))
  );
  const unknown = quota('c', 0, next);
  unknown.windows = [
    { id: 'codex:secondary', durationMinutes: 10080, usedPercent: null },
    { id: 'codex:primary', durationMinutes: 300, usedPercent: 70 }
  ];
  const reads = [quota('a', 0, next), quota('b', 0, next), unknown];
  await round(start + 120_000, reads);
  await round(period.now, reads);
  const result = history.summary(codex, period);
  assert.equal(result.observation?.unchecked, 1);
  assert.equal(result.complete, false);
});

test('a failed request cannot confirm the first reading, a later fresh read of the same quota can', async t => {
  const { history, round } = await setup(t, 'codex', 2);
  await round(
    start,
    ['a', 'b'].map(k => quota(k, 100, deadline))
  );
  const full = ['a', 'b'].map(k => quota(k, 0, next));
  await round(start + 120_000, full);
  await round(start + 180_000, full.slice(0, 1));
  const interrupted = history.summary(codex, period);
  assert.equal(interrupted.unchecked, 1);
  assert.equal(interrupted.observation, null);
  await round(period.now, full);
  assert.equal(history.summary(codex, period).observation?.seen, 2);
});

test('an expired timeline does not swallow a returning account’s next reading', async t => {
  const { history, round, file, setTime } = await setup(t, 'codex', 1);
  await round(start, [quota('a', 87, deadline)]);
  const later = start + 604_800_001;
  setTime(later);
  await history.flush();
  const dayAfter = later + 86_400_000;
  await round(later, [quota('a', 45, dayAfter)]);
  await history.flush();
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), [{ ...codex, samples: [{ at: later, expectedAt: dayAfter, credits: 3 }] }]);
  const reopened = await createResetHistory(file, () => later + 604_800_001);
  await reopened.flush();
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), []);
});

test('an invalid archive never includes file contents in a diagnostic', async t => {
  const file = path.join(await tempDir(t, 'reset-syntax-'), 'resets.json');
  await fs.writeFile(file, 'private@example.com');
  await assert.rejects(
    createResetHistory(file, () => start),
    { message: 'Invalid reset history' }
  );
});

test('a timeout after confirmation does not erase the earliest refill or credit the failed check', async t => {
  const { round, history } = await setup(t, 'codex', 4);
  const used = ['a', 'b', 'c', 'd'].map(k => quota(k, 93, deadline));
  const refilled = ['a', 'b', 'c', 'd'].map(k => quota(k, k === 'a' ? 93 : 0, k === 'a' ? deadline : next));
  await round(start, used);
  await round(start + 60_000, [...used.slice(0, 3), quota('d', 0, next)]);
  await round(start + 120_000, refilled);
  await round(start + 180_000, refilled);
  await round(period.now, refilled.slice(0, 3));
  assert.deepEqual(history.summary(codex, period).observation, {
    firstSeenAt: start + 60_000,
    lastSeenAt: start + 120_000,
    seen: 3,
    checked: 4,
    unused: 0,
    unchecked: 0
  });
});

test('a known out-of-scope plan cannot hold a Max confirmation open on timeout', async t => {
  const { round, history } = await setup(t, 'claude', 2);
  function usage(plan: string, utilization: number) {
    return {
      ...parseClaudeUsage({ five_hour: null, seven_day: { utilization, resets_at: new Date(deadline).toISOString() } }),
      plan,
      signedInAs: `${plan}@example.com`
    };
  }
  await round(start, [usage('max', 75), usage('pro', 45)]);
  await round(start + 120_000, [usage('max', 0)]);
  await round(period.now, [usage('max', 0)]);
  const result = history.summary({ provider: 'claude', minutes: 10080, plan: 'max' }, { ...period, announced: true });
  assert.equal(result.unchecked, 0);
  assert.equal(result.complete, true);
});

test('an incomplete response and missing limits cannot retract previous confirmations', async t => {
  const { round, history } = await setup(t, 'codex', 4);
  const keys = ['a', 'b', 'c', 'd'];
  await round(
    start,
    keys.map(k => quota(k, 93, deadline))
  );
  const refilled = keys.map(k => quota(k, 0, next));
  await round(start + 60_000, refilled);
  await round(start + 120_000, refilled);
  await round(period.now, [
    { ...quota('a', 0, next), completeness: 'partial' },
    { ...quota('b', 0, next), windows: [{ id: 'codex:primary', durationMinutes: 300, usedPercent: 20 }] },
    { ...quota('c', 0, next), windows: [{ id: 'codex:secondary', durationMinutes: 10080, usedPercent: null }] },
    quota('d', 0, next)
  ]);
  assert.deepEqual(history.summary(codex, period).observation, {
    firstSeenAt: start + 60_000,
    lastSeenAt: start + 60_000,
    seen: 4,
    checked: 4,
    unchecked: 0,
    unused: 0
  });
});

test('a short-only response after restart keeps the missing week unchecked until the same account confirms it', async t => {
  const recovery = createRecovery({ version: 1, key: generateKeySync('hmac', { length: 256 }) });
  const initial = await setup(t, 'codex', 3);
  const keys = ['a', 'b', 'c'];
  const full = keys.map(k => quota(k, 0, next));
  await initial.round(
    start,
    keys.map(k => quota(k, 90, deadline))
  );
  await initial.round(start + 120_000, full);
  const chains = initial.history.protect('codex', recovery, start + 120_000);
  initial.service.dispose();

  const { history, round } = await setup(t, 'codex', 3);
  history.restore('codex', recovery, chains);
  const short = { ...quota('c', 40, next), windows: [{ id: 'codex:primary', durationMinutes: 300, usedPercent: 40 }] };
  await round(period.now, [...full.slice(0, 2), short]);
  const pending = history.summary(codex, period);
  await round(period.now + 120_000, full);
  const final = history.summary(codex, { ...period, now: period.now + 120_000 });
  assert.partialDeepStrictEqual(
    { pending, final },
    {
      pending: { complete: false, observation: { seen: 2, checked: 2, unchecked: 1 } },
      final: { complete: true, observation: { seen: 3, checked: 3, unchecked: 0, lastSeenAt: start + 120_000 } }
    }
  );
});

test('a missing week survives a second restart but cannot move to a different login', async t => {
  const recovery = createRecovery({ version: 1, key: generateKeySync('hmac', { length: 256 }) });
  const initial = await setup(t, 'codex', 4);
  const keys = ['a', 'b', 'c', 'd'];
  const full = keys.map(k => quota(k, 0, next));
  await initial.round(
    start,
    keys.map(k => quota(k, 90, deadline))
  );
  await initial.round(start + 120_000, full);
  const chains = initial.history.protect('codex', recovery, start + 120_000);
  initial.service.dispose();

  const middle = await setup(t, 'codex', 4);
  middle.history.restore('codex', recovery, chains);
  await middle.round(
    period.now,
    keys.map(k => ({ ...quota(k, 40, next), windows: [{ id: 'codex:primary', durationMinutes: 300, usedPercent: 40 }] }))
  );
  const resumed = middle.history.protect('codex', recovery, start + 120_000);
  middle.service.dispose();

  const { history, round } = await setup(t, 'codex', 4);
  history.restore('codex', recovery, resumed);
  const now = period.now + 120_000;
  await round(now, [...full.slice(0, 3), quota('other', 0, next)]);
  assert.partialDeepStrictEqual(history.summary(codex, { ...period, now }), {
    complete: false,
    observation: { seen: 3, checked: 3, unchecked: 1, lastSeenAt: start + 120_000 }
  });
});
