import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { systemErrorCode } from '../core/errors.ts';
import type { FaultLog } from '../core/faults.ts';
import { isObject, parseJson, writeFileAtomic } from '../core/files.ts';
import {
  activeAt,
  listStatus,
  parseList,
  POLL,
  requestList,
  validEventKey,
  type Announcement,
  type AnnouncementList
} from '../core/reset-announcements.ts';
import { resetDuration } from '../core/reset-history.ts';
import { isMeasurementFresh, tightestWindow } from '../core/selection.ts';
import { inQuietHours } from '../core/settings.ts';
import { defaultShownAccount, limitGroupKey, visibleAccountWindows } from '../shared/account-state.ts';
import { DURATION_MS } from '../shared/catalog.ts';
import { formatAccountName } from '../shared/format.ts';
import { translator } from '../shared/i18n/index.ts';
import type { ResetAlert, Settings, Snapshot } from '../shared/types.ts';

interface Options {
  dataDir: string;
  clock: () => number;
  faults: FaultLog;
  snapshot: () => Snapshot;
  notify: (notice: Pick<ResetAlert, 'platform' | 'targetAt'>) => void;
  changed: () => void;
}

interface Ledger {
  list: AnnouncementList | null;
  seen: string[];
}

async function load(file: string): Promise<Ledger> {
  try {
    const value = parseJson(await fs.readFile(file, 'utf8'));
    if (isObject(value) && Array.isArray(value.seen) && value.seen.every(validEventKey)) {
      return { list: parseList(value.list), seen: value.seen };
    }
  } catch (error) {
    if (systemErrorCode(error) === 'ENOENT') return { list: null, seen: [] };
  }
  throw new Error('Invalid reset alerts');
}

function visible({ platform, scope }: Announcement, settings: Settings) {
  if (settings.hiddenProviders.includes(platform)) return false;
  if (scope.group === null) return true;
  const group = limitGroupKey(platform, scope.group);
  return !settings.hiddenLimitGroups.some(key => key.trim().toLowerCase() === group);
}

function localQuota({ platform, scope }: Announcement, { providers, settings }: Snapshot, now: number): ResetAlert['quota'] {
  const accounts = providers.find(p => p.id === platform)?.accounts.filter(a => a.enabled && !a.monitorOnly) ?? [];
  const account = defaultShownAccount(accounts.filter(a => !scope.plan || a.plan?.toLowerCase() === scope.plan));
  if (!account || !isMeasurementFresh(account, now)) return null;
  const windows = visibleAccountWindows(account, settings.hiddenLimitGroups).filter(window => {
    const minutes = resetDuration(platform, window);
    return (
      minutes !== null &&
      (scope.minutes === null || scope.minutes === minutes) &&
      (scope.group === null || window.scope?.toLowerCase() === scope.group.toLowerCase())
    );
  });
  const limit = tightestWindow({ ...account, windows });
  if (!limit?.durationMinutes) return null;
  return {
    minutes: limit.durationMinutes,
    remainingPercent: limit.remainingPercent,
    group: limit.scope ?? null,
    account: accounts.length > 1 ? formatAccountName(account, translator(settings.language)) : null
  };
}

export async function createResetAlerts({ dataDir, clock, faults, snapshot, notify, changed }: Options) {
  const file = path.join(dataDir, 'reset-alerts.json');
  function failure() {
    faults.record('resetAlerts', new Error());
    return null;
  }
  let ledger = await load(file).catch(failure);
  let writing = Promise.resolve();
  const shutdown = new AbortController();
  let polling: AbortController | undefined;
  let timer: NodeJS.Timeout | undefined;
  let storageFailed = false;
  function stopped() {
    return shutdown.signal.aborted;
  }

  function current(): ResetAlert[] {
    if (!ledger?.list || storageFailed || stopped()) return [];
    const state = snapshot();
    const now = clock();
    return ledger.list.events
      .filter(e => activeAt(e, now) && visible(e, state.settings))
      .map(event => {
        const { key, platform, scope, announcedAt, targetAt, expiresAt } = event;
        return { key, platform, scope, announcedAt, targetAt, expiresAt, quota: localQuota(event, state, now) };
      });
  }

  async function apply(list: AnnouncementList) {
    if (!ledger || stopped()) return;
    if (listStatus(ledger.list, list) !== POLL.current) {
      faults.record('resetFeed', new Error());
      return;
    }
    const now = clock();
    const seen = new Set(ledger.seen);
    const fresh = list.events.filter(e => activeAt(e, now) && !seen.has(e.key));
    if (!storageFailed && !fresh.length && isDeepStrictEqual(ledger.list, list)) return;
    // Claim the public keys before notifying. Quiet hours suppress a toast permanently.
    const next = { list, seen: [...ledger.seen, ...fresh.map(e => e.key)] };
    // Keep the version floor in memory even if a withdrawal cannot reach disk.
    ledger = { list, seen: ledger.seen };
    try {
      await writeFileAtomic(file, JSON.stringify(next));
    } catch {
      storageFailed = true;
      failure();
      if (!stopped()) changed();
      return;
    }
    storageFailed = false;
    ledger = next;
    if (stopped()) return;
    changed();
    for (const event of fresh) {
      const { settings } = snapshot();
      const at = clock();
      if (settings.notifications && !inQuietHours(settings.quietHours, new Date(at)) && visible(event, settings) && activeAt(event, at)) {
        notify({ platform: event.platform, targetAt: event.targetAt });
      }
    }
  }

  function accept(list: AnnouncementList) {
    writing = writing
      .then(() => apply(list))
      .catch(() => {
        failure();
      });
    return writing;
  }

  // A measurement device supplies its own accepted list. Other desktops only read the public feed.
  function startPublic(request: typeof fetch = fetch) {
    async function poll() {
      if (stopped()) return;
      polling?.abort();
      polling = new AbortController();
      const { signal } = polling;
      try {
        const list = await requestList(request, signal);
        if (!signal.aborted) await accept(list);
      } catch {
        if (!signal.aborted) faults.record('resetFeed', new Error());
      }
    }
    function resume() {
      clearInterval(timer);
      if (!stopped()) timer = setInterval(() => void poll(), DURATION_MS.MINUTE);
      return poll();
    }
    void resume();
    return { resume };
  }

  function stop() {
    shutdown.abort();
    clearInterval(timer);
    polling?.abort();
  }

  return { current, accept, startPublic, stop };
}
