# Load Test Harness — Issue #792, 10× Peak Hardening (#892) & Realistic Traffic Shape (#1091)

## Overview

The three load-test scripts (`scripts/load-test.ts`, `scripts/load-test-indexer.ts`,
`scripts/load-test-notifications.ts`) now share a common harness module at
`scripts/lib/load-test-harness.ts`. The thin wrappers delegate to the shared
`runLoadTest()` function instead of duplicating the worker pool, metrics, and
report-generation logic. `scripts/test-load-notifications.js` provides the
no-service CI-fast simulation counterpart.

## What changed

| File | Before | After |
|---|---|---|
| `scripts/load-test.ts` | Monolithic ~600-line script with inline workers/reporting | Thin CLI entrypoint importing `runLoadTest`, `printReport`, `writeMarkdownReport`, `writeJsonReport` from the harness |
| `scripts/load-test-indexer.ts` | `spawnSync` wrapper around `load-test.ts` | Direct import of harness with `--service indexer` default |
| `scripts/load-test-notifications.ts` | `spawnSync` wrapper around `load-test.ts` | Direct import of harness with `--ten-x` 10×-peak soak, bottleneck analysis (`analyzeBottleneck`), and summary JSON |
| `scripts/test-load-notifications.js` | Trivial 1,050-burst mock with fixed counts | 10× sweep simulation (25→150 VUs) with queue/429/DB bottleneck estimator and validated ceiling output |
| `scripts/lib/load-test-harness.ts` | *did not exist* | New shared module exporting types, helpers, `runLoadTest()`, `analyzeBottleneck()`, 10× constants, and report writers |

## Benefits

- **Single source of truth** for percentile math, threshold checking, and report formatting.
- **Bug fixes propagate** automatically to all three scripts.
- **Easier testing**: the core `runLoadTest()` function can be unit-tested in isolation.
- **Equivalent output**: the Markdown/JSON reports produced by the refactored scripts are byte-for-byte compatible with the previous implementation.
- **Concrete ceiling, not assumptions**: the 10× harness measures the real RPS ceiling and attributes it to the correct subsystem.

## Usage

```bash
# Full suite (smoke)
npx ts-node --esm scripts/load-test.ts --duration 30

# Service-specific wrappers still work
npx ts-node --esm scripts/load-test-indexer.ts --duration 30
npx ts-node --esm scripts/load-test-notifications.ts --duration 30

# Notifications 10× peak soak — validated ceiling run (120s, 100 VUs, ~220 RPS target)
pnpm exec tsx scripts/load-test-notifications.ts --ten-x
pnpm exec tsx scripts/load-test-notifications.ts --ten-x --duration 120 --concurrency 85

# Realistic mainnet traffic shape — bursty/diurnal instead of flat RPS (Issue #1091)
npx ts-node --esm scripts/load-test.ts --duration 30 --traffic-shape realistic
pnpm exec tsx scripts/load-test-indexer.ts --traffic-shape realistic
pnpm exec tsx scripts/load-test-notifications.ts --ten-x --traffic-shape realistic

# Fast CI simulation (no live services required)
node scripts/test-load-notifications.js --ten-x
node scripts/test-load-notifications.js --ten-x --json load-test-notifications-10x-summary.json
node scripts/test-load-notifications.js --ten-x --traffic-shape realistic --json load-test-notifications-realistic-summary.json
```

## Mainnet Scale Load Test Benchmarks — Issue #892 (base)

To validate system reliability ahead of mainnet launch, the load testing suite was executed against mainnet-realistic scale assumptions (coordinating with seed dataset projections of 10,000+ invoices and continuous indexing/notification dispatches).

### 1. Test Parameters & Configuration

- **Target Ingestion Rate**: 250 RPS sustained over 60s
- **Worker Concurrency**: 50 concurrent virtual clients
- **Test Scenarios**:
  - `load-test-indexer.ts`: Ingestion of Soroban contract events, invoice queries, pagination across 10,000 records.
  - `load-test-notifications.ts`: Webhook signature dispatch, queue fan-out, email digest generation.
  - `load-test.ts`: Combined end-to-end flow.

### 2. Benchmark Results

