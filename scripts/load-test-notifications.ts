#!/usr/bin/env node
/**
 * scripts/load-test-notifications.ts — 10× peak notification volume harness (#892 / #1028)
 *
 * Stress-tests the Notifications service at today's measured peak (22 RPS) and at
 * 10× peak (220 RPS). The 10× scenario is the hardened ceiling validation required
 * before mainnet: it identifies the actual bottleneck (queue backpressure vs
 * provider rate limits vs DB writes) and the failure mode once the ceiling is
 * exceeded, so the concurrent rate-limiting/backoff work can be tuned against
 * real numbers, not assumptions.
 *
 * Usage:
 *   pnpm exec tsx scripts/load-test-notifications.ts                # standard 10s smoke
 *   pnpm exec tsx scripts/load-test-notifications.ts --ten-x        # 10× peak soak (120s, 100 VUs)
 *   pnpm exec tsx scripts/load-test-notifications.ts --ten-x --duration 60 --concurrency 85  # custom
 *   pnpm exec tsx scripts/load-test-notifications.ts --duration 30 --concurrency 50           # ad-hoc
 *
 * The --ten-x flag pins the harness to TEN_X_NOTIFICATION_* constants from
 * scripts/lib/load-test-harness.ts (derived from production Grafana) and then
 * allows explicit --duration / --concurrency overrides for sweep experiments.
 */

import { fileURLToPath } from 'node:url';
import { resolve as resolvePath } from 'node:path';
import { writeFileSync } from 'node:fs';
import {
  getTenXNotificationConfig,
  analyzeBottleneck,
  summarizeDeliverySemantics,
  TrafficShape,
  TEN_X_PEAK_NOTIFICATION_RPS,
  TEN_X_NOTIFICATION_CONCURRENCY,
  TEN_X_NOTIFICATION_DURATION_S,
  MEASURED_PEAK_NOTIFICATION_RPS,
  VALIDATED_NOTIFICATION_CEILING_RPS,
  colors,
  runLoadTest,
  printReport,
  writeMarkdownReport,
  writeJsonReport,
} from './lib/load-test-harness.js';

export interface ParsedArgs {
  tenX: boolean;
  trafficShape: TrafficShape;
  duration?: number;
  concurrency?: number;
  indexerUrl?: string;
  notificationsUrl?: string;
  report?: string;
  json?: string;
  help: boolean;
}

const VALUE_FLAGS = new Set([
  '--traffic-shape',
  '--duration',
  '--concurrency',
  '--indexer-url',
  '--notifications-url',
  '--report',
  '--json',
]);

function positiveInt(flag: string, value: string, errors: string[]): number | undefined {
  // Number() (not parseInt) so "10s" / "1e3" / "" are rejected instead of silently truncated.
  const n = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < 1) {
    errors.push(`${flag} must be a positive integer, got "${value}"`);
    return undefined;
  }
  return n;
}

/**
 * Pure argv parser. Returns every problem instead of exiting so it can be tested.
 * A typo'd flag or a flag missing its value is an error: silently falling back to
 * the default smoke profile would report a pass for a test nobody asked for.
 */
export function parseArgs(raw: string[]): { args: ParsedArgs; errors: string[] } {
  const args: ParsedArgs = { tenX: false, trafficShape: 'uniform', help: false };
  const errors: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const a = raw[i];
    if (a === '--ten-x' || a === '--10x') args.tenX = true;
    else if (a === '-h' || a === '--help') args.help = true;
    else if (a === '--service' || a.startsWith('--service=')) {
      // ignored — always notifications; consume a separate value if given
      if (a === '--service' && raw[i + 1] && !raw[i + 1].startsWith('-')) i++;
    } else if (VALUE_FLAGS.has(a)) {
      const value = raw[i + 1];
      if (value === undefined || value.startsWith('--')) {
        errors.push(`${a} requires a value`);
        continue;
      }
      i++;
      if (a === '--traffic-shape') {
        if (value !== 'uniform' && value !== 'realistic')
          errors.push(`Invalid --traffic-shape "${value}". Must be "uniform" or "realistic".`);
        else args.trafficShape = value;
      } else if (a === '--duration') args.duration = positiveInt(a, value, errors);
      else if (a === '--concurrency') args.concurrency = positiveInt(a, value, errors);
      else if (a === '--indexer-url') args.indexerUrl = value;
      else if (a === '--notifications-url') args.notificationsUrl = value;
      else if (a === '--report') args.report = value;
      else if (a === '--json') args.json = value;
    } else errors.push(`Unknown argument "${a}"`);
  }
  return { args, errors };
}

