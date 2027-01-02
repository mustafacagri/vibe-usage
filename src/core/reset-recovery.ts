import { createCipheriv, createDecipheriv, createSecretKey, hkdfSync, randomBytes } from 'node:crypto';
import { ADDABLE_ACCOUNT_PROVIDERS, DURATION_MS, MINUTES, isOneOf, type AddableProviderId } from '../shared/catalog.ts';
import { isObject, parseJson } from './files.ts';
import { safePlan } from './model.ts';
import { counter, parseScope, validInstant } from './reset-announcements.ts';
import { parseObservation, type Device } from './reset-delivery.ts';
import type { ResetSample } from './reset-evidence.ts';
import type { ResetSignal } from './reset-history.ts';

export interface Pending {
  signal: ResetSignal;
  since: number;
  last?: { packet: ReturnType<typeof parseObservation>; scope: ReturnType<typeof parseScope> | null };
}

export interface Checkpoint {
  platform: AddableProviderId;
  version: number;
  until: number;
  sealed: string;
}

export interface LimitChain {
  window: string;
  minutes: typeof MINUTES.WEEK | typeof MINUTES.FIVE_HOURS;
  group: string | undefined;
  samples: ResetSample[];
}

function requireValid(value: unknown): asserts value {
  if (!value) throw new Error('Invalid reset checkpoint');
}

export function parseCheckpoints(input: unknown): Checkpoint[] {
  if (input === undefined) return [];
  requireValid(Array.isArray(input) && input.length <= ADDABLE_ACCOUNT_PROVIDERS.length);
  const seen = new Set<AddableProviderId>();
  return input.map((entry: unknown) => {
    requireValid(isObject(entry));
    const { platform, version, until, sealed } = entry;
    requireValid(isOneOf(ADDABLE_ACCOUNT_PROVIDERS, platform) && !seen.has(platform));
    seen.add(platform);
    requireValid(counter(version) && validInstant(until) && typeof sealed === 'string' && /^[a-f0-9]+$/.test(sealed));
    return { platform, version, until, sealed };
  });
}

function parsePending(provider: AddableProviderId, entry: unknown): Pending {
  requireValid(isObject(entry) && isObject(entry.signal) && isObject(entry.signal.scope));
  const { since } = entry;
  const { at, plan } = entry.signal;
  const { group, minutes } = entry.signal.scope;
  requireValid(entry.signal.scope.provider === provider && validInstant(since) && validInstant(at) && at >= since);
  requireValid(typeof plan === 'string' && safePlan(plan) && (group === undefined || typeof group === 'string'));
  requireValid(minutes === MINUTES.WEEK || minutes === MINUTES.FIVE_HOURS);
  let last: Pending['last'];
  if (entry.last !== undefined) {
    requireValid(isObject(entry.last));
    const packet = parseObservation(entry.last.packet);
    requireValid(packet.platform === provider && (packet.announcement === null) === (entry.last.scope === null));
    last = { packet, scope: entry.last.scope === null ? null : parseScope(provider, entry.last.scope) };
  }
  const metadata = { since, ...(last ? { last } : {}) };
  if (provider === 'antigravity') {
    requireValid(minutes === MINUTES.WEEK && group);
    return { ...metadata, signal: { at, plan, scope: { provider, minutes, group } } };
  }
  return { ...metadata, signal: { at, plan, scope: { provider, minutes, ...(group ? { group } : {}) } } };
}

function parseSamples(input: unknown): ResetSample[] {
  requireValid(Array.isArray(input));
  return input.map((sample: unknown) => {
    requireValid(isObject(sample));
    const { at, expectedAt, credits, full, plan, planSize } = sample;
    requireValid(validInstant(at) && (expectedAt === null || validInstant(expectedAt)) && typeof full === 'boolean');
    requireValid(credits === undefined || counter(credits));
    requireValid(plan === undefined || typeof plan === 'string');
    requireValid(planSize === undefined || typeof planSize === 'number');
    return { at, expectedAt, credits, full, plan, planSize };
  });
}

const IV_BYTES = 12;
const TAG_BYTES = 16;
const ALGORITHM = 'aes-256-gcm';

export type Recovery = ReturnType<typeof createRecovery>;

export function createRecovery({ key, version }: Device) {
  const local = createSecretKey(new Uint8Array(hkdfSync('sha256', key, '', 'ResetLanded local recovery v1', 32)));

  // Associated data is supplied by a fresh, verified read. Neither the login
  // nor a reusable digest of it is in the plaintext, ciphertext or archive.
  function seal(context: readonly unknown[], value: unknown) {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv(ALGORITHM, local, iv);
    cipher.setAAD(Buffer.from(JSON.stringify(context)));
    const body = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('hex');
  }

  function open(context: readonly unknown[], sealed: string): unknown {
    const input = Buffer.from(sealed, 'hex');
    requireValid(input.length > IV_BYTES + TAG_BYTES);
    const cipher = createDecipheriv(ALGORITHM, local, input.subarray(0, IV_BYTES));
    cipher.setAAD(Buffer.from(JSON.stringify(context)));
    cipher.setAuthTag(input.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
    const body = cipher.update(input.subarray(IV_BYTES + TAG_BYTES));
    try {
      cipher.final();
    } catch {
      // A different profile or login cannot authenticate this chain.
      return null;
    }
    return parseJson(body.toString('utf8'));
  }

  function checkpoint(platform: AddableProviderId, pending: readonly Pending[], chains: readonly string[]): Checkpoint {
    const until = Math.max(...pending.map(p => p.since)) + DURATION_MS.DAY;
    return { platform, version, until, sealed: seal([platform, version, until], { pending, chains }) };
  }

  function restore({ platform, version: prior, until, sealed }: Checkpoint) {
    const value = open([platform, prior, until], sealed);
    requireValid(isObject(value) && Array.isArray(value.pending) && Array.isArray(value.chains));
    const pending = value.pending.map((entry: unknown) => parsePending(platform, entry));
    const chains = value.chains.map((chain: unknown) => {
      requireValid(typeof chain === 'string');
      return chain;
    });
    return { pending, chains };
  }

  function protect(context: readonly string[], limits: readonly LimitChain[]) {
    return seal(
      context,
      limits.map(({ window, minutes, group, samples }) => ({
        window,
        minutes,
        group,
        samples: samples.map(({ at, expectedAt, credits, full, plan, planSize }) => ({ at, expectedAt, credits, full, plan, planSize }))
      }))
    );
  }
  function recover(context: readonly string[], chains: Set<string>): LimitChain[] {
    for (const chain of chains) {
      const value = open(context, chain);
      if (value === null) continue;
      requireValid(Array.isArray(value));
      const limits = value.map((entry: unknown): LimitChain => {
        requireValid(isObject(entry));
        const { window, minutes, group, samples } = entry;
        requireValid(typeof window === 'string' && (group === undefined || typeof group === 'string'));
        requireValid(minutes === MINUTES.WEEK || minutes === MINUTES.FIVE_HOURS);
        return { window, minutes, group, samples: parseSamples(samples) };
      });
      chains.delete(chain);
      return limits;
    }
    return [];
  }
  return { checkpoint, restore, protect, recover, version };
}
