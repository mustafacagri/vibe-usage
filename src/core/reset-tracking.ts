import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { ADDABLE_ACCOUNT_PROVIDERS, DURATION_MS, isOneOf, type AddableProviderId } from '../shared/catalog.ts';
import type { Clock } from '../providers/common.ts';
import type { ResetHistory, ResetSignal } from './reset-history.ts';
import { systemErrorCode } from './errors.ts';
import { isObject, parseJson, writeFileAtomic } from './files.ts';
import {
  activeAt,
  inWindow,
  listStatus,
  POLL,
  parseEvent,
  parseList,
  requestList,
  STATUS,
  validInstant,
  type AnnouncementList
} from './reset-announcements.ts';
import { createDelivery, enqueue, EVENT, FREQUENCY_MS, parseObservation, parseOutbox, type Measurement } from './reset-delivery.ts';
import { parseCheckpoints, type Pending, type Recovery, type Checkpoint } from './reset-recovery.ts';
import { parseHealth, recordHealth, scheduleFor, type HealthState, type Round } from './reset-health.ts';

interface Polling {
  refresh: (provider: AddableProviderId) => Promise<unknown>;
  syncSettings?: () => Promise<unknown>;
  onList?: ((list: AnnouncementList) => void) | undefined;
  onPending?: (canSend: () => boolean) => void;
  report: (status: (typeof POLL)[keyof typeof POLL]) => void;
}

export type ResetTracking = Awaited<ReturnType<typeof createResetTracking>>;

type Trigger = { since: number } & ({ key: string } | { platform: AddableProviderId });
type Watch = Trigger & { complete: boolean };
interface State extends HealthState {
  list: AnnouncementList | null;
  expired: AnnouncementList['events'];
  watches: Watch[];
  checkpoints: Checkpoint[];
}

function parseState(value: unknown): State {
  if (!isObject(value) || !Array.isArray(value.watches)) throw new Error('Invalid state');
  const list = value.list === null ? null : parseList(value.list);
  const expired: unknown = value.expired ?? [];
  if (!Array.isArray(expired)) throw new Error('Invalid expired announcements');
  const keys = new Set(list?.events.map(e => e.key));
  const watches = value.watches.map((w: unknown): Watch => {
    if (isObject(w) && validInstant(w.since) && typeof w.complete === 'boolean') {
      const { key, platform, since, complete } = w;
      if (typeof key === 'string' && keys.has(key)) return { key, since, complete };
      if (isOneOf(ADDABLE_ACCOUNT_PROVIDERS, platform)) return { platform, since, complete };
    }
    throw new Error('Invalid watch');
  });
  return {
    list,
    expired: expired.map(parseEvent),
    watches,
    checkpoints: parseCheckpoints(value.checkpoints),
    health: value.health === undefined ? [] : parseHealth(value.health),
    outbox: value.outbox === undefined ? [] : parseOutbox(value.outbox)
  };
}

async function load(file: string): Promise<State> {
  try {
    return parseState(parseJson(await fs.readFile(file, 'utf8')));
  } catch (error) {
    if (systemErrorCode(error) === 'ENOENT') return { list: null, expired: [], watches: [], checkpoints: [], health: [], outbox: [] };
  }
  throw new Error('Invalid reset tracking state');
}

// Completion ends frequent reads, but other confirmed scopes can still be in transit.
function allowsClaude(entry: ReturnType<typeof parseObservation>, event: AnnouncementList['events'][number] | undefined, now: number) {
  return (
    event?.platform === entry.platform &&
    event.announcedAt <= entry.firstSeenAt &&
    inWindow(event, now) &&
    (event.status === STATUS.announced || event.status === STATUS.completed)
  );
}

