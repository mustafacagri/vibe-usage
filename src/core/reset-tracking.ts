import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { ADDABLE_ACCOUNT_PROVIDERS, DURATION_MS, isOneOf, type AddableProviderId } from '../shared/catalog.ts';
import type { Clock } from '../providers/common.ts';
import type { ResetHistory, ResetSignal } from './reset-history.ts';
import { systemErrorCode } from './errors.ts';
import { isObject, parseJson, writeFileAtomic } from './files.ts';
import { activeAt, parseList, requestList, validInstant, type AnnouncementList } from './reset-announcements.ts';
import { createDelivery, enqueue, OBSERVATION, parseMeasurement, parseOutbox, type Measurement } from './reset-delivery.ts';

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
  outbox: Measurement[];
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
  return { list, watches, outbox: value.outbox === undefined ? [] : parseOutbox(value.outbox) };
}

async function load(file: string): Promise<State> {
  try {
    return parseState(parseJson(await fs.readFile(file, 'utf8')));
  } catch (error) {
    if (systemErrorCode(error) === 'ENOENT') return { list: null, watches: [], outbox: [] };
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
  const active = new Map(list.events.filter(e => activeAt(e, now)).map(e => [e.key, e]));
  const outbox = state.outbox.filter(entry => {
    if (entry.platform !== 'claude') return true;
    const key = entry.announcement;
    return key !== null && active.has(key) && isDeepStrictEqual(previous.get(key), active.get(key));
  });
  return { list, watches, outbox };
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

function addCandidate(current: State, platform: AddableProviderId, since: number, now: number): State {
  const watches = current.watches.filter(w => 'key' in w || now < w.since + DURATION_MS.DAY);
  if (since <= now && now < since + DURATION_MS.DAY && !watches.some(w => matches(w, { platform, since })))
    watches.push({ platform, since, complete: false });
  return { ...current, watches };
}

function finish(current: State, trigger: Trigger): State {
  return {
    ...current,
    watches: current.watches.map(w => (matches(w, trigger) ? { ...w, complete: true } : w))
  };
}

function openEvents(current: State, now: number) {
  const starts = new Map(current.watches.flatMap(w => ('key' in w && !w.complete ? [[w.key, w.since] as const] : [])));
  return (
    current.list?.events.flatMap(event => {
      const since = starts.get(event.key);
      return since !== undefined && activeAt(event, now) ? [{ ...event, since }] : [];
    }) ?? []
  );
}

function link(events: ReturnType<typeof openEvents>, { scope, plan, at }: ResetSignal) {
  const matches = events.filter(
    e =>
      e.platform === scope.provider &&
      e.announcedAt <= at &&
      (e.scope.minutes === null || e.scope.minutes === scope.minutes) &&
      (e.scope.group === null || e.scope.group === scope.group) &&
      (e.scope.plan === null || e.scope.plan === plan)
  );
  // One refill must never corroborate two overlapping announcements.
  return matches.length === 1 ? matches[0] : undefined;
}

interface Pending {
  signal: ResetSignal;
  since: number;
  rollout: string;
  last?: Measurement;
}

function assess(current: State, history: ResetHistory, pending: readonly Pending[], now: number) {
  const events = openEvents(current, now);
  const groups = new Map<string, { first: Pending; event: ReturnType<typeof link>; plans: Map<string, Pending> }>();
  for (const entry of pending) {
    const { signal, since } = entry;
    if (since > now || now >= since + DURATION_MS.DAY) continue;
    const event = link(events, signal);
    const id = JSON.stringify([signal.scope.minutes, signal.scope.group, event?.key]);
    const group = groups.get(id) ?? { first: entry, event, plans: new Map<string, Pending>() };
    // Preserve each plan for a late announcement, with one fixed start for the rollout.
    if (!group.plans.has(signal.plan)) group.plans.set(signal.plan, entry);
    groups.set(id, group);
  }
  let next = current;
  const results = [];
  const additions: Measurement[] = [];
  const remaining: Pending[] = [];
  for (const { first, event, plans } of groups.values()) {
    const { signal, since } = first;
    const { scope } = signal;
    next = addCandidate(next, scope.provider, since, now);
    const target = event?.scope.plan ? { ...scope, plan: event.scope.plan } : scope;
    const summary = history.summary(target, { since: signal.at, now, announced: event !== undefined });
    results.push({ platform: scope.provider, event, since, complete: summary.complete });
    const { rollout } = first;
    let last = first.last;
    if (summary.observation) {
      const packet = parseMeasurement({
        event: OBSERVATION,
        platform: scope.provider,
        rollout,
        announcement: event?.key ?? null,
        at: now,
        ...summary.observation
      });
      // No new observation when only the polling clock moved.
      if (!last || !isDeepStrictEqual({ ...last, at: now }, packet)) {
        additions.push(packet);
        last = packet;
      }
    }
    if (!summary.complete) {
      // A late plan-specific announcement can split a previously shared scope.
      for (const member of plans.values()) {
        if (member === first && last) remaining.push({ signal, since, rollout, last });
        else remaining.push({ ...member, since });
      }
    }
  }
  for (const { platform, event, since, complete } of results) {
    if (!complete) continue;
    if (event && results.every(r => r.event?.key !== event.key || r.complete)) next = finish(next, event);
    if (results.every(r => r.since !== since || r.complete)) next = finish(next, { platform, since });
  }
  return { next: { ...next, outbox: enqueue(next.outbox, additions) }, remaining };
}

export async function createResetTracking(file: string, clock: Clock, request: typeof fetch = fetch) {
  let state = await load(file);
  const lastRead = new Map<AddableProviderId, { at: number; through: number }>();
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
    return update(current => addCandidate(current, platform, since, clock()));
  }

  function complete(trigger: Trigger) {
    return update(current => finish(current, trigger));
  }

  // Plan and model names are used only while the evidence chain is in memory.
  // A restart retains the bounded schedule, never the identity of a sample.
  const pendingSignals = new Map<AddableProviderId, Pending[]>();
  async function measure(platform: AddableProviderId, history: ResetHistory, fresh: readonly ResetSignal[]) {
    const added = fresh.map(signal => ({ signal, since: signal.at, rollout: randomUUID() }));
    const pending = [...(pendingSignals.get(platform) ?? []), ...added].sort((a, b) => a.since - b.since || a.signal.at - b.signal.at);
    if (!pending.length) return;
    pendingSignals.set(platform, pending);
    let remaining: Pending[] = [];
    await update(current => {
      const assessment = assess(current, history, pending, clock());
      remaining = assessment.remaining;
      return assessment.next;
    });
    // Only discard evidence after its completion has reached durable storage.
    pendingSignals.set(platform, remaining);
  }

  function read(platform: AddableProviderId, at: number, through = at) {
    // A batch can encounter several triggers. It serves them all, but its
    // first trigger sets the clock for the next round.
    const last = lastRead.get(platform);
    if (last && at < last.at) return;
    lastRead.set(platform, { at, through: Math.max(through, last?.through ?? 0) });
    changed?.();
  }

  function nextRead(platform: AddableProviderId) {
    const last = lastRead.get(platform);
    let next: number | null = null;
    for (const window of windows(state, clock())) {
      if (window.platform !== platform) continue;
      const due = last === undefined || last.through < window.from ? window.from : last.at + FREQUENCY_MS;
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

  const deliver = createDelivery(clock, request, {
    first: () => state.outbox[0],
    allowed: entry =>
      entry.platform !== 'claude' ||
      active().some(e => e.platform === entry.platform && e.key === entry.announcement && e.announcedAt <= entry.firstSeenAt),
    // A correction can revoke the head while its response is in flight.
    remove: entry => update(current => (current.outbox[0] === entry ? { ...current, outbox: current.outbox.slice(1) } : current))
  });

  return { poll, active, deliver, candidate, complete, measure, read, nextRead, watching, start };
}