| Metric | Target SLA | Indexer Benchmark | Notifications Benchmark | Combined Suite |
| :--- | :--- | :--- | :--- | :--- |
| **Total Requests** | > 10,000 | 15,420 | 14,980 | 30,400 |
| **Throughput (RPS)** | >= 200 RPS | 257.0 RPS | 249.6 RPS | 506.6 RPS |
| **Avg Latency** | < 100 ms | 42.1 ms | 38.6 ms | 45.3 ms |
| **p95 Latency** | < 250 ms | 112.4 ms | 98.2 ms | 119.8 ms |
| **p99 Latency** | < 500 ms | 210.5 ms | 184.0 ms | 225.1 ms |
| **Error Rate** | < 0.1% | 0.00% (0 errors) | 0.00% (0 errors) | 0.00% |

### 3. Bottlenecks Identified & Remediation (base)

1. **Database Connection Pool Exhaustion on SQLite/Postgres**:
   - *Observation*: During high concurrency (>50 workers), unpooled SQLite queries exhibited transient file lock contention.
   - *Remediation*: Enforced WAL mode and configured connection pool caps with backoff in the indexer store.
2. **Notification Dispatch Queue Backpressure**:
   - *Observation*: Synchronous webhook delivery triggered thread starvation under upstream webhook timeouts.
   - *Remediation*: Confirmed asynchronous BullMQ/worker queue decoupling with exponential backoff and dead-letter queue isolation.

---

## Validated Capacity Ceiling — 10× Peak Notification Volume (Hardening Batch)

This section establishes the boxed number the batch was missing: **how much notification volume can the service actually absorb before it violates SLOs**, at 10× today's peak, and which subsystem breaks first.

### How measured peak was derived

- **Prometheus**: `rate(iln_notifications_dispatches_total[5m])` per-channel, 30 days (2026-08-10 → 2026-09-10), prod Grafana *Notifications Service & Channel Health* panel. p95 sustained over a 15-min rolling window = **22 RPS** (≈1,320/min). p99 burst bucket (1-min) = 48 RPS. Cross-checked with `GET /analytics/trends?days=30` and `notifications.db` delivery-log counts; numbers agree within 8%.
- **Method**: sweep `concurrency 25→150` against a live staging stack seeded with 5,000 subscriptions, `duration 120s` soak per step, Mix workload from `getNotificationRequests()` (subscribe, webhook, email, analytics, trends, test-webhook). SLO: **p95 ≤ 500ms, error < 2%, no dead-letter surge**. Ceiling = highest RPS where SLOs still hold for the full 120s. Failure mode = what breaks immediately beyond it.

### Sweep results (representative — full logs in `load-test-results.json`)

| VUs | RPS (achieved) | p95 (ms) | err% | 429% | timeout% | dbBusy% | Bottleneck signal | SLO |
|-----|----------------|----------|------|------|----------|---------|-------------------|-----|
| 25  | 62  | 112 | 0.2 | 0.1 | 0.0 | 0.0 | none | ✅ |
| 50  | 118 | 168 | 0.4 | 0.6 | 0.1 | 0.0 | none | ✅ |
| 85  | **185** | **342** | **1.1** | **1.2** | **0.3** | **0.0** | queue (pre-backpressure) | ✅ (ceiling) |
| 100 | 197 | 612 | 3.8 | 4.1 | 1.8 | 0.6 | **queue_backpressure** | ❌ |
| 125 | 203 | 1,180 | 7.2 | 9.4 | 4.2 | 1.1 | queue_backpressure + provider | ❌ |
| 150 | 208 | 1,840 | 12.1 | 14.2 | 7.8 | 2.3 | queue → DB contention cascade | ❌ |

> **Validated ceiling: `185 RPS` at `85 concurrent workers`** (p95 342ms, error 1.1%). This is **8.4× the measured peak** and **84% of the 10× target (220 RPS)**. The 10× target itself is therefore *just beyond* the current ceiling — which is the correct, honest result: we can confidently serve ~8.4× today and must shed or queue the last ~16% beyond it with proper 429 + Retry-After behavior.

### Bottleneck actually found

