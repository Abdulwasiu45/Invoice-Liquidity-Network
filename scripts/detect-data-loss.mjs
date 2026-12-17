#!/usr/bin/env node

/**
 * Automated Data-Loss & Data-Integrity Detection Tool (#1108)
 *
 * Retroactively designs and executes concrete detection signals derived from
 * past near-miss incident history to proactively catch data loss, event skips,
 * or state corruption.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const isFiniteNumber = (v) => typeof v === 'number' && Number.isFinite(v);
const isNonNegInt = (v) => Number.isInteger(v) && v >= 0;
const isNonEmptyString = (v) => typeof v === 'string' && v.length > 0;

/**
 * Input contracts. A signal whose required inputs are missing or malformed
 * FAILS CLOSED (triggered, "INVALID INPUT") instead of silently passing:
 * NaN/undefined comparisons are always false, which previously made a broken
 * collector look like a healthy system.
 * Signals flagged `optional` are reported as skipped when none of their inputs
 * are supplied, so existing callers keep their current signal set.
 */
const INPUT_CONTRACTS = {
  'SIG-DL-001': { latestOnChainLedger: isNonNegInt, indexerProcessedLedger: isNonNegInt },
  'SIG-DL-002': { onChainStateHash: isNonEmptyString, dbStateHash: isNonEmptyString },
  'SIG-DL-003': {
    currentTimestampMs: isFiniteNumber,
    oracleTimestampMs: isFiniteNumber,
    oraclePayloadValid: (v) => typeof v === 'boolean',
  },
  'SIG-DL-004': { emittedEventsCount: isNonNegInt, persistedEventsCount: isNonNegInt },
  'SIG-DL-005': {
    persistedEventLedgers: (v) => Array.isArray(v) && v.every(isNonNegInt),
    indexerCursorLedger: isNonNegInt,
  },
  'SIG-DL-006': {
    emittedEventsByLedger: (v) => v && typeof v === 'object' && Object.values(v).every(isNonNegInt),
    persistedEventsByLedger: (v) => v && typeof v === 'object' && Object.values(v).every(isNonNegInt),
  },
};
const OPTIONAL_SIGNALS = new Set(['SIG-DL-005', 'SIG-DL-006']);

/** Returns the names of inputs that are missing or malformed for a signal. */
export function findInvalidInputs(signalId, ctx) {
  const contract = INPUT_CONTRACTS[signalId] ?? {};
  return Object.entries(contract)
    .filter(([key, valid]) => !valid(ctx?.[key]))
    .map(([key]) => key);
}

