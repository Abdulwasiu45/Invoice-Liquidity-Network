import { rpc } from '@stellar/stellar-sdk';
import { NetworkError } from './errors';
import { isTransientError } from './backoff';
import type { RpcServerLike } from './types';

/**
 * Multi-endpoint Soroban RPC failover with continuous health scoring (#1032).
 *
 * `FailoverRpcServer` implements {@link RpcServerLike}, so `ILNSdk` uses it
 * exactly like a single server. For every call it:
 *   1. ranks endpoints by health score (priority breaks ties),
 *   2. skips endpoints whose circuit is open (consecutive failures, cooling down),
 *   3. tries the next endpoint when one fails with an *infrastructure* error.
 *
 * Only transport/availability errors trigger failover (network failures,
 * timeouts, 429, 5xx, 404 from a proxy). Contract-level results — e.g. a
 * simulation response carrying `error` — are returned as data, never retried,
 * and never counted against an endpoint's health.
 *
 * Submission safety: `sendTransaction` re-submits the *same signed XDR* to the
 * next endpoint. A Stellar transaction is identified by its hash, so a node
 * that already saw it answers `DUPLICATE`, which the SDK treats as accepted.
 * If every endpoint fails, the thrown error carries the transaction hash so
 * the caller can look it up instead of blindly re-signing (double-spend risk
 * is nil, but a silent drop would not be).
 */

export interface RpcEndpointConfig {
  url: string;
  /** Lower number = preferred. Defaults to the endpoint's position in the list. */
  priority?: number;
}

export interface RpcFailoverOptions {
  /** Consecutive failures before an endpoint's circuit opens. Default 3. */
  failureThreshold?: number;
  /** How long an open circuit stays open before one probe is allowed. Default 30_000 ms. */
  cooldownMs?: number;
  /** Latency (ms) at which the latency penalty saturates. Default 2000. */
  latencyBudgetMs?: number;
  /** EWMA smoothing factor for latency and error rate, 0–1. Default 0.3. */
  smoothing?: number;
  /** Scores within this distance count as equal so priority decides. Default 0.1. */
  scoreTolerance?: number;
  /** Called whenever a request moves from one endpoint to another. */
  onFailover?: (event: { from: string; to: string; operation: string; error: unknown }) => void;
  /** Injectable for tests. */
  now?: () => number;
  /** Injectable for tests; defaults to `new rpc.Server(url)`. */
  serverFactory?: (url: string) => RpcServerLike;
}

export interface RpcEndpointHealth {
  url: string;
  priority: number;
  /** 0 (worst) – 1 (best). */
  score: number;
  /** Smoothed latency in ms, or null before the first sample. */
  latencyMs: number | null;
  /** Smoothed error rate 0–1. */
  errorRate: number;
  consecutiveFailures: number;
  circuit: 'closed' | 'open' | 'half-open';
  successes: number;
  failures: number;
}

interface EndpointState {
  url: string;
  priority: number;
  server: RpcServerLike;
  latencyMs: number | null;
  errorRate: number;
  consecutiveFailures: number;
  openedAt: number | null;
  probing: boolean;
  successes: number;
  failures: number;
}

const DEFAULTS = {
  failureThreshold: 3,
  cooldownMs: 30_000,
  latencyBudgetMs: 2000,
  smoothing: 0.3,
  scoreTolerance: 0.1,
};

/** Normalize `rpcUrl` + `rpcUrls` into a deduplicated, prioritized list. */
export function normalizeRpcEndpoints(
  primary: string,
  extra: ReadonlyArray<string | RpcEndpointConfig> = []
): RpcEndpointConfig[] {
  const seen = new Set<string>();
  const out: RpcEndpointConfig[] = [];
  const all: Array<string | RpcEndpointConfig> = [primary, ...extra];
  all.forEach((entry, index) => {
    const cfg = typeof entry === 'string' ? { url: entry } : entry;
    const url = cfg.url?.trim();
    if (!url) throw new Error('RPC endpoint URL must be a non-empty string.');
    const key = url.replace(/\/$/, '');
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ url, priority: cfg.priority ?? index });
  });
  return out;
}

