import type { AddableProviderId } from '../shared/catalog.ts';

// A reset requires only the full/used distinction. Never copy quota percentages.
export interface ResetSample {
  at: number;
  expectedAt: number | null;
  full: boolean;
  plan?: string | undefined;
  planSize?: number | undefined;
  credits?: number | undefined;
}

const RESULT = {
  insufficient: 'insufficient',
  scheduled: 'scheduled',
  manual: 'manual',
  planChange: 'plan-change',
  unchanged: 'unchanged',
  unused: 'unused',
  rejected: 'rejected',
  candidate: 'candidate',
  confirmed: 'confirmed'
} as const;

interface Verdict {
  kind: (typeof RESULT)[keyof typeof RESULT];
  refillAt: number | null;
}

function comparePlanAndCredits(provider: AddableProviderId, before: ResetSample, after: ResetSample) {
  if (!before.plan || !after.plan) return RESULT.insufficient;
  if (after.plan !== before.plan || after.planSize !== before.planSize) return RESULT.planChange;
  if (provider === 'codex') {
    if (before.credits === undefined || after.credits === undefined) return RESULT.insufficient;
    if (after.credits < before.credits) return RESULT.manual;
  }
  return null;
}

// A measured drop and the evidence for its cause are independent. A later
// scheduled reset cannot corroborate an earlier, possibly erroneous zero.
export function classifyReset(provider: AddableProviderId, before: ResetSample, first: ResetSample, follow?: ResetSample): Verdict {
  const refillAt = first.at > before.at && first.full && !before.full ? first.at : null;
  if (first.at <= before.at) return { kind: RESULT.rejected, refillAt };
  if (!first.full) return { kind: RESULT.unchanged, refillAt };
  if (before.expectedAt === null) return { kind: RESULT.insufficient, refillAt };
  if (first.at >= before.expectedAt) return { kind: RESULT.scheduled, refillAt };
  if (first.expectedAt === null || first.expectedAt <= first.at) return { kind: RESULT.insufficient, refillAt };
  const conflict = comparePlanAndCredits(provider, before, first);
  if (conflict) return { kind: conflict, refillAt };
  const changed = first.expectedAt !== before.expectedAt;
  if (before.full && (provider !== 'codex' || !changed)) return { kind: RESULT.unused, refillAt };
  if (provider === 'codex' && !changed) return { kind: RESULT.unchanged, refillAt };
  if (!follow) return { kind: RESULT.candidate, refillAt };
  if (
    follow.at <= first.at ||
    follow.at >= before.expectedAt ||
    follow.at >= first.expectedAt ||
    !follow.full ||
    follow.expectedAt !== first.expectedAt
  )
    return { kind: RESULT.rejected, refillAt };
  return { kind: comparePlanAndCredits(provider, first, follow) ?? RESULT.confirmed, refillAt };
}

export interface ResetPeriod {
  since: number;
  now: number;
  announced: boolean;
  includes?: (first: ResetSample) => boolean;
}

// A used window can briefly report a different deadline. Only a second
// reading before the original renewal can establish the new clock.
function nextBaseline(before: ResetSample, first: ResetSample, follow: ResetSample | undefined) {
  const deadline = before.expectedAt;
  if (first.full || deadline === null || first.at >= deadline || first.expectedAt === null || first.expectedAt === deadline) return first;
  if (follow?.expectedAt === first.expectedAt && follow.at > first.at && follow.at < deadline) return first;
  return { ...first, expectedAt: deadline };
}

export function accountEvidence(provider: AddableProviderId, samples: readonly ResetSample[], { since, now, includes }: ResetPeriod) {
  let before: ResetSample | undefined;
  let status: Verdict['kind'] = RESULT.insufficient;
  for (const [index, first] of samples.entries()) {
    if (first.at > now) break;
    if (before) {
      const next = samples[index + 1];
      const follow = next && next.at <= now ? next : undefined;
      const verdict = classifyReset(provider, before, first, follow);
      // Even a rejected reading before this rollout cannot set the baseline
      // for its own correction. Compare the next read with the last valid one.
      if (verdict.kind === RESULT.rejected) continue;
      if (first.at >= since) {
        // A later pair of zeros cannot turn a used or unknown baseline into an unused one.
        if (verdict.kind !== RESULT.unused || before.at < since) status = verdict.kind;
        if (status === RESULT.confirmed || status === RESULT.candidate) {
          if (!includes || includes(first)) return { status, at: first.at };
          status = RESULT.unchanged;
        }
      }
      before = nextBaseline(before, first, follow);
    } else before = first;
  }
  return { status, at: null };
}

// One series per distinct monitored account in the same limit and model group.
// An empty series denotes an account that could not be read.
export function summarizeReset(provider: AddableProviderId, series: readonly (readonly ResetSample[])[], period: ResetPeriod) {
  let unused = 0;
  let unchecked = 0;
  let candidateAt: number | null = null;
  const confirmed: number[] = [];
  for (const samples of series) {
    const { status, at } = accountEvidence(provider, samples, period);
    if (at !== null) {
      candidateAt = Math.min(candidateAt ?? at, at);
      if (status === RESULT.confirmed) confirmed.push(at);
    } else if (status === RESULT.unused) unused++;
    else if (status === RESULT.insufficient) unchecked++;
  }
  const checked = series.length - unused - unchecked;
  const seen = confirmed.length;
  const publish = provider === 'claude' ? period.announced && seen >= 1 : seen >= 2;
  return {
    candidateAt,
    unchecked,
    complete: publish && unchecked === 0 && seen === checked,
    observation: publish
      ? { firstSeenAt: Math.min(...confirmed), lastSeenAt: Math.max(...confirmed), seen, checked, unused, unchecked }
      : null
  };
}
