import fs from 'node:fs/promises';
import type { Recovery } from './reset-recovery.ts';
import type { Round } from './reset-health.ts';
import type { Clock } from '../providers/common.ts';
import type { FetchResult } from '../providers/types.ts';
import { MINUTES, ADDABLE_ACCOUNT_PROVIDERS, isOneOf, type AddableProviderId } from '../shared/catalog.ts';
import type { Account, QuotaWindow } from '../shared/types.ts';
import { asArray, isObject, parseJson, writeFileAtomic } from './files.ts';
import { HISTORY_RETENTION_MS } from './history.ts';
import { normalizeWindow, safeEmail, safePlan } from './model.ts';
import { accountEvidence, summarizeReset, type ResetPeriod, type ResetSample } from './reset-evidence.ts';

type Minutes = typeof MINUTES.WEEK | typeof MINUTES.FIVE_HOURS;
type Scope = { plan?: string } & (
  | { provider: 'codex' | 'claude'; minutes: Minutes; group?: string }
  | { provider: 'antigravity'; minutes: typeof MINUTES.WEEK; group: string }
);

export interface ResetSignal {
  scope: Scope;
  at: number;
  plan: string;
}

export interface ResetRead {
  at: number;
  result: FetchResult | null;
}

export interface ResetHistory {
  record(provider: AddableProviderId, accounts: readonly Account[], reads: ReadonlyMap<string, ResetRead>): ResetSignal[];
  check(provider: AddableProviderId, reads: ReadonlyMap<string, ResetRead>): Round;
  summary(scope: Scope, period: ResetPeriod): ReturnType<typeof summarizeReset>;
  restore(provider: AddableProviderId, recovery: Recovery, chains: string[]): void;
  protect(provider: AddableProviderId, recovery: Recovery, since: number): string[];
  flush(): Promise<void>;
}

interface Timing {
  at: number;
  expectedAt: number | null;
  credits?: number;
}

interface Timeline {
  provider: AddableProviderId;
  minutes: Minutes;
  samples: Timing[];
}

interface Limit {
  group: string | undefined;
  timeline: Timeline;
  evidence: ResetSample[];
}

interface Profile {
  readable: boolean;
  identity: string;
  at: number;
  plan: string | undefined;
  limits: Map<string, Limit>;
}

function validCredits(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function timing({ at, expectedAt, credits }: Timing | ResetSample): Timing {
  return { at, expectedAt, ...(validCredits(credits) ? { credits } : {}) };
}

function parseTiming(value: unknown): Timing[] {
  if (!isObject(value)) return [];
  const { at, expectedAt, credits } = value;
  if (typeof at !== 'number' || !Number.isSafeInteger(at)) return [];
  if (expectedAt !== null && (typeof expectedAt !== 'number' || !Number.isSafeInteger(expectedAt))) return [];
  return [timing({ at, expectedAt, ...(validCredits(credits) ? { credits } : {}) })];
}

function parseTimeline(value: unknown): Timeline[] {
  if (!isObject(value)) return [];
  const { provider, minutes, samples } = value;
  if (!isOneOf(ADDABLE_ACCOUNT_PROVIDERS, provider)) return [];
  if (minutes !== MINUTES.WEEK && minutes !== MINUTES.FIVE_HOURS) return [];
  return [{ provider, minutes, samples: asArray(samples).flatMap(parseTiming) }];
}

async function load(file: string) {
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [];
    throw error;
  }
  // JSON syntax errors can contain a fragment of the private file.
  try {
    return asArray(parseJson(text)).flatMap(parseTimeline);
  } catch {
    throw new Error('Invalid reset history');
  }
}

function duration(provider: AddableProviderId, window: QuotaWindow): Minutes | null {
  if (window.amounts || window.partial || window.stale || window.section === 'details') return null;
  const minutes = window.durationMinutes;
  if (provider === 'antigravity') {
    if (window.active === false || !/^gemini\b/i.test(window.scope ?? '')) return null;
    return minutes === MINUTES.WEEK ? minutes : null;
  }
  return minutes === MINUTES.WEEK || minutes === MINUTES.FIVE_HOURS ? minutes : null;
}

