import { isDeepStrictEqual } from 'node:util';
import { MAX_RESPONSE_BYTES } from '../providers/common.ts';
import { ADDABLE_ACCOUNT_PROVIDERS, DURATION_MS, MINUTES, isOneOf, type AddableProviderId } from '../shared/catalog.ts';
import { isObject, parseJson } from './files.ts';

export const STATUS = {
  announced: 'announced',
  unverified: 'unverified',
  corrected: 'corrected',
  completed: 'completed',
  credit: 'credit'
} as const;

const KEY = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const REQUEST_TIMEOUT_MS = 10 * DURATION_MS.SECOND;
const ENDPOINT = 'https://resetlanded.com/api/v1/announcements';

function requireValid(condition: unknown): asserts condition {
  if (!condition) throw new Error('Invalid announcement list');
}

export function validEventKey(value: unknown): value is string {
  return typeof value === 'string' && KEY.test(value);
}

export function counter(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

// All instants on the wire are UTC epoch milliseconds.
export function validInstant(value: unknown): value is number {
  return counter(value) && Number.isFinite(new Date(value).getTime());
}

export function parseEvent(input: unknown) {
  requireValid(isObject(input) && Object.keys(input).length === 7);
  const { key, platform, scope, status, announcedAt, targetAt, expiresAt } = input;
  requireValid(validEventKey(key));
  requireValid(isOneOf(ADDABLE_ACCOUNT_PROVIDERS, platform) && isOneOf(Object.values(STATUS), status));
  requireValid(validInstant(announcedAt) && (targetAt === null || validInstant(targetAt)));
  requireValid(validInstant(expiresAt) && expiresAt === (targetAt ?? announcedAt) + DURATION_MS.DAY);
  return { key, platform, scope: parseScope(platform, scope), status, announcedAt, targetAt, expiresAt };
}

export function parseScope(platform: AddableProviderId, scope: unknown) {
  requireValid(isObject(scope) && Object.keys(scope).length === 3);
  const { group, plan, minutes } = scope;
  requireValid(plan === null || (typeof plan === 'string' && /^[a-z][a-z0-9_-]{0,39}$/.test(plan)));
  requireValid(group === null || (typeof group === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9 ._+-]{0,79}$/.test(group)));
  requireValid(isOneOf([null, MINUTES.WEEK, MINUTES.FIVE_HOURS] as const, minutes));
  if (platform === 'antigravity') {
    requireValid(minutes !== MINUTES.FIVE_HOURS && (group === null || /^gemini\b/i.test(group)));
  }
  return { minutes, group, plan };
}

export type Announcement = ReturnType<typeof parseEvent>;

export function inWindow(event: Announcement, now: number) {
  return event.announcedAt <= now && now < event.expiresAt;
}

export function activeAt(event: Announcement, now: number) {
  return event.status === STATUS.announced && inWindow(event, now);
}

export function parseList(input: unknown) {
  requireValid(isObject(input) && Object.keys(input).length === 4);
  const { epoch, revision, count, events } = input;
  requireValid(counter(epoch) && counter(revision) && Array.isArray(events) && events.length === count);
  const parsed = events.map((event: unknown) => parseEvent(event));
  requireValid(new Set(parsed.map(e => e.key)).size === count);
  return { epoch, revision, count, events: parsed };
}

export type AnnouncementList = ReturnType<typeof parseList>;

export const POLL = { current: 'current', stale: 'stale', interrupted: 'interrupted' } as const;

export function listStatus(old: AnnouncementList | null, list: AnnouncementList) {
  if (old && (list.epoch < old.epoch || (list.epoch === old.epoch && list.revision < old.revision))) return POLL.stale;
  if (old?.epoch === list.epoch && old.revision === list.revision && !isDeepStrictEqual(list, old)) return POLL.interrupted;
  return POLL.current;
}

export async function requestList(request: typeof fetch, signal?: AbortSignal) {
  const deadline = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const response = await request(ENDPOINT, {
    method: 'GET',
    credentials: 'omit',
    redirect: 'error',
    cache: 'no-store',
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline
  });
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    throw new Error('Announcement list unavailable');
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  const stream: AsyncIterable<Uint8Array> = response.body;
  for await (const chunk of stream) {
    size += chunk.length;
    requireValid(size <= MAX_RESPONSE_BYTES);
    chunks.push(chunk);
  }
  const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  return parseList(parseJson(text));
}