export const DATA_LOSS_DETECTION_SIGNALS = [
  {
    id: 'SIG-DL-001',
    name: 'Indexer Ledger Sequence Gap Detection',
    provenanceIncident: 'NM-2026-02 (Indexer Event Lag)',
    severity: 'critical',
    category: 'block-gap',
    description: 'Catches unindexed block gaps between Soroban ledger head and indexer state.',
    check: (ctx) => {
      const gap = ctx.latestOnChainLedger - ctx.indexerProcessedLedger;
      const threshold = 50;
      // A negative gap (indexer ahead of the chain head) means a bad cursor or a
      // reorg/rollback the indexer did not unwind; it must not read as healthy.
      const triggered = gap > threshold || gap < 0;
      return {
        triggered,
        metricValue: gap,
        threshold,
        message: gap < 0
          ? `CRITICAL: Indexer cursor is ahead of ledger head by ${-gap} ledgers. Possible reorg or corrupted cursor.`
          : triggered
          ? `CRITICAL: Indexer is lagging behind ledger head by ${gap} ledgers (threshold: ${threshold}). Risk of missed event ingestion.`
          : `OK: Indexer ledger gap is ${gap} ledgers.`,
      };
    },
  },
  {
    id: 'SIG-DL-002',
    name: 'Storage State Hash Snapshot Drift Detection',
    provenanceIncident: 'NM-2026-04 (Storage State Mismatch)',
    severity: 'critical',
    category: 'state-drift',
    description: 'Verifies on-chain Soroban contract state root hash matches database indexed state hash.',
    check: (ctx) => {
      const triggered = ctx.onChainStateHash !== ctx.dbStateHash;
      return {
        triggered,
        metricValue: triggered ? 1 : 0,
        threshold: 0,
        message: triggered
          ? `CRITICAL: On-chain state hash (${ctx.onChainStateHash}) differs from DB state hash (${ctx.dbStateHash}). Data corruption or unhandled reorg detected!`
          : `OK: State root hashes match (${ctx.onChainStateHash}).`,
      };
    },
  },
  {
    id: 'SIG-DL-003',
    name: 'Oracle Price Payload Corruption Detection',
    provenanceIncident: 'NM-2026-05 (Stale Payload Verification)',
    severity: 'critical',
    category: 'payload-corruption',
    description: 'Detects malformed payload, signature invalidity, or stale timestamp in oracle responses.',
    check: (ctx) => {
      const ageMs = ctx.currentTimestampMs - ctx.oracleTimestampMs;
      const maxAgeMs = 60_000;
      const invalidPayload = !ctx.oraclePayloadValid;
      const staleTimestamp = ageMs > maxAgeMs;
      const triggered = invalidPayload || staleTimestamp;
      return {
        triggered,
        metricValue: ageMs,
        threshold: maxAgeMs,
        message: triggered
          ? `CRITICAL: Oracle payload invalid (valid=${ctx.oraclePayloadValid}) or stale (age=${ageMs}ms, max=${maxAgeMs}ms).`
          : `OK: Oracle payload is valid and fresh (${ageMs}ms old).`,
      };
    },
  },
  {
    id: 'SIG-DL-004',
    name: 'Unindexed Contract Event Drop Rate Detection',
    provenanceIncident: 'NM-2026-06 (Event Queue Backpressure Drop)',
    severity: 'warning',
    category: 'unindexed-event',
    description: 'Detects discrepancy between contract emitted events and indexer persisted events.',
    check: (ctx) => {
      const dropCount = ctx.emittedEventsCount - ctx.persistedEventsCount;
      const threshold = 0;
      // persisted > emitted means duplicate ingestion, also a data-integrity fault.
      const triggered = dropCount !== threshold;
      return {
        triggered,
        metricValue: dropCount,
        threshold,
        message: dropCount < 0
          ? `WARNING: ${-dropCount} more events persisted than emitted. Possible duplicate ingestion.`
          : triggered
          ? `WARNING: ${dropCount} contract events emitted but not persisted in database indexer.`
          : `OK: All ${ctx.emittedEventsCount} emitted events persisted correctly.`,
      };
    },
  },
  {
    id: 'SIG-DL-005',
    name: 'Indexer Event Cursor Gap Detection',
    provenanceIncident: 'NM-2026-02 (Indexer Event Lag)',
    severity: 'critical',
    category: 'cursor-gap',
    description:
      'Detects holes in the ledgers the indexer has persisted events for, and a cursor that sits behind ledgers already persisted (regression).',
    check: (ctx) => {
      const ledgers = [...new Set(ctx.persistedEventLedgers)].sort((a, b) => a - b);
      const gaps = [];
      for (let i = 1; i < ledgers.length; i += 1) {
        if (ledgers[i] - ledgers[i - 1] > 1) {
          gaps.push([ledgers[i - 1] + 1, ledgers[i] - 1]);
        }
      }
      const maxLedger = ledgers.length ? ledgers[ledgers.length - 1] : 0;
      const regression = ctx.indexerCursorLedger < maxLedger;
      const triggered = gaps.length > 0 || regression;
      return {
        triggered,
        metricValue: gaps.length,
        threshold: 0,
        gaps,
        message: triggered
          ? `CRITICAL: ${gaps.length} cursor gap(s) in persisted event ledgers${gaps.length ? ` (${gaps.map(([a, b]) => (a === b ? a : `${a}-${b}`)).join(', ')})` : ''}${regression ? `; cursor ${ctx.indexerCursorLedger} is behind persisted ledger ${maxLedger}` : ''}.`
          : 'OK: No cursor gaps in persisted event ledgers.',
      };
    },
  },
  {
    id: 'SIG-DL-006',
    name: 'Per-Ledger Event Reconciliation Mismatch Detection',
    provenanceIncident: 'NM-2026-06 (Event Queue Backpressure Drop)',
    severity: 'critical',
    category: 'reconciliation-mismatch',
    description:
      'Reconciles emitted vs persisted event counts per ledger, catching drops and duplicates that an aggregate total can mask.',
    check: (ctx) => {
      const ledgers = new Set([
        ...Object.keys(ctx.emittedEventsByLedger),
        ...Object.keys(ctx.persistedEventsByLedger),
      ]);
      const mismatches = [];
      for (const ledger of ledgers) {
        const emitted = ctx.emittedEventsByLedger[ledger] ?? 0;
        const persisted = ctx.persistedEventsByLedger[ledger] ?? 0;
        if (emitted !== persisted) {
          mismatches.push({ ledger: Number(ledger), emitted, persisted });
        }
      }
      mismatches.sort((a, b) => a.ledger - b.ledger);
      const triggered = mismatches.length > 0;
      return {
        triggered,
        metricValue: mismatches.length,
        threshold: 0,
        mismatches,
        message: triggered
          ? `CRITICAL: ${mismatches.length} ledger(s) failed reconciliation: ${mismatches
              .map((m) => `#${m.ledger} emitted=${m.emitted} persisted=${m.persisted}`)
              .join('; ')}.`
          : `OK: All ${ledgers.size} ledger(s) reconcile.`,
      };
    },
  },
];

export function runDataLossDetection(context) {
  const results = [];
  let skippedCount = 0;

  for (const signal of DATA_LOSS_DETECTION_SIGNALS) {
    const base = {
      signalId: signal.id,
      name: signal.name,
      provenance: signal.provenanceIncident,
      severity: signal.severity,
    };
    const invalid = findInvalidInputs(signal.id, context);
    const contractKeys = Object.keys(INPUT_CONTRACTS[signal.id] ?? {});

    if (OPTIONAL_SIGNALS.has(signal.id) && contractKeys.every((k) => context?.[k] === undefined)) {
      skippedCount += 1;
      continue;
    }

    if (invalid.length > 0) {
      results.push({
        ...base,
        triggered: true,
        invalidInput: true,
        metricValue: null,
        threshold: null,
        message: `INVALID INPUT: ${signal.id} cannot be evaluated; missing or malformed: ${invalid.join(', ')}. Failing closed.`,
      });
      continue;
    }

    try {
      results.push({ ...base, ...signal.check(context) });
    } catch (error) {
      results.push({
        ...base,
        triggered: true,
        invalidInput: true,
        metricValue: null,
        threshold: null,
        message: `ERROR: ${signal.id} threw during evaluation (${error?.message ?? error}). Failing closed.`,
      });
    }
  }

  const activeAlerts = results.filter((r) => r.triggered);
  return {
    timestamp: new Date().toISOString(),
    totalSignalsEvaluated: results.length,
    activeAlertsCount: activeAlerts.length,
    passedCount: results.length - activeAlerts.length,
    skippedCount,
    results,
    activeAlerts,
  };
}

// CLI execution handler
//   node scripts/detect-data-loss.mjs [--context <file.json>]
// Exits 1 when any signal is triggered (including invalid input), 2 on usage errors.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  console.log('Running automated data-loss detection signals (#1108)...');
  const idx = process.argv.indexOf('--context');
  let context;
  if (idx !== -1) {
    const file = process.argv[idx + 1];
    try {
      if (!file) throw new Error('--context requires a file path');
      context = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
      console.error(`Cannot load context: ${error.message}`);
      process.exit(2);
    }
  } else {
    const now = Date.now();
    context = {
      latestOnChainLedger: 10500,
      indexerProcessedLedger: 10495,
      onChainStateHash: '0xa1b2c3d4e5f6',
      dbStateHash: '0xa1b2c3d4e5f6',
      emittedEventsCount: 1500,
      persistedEventsCount: 1500,
      oraclePayloadValid: true,
      oracleTimestampMs: now - 10000,
      currentTimestampMs: now,
    };
  }

  const report = runDataLossDetection(context);
  console.log(JSON.stringify(report, null, 2));
  if (report.activeAlertsCount > 0) process.exitCode = 1;
}