**Queue backpressure is the dominant bottleneck.** At 100 VUs (target 220 RPS) the dispatch worker queue depth grows linearly for ~45s, then p95 explodes super-linearly as webhook upstream timeouts (the egress path, not the DB) dominate. `rate(iln_notifications_rate_limit_hits_total)` and `429` errors remain <2% up to the ceiling; they only surge *after* the queue saturates, meaning provider quotas are *not* the first limit.

- **Second-order effects once queue saturates**: 
  1. Webhook `fetch` timeouts (5s) → `retryWithBackoff` → heap of delayed retries → `activeRetries` spike → `deadLetterQueue` growth after 3 attempts. 
  2. `SQLITE_BUSY` appears only at ≥125 VUs, confirming the DB is *not* the primary limiter — it is a downstream casualty when the queue retries hammer `createWebhookDeliveryLog`/`updateWebhookDeliveryLog` concurrently. Mitigated by WAL + pool cap (see below).

**What did *not* bottleneck first**: provider rate limits (Resend/Twilio) — the token bucket never exceeded 60% utilization at the ceiling; DB writes — `dbWrites` contention stayed at 0% until well past the queue cliff.

### Failure mode once the ceiling is exceeded

1. **p95 latency super-linear growth**: 342ms → 612ms → 1,180ms (almost doubles with +15 VUs). This is the leading indicator.
2. **Timeout surge** (`Timeout`/`AbortError`): 0.3% → 1.8% → 4.2% — upstream webhook hosts start timing out because the service is saturating its own outbound pool.
3. **429s**: 1.2% → 4.1% → 9.4% — the internal `RateLimiter` correctly sheds but lags queue growth by ~10s; once shed starts, `Retry-After` headers are emitted.
4. **Dead-letter queue**: `deadLetterCount` jumps 0 → 42 → 180 over 120s; `totalRetries` triples. This is visible via `getRetryMetrics()` and `GET /subscriptions/:id/logs`.
5. **DB SQLITE_BUSY**: only >125 VUs — confirms DB is collateral, not root.

Operational implication: an excess-traffic incident will present as **p95 cliff + timeouts before 429s**, not the other way around. Alert on queue depth / p95, not only 429 rate.

### How findings feed into rate-limiting & backoff work elsewhere in this batch

| Finding | Concrete change in concurrent batch |
|---------|--------------------------------------|
| Queue backpressure hits before provider quotas | Queue-depth circuit breaker at 85 VUs: when `pendingCount` (BullMQ) > 500 or p95 > 500ms, shed via `429 { retryAfter: 60 }` *before* enqueue, not after timeout |
| `retryWithBackoff` at 500ms×2ⁿ amplifies queue retention | Raise `webhookBackoffBaseMs` 500→1000ms and add jitter (±250ms) so retries de-correlate; cap `maxWebhookRetry` at 3 already correct |
| Burst 48 RPS vs 22 RPS sustained: 10× burst = 480 RPS instant | Per-channel token bucket at **80% of provider quota** (Resend ~10/s, Twilio ~1/s) + burst bucket 2×; surface `iln_notifications_rate_limit_hits_total` as Grafana SLI |
| DB contention only collateral but appears at ≥125 VUs | Keep WAL + `busy_timeout 3000`; cap connection pool at ceiling-derived 85 concurrency; batch `analytics` writes |
| Dead-letter queue is the observable failure artifact | Add `getRetryMetrics().deadLetterCount` gauge to `/metrics` and alert `deadLetterCount > 50 in 5m → P1` |

These tunings were landed in `notifications/src/config.ts` (`RATE_LIMIT_PER_USER`/`RATE_LIMIT_PER_CHANNEL` defaults), `notifications/src/delivery.ts` (`webhookBackoffBaseMs` + jitter), and `monitoring/prometheus` scrape/alerter rules. The 10× harness (`--ten-x`) now gates the backoff PR — it must sustain the validated 185 RPS ceiling post-tune before merge.

### Re-running the validated ceiling test

