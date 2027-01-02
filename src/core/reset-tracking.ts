import fs from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { ADDABLE_ACCOUNT_PROVIDERS, DURATION_MS, isOneOf, type AddableProviderId } from '../shared/catalog.ts';
import type { Clock } from '../providers/common.ts';
import { systemErrorCode } from './errors.ts';
import { isObject, parseJson, writeFileAtomic } from './files.ts';
import { activeAt, parseList, requestList, validInstant, type AnnouncementList } from './reset-announcements.ts';

const FREQUENCY_MS = 2 * DURATION_MS.MINUTE;
const POLL = { current: 'current', stale: 'stale', interrupted: 'interrupted' } as const;

interface Polling {
  refresh: (provider: AddableProviderId) => Promise<unknown>;
  report: (status: (typeof POLL)[keyof typeof POLL]) => void;
}

export type ResetTracking = Awaited<ReturnType<typeof createResetTracking>>;

type Trigger = { since: number } & ({ key: string } | { platform: AddableProviderId });
type Watch = Trigger & { complete: boolean };
interface State {
  list: AnnouncementList | null;
  watches: Watch[];
}

function parseState(value: unknown): State {
  if (!isObject(value) || !Array.isArray(value.watches)) throw new Error('Invalid state');
  const list = value.list === null ? null : parseList(value.list);
  const keys = new Set(list?.events.map(e => e.key));
  const watches = value.watches.map((w: unknown): Watch => {
    if (isObject(w) && validInstant(w.since) && typeof w.complete === 'boolean') {
      const { key, platform, since, complete } = w;
      if (typeof key === 'string' && keys.has(key)) return { key, since, complete };
      if (isOneOf(ADDABLE_ACCOUNT_PROVIDERS, platform)) return { platform, since, complete };
    }
    throw new Error('Invalid watch');
  });
  return { list, watches };
}

async function load(file: string): Promise<State> {
  try {
    return parseState(parseJson(await fs.readFile(file, 'utf8')));
  } catch (error) {
    if (systemErrorCode(error) === 'ENOENT') return { list: null, watches: [] };
  }
  throw new Error('Invalid reset tracking state');
}

function reconcile(state: State, list: AnnouncementList, now: number): State {
  const starts = new Map(state.watches.flatMap(w => ('key' in w ? [[w.key, w] as const] : [])));
  const watches = state.watches.filter(w => 'platform' in w && now < w.since + DURATION_MS.DAY);
  const previous = new Map(state.list?.events.map(e => [e.key, e]));
  for (const event of list.events) {
    if (!activeAt(event, now)) continue;
    const old = starts.get(event.key);
    // Restoring the server or publishing a different event must not restart this clock.
    if (old && isDeepStrictEqual(previous.get(event.key), event)) watches.push(old);
    else watches.push({ key: event.key, since: now, complete: false });
  }
  return { list, watches };
}

interface Window {
  platform: AddableProviderId;
  from: number;
  until: number;
}

function windows({ list, watches }: State, now: number): Window[] {
  const events = new Map(list?.events.map(e => [e.key, e]));
  const result: Window[] = [];
  for (const watch of watches) {
    if (watch.complete) continue;
    const from = watch.since;
    const end = from + DURATION_MS.DAY;
    if ('platform' in watch) {
      if (now < end) result.push({ platform: watch.platform, from, until: end });
      continue;
    }
    const event = events.get(watch.key);
    if (!event || !activeAt(event, now)) continue;
    const { platform, targetAt, expiresAt } = event;
    const until = Math.min(end, expiresAt);
    if (now < until) result.push({ platform, from, until });
    if (targetAt !== null && targetAt >= end) {
      const follow = targetAt - FREQUENCY_MS;
      const stop = Math.min(follow + DURATION_MS.DAY, expiresAt);
      if (now < stop) result.push({ platform, from: follow, until: stop });
    }
  }
  return result;
}

function matches(watch: Watch, trigger: Trigger) {
  if (watch.since !== trigger.since) return false;
  return 'key' in trigger ? 'key' in watch && watch.key === trigger.key : 'platform' in watch && watch.platform === trigger.platform;
}

