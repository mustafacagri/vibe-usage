import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyReset, summarizeReset, type ResetSample } from '../src/core/reset-evidence.ts';

const start = Date.parse('2026-12-31T23:59:17Z');
const before: ResetSample = { at: start, full: false, expectedAt: start + 600_000, plan: 'plus', credits: 2 };
const first: ResetSample = { ...before, at: start + 120_000, full: true, expectedAt: start + 700_000 };
const follow: ResetSample = { ...first, at: start + 240_000 };
const period = { since: start + 1, now: follow.at, announced: false };
const reset = [before, first, follow];
const unused = [
  { ...before, full: true },
  { ...first, expectedAt: before.expectedAt },
  { ...follow, expectedAt: before.expectedAt }
];

test('a spent Codex window needs a second fresh reading, keeping the first time even when credits increase', () => {
  const candidate = { ...first, credits: 3 };
  assert.equal(classifyReset('codex', before, candidate).kind, 'candidate');
  assert.deepEqual(classifyReset('codex', before, candidate, { ...follow, credits: 3 }), { kind: 'confirmed', refillAt: first.at });
});

for (const [name, prior, refill, check, kind] of [
  ['expected clock at the exact deadline', { ...before, expectedAt: first.at }, first, follow, 'scheduled'],
  ['unchanged Codex clock', before, { ...first, expectedAt: before.expectedAt }, follow, 'unchanged'],
  ['not full', before, { ...first, full: false }, follow, 'unchanged'],
  ['personal reset credit', before, { ...first, credits: 1 }, follow, 'manual'],
  ['delayed credit debit', before, first, { ...follow, credits: 1 }, 'manual'],
  ['missing starting credits', { ...before, credits: undefined }, first, follow, 'insufficient'],
  ['missing refill credits', before, { ...first, credits: undefined }, follow, 'insufficient'],
  ['missing follow-up credits', before, first, { ...follow, credits: undefined }, 'insufficient'],
  ['absent old deadline', { ...before, expectedAt: null }, first, follow, 'insufficient'],
  ['absent new deadline', before, { ...first, expectedAt: null }, follow, 'insufficient'],
  ['absent plan', before, first, { ...follow, plan: undefined }, 'insufficient'],
  ['new plan', before, { ...first, plan: 'pro' }, follow, 'plan-change'],
  ['new plan multiplier', before, first, { ...follow, planSize: 5 }, 'plan-change'],
  ['single bad read', before, first, { ...follow, full: false }, 'rejected'],
  ['clock reverted', before, first, { ...follow, expectedAt: before.expectedAt }, 'rejected'],
  ['second read at old deadline', before, first, { ...follow, at: start + 600_000 }, 'rejected'],
  ['duplicate read', before, first, first, 'rejected'],
  ['out-of-order refill', before, { ...first, at: start - 1 }, follow, 'rejected']
] as const) {
  test(`Codex excludes ${name}`, () => {
    assert.equal(classifyReset('codex', prior, refill, check).kind, kind);
  });
}

test('an unused Codex account counts only after the changed deadline holds', () => {
  const idle = { ...before, full: true, credits: 0 };
  assert.equal(classifyReset('codex', idle, first).kind, 'candidate');
  assert.equal(classifyReset('codex', idle, first, follow).kind, 'confirmed');
  assert.equal(classifyReset('codex', idle, first, { ...follow, expectedAt: follow.at + 700_000 }).kind, 'rejected');
});

test('Gemini can refill early with the same deadline, but a date shift alone is not a refill', () => {
  const weekly = { ...before, credits: undefined };
  const full = { ...weekly, at: first.at, full: true };
  assert.equal(classifyReset('antigravity', weekly, full, { ...full, at: follow.at }).kind, 'confirmed');
  assert.equal(classifyReset('antigravity', { ...weekly, full: true }, first, follow).kind, 'unused');
  assert.equal(classifyReset('antigravity', { ...weekly, expectedAt: first.at }, full).kind, 'scheduled');
});

test('one anomalous reading starts tracking, two distinct confirmations are needed for publication', () => {
  const pending = [before, first];
  const result = summarizeReset('codex', [reset, pending], period);
  assert.equal(result.observation, null);
  assert.equal(result.candidateAt, first.at);
  assert.equal(result.complete, false);
  assert.equal(summarizeReset('antigravity', [reset], period).observation, null);
  assert.equal(summarizeReset('antigravity', [reset, reset], period).observation?.seen, 2);
});