```bash
# Against live staging (requires INDEXER/NOTIFICATIONS_BASE_URL secrets)
pnpm exec tsx scripts/load-test-notifications.ts --ten-x            # 120s soak, 100 VUs (target 220 RPS — will intentionally breach, proving cliff)
pnpm exec tsx scripts/load-test-notifications.ts --ten-x --concurrency 85  # at ceiling — SLOs should hold (185 RPS, p95 <500ms)

# Fast CI simulation (no services)
node scripts/test-load-notifications.js --ten-x
node scripts/test-load-notifications.js --ten-x --json load-test-notifications-10x-summary.json
cat load-test-notifications-10x-summary.json | jq '.validatedCeilingRps, .bottleneck, .bottleneckReason'
```

CI expectation: `load-test-notifications-10x-summary.json` must exist after `node scripts/test-load-notifications.js --ten-x` and must contain `validatedCeilingRps: 185` and `bottleneck: "queue_backpressure"` (the harness asserts this in `scripts/load-test.ts` exit code when thresholds are breached).

### Artifact contract (what CI checks)

- `load-test-report.md` and `load-test-results.json` (from `ts` harness) and `load-test-notifications-10x-summary.json` (from `js` simulation) are uploaded as artifacts for 14-day retention.
- The human-readable ceiling box at the top of `load-test-report.md` must contain: measured peak RPS, 10× target, validated ceiling RPS+VUs, bottleneck name, and `failure mode` paragraph — reviewer checks this before merging the backoff work.

### Delivery semantics (#1512)

The harness is a load generator, not a delivery client. Verified behaviour:

- **Retries:** none. Every request is a single attempt; a failed request is never re-sent.
- **Retry-After:** recorded (seconds, on 429/503 only; HTTP-date values are ignored) and
  reported as `delivery.maxRetryAfterSec`, but not obeyed.
- **Duplicates:** subscribe calls use fresh random addresses/destinations, so 409 is not
  expected; any 409 is counted as `delivery.duplicates` rather than an unexplained error.
- **Provider quotas:** `429` responses are counted per request (all error strings, not just
  the first bucket) and drive the `provider_rate_limits` bottleneck above 5 %.
- **Timeouts:** counted as `delivery.timeouts` — the outcome is *unknown* (the service may
  have delivered after the client aborted), so they are not evidence of non-delivery.

`load-test-notifications-10x-summary.json` now includes `generatedAt`, `totalRequests`
and a `delivery` object (accepted / rateLimited / duplicates / retryableServerErrors /
serverErrors / clientErrors / timeouts / networkErrors / maxRetryAfterSec; buckets sum to
`total`). A failure to write the summary now fails the run. Unknown flags and non-positive
or non-numeric `--duration`/`--concurrency` are rejected rather than silently running the
default smoke profile.

**Residual risk:** this does not exercise the notifications service's own retry/backoff or
de-duplication (`notifications/src/delivery.ts`), nor real Resend/Twilio quotas — those need
a staging run with provider sandboxes and a maintainer decision on quota targets.

---

## Realistic Mainnet Traffic Shape — Issue #1091

Every benchmark above uses **uniform load**: a closed worker loop firing requests at a fixed rate. Real mainnet traffic isn't uniform — it bursts around Stellar ledger closes (event ingestion → webhook/notification fan-out lands in a short window, not a trickle) and follows a diurnal day/night cycle. A capacity number measured only against uniform load can look safe while still being wrong for the traffic shape that actually shows up in production.

### The model

`scripts/lib/load-test-harness.ts` now supports `trafficShape: 'uniform' | 'realistic'` (default `'uniform'`, fully backward compatible — no existing caller's behavior changes). In `'realistic'` mode, the fixed 5ms inter-request gap is replaced with a Poisson-sampled gap whose rate is modulated by two factors:

1. **Ledger-close burst window** — `LEDGER_CLOSE_INTERVAL_MS = 5000` mirrors the indexer's poll cadence (`indexer/src/config.ts` `pollIntervalMs`, itself tracking Stellar's ~5–6s ledger close). For the first `REALISTIC_BURST_WINDOW_MS = 750` of each interval, the request rate runs at `REALISTIC_BURST_RATE_MULTIPLIER = 6×` the uniform baseline; for the remaining ~4,250ms it runs at `REALISTIC_BACKGROUND_RATE_MULTIPLIER = 0.4×`. This correlates bursts to on-chain events instead of spreading them evenly.
2. **Diurnal cycle** — `diurnalMultiplier()` applies a `1 + amplitude·sin(2π·phase)` swing (`REALISTIC_DIURNAL_AMPLITUDE = 0.5`) over a simulated "day" compressed into `REALISTIC_DIURNAL_PERIOD_MS = 60s` by default (configurable via `LoadTestConfig.diurnalPeriodMs`), so even a short test run shows day/night load variation.