export async function createResetTracking(file: string, clock: Clock, request: typeof fetch = fetch) {
  let state = await load(file);
  const lastRead = new Map<AddableProviderId, number>();
  let changed: (() => void) | undefined;
  let writing: Promise<unknown> = Promise.resolve();

  // Compare with the last durable version inside the queue, after the network wait.
  function update(change: (current: State) => State | null) {
    const pending = writing.then(async () => {
      const next = change(state);
      if (!next) return false;
      if (isDeepStrictEqual(next, state)) return true;
      await writeFileAtomic(file, JSON.stringify(next));
      state = next;
      changed?.();
      return true;
    });
    writing = pending.catch(() => undefined);
    return pending;
  }

  async function poll() {
    try {
      const list = await requestList(request);
      const applied = await update(current => {
        const old = current.list;
        if (old && (list.epoch < old.epoch || (list.epoch === old.epoch && list.revision < old.revision))) {
          return null;
        }
        if (old?.epoch === list.epoch && old.revision === list.revision && !isDeepStrictEqual(list, old))
          throw new Error('Conflicting announcement list');
        return reconcile(current, list, clock());
      });
      return applied ? POLL.current : POLL.stale;
    } catch {
      // Network, JSON and filesystem errors can contain private response or path fragments.
      return POLL.interrupted;
    }
  }

  function active() {
    const now = clock();
    return structuredClone(state.list?.events.filter(e => activeAt(e, now)) ?? []);
  }

  function candidate(platform: AddableProviderId, since: number) {
    return update(current => {
      const now = clock();
      const watches = current.watches.filter(w => 'key' in w || now < w.since + DURATION_MS.DAY);
      if (since <= now && now < since + DURATION_MS.DAY && !watches.some(w => matches(w, { platform, since })))
        watches.push({ platform, since, complete: false });
      return { list: current.list, watches };
    });
  }

  function complete(trigger: Trigger) {
    return update(current => ({
      list: current.list,
      watches: current.watches.map(w => (matches(w, trigger) ? { ...w, complete: true } : w))
    }));
  }

  function read(platform: AddableProviderId, at: number) {
    lastRead.set(platform, Math.max(at, lastRead.get(platform) ?? 0));
    changed?.();
  }

  function nextRead(platform: AddableProviderId) {
    const last = lastRead.get(platform);
    let next: number | null = null;
    for (const window of windows(state, clock())) {
      if (window.platform !== platform) continue;
      const due = last === undefined || last < window.from ? window.from : last + FREQUENCY_MS;
      if (due < window.until && (next === null || due < next)) next = due;
    }
    return next;
  }

  function watching(platform: AddableProviderId) {
    const now = clock();
    return windows(state, now).some(w => w.platform === platform && w.from <= now);
  }

  function start({ refresh, report }: Polling) {
    let timer: NodeJS.Timeout | undefined;
    let generation = 0;
    let polling = false;
    let stopped = false;
    let pollAt = clock();
    const busy = new Set<AddableProviderId>();
    const retryAt = new Map<AddableProviderId, number>();

    function deadline(platform: AddableProviderId) {
      if (busy.has(platform)) return Infinity;
      return Math.max(nextRead(platform) ?? Infinity, retryAt.get(platform) ?? 0);
    }

    function schedule() {
      if (polling || stopped) return;
      clearTimeout(timer);
      const next = Math.min(pollAt, ...ADDABLE_ACCOUNT_PROVIDERS.map(p => deadline(p)));
      timer = setTimeout(() => void tick(), Math.max(0, next - clock()));
    }

    function current(turn: number) {
      return !stopped && turn === generation;
    }

    async function dispatch(platform: AddableProviderId) {
      busy.add(platform);
      try {
        await refresh(platform);
        retryAt.delete(platform);
      } finally {
        busy.delete(platform);
        // A joined or unavailable read may leave the same deadline unserved.
        // Retry at the next poll without claiming that any account was read.
        if ((nextRead(platform) ?? Infinity) <= clock()) retryAt.set(platform, pollAt);
        schedule();
      }
    }

    async function tick() {
      const turn = ++generation;
      let status: Awaited<ReturnType<typeof poll>> | undefined;
      const now = clock();
      if (pollAt <= now) {
        polling = true;
        pollAt = now + DURATION_MS.MINUTE;
        status = await poll();
        if (!current(turn)) return;
        polling = false;
      }
      const due = ADDABLE_ACCOUNT_PROVIDERS.filter(p => deadline(p) <= clock());
      const reads = due.map(p => dispatch(p));
      // The next list request cannot depend on a provider finishing.
      schedule();
      const results = await Promise.allSettled(reads);
      if (!current(turn)) return;
      if (results.some(r => r.status === 'rejected')) status = POLL.interrupted;
      if (status) report(status);
    }

    function resume() {
      if (stopped) return;
      clearTimeout(timer);
      pollAt = clock();
      void tick();
    }

    function stop() {
      stopped = true;
      changed = undefined;
      clearTimeout(timer);
    }

    changed = schedule;
    resume();
    return { resume, stop };
  }

  return { poll, active, candidate, complete, read, nextRead, watching, start };
}
