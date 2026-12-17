import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  analyzeBottleneck,
  executeRequest,
  summarizeDeliverySemantics,
  type LoadTestReport,
} from '../lib/load-test-harness';
import { parseArgs } from '../load-test-notifications';

type Raw = LoadTestReport['rawRequests'][number];
const rec = (status: number, extra: Partial<Raw> = {}): Raw => ({
  name: 'n',
  method: 'POST',
  latency: 10,
  status,
  success: status >= 200 && status < 300,
  ...extra,
});

function report(raw: Raw[], overrides: Partial<LoadTestReport> = {}): LoadTestReport {
  const failed = raw.filter((r) => !r.success).length;
  const errors = new Map<string, number>();
  for (const r of raw) {
    if (!r.success) {
      const k = r.error || `HTTP Status ${r.status}`;
      errors.set(k, (errors.get(k) ?? 0) + 1);
    }
  }
  return {
    metadata: {
      timestamp: '2026-12-17T00:00:00.000Z',
      service: 'notifications',
      trafficShape: 'uniform',
      durationSeconds: 10,
      concurrency: 10,
      totalRequests: raw.length,
      successCount: raw.length - failed,
      failedCount: failed,
      successRate: 0,
      errorRate: raw.length ? (failed / raw.length) * 100 : 0,
      rps: raw.length / 10,
    },
    thresholds: { avgLatencyMs: 200, p95LatencyMs: 500, errorRatePercent: 2, minRps: 10, passed: true, violations: [] },
    latencies: { min: 1, max: 10, avg: 5, p50: 5, p90: 8, p95: 50, p99: 10 },
    endpoints: [],
    errors: [...errors.entries()].map(([error, count]) => ({ error, count })),
    rawRequests: raw,
    ...overrides,
  };
}

describe('parseArgs', () => {
  it('parses the documented 10× invocation with overrides', () => {
    const { args, errors } = parseArgs(['--ten-x', '--duration', '60', '--concurrency', '85', '--traffic-shape', 'realistic']);
    expect(errors).toEqual([]);
    expect(args).toMatchObject({ tenX: true, duration: 60, concurrency: 85, trafficShape: 'realistic' });
  });

  it('rejects values that parseInt would silently accept or turn into NaN', () => {
    for (const bad of ['10s', '0', '-5', 'abc', '1e3', '2.5']) {
      expect(parseArgs(['--duration', bad]).errors).toHaveLength(1);
    }
    expect(parseArgs(['--concurrency', 'abc']).errors[0]).toMatch(/positive integer/);
  });

  it('rejects a flag with no value, an unknown flag and a bad traffic shape', () => {
    expect(parseArgs(['--duration']).errors[0]).toMatch(/requires a value/);
    expect(parseArgs(['--duration', '--ten-x']).errors[0]).toMatch(/requires a value/);
    expect(parseArgs(['--tenx']).errors[0]).toMatch(/Unknown argument/);
    expect(parseArgs(['--traffic-shape', 'burst']).errors[0]).toMatch(/uniform/);
  });

  it('still ignores --service', () => {
    expect(parseArgs(['--service', 'notifications']).errors).toEqual([]);
    expect(parseArgs(['--service=notifications']).errors).toEqual([]);
  });
});

describe('summarizeDeliverySemantics', () => {
  it('classifies success, quota, duplicate, retryable, timeout and network outcomes; buckets sum to total', () => {
    const raw = [
      rec(201),
      rec(200),
      rec(429, { retryAfterSec: 30 }),
      rec(429, { retryAfterSec: 5 }),
      rec(409),
      rec(503),
      rec(504),
      rec(500),
      rec(400),
      rec(0, { error: 'Timeout' }),
      rec(0, { error: 'connect ECONNREFUSED' }),
    ];
    const d = summarizeDeliverySemantics(report(raw));
    expect(d).toMatchObject({
      total: 11,
      accepted: 2,
      rateLimited: 2,
      duplicates: 1,
      retryableServerErrors: 2,
      serverErrors: 1,
      clientErrors: 1,
      timeouts: 1,
      networkErrors: 1,
      maxRetryAfterSec: 30,
    });
    const sum = d.accepted + d.rateLimited + d.duplicates + d.retryableServerErrors + d.serverErrors + d.clientErrors + d.timeouts + d.networkErrors;
    expect(sum).toBe(d.total);
  });

  it('handles an empty (interrupted) run', () => {
    expect(summarizeDeliverySemantics(report([])).total).toBe(0);
  });
});

describe('analyzeBottleneck — provider quotas', () => {
  it('counts every 429, not only the first matching error bucket', () => {
    // 429s arrive under two different error strings; the old find() saw only one.
    const raw = [
      ...Array.from({ length: 90 }, () => rec(200)),
      ...Array.from({ length: 5 }, () => rec(429)),
      ...Array.from({ length: 5 }, () => rec(429, { error: 'Too many requests' })),
    ];
    const r = report(raw);
    r.errors = [
      { error: 'HTTP Status 429', count: 5 },
      { error: 'Too many requests', count: 5 },
    ];
    const ba = analyzeBottleneck(r);
    expect(ba.signals.rateLimitedSharePct).toBeCloseTo(10);
    expect(ba.bottleneck).toBe('provider_rate_limits');
  });

  it('falls back to summing every matching error bucket when no per-request records exist', () => {
    const r = report([], {
      errors: [
        { error: 'HTTP Status 429', count: 6 },
        { error: 'Rate limit exceeded', count: 6 },
      ],
    });
    r.metadata.totalRequests = 100;
    expect(analyzeBottleneck(r).signals.rateLimitedSharePct).toBeCloseTo(12);
  });

  it('a clean run reports no bottleneck', () => {
    const ba = analyzeBottleneck(report(Array.from({ length: 100 }, () => rec(200))));
    expect(ba.bottleneck).toBe('none');
  });
});

describe('executeRequest — Retry-After', () => {
  const original = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = original;
    vi.restoreAllMocks();
  });
  const mockFetch = (status: number, headers: Record<string, string>) => {
    globalThis.fetch = (async () => ({
      status,
      ok: status >= 200 && status < 300,
      text: async () => '',
      headers: { get: (k: string) => headers[k.toLowerCase()] ?? null },
    })) as unknown as typeof fetch;
  };

  it('reports Retry-After seconds on 429 and ignores HTTP-date / absent values', async () => {
    const req = { name: 'x', method: 'GET' as const, path: 'http://x/' };
    mockFetch(429, { 'retry-after': '12' });
    expect(await executeRequest(req)).toMatchObject({ status: 429, ok: false, retryAfterSec: 12 });
    mockFetch(429, { 'retry-after': 'Wed, 21 Oct 2026 07:28:00 GMT' });
    expect((await executeRequest(req)).retryAfterSec).toBeUndefined();
    mockFetch(429, {});
    expect((await executeRequest(req)).retryAfterSec).toBeUndefined();
    mockFetch(200, { 'retry-after': '5' });
    expect((await executeRequest(req)).retryAfterSec).toBeUndefined();
  });

  it('reports a timeout as status 0 / Timeout (indeterminate outcome)', async () => {
    globalThis.fetch = ((_u: string, init: { signal: AbortSignal }) =>
      new Promise((_res, rej) => {
        init.signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' })));
      })) as unknown as typeof fetch;
    const out = await executeRequest({ name: 'x', method: 'GET', path: 'http://x/' }, 20);
    expect(out).toMatchObject({ status: 0, ok: false, error: 'Timeout' });
  });
});