/** Errors that mean "this endpoint is unhealthy", as opposed to "your request is bad". */
export function isEndpointFailure(error: unknown): boolean {
  if (!error) return false;
  if (isTransientError(error)) return true;
  const err = error as { status?: number; statusCode?: number; response?: { status?: number } };
  const status = err.status ?? err.statusCode ?? err.response?.status;
  return status === 404 || status === 408;
}

export class FailoverRpcServer implements RpcServerLike {
  private readonly endpoints: EndpointState[];
  private readonly opts: Required<Omit<RpcFailoverOptions, 'onFailover' | 'now' | 'serverFactory'>> &
    Pick<RpcFailoverOptions, 'onFailover'>;
  private readonly now: () => number;

  constructor(endpoints: ReadonlyArray<RpcEndpointConfig>, options: RpcFailoverOptions = {}) {
    if (endpoints.length === 0) throw new Error('At least one RPC endpoint is required.');
    this.now = options.now ?? Date.now;
    const factory = options.serverFactory ?? ((url: string) => new rpc.Server(url) as unknown as RpcServerLike);
    this.opts = {
      failureThreshold: options.failureThreshold ?? DEFAULTS.failureThreshold,
      cooldownMs: options.cooldownMs ?? DEFAULTS.cooldownMs,
      latencyBudgetMs: options.latencyBudgetMs ?? DEFAULTS.latencyBudgetMs,
      smoothing: options.smoothing ?? DEFAULTS.smoothing,
      scoreTolerance: options.scoreTolerance ?? DEFAULTS.scoreTolerance,
      onFailover: options.onFailover,
    };
    this.endpoints = endpoints.map((e, i) => ({
      url: e.url,
      priority: e.priority ?? i,
      server: factory(e.url),
      latencyMs: null,
      errorRate: 0,
      consecutiveFailures: 0,
      openedAt: null,
      probing: false,
      successes: 0,
      failures: 0,
    }));
  }

  // ----------------------------------------------------------------- health --

  private score(e: EndpointState): number {
    const latencyPenalty =
      e.latencyMs === null ? 0 : Math.min(e.latencyMs / this.opts.latencyBudgetMs, 1);
    return Math.max(0, 1 - (0.6 * e.errorRate + 0.4 * latencyPenalty));
  }

  private circuit(e: EndpointState): 'closed' | 'open' | 'half-open' {
    if (e.openedAt === null) return 'closed';
    return this.now() - e.openedAt >= this.opts.cooldownMs ? 'half-open' : 'open';
  }

  /** Snapshot of per-endpoint health, in current routing order. */
  public getHealth(): RpcEndpointHealth[] {
    return this.rank(true).map((e) => ({
      url: e.url,
      priority: e.priority,
      score: Number(this.score(e).toFixed(4)),
      latencyMs: e.latencyMs === null ? null : Math.round(e.latencyMs),
      errorRate: Number(e.errorRate.toFixed(4)),
      consecutiveFailures: e.consecutiveFailures,
      circuit: this.circuit(e),
      successes: e.successes,
      failures: e.failures,
    }));
  }

  /** URL the next request would try first (used for URL-based features such as SSE). */
  public get activeUrl(): string {
    return this.rank(false)[0]?.url ?? this.endpoints[0].url;
  }

  private rank(includeOpen: boolean): EndpointState[] {
    const tol = this.opts.scoreTolerance;
    const usable = this.endpoints.filter((e) => includeOpen || this.circuit(e) !== 'open');
    return [...usable].sort((a, b) => {
      const sa = Math.floor(this.score(a) / tol);
      const sb = Math.floor(this.score(b) / tol);
      if (sa !== sb) return sb - sa;
      return a.priority - b.priority;
    });
  }

  private recordSuccess(e: EndpointState, latencyMs: number): void {
    const a = this.opts.smoothing;
    e.latencyMs = e.latencyMs === null ? latencyMs : a * latencyMs + (1 - a) * e.latencyMs;
    e.errorRate = (1 - a) * e.errorRate;
    e.consecutiveFailures = 0;
    e.openedAt = null;
    e.probing = false;
    e.successes++;
  }