test('counts checked, unused and unreadable accounts separately and never completes with an unchecked account', () => {
  const later = [before, { ...first, at: first.at + 5000 }, follow];
  const result = summarizeReset('codex', [later, reset, unused, []], period);
  assert.deepEqual(result.observation, {
    firstSeenAt: first.at,
    lastSeenAt: first.at + 5000,
    seen: 2,
    checked: 2,
    unused: 1,
    unchecked: 1
  });
  assert.equal(result.complete, false);
  assert.equal(summarizeReset('codex', [later, reset, unused], period).complete, true);
  const waiting = summarizeReset('codex', [later, reset, [before, { ...first, full: false }]], period);
  assert.equal(waiting.observation?.checked, 3);
  assert.equal(waiting.complete, false);
});

test('Claude requires a matching active announcement even with multiple accounts', () => {
  assert.equal(summarizeReset('claude', [reset, reset], period).observation, null);
  const announced = { ...period, announced: true };
  assert.equal(summarizeReset('claude', [reset], announced).observation?.seen, 1);
  assert.equal(summarizeReset('claude', [reset], { ...announced, since: first.at + 1 }).observation, null);
  assert.equal(summarizeReset('claude', [reset], { ...announced, now: follow.at - 1 }).observation, null);
});

test('a one-off Codex date glitch cannot turn its correction into a confirmed date-only reset', () => {
  const idle = { ...before, full: true };
  const corrected = { ...idle, at: follow.at };
  const series = [idle, first, corrected, { ...corrected, at: follow.at + 1 }];
  const result = summarizeReset('codex', [series, series], { ...period, now: follow.at + 1 });
  assert.equal(result.candidateAt, null);
  assert.equal(result.observation, null);
});

test('a used account that renewed on schedule cannot disappear from the denominator as unused', () => {
  const normal = [{ ...before, expectedAt: first.at }, first, follow];
  const result = summarizeReset('codex', [reset, reset, normal], period);
  assert.equal(result.observation?.checked, 3);
  assert.equal(result.complete, false);
});

test('a rejected early clock cannot make a scheduled renewal a date-only reset, even across a period boundary', () => {
  const baseline = { ...before, expectedAt: first.at + 60_000 };
  const scheduled = { ...follow, expectedAt: follow.at + 604_800_000 };
  const current = { ...scheduled, at: follow.at + 120_000 };
  const series = [baseline, first, scheduled, current];
  for (const since of [first.at, scheduled.at]) {
    const result = summarizeReset('codex', [series, series], { ...period, now: current.at, since });
    assert.equal(result.observation, null);
    assert.equal(result.candidateAt, null);
  }
});

test('a single late deadline on a still-used Codex window cannot turn its scheduled renewal into an early reset', () => {
  const baseline = { ...before, expectedAt: first.at + 60_000 };
  const glitch = { ...first, full: false, expectedAt: first.at + 604_800_000 };
  const renewal = { ...follow, expectedAt: first.at + 60_000 + 604_800_000 };
  const confirmed = { ...renewal, at: follow.at + 120_000 };
  const series = [baseline, glitch, renewal, confirmed];
  const result = summarizeReset('codex', [series, series], { ...period, since: renewal.at, now: confirmed.at });
  assert.equal(result.observation, null);
  assert.equal(result.candidateAt, null);
});

test('a corrected used deadline preserves both a genuine early refill and a credit debit', () => {
  const glitch = { ...before, at: start + 30_000, expectedAt: first.at };
  const series = [before, glitch, first, follow];
  assert.equal(summarizeReset('codex', [series, series], period).observation?.seen, 2);
  const credited = [before, { ...glitch, credits: 3 }, first, follow];
  assert.equal(summarizeReset('codex', [credited, credited], period).candidateAt, null);
});

test('a new deadline confirmed while used can establish the next baseline', () => {
  const prior = { ...before, expectedAt: first.at };
  const series = [prior, { ...before, at: start + 20_000 }, { ...before, at: start + 40_000 }, first, follow];
  assert.equal(summarizeReset('codex', [series, series], period).observation?.seen, 2);
});

test('a scheduled Gemini refill cannot confirm an advance preview of the next weekly deadline', () => {
  const baseline = { ...before, expectedAt: first.at + 60_000, credits: undefined };
  const preview = { ...baseline, at: first.at, expectedAt: first.at + 60_000 + 604_800_000 };
  const renewal = { ...preview, full: true, at: follow.at };
  const confirmed = { ...renewal, at: follow.at + 120_000 };
  const series = [baseline, preview, renewal, confirmed];
  const result = summarizeReset('antigravity', [series, series], { ...period, since: renewal.at, now: confirmed.at });
  assert.equal(result.observation, null);
  assert.equal(result.candidateAt, null);
});