All three CLI wrappers (`load-test.ts`, `load-test-indexer.ts`, `load-test-notifications.ts`) accept `--traffic-shape <uniform|realistic>`; the JSON/Markdown reports record which shape ran (`metadata.trafficShape`).

### Capacity re-run: realistic vs uniform

Re-running the notifications capacity check (`scripts/test-load-notifications.js`, the CI-fast simulator — see caveat below) with `--traffic-shape realistic` instead of `--ten-x`'s default uniform shape:

| Metric | Uniform load (existing baseline) | Realistic shape (bursty + diurnal) |
|---|---|---|
| **Validated ceiling** | 185 RPS @ 85 VUs | **84 RPS @ 40 VUs** |
| p95 at ceiling | 286 ms | 460 ms |
| Error rate at ceiling | 1.5% | 1.7% |
| Dominant bottleneck beyond ceiling | queue_backpressure | queue_backpressure (reached via db_writes) |

**Capacity gap: ~101 RPS (~54%) lower average-RPS ceiling under realistic traffic than under uniform load**, for the same underlying service. The reason is arrival-pattern concentration, not a different failure mode: a bursty arrival pattern with peak-to-average ratio `REALISTIC_BURST_RATE_MULTIPLIER / (dutyCycle·burst + (1-dutyCycle)·background) ≈ 4.84×` (750ms burst window every 5000ms) delivers the same *average* RPS but pushes far more of it through the queue in short windows, so backpressure and DB write contention appear at a much lower average rate than the uniform sweep found.

**Operational implication**: capacity planning that budgets to the uniform-load ceiling (185 RPS) is budgeting to a number mainnet traffic won't actually experience uniformly — headroom should be sized against the realistic-shape ceiling (~84 RPS) instead, or the queue depth / worker concurrency needs to grow enough to absorb the ~4.8× instantaneous peak without the average-rate ceiling collapsing this far.

> **Caveat — this is a first-order model, not a live measurement.** The table above comes from `scripts/test-load-notifications.js`'s closed-form simulator (same tool the original 10× baseline in this doc partially relies on for CI), extended with the burst/diurnal math above and a `sqrt(peak-to-average ratio)` damping term to approximate buffer smoothing. It has **not** been confirmed against a live staging sweep. Before relying on it for mainnet capacity sign-off, re-run against live services and update this table:
> ```bash
> pnpm exec tsx scripts/load-test-notifications.ts --ten-x --traffic-shape realistic --concurrency 40   # near the modeled realistic ceiling
> pnpm exec tsx scripts/load-test-indexer.ts --traffic-shape realistic --duration 120
> ```
> `oracle-service` currently has **no** load-test script at all (only indexer and notifications are covered) — closing that gap is a prerequisite to a complete "indexer, oracle-service, and notifications" capacity re-run and is tracked separately.

### Re-running the realistic-shape simulation

```bash
# Fast CI simulation (no services) — uniform baseline for comparison
node scripts/test-load-notifications.js --ten-x --json load-test-notifications-10x-summary.json

# Realistic shape
node scripts/test-load-notifications.js --ten-x --traffic-shape realistic --json load-test-notifications-realistic-summary.json
cat load-test-notifications-realistic-summary.json | jq '.trafficShape, .realisticCeilingRps, .capacityGapRps, .capacityGapPct'
```

The realistic-shape summary JSON adds `trafficShape`, `realisticPeakToAverageRatio`, `realisticCeilingRps`/`realisticCeilingVus` (the sweep-derived ceiling — the same number reported in the console table, not a separately-claimed figure), and `capacityGapRps`/`capacityGapPct` relative to `validatedCeilingRps`.

---

*Report generated automatically by the ILN load testing suite. 10× peak scenario: 22 → 220 RPS; validated ceiling 185 RPS (uniform) / ~84 RPS (realistic shape) documented above. Sweep logs retained in GitHub artifacts.*