  private recordFailure(e: EndpointState): void {
    const a = this.opts.smoothing;
    e.errorRate = a + (1 - a) * e.errorRate;
    e.consecutiveFailures++;
    e.failures++;
    e.probing = false;
    if (e.consecutiveFailures >= this.opts.failureThreshold || e.openedAt !== null) {
      // (Re)open; a failed half-open probe restarts the cooldown.
      e.openedAt = this.now();
    }
  }

  // ---------------------------------------------------------------- routing --

  private async route<T>(
    operation: string,
    call: (server: RpcServerLike, e: EndpointState) => Promise<T>,
    onExhausted?: (last: unknown) => Error
  ): Promise<T> {
    let order = this.rank(false);
    if (order.length === 0) {
      // Every circuit is open: probing the best one beats failing without trying.
      order = this.rank(true).slice(0, 1);
    }

    let lastError: unknown;
    for (let i = 0; i < order.length; i++) {
      const e = order[i];
      // Half-open admits a single concurrent probe.
      if (this.circuit(e) === 'half-open') {
        if (e.probing && order.length > 1) continue;
        e.probing = true;
      }
      const started = this.now();
      try {
        const result = await call(e.server, e);
        this.recordSuccess(e, this.now() - started);
        return result;
      } catch (error) {
        if (!isEndpointFailure(error)) {
          // Request-level error (bad input, contract error): not the node's fault.
          e.probing = false;
          throw error;
        }
        this.recordFailure(e);
        lastError = error;
        const next = order[i + 1];
        if (next) this.opts.onFailover?.({ from: e.url, to: next.url, operation, error });
      }
    }

    if (onExhausted) throw onExhausted(lastError);
    const msg = lastError instanceof Error ? lastError.message : String(lastError);
    throw new NetworkError(
      `All ${order.length} RPC endpoint(s) failed during ${operation}: ${msg}`,
      'Every configured Soroban RPC endpoint is unavailable. Check provider status pages and the `rpcUrls` configuration.',
      { operation, endpoints: this.endpoints.map((x) => x.url) }
    );
  }

  // ------------------------------------------------------------- RpcServerLike --

  getAccount(address: string) {
    return this.route('getAccount', (s) => s.getAccount(address));
  }

  simulateTransaction(transaction: unknown) {
    return this.route('simulateTransaction', (s) => s.simulateTransaction(transaction));
  }

  prepareTransaction(transaction: unknown) {
    return this.route('prepareTransaction', (s) => s.prepareTransaction(transaction));
  }

  /**
   * Re-sends the identical signed transaction to the next endpoint on failure.
   * Safe because submission is idempotent by hash (`DUPLICATE`). If all
   * endpoints fail, the error carries the hash: the tx may still land.
   */
  sendTransaction(transaction: unknown) {
    const hash = transactionHash(transaction);
    return this.route(
      'sendTransaction',
      (s) => s.sendTransaction(transaction),
      (last) =>
        new NetworkError(
          `All RPC endpoints failed during sendTransaction${
            hash ? `; transaction ${hash} may still have been accepted by the network — check its status before re-signing` : ''
          }: ${last instanceof Error ? last.message : String(last)}`,
          'Look the transaction up by hash on an explorer or another RPC before retrying. Re-submitting the same signed XDR is idempotent.',
          { operation: 'sendTransaction', transactionHash: hash }
        )
    );
  }

  /**
   * Polls by hash. Any node can answer, so a failing/lagging endpoint falls
   * through to the next; a transient failure never marks the tx as failed.
   */
  pollTransaction(hash: string, options?: { attempts?: number }) {
    return this.route('pollTransaction', (s) => s.pollTransaction(hash, options));
  }

  getLatestLedger() {
    return this.route('getLatestLedger', (s) => {
      if (!s.getLatestLedger) return Promise.reject(new Error('getLatestLedger is not supported by this RPC server.'));
      return s.getLatestLedger();
    });
  }
}

function transactionHash(transaction: unknown): string | undefined {
  try {
    const h = (transaction as { hash?: () => Buffer | string })?.hash?.();
    if (!h) return undefined;
    return typeof h === 'string' ? h : Buffer.from(h).toString('hex');
  } catch {
    return undefined;
  }
}
