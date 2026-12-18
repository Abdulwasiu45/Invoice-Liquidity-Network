/**
 * ILN event decoder — converts raw Soroban contract event responses
 * into structured, human-readable ILN event objects.
 *
 * Works with the Soroban RPC `getEvents` response shape.
 * No build step required when used with ts-node or a bundler.
 */

import { scValToNative } from '@stellar/stellar-sdk';

export type ILNEventType = 'submitted' | 'funded' | 'paid' | 'defaulted';

export interface DecodedILNEvent {
  eventId: string;
  type: ILNEventType;
  invoiceId: string;
  ledger: number;
  ledgerClosedAt: string;
  /** Link to Stellar Expert for the ledger containing this event, or null if unavailable. */
  explorerUrl: string | null;
}

export interface DecodeEventOptions {
  network?: 'testnet' | 'mainnet' | 'public' | 'local' | (string & {});
  explorerBaseUrl?: string | null;
}

const KNOWN_TYPES = new Set<ILNEventType>(['submitted', 'funded', 'paid', 'defaulted']);
const NETWORK_EXPLORER_BASES: Record<string, string> = {
  testnet: 'https://stellar.expert/explorer/testnet/ledger',
  mainnet: 'https://stellar.expert/explorer/public/ledger',
  public: 'https://stellar.expert/explorer/public/ledger',
};

/** Decode a single raw Soroban RPC event into a DecodedILNEvent, or null if unrecognised. */
export function decodeEvent(
  raw: { id: string; topic: unknown[]; value: unknown; ledger: number; ledgerClosedAt: string },
  options: DecodeEventOptions = {},
): DecodedILNEvent | null {
  if (!raw.topic?.length) return null;

  let eventType: string;
  let invoiceId: string;

  try {
    eventType = String(scValToNative(raw.topic[0] as Parameters<typeof scValToNative>[0]));
    const rawId = scValToNative(raw.value as Parameters<typeof scValToNative>[0]);
    if (!/^\d+$/.test(String(rawId))) return null;
    invoiceId = String(rawId);
  } catch {
    return null;
  }

  if (!KNOWN_TYPES.has(eventType as ILNEventType)) return null;

  const base = options.explorerBaseUrl !== undefined
    ? options.explorerBaseUrl
    : (NETWORK_EXPLORER_BASES[options.network ?? 'testnet'] ?? null);

  return {
    eventId: raw.id,
    type: eventType as ILNEventType,
    invoiceId,
    ledger: raw.ledger,
    ledgerClosedAt: raw.ledgerClosedAt,
    explorerUrl: base ? `${base.replace(/\/$/, '')}/${raw.ledger}` : null,
  };
}

/** Decode an array of raw RPC events, silently skipping unrecognised ones. */
export function decodeEvents(raws: Parameters<typeof decodeEvent>[0][], options: DecodeEventOptions = {}): DecodedILNEvent[] {
  return raws.flatMap((r) => {
    const decoded = decodeEvent(r, options);
    return decoded ? [decoded] : [];
  });
}

// ── Human-readable formatting helpers ────────────────────────────────────────

/** Format an integer token amount in smallest units using explicit token decimals. */
export function formatTokenAmount(amount: string | bigint, decimals = 7): string {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) throw new RangeError(`Invalid token decimals: ${decimals}`);
  const val = typeof amount === 'bigint' ? amount : BigInt(amount);
  if (decimals === 0) return val.toString();
  const base = 10n ** BigInt(decimals);
  const abs = val < 0n ? -val : val;
  return `${val < 0n ? '-' : ''}${abs / base}.${(abs % base).toString().padStart(decimals, '0')}`;
}

/** Convert a 7-decimal stroops amount (XLM-like units) to a decimal string. */
export function stroopsToAmount(stroops: string | bigint): string {
  return formatTokenAmount(stroops, 7);
}

/** Format a Unix timestamp as a locale date string. */
export function formatDate(unixSecs: number): string {
  return new Date(unixSecs * 1000).toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

/** Shorten a Stellar address for display (e.g. "GABCD…WXYZ"). */
export function shortAddress(address: string): string {
  if (address.length <= 12) return address;
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

const STATUS_LABELS: Record<string, string> = {
  Pending: '🟡 Pending',
  Funded: '🔵 Funded',
  Paid: '🟢 Paid',
  Defaulted: '🔴 Defaulted',
};

export function formatStatus(status: string): string {
  return STATUS_LABELS[status] ?? status;
}

const EVENT_LABELS: Record<ILNEventType, string> = {
  submitted: '📄 Invoice Submitted',
  funded: '💰 Invoice Funded',
  paid: '✅ Invoice Paid',
  defaulted: '⚠️ Invoice Defaulted',
};

export function formatEventType(type: ILNEventType): string {
  return EVENT_LABELS[type] ?? type;
}
