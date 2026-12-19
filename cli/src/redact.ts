/**
 * Display-only redaction for RPC endpoint URLs (#1664).
 *
 * Custom RPC providers commonly embed access credentials in the URL, either as
 * userinfo (`https://user:token@rpc.example.com`) or as query parameters
 * (`https://rpc.example.com/?apikey=...`). CLI output is routinely pasted into
 * issues and support threads, so anything that prints an RPC URL must go
 * through {@link redactUrl} first.
 *
 * These helpers never mutate their input: the URL handed to the SDK and the
 * URL persisted to disk stay exactly as the operator configured them.
 */

/** Marker printed in place of a URL that cannot be parsed. */
export const INVALID_URL_MARKER = '[invalid URL redacted]';

/** Placeholder printed in place of every query parameter value. */
export const REDACTED_VALUE = 'REDACTED';

/**
 * Return a safe-to-print summary of `raw`.
 *
 * - A URL with no userinfo, query, or fragment is returned unchanged.
 * - Username and password are removed.
 * - Every query parameter value is replaced with {@link REDACTED_VALUE}; keys
 *   are kept so the shape stays recognisable. Query strings are redacted
 *   wholesale rather than by a key allowlist/denylist because providers use
 *   arbitrary names (`key`, `apikey`, `access_token`, `x-api-key`, ...).
 * - The fragment is dropped.
 * - Unparseable input yields {@link INVALID_URL_MARKER}, never the raw text.
 */
export function redactUrl(raw: string): string {
  if (typeof raw !== 'string') return INVALID_URL_MARKER;

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return INVALID_URL_MARKER;
  }

  const hasCredentials = url.username !== '' || url.password !== '';
  const hasQuery = url.search !== '' || raw.includes('?');
  const hasFragment = url.hash !== '' || raw.includes('#');

  if (!hasCredentials && !hasQuery && !hasFragment) {
    return raw;
  }

  const keys = Array.from(new Set(Array.from(url.searchParams.keys())));
  const query =
    keys.length > 0
      ? `?${keys.map((key) => `${encodeURIComponent(key)}=${REDACTED_VALUE}`).join('&')}`
      : '';

  // `URL.host` never contains userinfo, so rebuilding from parts drops it.
  const authority = url.host !== '' ? `//${url.host}` : '';
  const path = url.pathname === '/' ? '' : url.pathname;

  return `${url.protocol}${authority}${path}${query}`;
}

/**
 * Return a shallow copy of `value` with its `rpcUrl` field redacted, for
 * human or JSON output. The input object is not modified.
 */
export function redactRpcUrlField<T extends { rpcUrl?: unknown }>(value: T): T {
  if (typeof value.rpcUrl !== 'string') return { ...value };
  return { ...value, rpcUrl: redactUrl(value.rpcUrl) };
}