// The adapter result still has the provider's original deadline. The display
// may later hide it for an idle window or retain a plan from a prior read.
function capture(provider: AddableProviderId, read: ResetRead, previous: Profile | undefined, archive: Timeline[]): Profile | null {
  const { at, result } = read;
  // A transport failure supplies no evidence. Keep the previous chain only
  // for a subsequent response that proves it belongs to the same login.
  if (!result) return previous ? { ...previous, readable: false } : null;
  const identity = provider === 'codex' ? result.accountKey : safeEmail(result.signedInAs);
  if (!identity) return null;
  const prior = previous?.identity === identity ? previous : undefined;
  if (prior && at <= prior.at) return prior;
  if (result.completeness !== 'complete' || result.status) return prior ? { ...prior, readable: false } : null;
  const plan = safePlan(result.plan)?.toLowerCase();
  const limits = new Map<string, Limit>();
  for (const input of result.windows) {
    // Normalization strips presentation flags from cached windows.
    if ('stale' in input && input.stale) continue;
    const window = normalizeWindow(input);
    const minutes = duration(provider, window);
    if (!minutes || limits.has(window.id)) continue;
    const old = prior?.limits.get(window.id);
    let limit: Limit;
    if (old?.timeline.samples.length && old.group === window.scope && old.timeline.minutes === minutes) limit = old;
    else {
      const timeline = { provider, minutes, samples: [] };
      archive.push(timeline);
      limit = { group: window.scope, timeline, evidence: [] };
    }
    const sample = {
      at,
      expectedAt: window.resetsAt ? Date.parse(window.resetsAt) : null,
      credits: validCredits(result.resetCredits) ? result.resetCredits : undefined,
      full: window.usedPercent === 0 && window.remainingPercent === 100,
      plan,
      planSize: result.planSize
    };
    if (window.usedPercent !== null) limit.evidence.push(sample);
    limit.timeline.samples.push(timing(sample));
    limits.set(window.id, limit);
  }
  // A missing, previously measured limit is not proof that its account
  // stopped participating. Its older samples cannot prove a fresh read.
  if (prior && prior.plan === plan) {
    for (const [id, limit] of prior.limits) {
      if (!limits.has(id) && limit.timeline.samples.length && !result.removedWindowIds?.includes(id)) limits.set(id, limit);
    }
  }
  return { readable: true, identity, at, plan, limits };
}

function signals(provider: AddableProviderId, profile: Profile): ResetSignal[] {
  const { plan, at } = profile;
  if (!profile.readable || !plan) return [];
  const result: ResetSignal[] = [];
  for (const { group, timeline, evidence } of profile.limits.values()) {
    const first = evidence.at(-1);
    if (first?.at !== at || accountEvidence(provider, evidence, { since: at, now: at, announced: false }).at === null) continue;
    const minutes = timeline.minutes;
    if (provider === 'antigravity') {
      if (minutes === MINUTES.WEEK && group) result.push({ at, plan, scope: { provider, minutes, group } });
    } else result.push({ at, plan, scope: { provider, minutes, ...(group ? { group } : {}) } });
  }
  return result;
}

// Only a fresh provider response can supply the associated data. The
// anonymous timing archive on its own can never establish continuity.
function context(id: string, profile: Profile, window: string, limit: Limit) {
  return [limit.timeline.provider, id, profile.identity, window, String(limit.timeline.minutes), limit.group ?? ''];
}

