export function parseDueDate(input: string): number {
  const trimmed = input.trim();
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed);
  }

  const isoDateOnly = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const isoValue = isoDateOnly ? `${trimmed}T23:59:59Z` : trimmed;
  const timestamp = Date.parse(isoValue);

  if (Number.isNaN(timestamp)) {
    throw new Error('Invalid due date. Use a Unix timestamp or an ISO date like `2025-12-31`.');
  }

  return Math.floor(timestamp / 1000);
}

/** Placeholder rendered for a timestamp that cannot be shown as a date (#1663). */
export const INVALID_TIMESTAMP = '<invalid timestamp>';

/** ECMAScript Date range: ±8.64e15 ms, i.e. ±8.64e12 seconds from the epoch. */
const MAX_ABS_TIMESTAMP_SECONDS = 8.64e12;

/**
 * True when `timestamp` is a whole number of Unix seconds that a JS Date can
 * represent. NaN, infinities, fractions, unsafe integers and out-of-range
 * values are rejected.
 */
export function isValidTimestamp(timestamp: unknown): timestamp is number {
  return (
    typeof timestamp === 'number' &&
    Number.isSafeInteger(timestamp) &&
    Math.abs(timestamp) <= MAX_ABS_TIMESTAMP_SECONDS
  );
}

/**
 * Format Unix seconds as an ISO-8601 string. Malformed input (for example a
 * corrupt indexed record) yields {@link INVALID_TIMESTAMP} instead of a native
 * RangeError, so one bad row cannot crash a whole invoice listing while still
 * staying visibly distinguishable from a real date.
 */
export function formatTimestamp(timestamp: number): string {
  if (!isValidTimestamp(timestamp)) return INVALID_TIMESTAMP;
  return new Date(timestamp * 1000).toISOString();
}

/**
 * Format Unix seconds as an ISO-8601 calendar date (`YYYY-MM-DD`), or
 * {@link INVALID_TIMESTAMP} for malformed input (never a truncated placeholder).
 */
export function formatDate(timestamp: number): string {
  if (!isValidTimestamp(timestamp)) return INVALID_TIMESTAMP;
  return formatTimestamp(timestamp).slice(0, 10);
}
