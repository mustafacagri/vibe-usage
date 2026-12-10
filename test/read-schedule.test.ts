import assert from 'node:assert/strict';
import test from 'node:test';
import { isDue, isSpent, readEveryMs } from '../src/core/read-schedule.ts';
import type { MeasuredAccount, QuotaWindow } from '../src/shared/types.ts';

const NOW = Date.parse('2026-12-10T12:00:00Z');
const MIN = 60_000;
const at = (ms: number): string => new Date(ms).toISOString();
const reading = (windows: QuotaWindow[], fields: Partial<MeasuredAccount> = {}): MeasuredAccount => ({
  id: 'antigravity:a',
  providerId: 'antigravity',
  primary: true,
  enabled: true,
  status: 'ok',
  fetchedAt: at(NOW - 10 * MIN),
  windows,
  ...fields
});
const spentGemini: QuotaWindow = { id: 'g', scope: 'Gemini', usedPercent: 100, remainingPercent: 0, resetsAt: at(NOW + 6 * 24 * 60 * MIN) };
const freeClaude: QuotaWindow = { id: 'c', scope: 'Claude', usedPercent: 0, remainingPercent: 100, resetsAt: at(NOW + 60 * MIN) };

test('an account is spent only while every group of its limits is at 0 until a time to come', () => {
  assert.equal(isSpent(reading([spentGemini]), NOW), true);
  assert.equal(isSpent(reading([spentGemini, freeClaude]), NOW), false, 'another model family still has quota');
  assert.equal(isSpent(reading([{ ...spentGemini, resetsAt: null }]), NOW), false, 'no known reset');
  assert.equal(isSpent(reading([{ ...spentGemini, resetsAt: at(NOW - MIN) }]), NOW), false, 'the reset has come');
  assert.equal(isSpent(reading([]), NOW), false);
  assert.equal(isSpent(reading([spentGemini, freeClaude]), NOW, ['claude']), true, 'the group with quota is hidden');
  assert.equal(isSpent(reading([spentGemini, freeClaude]), NOW, ['Gemini', 'Claude']), false, 'nothing shown');
});

test('a reading holds for the chosen time, else an hour once spent, else the refresh interval', () => {
  assert.equal(readEveryMs(reading([freeClaude]), 120, NOW), 2 * MIN);
  assert.equal(readEveryMs(reading([spentGemini]), 120, NOW), 60 * MIN);
  assert.equal(readEveryMs(reading([freeClaude], { readEveryMinutes: 1440 }), 120, NOW), 1440 * MIN);
});

test('an account is read again when its reading no longer holds or a reset it reported has come', () => {
  assert.equal(isDue(reading([freeClaude]), 120, NOW), true, '10 min old, 2 min interval');
  assert.equal(isDue(reading([spentGemini]), 120, NOW), false, 'spent: an hour');
  assert.equal(isDue(reading([spentGemini], { fetchedAt: at(NOW - 61 * MIN) }), 120, NOW), true);
  const daily = reading([freeClaude], { readEveryMinutes: 1440 });
  assert.equal(isDue(daily, 120, NOW), false, 'the user chose a day');
  assert.equal(isDue(daily, 120, NOW + 61 * MIN), true, 'its reset came since the reading');
  assert.equal(isDue(reading([freeClaude], { status: 'stale' }), 120, NOW), true, 'no good reading');
  const { fetchedAt: _never, ...unread } = reading([freeClaude]);
  assert.equal(isDue(unread, 120, NOW), true);
});
