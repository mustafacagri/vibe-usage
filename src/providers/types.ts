import type { WindowInput } from '../core/model.ts';
import type { ProviderId } from '../shared/catalog.ts';
import type { Account, QuotaWindow } from '../shared/types.ts';

export interface FetchResult {
  windows: WindowInput[];
  // A complete response replaces the previous set. A partial response retains missing
  // windows as stale, except those the source explicitly says no longer apply.
  completeness?: 'complete' | 'partial';
  removedWindowIds?: readonly string[];
  plan?: string;
  // The plan's quota as a multiple of the tool's basic paid plan, where the tool says it.
  planSize?: number;
  // The models the account may use, as the tool lists them; a plan offers some only.
  models?: readonly string[];
  // The e-mail the account is signed in with, as the tool recorded it on this device.
  signedInAs?: string;
  // Opaque provider identity verified by the usage read, independent of display labels.
  accountKey?: string;
  resetCredits?: number;
  // The source answered and reports no limits for the account.
  status?: 'no_limits_reported';
}

// What a response parser returns: windows already normalized.
export interface ParsedQuota extends FetchResult {
  windows: QuotaWindow[];
}

export type DiscoveredAccount = Omit<Account, 'origin'>;

export interface Discovery {
  kind: 'complete' | 'unknown';
  accounts: DiscoveredAccount[];
}

// A refresh has one wall-clock budget, shared by credential reads, processes and requests.
export interface RefreshContext {
  deadline: number;
  signal: AbortSignal;
}

export type ProviderReading =
  { kind: 'complete' | 'partial' | 'no_limits_reported'; result: FetchResult } | { kind: 'failed'; error: unknown };

export const providerReading = (result: FetchResult): ProviderReading => ({
  kind: result.status === 'no_limits_reported' ? 'no_limits_reported' : (result.completeness ?? 'partial'),
  result
});

// Unknown discovery may add a positively identified account, but never proves absence.
export async function discoverSafely(discover: () => Promise<DiscoveredAccount[]>): Promise<Discovery> {
  try {
    return { kind: 'complete', accounts: await discover() };
  } catch {
    return { kind: 'unknown', accounts: [] };
  }
}

// One quota source. `discover` lists the accounts present on this device; `fetch` reads one
// account's quota and throws a ProviderError when it cannot.
export interface ProviderAdapter {
  readonly id: ProviderId;
  // The longest one read may take, from the adapter's own time limits; the service waits that
  // long before it gives the read up. Without it, the service's default.
  readonly fetchTimeoutMs?: number;
  discover(): Promise<Discovery | DiscoveredAccount[]>;
  fetch(account: Account, context?: RefreshContext): Promise<FetchResult>;
  // Cheap local identity check before trusting a delayed quota read.
  currentAccountKey?(account: Account, context: RefreshContext): Promise<string | undefined>;
  // Sources shared by several accounts may read them together once per refresh.
  fetchAll?(accounts: readonly Account[], context: RefreshContext): Promise<Map<string, ProviderReading>>;
  // The e-mails (normalized) the tool's own app is signed in with now, asked on every refresh,
  // also one that reads no account: it is local and cheap, and it changes when the user switches.
  activeSignIns?(): Promise<ReadonlySet<string>>;
  // Starts the account's idle 5-hour window with a one-line request; it resolves once the request
  // was answered. With `startsGroupWindows` it starts the model group `scope` names; without, it
  // starts only the window outside any group (a request picks its own group, which may be another).
  startWindow?(account: Account, context: RefreshContext, scope?: string): Promise<void>;
  startsGroupWindows?: true;
}
