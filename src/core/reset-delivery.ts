import { createHmac, randomUUID, type KeyObject } from 'node:crypto';
import type { Clock } from '../providers/common.ts';
import { ADDABLE_ACCOUNT_PROVIDERS, DURATION_MS, isOneOf } from '../shared/catalog.ts';
import { isObject } from './files.ts';
import { counter, validEventKey, validInstant } from './reset-announcements.ts';

const PATH = '/api/v1/measurements';
const ENDPOINT = `https://resetlanded.com${PATH}`;
const POST = 'POST';
const TIMEOUT_MS = 10 * DURATION_MS.SECOND;
const MAX_DELAY_MS = 15 * DURATION_MS.MINUTE;
const MAX_PENDING = 16_384;
export const EVENT = { observation: 'observation', check: 'check', routine: 'routine', frequent: 'frequent' } as const;
export const MAX_WAIT_MS = 28 * DURATION_MS.HOUR;
export const FREQUENCY_MS = 2 * DURATION_MS.MINUTE;
const DELIVERY = { current: 'current', interrupted: 'interrupted', blocked: 'blocked' } as const;
type Status = (typeof DELIVERY)[keyof typeof DELIVERY];

export interface Device {
  key: KeyObject;
  version: number;
}

function requireValid(condition: unknown): asserts condition {
  if (!condition) throw new Error('Invalid reset measurement');
}

export function parseMeasurement(input: unknown) {
  requireValid(isObject(input));
  const size = Object.keys(input).length;
  const { event, platform, at, checked, unchecked } = input;
  requireValid(isOneOf(ADDABLE_ACCOUNT_PROVIDERS, platform) && validInstant(at));
  if (event !== EVENT.observation) {
    const { nextCheckAt, lastSuccessAt } = input;
    requireValid(validInstant(nextCheckAt) && nextCheckAt >= at && nextCheckAt <= at + MAX_WAIT_MS);
    if (event === EVENT.check) {
      requireValid(size === 7 && counter(checked) && counter(unchecked) && counter(checked + unchecked) && checked + unchecked > 0);
      requireValid(lastSuccessAt === null ? checked === 0 : validInstant(lastSuccessAt) && lastSuccessAt <= at);
      return { event, platform, at, lastSuccessAt, nextCheckAt, checked, unchecked } as const;
    }
    requireValid(size === 4 && (event === EVENT.routine || event === EVENT.frequent));
    requireValid(event !== EVENT.frequent || nextCheckAt <= at + FREQUENCY_MS);
    return { event, platform, at, nextCheckAt } as const;
  }
  requireValid(size === 11);
  const { rollout, announcement, firstSeenAt, lastSeenAt, seen, unused } = input;
  requireValid(validEventKey(rollout) && (validEventKey(announcement) || (announcement === null && platform !== 'claude')));
  requireValid(validInstant(firstSeenAt) && validInstant(lastSeenAt) && firstSeenAt <= lastSeenAt && lastSeenAt <= at);
  requireValid(counter(seen) && counter(checked) && counter(unused) && counter(unchecked));
  requireValid(seen >= (platform === 'claude' ? 1 : 2) && seen <= checked && counter(checked + unused + unchecked));
  return { event, platform, rollout, announcement, at, firstSeenAt, lastSeenAt, seen, checked, unused, unchecked } as const;
}

export type Measurement = ReturnType<typeof parseMeasurement>;

export function parseObservation(input: unknown) {
  const packet = parseMeasurement(input);
  requireValid(packet.event === EVENT.observation);
  return packet;
}

export function parseOutbox(input: unknown): Measurement[] {
  requireValid(Array.isArray(input) && input.length <= MAX_PENDING);
  return input.map((entry: unknown) => parseMeasurement(entry));
}

export function enqueue(current: Measurement[], additions: Measurement[]) {
  requireValid(current.length + additions.length <= MAX_PENDING);
  return additions.length ? [...current, ...additions] : current;
}

async function send(entry: Measurement, device: Device, at: number, request: typeof fetch): Promise<Status> {
  const body = JSON.stringify(entry);
  const version = String(device.version);
  const time = String(at);
  const nonce = randomUUID();
  const signature = createHmac('sha256', device.key).update([POST, PATH, version, time, nonce, body].join('\n')).digest('hex');
  const response = await request(ENDPOINT, {
    method: POST,
    body,
    redirect: 'error',
    credentials: 'omit',
    cache: 'no-store',
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: {
      'content-type': 'application/json',
      'x-reset-version': version,
      'x-reset-time': time,
      'x-reset-nonce': nonce,
      'x-reset-signature': signature
    }
  });
  await response.body?.cancel();
  // The endpoint acknowledges a committed result, including an idempotent retry, with 204.
  if (response.status === 204) return DELIVERY.current;
  if (response.status >= 400 && response.status < 500 && ![408, 429].includes(response.status)) return DELIVERY.blocked;
  return DELIVERY.interrupted;
}

type Visible = (platform: Measurement['platform']) => boolean;
interface Outbox {
  first(visible: Visible): Measurement | undefined;
  allowed(entry: Measurement): boolean;
  remove(entry: Measurement): Promise<unknown>;
}

export function createDelivery(clock: Clock, request: typeof fetch, outbox: Outbox) {
  let sending: Promise<Status> | undefined;
  let blocked = false;
  let retryAt = 0;
  let delay: number = DURATION_MS.MINUTE;

  function interrupted() {
    retryAt = clock() + delay;
    delay = Math.min(MAX_DELAY_MS, delay * 2);
    return DELIVERY.interrupted;
  }

  async function drain(device: Device, visible: Visible): Promise<Status> {
    if (blocked || !counter(device.version) || device.key.type !== 'secret' || device.key.symmetricKeySize !== 32) return DELIVERY.blocked;
    if (clock() < retryAt) return DELIVERY.interrupted;
    try {
      let entry = outbox.first(visible);
      while (entry) {
        if (outbox.allowed(entry)) {
          const status = await send(entry, device, clock(), request);
          if (status === DELIVERY.interrupted) return interrupted();
          if (status === DELIVERY.blocked) {
            blocked = true;
            return status;
          }
        }
        await outbox.remove(entry);
        delay = DURATION_MS.MINUTE;
        entry = outbox.first(visible);
      }
      return DELIVERY.current;
    } catch {
      // Transport and filesystem errors can expose paths or server text.
      return interrupted();
    }
  }

  return function deliver(device: Device, visible: Visible = () => true) {
    sending ??= drain(device, visible).finally(() => {
      sending = undefined;
    });
    return sending;
  };
}