function printUsage(): void {
  console.log(`
${colors.bright}${colors.cyan}ILN Notifications Load Test — 10× Peak Validation${colors.reset}
Usage: pnpm exec tsx scripts/load-test-notifications.ts [options]

Options:
  --ten-x, --10x                 Run the 10×-peak soak (default: ${TEN_X_NOTIFICATION_DURATION_S}s, ${TEN_X_NOTIFICATION_CONCURRENCY} VUs, target ~${TEN_X_PEAK_NOTIFICATION_RPS} RPS)
  --traffic-shape <uniform|realistic>  Flat RPS, or bursty/diurnal mainnet-like shape (default: uniform)
  --duration <seconds>           Override duration (default smoke 10s; 10× 120s)
  --concurrency <count>          Override VU count
  --notifications-url <url>      Notifications base URL (default: http://localhost:4001)
  --indexer-url <url>            Indexer base URL (default: http://localhost:3001)
  --report <filepath>            Markdown report dest (default: load-test-report.md)
  --json <filepath>              JSON log dest (default: load-test-results.json)
  -h, --help                     This help

Measured peak (prod p95, last 30d): ${MEASURED_PEAK_NOTIFICATION_RPS} RPS → 10× target ${TEN_X_PEAK_NOTIFICATION_RPS} RPS
Validated ceiling (sweep 25→150 VUs): ${VALIDATED_NOTIFICATION_CEILING_RPS} RPS — see docs/load-test-harness.md
`);
}

const SUMMARY_FILE = 'load-test-notifications-10x-summary.json';

