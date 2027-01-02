import assert from 'node:assert/strict';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { ProviderError } from '../src/core/errors.ts';
import { createResetTracking } from '../src/core/reset-tracking.ts';
import { createService } from '../src/core/service.ts';
import { account, tempDir } from './helpers/fixtures.ts';

const at = Date.parse('2027-01-01T01:10:43.000Z');
const announcement = {
  key: '6cacb845-0686-445b-b9be-698fbf723cca',
  platform: 'codex',
  scope: { minutes: 10080, group: null, plan: null },
  status: 'announced',
  announcedAt: at,
  targetAt: null,
  expiresAt: at + 86_400_000
};

async function setup(t: TestContext) {
  const dir = await tempDir(t, 'schedule-');
  const clock = Date.now;
  let revision = 1;
  const polls: number[] = [];
  let answer = Promise.withResolvers<undefined>();
  const tracking = await createResetTracking(path.join(dir, 'tracking.json'), clock, () => {
    polls.push(clock());
    if (revision === 0) return Promise.reject(new Error('private'));
    const events = revision === 1 ? [announcement] : [];
    return Promise.resolve(Response.json({ epoch: 1, revision, count: events.length, events }));
  });
  const reads: string[] = [];
  const profiles = ['a', 'b'].map(id =>
    account({ providerId: 'codex', id: `codex:${id}`, configDir: path.join(dir, id), primary: id === 'a' })
  );
  const service = await createService({
    settingsPath: path.join(dir, 'settings.json'),
    clock,
    resetTracking: tracking,
    providers: [
      {
        id: 'codex',
        discover: () => Promise.resolve(profiles),
        fetch(profile) {
          reads.push(profile.id);
          if (clock() === at && profile.id === 'codex:b')
            return Promise.reject(new ProviderError('rate_limited', { retryAfterSeconds: 180 }));
          return Promise.resolve({
            accountKey: profile.id,
            windows: [
              { id: 'codex:secondary', durationMinutes: 10080, usedPercent: 100, resetsAt: new Date(at + 86_400_000).toISOString() }
            ],
            completeness: 'complete'
          });
        }
      }
    ]
  });
  await service.refresh();
  reads.length = 0;
  function due() {
    return service.refresh('codex', { due: true });
  }
  function setRevision(next: number) {
    revision = next;
  }
  const health: string[] = [];
  const refreshed = Promise.withResolvers<undefined>();
  function start() {
    const polling = tracking.start({
      refresh(provider) {
        return service.refresh(provider, { due: true }).then(() => {
          refreshed.resolve(undefined);
        });
      },
      report(status) {
        health.push(status);
        answer.resolve(undefined);
      }
    });
    t.after(() => {
      polling.stop();
    });
    return polling;
  }
  async function settled() {
    await answer.promise;
    answer = Promise.withResolvers<undefined>();
  }
  return { tracking, reads, polls, due, setRevision, start, settled, health, refreshed: refreshed.promise };
}

test('background checks override hourly waits, join duplicate refreshes, respect retry-after, then restore the spent wait', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: at - 300_000 });
  const { tracking, reads, due, setRevision } = await setup(t);
  t.mock.timers.tick(300_000);
  await due();
  assert.deepEqual(reads, []);
  await tracking.poll();
  await Promise.all([due(), due()]);
  assert.deepEqual(reads.splice(0), ['codex:a', 'codex:b']);
  t.mock.timers.tick(119_999);
  await due();
  assert.deepEqual(reads, []);
  t.mock.timers.tick(1);
  await due();
  assert.deepEqual(reads.splice(0), ['codex:a']);
  t.mock.timers.tick(120_000);
  await due();
  assert.deepEqual(reads.splice(0), ['codex:a', 'codex:b']);
  setRevision(2);
  await tracking.poll();
  t.mock.timers.tick(120_000);
  await due();
  assert.deepEqual(reads, []);
});

test('launch, one-minute checks, outage, resume, withdrawal and stop have one clock', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: at - 300_000 });
  const { start, settled, reads, polls, health, setRevision } = await setup(t);
  t.mock.timers.tick(300_000);
  const polling = start();
  await settled();
  assert.deepEqual(polls, [at]);
  assert.deepEqual(reads.splice(0), ['codex:a', 'codex:b']);
  t.mock.timers.tick(59_999);
  assert.deepEqual(polls, [at]);
  setRevision(0);
  t.mock.timers.tick(1);
  await settled();
  assert.deepEqual(reads, []);
  t.mock.timers.tick(60_000);
  await settled();
  assert.deepEqual(reads.splice(0), ['codex:a']);
  assert.deepEqual(health, ['current', 'interrupted', 'interrupted']);
  t.mock.timers.tick(12_345);
  setRevision(2);
  polling.resume();
  await settled();
  assert.deepEqual(polls, [at, at + 60_000, at + 120_000, at + 132_345]);
  t.mock.timers.tick(60_000);
  await settled();
  assert.deepEqual(polls.slice(4), [at + 192_345]);
  polling.stop();
  t.mock.timers.tick(300_000);
  assert.equal(polls.length, 5);
  assert.deepEqual(reads, []);
});

test('a slow quota read does not delay a withdrawal from the next minute poll', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: at - 300_000 });
  const { tracking, polls, setRevision } = await setup(t);
  t.mock.timers.tick(300_000);
  const reached = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  const updated = Promise.withResolvers<undefined>();
  const polling = tracking.start({
    refresh() {
      reached.resolve(undefined);
      return release.promise;
    },
    report() {
      updated.resolve(undefined);
    }
  });
  t.after(() => {
    polling.stop();
    release.resolve(undefined);
  });
  await reached.promise;
  setRevision(2);
  t.mock.timers.tick(60_000);
  assert.deepEqual(polls, [at, at + 60_000]);
  await updated.promise;
  assert.deepEqual(tracking.active(), []);
});

test('an anomaly between polls starts a round immediately and keeps its own two-minute deadline', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: at - 300_000 });
  const { tracking, start, settled, setRevision, refreshed } = await setup(t);
  t.mock.timers.tick(300_000);
  setRevision(2);
  start();
  await settled();
  t.mock.timers.tick(18_000);
  await tracking.candidate('codex', at + 18_000);
  t.mock.timers.tick(0);
  await refreshed;
  assert.equal(tracking.nextRead('codex'), at + 138_000);
});

test('a failed settings synchronization suspends reads and delivery until the next successful poll', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: at - 300_000 });
  const { tracking } = await setup(t);
  t.mock.timers.tick(300_000);
  const results: string[] = [];
  const interrupted = Promise.withResolvers<undefined>();
  const recovered = Promise.withResolvers<undefined>();
  let synced = false;
  const polling = tracking.start({
    syncSettings() {
      return synced ? Promise.resolve() : Promise.reject(new Error('settings unavailable'));
    },
    onPending() {
      results.push('delivery');
    },
    refresh(platform) {
      results.push(platform);
      return Promise.resolve();
    },
    report(status) {
      results.push(status);
      if (synced) recovered.resolve(undefined);
      else interrupted.resolve(undefined);
    }
  });
  t.after(() => {
    polling.stop();
  });
  await interrupted.promise;
  t.mock.timers.tick(59999);
  assert.deepEqual(results, ['interrupted']);
  synced = true;
  t.mock.timers.tick(1);
  await recovered.promise;
  assert.deepEqual(results, ['interrupted', 'delivery', 'codex', 'current']);
});
