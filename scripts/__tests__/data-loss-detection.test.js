import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { runDataLossDetection, DATA_LOSS_DETECTION_SIGNALS } from '../detect-data-loss.mjs';

describe('Automated Data-Loss Detection Suite (#1108)', () => {
  it('passes all checks when system state is healthy and synchronized', () => {
    const now = Date.now();
    const healthyContext = {
      latestOnChainLedger: 10000,
      indexerProcessedLedger: 9990,
      onChainStateHash: '0xhash123',
      dbStateHash: '0xhash123',
      emittedEventsCount: 500,
      persistedEventsCount: 500,
      oraclePayloadValid: true,
      oracleTimestampMs: now - 5000,
      currentTimestampMs: now,
    };

    const report = runDataLossDetection(healthyContext);
    assert.equal(report.activeAlertsCount, 0);
    assert.equal(report.passedCount, 4);
  });

  it('triggers SIG-DL-001 when indexer ledger sequence gap exceeds threshold', () => {
    const now = Date.now();
    const laggingContext = {
      latestOnChainLedger: 10000,
      indexerProcessedLedger: 9900, // gap of 100 > 50
      onChainStateHash: '0xhash123',
      dbStateHash: '0xhash123',
      emittedEventsCount: 500,
      persistedEventsCount: 500,
      oraclePayloadValid: true,
      oracleTimestampMs: now - 5000,
      currentTimestampMs: now,
    };

    const report = runDataLossDetection(laggingContext);
    assert.equal(report.activeAlertsCount, 1);
    const alert = report.activeAlerts[0];
    assert.equal(alert.signalId, 'SIG-DL-001');
    assert.equal(alert.triggered, true);
    assert.ok(alert.message.includes('CRITICAL: Indexer is lagging'));
  });

  it('triggers SIG-DL-002 on storage state snapshot hash mismatch', () => {
    const now = Date.now();
    const stateDriftContext = {
      latestOnChainLedger: 10000,
      indexerProcessedLedger: 9995,
      onChainStateHash: '0xonchain_root',
      dbStateHash: '0xdb_root_mismatch',
      emittedEventsCount: 500,
      persistedEventsCount: 500,
      oraclePayloadValid: true,
      oracleTimestampMs: now - 5000,
      currentTimestampMs: now,
    };

    const report = runDataLossDetection(stateDriftContext);
    const alert = report.activeAlerts.find((a) => a.signalId === 'SIG-DL-002');
    assert.ok(alert);
    assert.equal(alert.triggered, true);
    assert.ok(alert.message.includes('On-chain state hash'));
  });

  it('triggers SIG-DL-003 on stale or invalid oracle payload', () => {
    const now = Date.now();
    const staleOracleContext = {
      latestOnChainLedger: 10000,
      indexerProcessedLedger: 9995,
      onChainStateHash: '0xhash123',
      dbStateHash: '0xhash123',
      emittedEventsCount: 500,
      persistedEventsCount: 500,
      oraclePayloadValid: false,
      oracleTimestampMs: now - 120_000, // 2 minutes old
      currentTimestampMs: now,
    };

    const report = runDataLossDetection(staleOracleContext);
    const alert = report.activeAlerts.find((a) => a.signalId === 'SIG-DL-003');
    assert.ok(alert);
    assert.equal(alert.triggered, true);
    assert.ok(alert.message.includes('Oracle payload invalid'));
  });

  const healthy = () => {
    const now = Date.now();
    return {
      latestOnChainLedger: 10000,
      indexerProcessedLedger: 9995,
      onChainStateHash: '0xh',
      dbStateHash: '0xh',
      emittedEventsCount: 10,
      persistedEventsCount: 10,
      oraclePayloadValid: true,
      oracleTimestampMs: now - 1000,
      currentTimestampMs: now,
    };
  };

  describe('hardening (#1510)', () => {
    it('skips optional cursor/reconciliation signals when their inputs are absent', () => {
      const report = runDataLossDetection(healthy());
      assert.equal(report.skippedCount, 2);
      assert.equal(report.totalSignalsEvaluated, 4);
    });

    it('fails closed on NaN, missing and wrongly typed inputs', () => {
      for (const bad of [
        { latestOnChainLedger: NaN },
        { indexerProcessedLedger: undefined },
        { emittedEventsCount: '10' },
        { onChainStateHash: '' },
        { oraclePayloadValid: 'yes' },
        { currentTimestampMs: Infinity },
      ]) {
        const report = runDataLossDetection({ ...healthy(), ...bad });
        assert.ok(report.activeAlertsCount >= 1, JSON.stringify(bad));
        assert.ok(report.activeAlerts.every((a) => a.invalidInput || a.triggered));
        assert.ok(report.activeAlerts.some((a) => a.invalidInput), JSON.stringify(bad));
      }
    });

    it('fails closed on a null or empty context', () => {
      assert.equal(runDataLossDetection(null).activeAlertsCount, 4);
      assert.equal(runDataLossDetection({}).activeAlertsCount, 4);
    });

    it('treats an indexer cursor ahead of the chain head as an alert', () => {
      const report = runDataLossDetection({ ...healthy(), indexerProcessedLedger: 10100 });
      const alert = report.activeAlerts.find((a) => a.signalId === 'SIG-DL-001');
      assert.ok(alert);
      assert.match(alert.message, /ahead of ledger head/);
    });

    it('does not trigger SIG-DL-001 exactly at the threshold', () => {
      const report = runDataLossDetection({ ...healthy(), indexerProcessedLedger: 9950 });
      assert.equal(report.activeAlertsCount, 0);
    });

    it('flags duplicate ingestion (persisted > emitted)', () => {
      const report = runDataLossDetection({ ...healthy(), persistedEventsCount: 12 });
      const alert = report.activeAlerts.find((a) => a.signalId === 'SIG-DL-004');
      assert.ok(alert);
      assert.match(alert.message, /duplicate ingestion/);
    });

    it('SIG-DL-005 detects holes in persisted event ledgers', () => {
      const report = runDataLossDetection({
        ...healthy(),
        persistedEventLedgers: [100, 101, 104, 105, 109],
        indexerCursorLedger: 109,
      });
      const alert = report.activeAlerts.find((a) => a.signalId === 'SIG-DL-005');
      assert.ok(alert);
      assert.deepEqual(alert.gaps, [[102, 103], [106, 108]]);
    });

    it('SIG-DL-005 detects a cursor that regressed behind persisted data', () => {
      const report = runDataLossDetection({
        ...healthy(),
        persistedEventLedgers: [100, 101, 102],
        indexerCursorLedger: 99,
      });
      assert.ok(report.activeAlerts.find((a) => a.signalId === 'SIG-DL-005'));
    });

    it('SIG-DL-005 passes on contiguous, de-duplicated ledgers', () => {
      const report = runDataLossDetection({
        ...healthy(),
        persistedEventLedgers: [5, 5, 6, 7],
        indexerCursorLedger: 7,
      });
      assert.equal(report.activeAlertsCount, 0);
      assert.equal(report.totalSignalsEvaluated, 5);
    });

    it('SIG-DL-006 catches per-ledger mismatches an aggregate total hides', () => {
      const report = runDataLossDetection({
        ...healthy(),
        emittedEventsByLedger: { 100: 3, 101: 2 },
        persistedEventsByLedger: { 100: 2, 101: 3 }, // totals equal (5 == 5)
      });
      const alert = report.activeAlerts.find((a) => a.signalId === 'SIG-DL-006');
      assert.ok(alert);
      assert.deepEqual(alert.mismatches, [
        { ledger: 100, emitted: 3, persisted: 2 },
        { ledger: 101, emitted: 2, persisted: 3 },
      ]);
    });

    it('SIG-DL-006 treats a ledger missing from persisted as a mismatch and passes when equal', () => {
      const missing = runDataLossDetection({
        ...healthy(),
        emittedEventsByLedger: { 100: 1 },
        persistedEventsByLedger: {},
      });
      assert.ok(missing.activeAlerts.find((a) => a.signalId === 'SIG-DL-006'));
      const ok = runDataLossDetection({
        ...healthy(),
        emittedEventsByLedger: { 100: 1 },
        persistedEventsByLedger: { 100: 1 },
      });
      assert.equal(ok.activeAlertsCount, 0);
    });

    it('rejects malformed optional inputs instead of skipping them', () => {
      const report = runDataLossDetection({ ...healthy(), persistedEventLedgers: 'nope' });
      assert.ok(report.activeAlerts.find((a) => a.signalId === 'SIG-DL-005' && a.invalidInput));
    });

    it('turns a throwing signal into a fail-closed alert', () => {
      const original = DATA_LOSS_DETECTION_SIGNALS[0].check;
      DATA_LOSS_DETECTION_SIGNALS[0].check = () => {
        throw new Error('boom');
      };
      try {
        const report = runDataLossDetection(healthy());
        assert.match(report.activeAlerts[0].message, /threw during evaluation/);
      } finally {
        DATA_LOSS_DETECTION_SIGNALS[0].check = original;
      }
    });
  });
});