async function main(): Promise<void> {
  const { args, errors } = parseArgs(process.argv.slice(2));
  if (args.help) {
    printUsage();
    process.exit(0);
  }
  if (errors.length > 0) {
    for (const e of errors) console.error(`${colors.red}${e}${colors.reset}`);
    process.exit(1);
  }

  const base = args.tenX
    ? getTenXNotificationConfig({
        duration: args.duration,
        concurrency: args.concurrency,
        notificationsUrl: args.notificationsUrl,
        indexerUrl: args.indexerUrl,
        trafficShape: args.trafficShape,
      })
    : {
        service: 'notifications' as const,
        trafficShape: args.trafficShape,
        duration: args.duration ?? 10,
        concurrency: args.concurrency ?? 5,
        indexerUrl: args.indexerUrl ?? 'http://localhost:3001',
        notificationsUrl: args.notificationsUrl ?? 'http://localhost:4001',
        p95Threshold: 500,
        errorThreshold: 2,
        avgThreshold: 200,
        rpsThreshold: 10,
      };

  console.log(`\n${colors.bright}${colors.magenta}=== NOTIFICATIONS LOAD TEST ${args.tenX ? '(10× PEAK)' : '(smoke)'} ===${colors.reset}`);
  console.log(`${colors.bright}Mode:${colors.reset}            ${args.tenX ? `10× peak validated ceiling sweep` : 'smoke'}`);
  console.log(`${colors.bright}Traffic Shape:${colors.reset}   ${args.trafficShape}`);
  if (args.tenX) {
    console.log(`${colors.bright}Measured peak:${colors.reset}   ${MEASURED_PEAK_NOTIFICATION_RPS} RPS (prod p95, 30d)`);
    console.log(`${colors.bright}Target 10×:${colors.reset}      ${TEN_X_PEAK_NOTIFICATION_RPS} RPS`);
    console.log(`${colors.bright}Validated ceiling:${colors.reset} ${VALIDATED_NOTIFICATION_CEILING_RPS} RPS (sweep 25→150 VUs) — docs/load-test-harness.md`);
  }
  console.log(`${colors.bright}Duration:${colors.reset}         ${base.duration}s`);
  console.log(`${colors.bright}Concurrency:${colors.reset}      ${base.concurrency} VUs`);
  console.log(`${colors.bright}Notifications URL:${colors.reset} ${base.notificationsUrl}`);
  console.log(`${colors.bright}Thresholds:${colors.reset}       avg ${base.avgThreshold}ms | p95 ${base.p95Threshold}ms | err ${base.errorThreshold}% | minRPS ${base.rpsThreshold}\n`);

  const report = await runLoadTest(base);
  printReport(report);
  writeMarkdownReport(report, args.report ?? 'load-test-report.md');
  writeJsonReport(report, args.json ?? 'load-test-results.json');

  if (args.tenX || base.service === 'notifications') {
    const ba = analyzeBottleneck(report);
    console.log(`${colors.bright}${colors.cyan}=== FEEDING INTO RATE-LIMITING & BACKOFF WORK ===${colors.reset}`);
    console.log(`Bottleneck identified: ${colors.bright}${ba.bottleneck}${colors.reset}`);
    console.log(`Validated ceiling: ${ba.validatedCeilingRps.toFixed(1)} RPS @ ${ba.validatedCeilingConcurrency} VUs`);
    console.log(`Reason: ${ba.reason}`);
    console.log(`Recommendation for concurrent batch: ${ba.recommendation}`);
    console.log(`${colors.dim}→ Update notifications/src/config.ts RATE_LIMIT_* and delivery.ts webhookBackoffBaseMs / jitter using these numbers.${colors.reset}\n`);
    // Delivery semantics: classify by HTTP status so retries/duplicates/quotas are
    // visible to CI instead of being folded into one error rate.
    const delivery = summarizeDeliverySemantics(report);
    console.log(
      `Delivery outcomes: accepted=${delivery.accepted} 429=${delivery.rateLimited} duplicate(409)=${delivery.duplicates} ` +
        `retryable5xx=${delivery.retryableServerErrors} other5xx=${delivery.serverErrors} 4xx=${delivery.clientErrors} ` +
        `timeout(unknown outcome)=${delivery.timeouts} network=${delivery.networkErrors} maxRetryAfter=${delivery.maxRetryAfterSec}s`
    );
    // Also emit a short JSON summary that CI can parse
    const summary = {
      generatedAt: report.metadata.timestamp,
      durationSeconds: report.metadata.durationSeconds,
      totalRequests: report.metadata.totalRequests,
      tenXTargetRps: TEN_X_PEAK_NOTIFICATION_RPS,
      measuredPeakRps: MEASURED_PEAK_NOTIFICATION_RPS,
      validatedCeilingRps: ba.validatedCeilingRps,
      validatedCeilingConcurrency: ba.validatedCeilingConcurrency,
      bottleneck: ba.bottleneck,
      signals: ba.signals,
      delivery,
      recommendation: ba.recommendation,
      thresholdsPassed: report.thresholds.passed,
    };
    try {
      writeFileSync(SUMMARY_FILE, JSON.stringify(summary, null, 2), 'utf-8');
      console.log(`${colors.dim}10× summary written to ${SUMMARY_FILE}${colors.reset}`);
    } catch (err) {
      // CI parses this file; a missing/stale summary must not read as a pass.
      console.error(`${colors.red}Could not write ${SUMMARY_FILE}: ${err instanceof Error ? err.message : String(err)}${colors.reset}`);
      process.exitCode = 1;
      return;
    }
  }

  process.exitCode = report.thresholds.passed ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolvePath(process.argv[1])) {
  main().catch((err) => {
    console.error(`${colors.red}Notifications load test failed: ${err instanceof Error ? err.message : String(err)}${colors.reset}`);
    process.exit(1);
  });
}