function reconcile(state: State, list: AnnouncementList, now: number): State {
  const starts = new Map(state.watches.flatMap(w => ('key' in w ? [[w.key, w] as const] : [])));
  const watches = state.watches.filter(w => 'platform' in w && now < w.since + DURATION_MS.DAY);
  const previous = new Map(state.list?.events.map(e => [e.key, e]));
  for (const event of list.events) {
    if (!activeAt(event, now)) continue;
    const old = starts.get(event.key);
    // Restoring the server or publishing a different event must not restart this clock.
    watches.push(old ?? { key: event.key, since: now, complete: false });
  }
  // A list omission before expiry is a withdrawal. Natural expiry is not a
  // correction of historical scope. Keep it only while a refill can overlap.
  const updated = new Map(list.events.map(e => [e.key, e]));
  const expired = [...state.expired, ...[...previous.values()].filter(e => starts.get(e.key)?.complete === false)]
    .map(e => updated.get(e.key) ?? e)
    .filter(e => e.status === STATUS.announced && now >= e.expiresAt && now < e.expiresAt + DURATION_MS.DAY);
  const outbox = state.outbox.filter(entry => {
    if (entry.event !== EVENT.observation || entry.announcement === null) return true;
    const key = entry.announcement;
    const event = updated.get(key);
    const sameScope = isDeepStrictEqual(previous.get(key)?.scope, event?.scope);
    if (entry.platform === 'claude') return sameScope && allowsClaude(entry, event, now);
    return !event || !activeAt(event, now) || sameScope;
  });
  return { ...state, list, watches, outbox, expired };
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
  const expired = [...current.expired];
  const open = (current.list?.events ?? []).flatMap(event => {
    const since = starts.get(event.key);
    if (since === undefined) return [];
    // Poll failures leave the previous list in place past its deadline.
    if (now >= event.expiresAt) expired.push(event);
    return activeAt(event, now) ? [{ ...event, since }] : [];
  });
  return { open, expired };
}

function link({ open, expired }: ReturnType<typeof openEvents>, { scope, plan, at }: ResetSignal) {
  function eligible(e: AnnouncementList['events'][number]) {
    return (
      e.platform === scope.provider &&
      activeAt(e, at) &&
      (e.scope.minutes === null || e.scope.minutes === scope.minutes) &&
      (e.scope.group === null || e.scope.group === scope.group) &&
      (e.scope.plan === null || e.scope.plan === plan)
    );
  }
  const matches = open.filter(eligible);
  // One refill must never corroborate two overlapping announcements.
  if (matches.length + expired.filter(eligible).length > 1) return null;
  return matches[0];
}

function groupKey(scope: ResetSignal['scope'], announcement: string | null) {
  return JSON.stringify([scope.minutes, scope.group, announcement]);
}

function memberKey({ plan, at }: { plan?: string | undefined; at: number }) {
  return JSON.stringify([plan, at]);
}

function assess(current: State, history: ResetHistory, pending: readonly Pending[], now: number) {
  const events = openEvents(current, now);
  const previous = new Map<string, NonNullable<Pending['last']>>();
  const groups = new Map<string, { first: Pending; event: ReturnType<typeof link>; members: Map<string, Pending> }>();
  for (const entry of pending) {
    const { signal, since } = entry;
    if (since > now || now >= since + DURATION_MS.DAY) continue;
    const event = link(events, signal);
    if (entry.last) previous.set(groupKey(signal.scope, entry.last.packet.announcement), entry.last);
    const id = groupKey(signal.scope, event === null ? 'ambiguous' : (event?.key ?? null));
    const group = groups.get(id) ?? { first: entry, event, members: new Map<string, Pending>() };
    // A later announcement can split signals of the same plan. Keep every
    // distinct first-read time so a refill belongs to exactly one group.
    const member = memberKey(signal);
    if (!group.members.has(member)) group.members.set(member, entry);
    groups.set(id, group);
  }
  let next = current;
  const results = [];
  const additions: Measurement[] = [];
  const remaining: Pending[] = [];
  for (const [id, { first, event, members }] of groups) {
    const { signal, since } = first;
    const { scope } = signal;
    next = addCandidate(next, scope.provider, since, now);
    if (event === null) {
      // Overlap is not absence. Wait for disambiguation before publishing.
      results.push({ event, complete: false });
      for (const member of members.values()) remaining.push({ ...member, since });
      continue;
    }
    const target = event?.scope.plan ? { ...scope, plan: event.scope.plan } : scope;
    const summary = history.summary(target, {
      since: signal.at,
      now,
      announced: event !== undefined,
      includes: sample => members.has(memberKey(sample))
    });
    // The announcement owns its aggregate, even if its first signal now
    // belongs to another plan. A late link can also adopt an unsplit rollout.
    const original = first.last && groupKey(scope, first.last.packet.announcement);
    let last = previous.get(id) ?? (original && !groups.has(original) ? first.last : undefined);
    const prior = last?.packet;
    const announcedScope = event?.scope ?? null;
    // After a restart some previously confirmed chains may still be waiting
    // for a verified login. Keep the durable observation until they return.
    const observation = summary.observation;
    const regressed =
      prior &&
      last?.scope?.plan === announcedScope?.plan &&
      observation !== null &&
      (observation.seen < prior.seen || observation.firstSeenAt > prior.firstSeenAt || observation.lastSeenAt < prior.lastSeenAt);
    const complete = summary.complete && !regressed;
    results.push({ event, complete });
    if (observation && !regressed) {
      const packet = parseObservation({
        event: EVENT.observation,
        platform: scope.provider,
        rollout: prior?.rollout ?? randomUUID(),
        announcement: event?.key ?? null,
        at: now,
        ...observation
      });
      // No new observation when only the polling clock moved.
      if (!prior || !isDeepStrictEqual(last?.scope, announcedScope) || !isDeepStrictEqual({ ...prior, at: now }, packet)) {
        additions.push(packet);
        last = { packet, scope: announcedScope };
      }
    }
    if (!complete) {
      // A late plan-specific announcement can split a previously shared scope.
      for (const member of members.values()) {
        if (member === first && last) remaining.push({ signal, since, last });
        else remaining.push({ signal: member.signal, since });
      }
    }
  }
  for (const { event, complete } of results) {
    if (!complete) continue;
    if (event && results.every(r => r.event?.key !== event.key || r.complete)) next = finish(next, event);
  }
  // A revised list may merge two watches. Close both prior starts once
  // their signals have finished or moved to the surviving earlier watch.
  const open = new Set(remaining.map(entry => entry.since));
  const closed = new Set(pending.map(entry => entry.since).filter(since => !open.has(since)));
  const platform = pending[0]?.signal.scope.provider;
  if (platform) {
    next = {
      ...next,
      watches: next.watches.map(w => ('platform' in w && w.platform === platform && closed.has(w.since) ? { ...w, complete: true } : w))
    };
  }
  return { next: { ...next, outbox: enqueue(next.outbox, additions) }, remaining };
}