export async function createResetHistory(file: string, clock: Clock): Promise<ResetHistory> {
  let archive = await load(file);
  const profiles = new Map<AddableProviderId, Map<string, Profile | null>>();
  let writing = Promise.resolve();

  const saved = new Map<AddableProviderId, { recovery: Recovery; chains: Set<string> }>();
  function restore(provider: AddableProviderId, recovery: Recovery, chains: string[]) {
    saved.set(provider, { recovery, chains: new Set(chains) });
  }

  function protect(provider: AddableProviderId, recovery: Recovery, since: number) {
    const chains = [...(saved.get(provider)?.chains ?? [])];
    for (const [id, profile] of profiles.get(provider) ?? []) {
      if (!profile) continue;
      for (const [window, limit] of profile.limits) {
        const index = limit.evidence.findIndex(s => s.at >= since);
        // Keep the pre-event baseline and its predecessor in case the
        // apparent baseline itself was a rejected reading.
        const samples = limit.evidence.slice(index < 0 ? -2 : Math.max(0, index - 2));
        if (samples.length) chains.push(recovery.protect(context(id, profile, window, limit), samples));
      }
    }
    return chains;
  }

  function record(provider: AddableProviderId, accounts: readonly Account[], reads: ReadonlyMap<string, ResetRead>) {
    const found: ResetSignal[] = [];
    const prior = profiles.get(provider);
    const current = new Map<string, Profile | null>();
    for (const account of accounts) {
      const old = prior?.get(account.id);
      const read = reads.get(account.id);
      const profile = read ? capture(provider, read, old ?? undefined, archive) : (old ?? null);
      const checkpoint = saved.get(provider);
      if (checkpoint && !old && profile?.readable) {
        for (const [window, limit] of profile.limits) {
          const sample = limit.evidence[0];
          if (!sample) continue;
          const priorSamples = checkpoint.recovery.recover(context(account.id, profile, window, limit), checkpoint.chains);
          if (priorSamples.length && priorSamples.every(s => s.at < sample.at && s.at >= sample.at - HISTORY_RETENTION_MS)) {
            limit.evidence = [...priorSamples, sample];
          }
        }
      }
      current.set(account.id, profile);
      if (read && profile && profile !== old && profile.at === read.at) found.push(...signals(provider, profile));
    }
    if ([...current.values()].every(profile => profile !== null)) saved.delete(provider);
    profiles.set(provider, current);
    return found;
  }

  // Match only responses from this round. A cached profile or an empty
  // limit set cannot move the last successful measurement clock.
  function check(provider: AddableProviderId, reads: ReadonlyMap<string, ResetRead>): Round {
    const roster = profiles.get(provider);
    const identities = new Set<string>();
    let unchecked = 0;
    let successAt: number | null = null;
    for (const [id, read] of reads) {
      const profile = roster?.get(id);
      if (
        !read.result ||
        !profile?.readable ||
        profile.at !== read.at ||
        ![...profile.limits.values()].some(limit => limit.evidence.at(-1)?.at === read.at)
      ) {
        unchecked++;
        continue;
      }
      identities.add(profile.identity);
      successAt = Math.max(successAt ?? read.at, read.at);
    }
    return { checked: identities.size, unchecked, successAt };
  }

  function summary(scope: Scope, period: ResetPeriod) {
    const series: ResetSample[][] = [];
    const distinct = new Set<string>();
    for (const profile of profiles.get(scope.provider)?.values() ?? []) {
      if (!profile) {
        series.push([]);
        continue;
      }
      if (distinct.has(profile.identity)) continue;
      distinct.add(profile.identity);
      if (scope.plan && profile.plan && scope.plan !== profile.plan) continue;
      const matching = [...profile.limits.values()].filter(l => l.group === scope.group && l.timeline.minutes === scope.minutes);
      if (matching.length === 0 && profile.limits.size) continue;
      const samples = matching.length === 1 ? (matching[0]?.evidence ?? []) : [];
      // A transport error affects this round's health. A confirmation from
      // an earlier pair of valid reads remains a fact about this rollout.
      const fresh = profile.readable && samples.at(-1)?.at === profile.at;
      series.push(fresh || accountEvidence(scope.provider, samples, period).status === 'confirmed' ? samples : []);
    }
    return summarizeReset(scope.provider, series, period);
  }

  function flush() {
    const now = clock();
    const cutoff = now - HISTORY_RETENTION_MS;
    archive = archive.filter(line => {
      line.samples = line.samples.filter(s => s.at >= cutoff && s.at <= now);
      return line.samples.length > 0;
    });
    for (const roster of profiles.values()) {
      for (const profile of roster.values()) {
        if (!profile) continue;
        for (const limit of profile.limits.values()) {
          limit.evidence = limit.evidence.filter(s => s.at >= cutoff && s.at <= now);
        }
      }
    }
    const serialized = JSON.stringify(archive);
    const save = () => writeFileAtomic(file, serialized);
    writing = writing.then(save, save);
    return writing;
  }
  return { record, check, summary, flush, restore, protect };
}