export async function createResetTracking(
  file: string,
  clock: Clock,
  request: typeof fetch = fetch,
  resume?: { recovery: Recovery; history: ResetHistory }
) {
  let state = await load(file);
  const lastRead = new Map<AddableProviderId, { at: number; through: number }>();
  let changed: (() => void) | undefined;
  let pendingDelivery: (() => void) | undefined;
  let writing: Promise<unknown> = Promise.resolve();

  // Compare with the last durable version inside the queue, after the network wait.
  function update(change: (current: State) => State) {
    const pending = writing.then(async () => {
      const next = change(state);
      if (isDeepStrictEqual(next, state)) return;
      await writeFileAtomic(file, JSON.stringify(next));
      const queued = next.outbox.length > state.outbox.length;
      state = next;
      changed?.();
      if (queued) pendingDelivery?.();
    });
    writing = pending.catch(() => undefined);
    return pending;
  }

  type Routine = (platform: AddableProviderId, at: number) => number | null;
  let routine: Routine = () => null;

  function scheduled(current: State, platform: AddableProviderId, at: number) {
    const normal = routine(platform, at);
    if (normal === null) return null;
    const { next, active } = rapidPlan(current, platform, at);
    return scheduleFor(platform, at, normal, next, active);
  }

  function calendars(current: State, source: 'poll' | 'settings' = 'poll') {
    const at = clock();
    let next = { ...current, checkpoints: current.checkpoints.filter(c => at < c.until && c.version === recovery?.version) };
    for (const { schedule } of current.health) {
      const plan = scheduled(current, schedule.platform, at);
      if (!plan) continue;
      // Settings can move a future deadline. A missed deadline stays due
      // until a new reading or a change of monitoring mode.
      const mayPostpone = source === 'settings' && at < schedule.nextCheckAt;
      if (!mayPostpone && plan.event === schedule.event && plan.nextCheckAt >= schedule.nextCheckAt) continue;
      next = { ...next, ...recordHealth(next, plan) };
    }
    return next;
  }

  function reschedule(nextRoutine: Routine) {
    routine = nextRoutine;
    return update(current => calendars(current, 'settings'));
  }

  async function poll(): Promise<(typeof POLL)[keyof typeof POLL]> {
    try {
      const list = await requestList(request).catch(() => null);
      let status: (typeof POLL)[keyof typeof POLL] = POLL.interrupted;
      await update(current => {
        // Watches can expire even when the public feed is unreachable.
        if (!list) return calendars(current);
        status = listStatus(current.list, list);
        if (status !== POLL.current) return calendars(current);
        return calendars(reconcile(current, list, clock()));
      });
      return status;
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

  const pendingSignals = new Map<AddableProviderId, Pending[]>();
  const recovery = resume?.recovery;
  if (resume && recovery) {
    for (const checkpoint of state.checkpoints) {
      if (checkpoint.version !== recovery.version || clock() >= checkpoint.until) continue;
      const { pending, chains } = recovery.restore(checkpoint);
      pendingSignals.set(checkpoint.platform, pending);
      resume.history.restore(checkpoint.platform, recovery, chains);
    }
  }
  async function measure(platform: AddableProviderId, history: ResetHistory, fresh: readonly ResetSignal[], round: Round) {
    const added = fresh.map(signal => ({ signal, since: signal.at }));
    const pending = [...(pendingSignals.get(platform) ?? []), ...added].sort((a, b) => a.since - b.since || a.signal.at - b.signal.at);
    pendingSignals.set(platform, pending);
    let remaining: Pending[] = [];
    await update(current => {
      const at = clock();
      const assessment = assess(current, history, pending, at);
      remaining = assessment.remaining;
      const checkpoints = current.checkpoints.filter(c => c.platform !== platform && at < c.until);
      if (recovery && remaining.length) {
        const since = Math.min(...remaining.map(p => p.since));
        checkpoints.push(recovery.checkpoint(platform, remaining, history.protect(platform, recovery, since)));
      }
      const next = { ...assessment.next, checkpoints };
      const plan = scheduled(next, platform, at);
      return plan ? { ...next, ...recordHealth(next, plan, round) } : next;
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

  function rapidPlan(current: State, platform: AddableProviderId, at: number) {
    const last = lastRead.get(platform);
    let next: number | null = null;
    let active = false;
    for (const window of windows(current, at)) {
      if (window.platform !== platform) continue;
      if (window.from <= at) active = true;
      const due = last === undefined || last.through < window.from ? window.from : last.at + FREQUENCY_MS;
      if (due < window.until && (next === null || due < next)) next = due;
    }
    return { next, active };
  }

  function nextRead(platform: AddableProviderId) {
    return rapidPlan(state, platform, clock()).next;
  }

  function watching(platform: AddableProviderId) {
    return rapidPlan(state, platform, clock()).active;
  }

  function start({ refresh, report, onPending, syncSettings, onList }: Polling) {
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
        pendingDelivery = undefined;
        status = await poll();
        if (!current(turn)) return;
        // A different process can hide a tool while the desktop sleeps.
        // Reading the feed alone never authorizes a queued packet or a refresh.
        try {
          if (syncSettings) await syncSettings();
        } catch {
          if (!current(turn)) return;
          polling = false;
          for (const platform of ADDABLE_ACCOUNT_PROVIDERS) retryAt.set(platform, pollAt);
          report(POLL.interrupted);
          schedule();
          return;
        }
        if (!current(turn)) return;
        polling = false;
        if (status === POLL.current && state.list) onList?.(structuredClone(state.list));
        pendingDelivery = () => onPending?.(() => !stopped && !polling && pendingDelivery !== undefined);
        pendingDelivery();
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
      pendingDelivery = undefined;
      clearTimeout(timer);
    }

    changed = schedule;
    resume();
    return { resume, stop };
  }

  const deliver = createDelivery(clock, request, {
    first: visible => {
      const hidden = new Set<AddableProviderId>();
      return state.outbox.find(({ platform }) => {
        if (hidden.has(platform)) return false;
        if (visible(platform)) return true;
        hidden.add(platform);
        return false;
      });
    },
    allowed: entry =>
      entry.event !== EVENT.observation ||
      entry.platform !== 'claude' ||
      allowsClaude(
        entry,
        state.list?.events.find(e => e.key === entry.announcement),
        clock()
      ),
    // Hidden platforms can precede this packet. A correction can remove it in flight.
    remove: entry => update(current => ({ ...current, outbox: current.outbox.filter(packet => packet !== entry) }))
  });

  return { poll, active, deliver, candidate, complete, measure, reschedule, read, nextRead, watching, start };
}
