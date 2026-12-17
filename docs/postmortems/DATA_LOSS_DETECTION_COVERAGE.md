# Automated Data-Loss & Integrity Detection Coverage (#1108)

## Overview

This document specifies the automated detection signals deployed to catch potential data loss, event skips, or state corruption risk, derived directly from past near-miss incident history in the Invoice Liquidity Network.

---

## Provenance Matrix & Detection Rules

| Signal ID | Incident Provenance | Detection Signal | Category | Threshold & Rule | Action & Alert Target |
| --- | --- | --- | --- | --- | --- |
| `SIG-DL-001` | **NM-2026-02** (Indexer Event Lag) | Ledger sequence gap between Soroban RPC head and Indexer state | `block-gap` | `ledger_head - indexer_ledger > 50` ledgers (>2m lag) | `ILNIndexerLedgerSequenceGapDetected` (P2 Alert → Ops) |
| `SIG-DL-002` | **NM-2026-04** (Storage State Mismatch) | State snapshot root hash mismatch between on-chain storage and DB | `state-drift` | `onchain_hash != db_hash` | `ILNStateSnapshotMismatchDetected` (P1 Alert → DB Team) |
| `SIG-DL-003` | **NM-2026-05** (Stale Payload Verification) | Corrupted payload structure, signature failure, or timestamp drift | `payload-corruption` | Age > 60s or signature invalid | `ILNOraclePayloadDataCorruption` (P1 Alert → Ops) |
| `SIG-DL-004` | **NM-2026-06** (Event Queue Backpressure Drop) | Discrepancy between contract emitted events and indexer DB entries | `unindexed-event` | `emitted_events - persisted_events != 0` (drops, or duplicates when negative) | `ILNUnindexedContractEventDropRate` (P3 Warning) |
| `SIG-DL-005` | **NM-2026-02** (Indexer Event Lag) | Holes in persisted event ledgers, or cursor behind persisted data | `cursor-gap` | any missing ledger between persisted event ledgers, or `cursor < max(persisted)` | Script/CI only (no Prometheus rule yet) |
| `SIG-DL-006` | **NM-2026-06** (Event Queue Backpressure Drop) | Per-ledger emitted vs persisted reconciliation | `reconciliation-mismatch` | any ledger where `emitted != persisted` | Script/CI only (no Prometheus rule yet) |

`SIG-DL-005` and `SIG-DL-006` are optional: they are reported as `skippedCount` when their inputs are absent, so existing callers are unaffected.

### Hardening (#1510)

- **Verified behavior (before):** a `NaN`/`undefined`/mistyped input made every comparison `false`, so a broken collector reported "OK"; an indexer cursor *ahead* of the chain head passed `SIG-DL-001`; duplicate ingestion passed `SIG-DL-004`; the CLI always exited 0.
- **Now:** signals fail closed on missing/malformed inputs (`invalidInput: true`) or a throwing check; negative ledger gap and duplicate ingestion alert; the CLI accepts `--context <file.json>` and exits `1` on any active alert, `2` on a bad context file.
- **Residual risk:** `SIG-DL-005/006` have no Prometheus alert rules and no live data collector feeding them; the CLI default context is still a static sample. Wiring a collector and alert rules is a maintainer decision (touches `monitoring/` and indexer APIs) and is left out of this PR.

---

## Execution & Monitoring Integration

- **Alerting Pipeline**: Wired directly into `monitoring/prometheus/data-loss-alerts.yml`.
- **Automated Detector Script**: Executable via `node scripts/detect-data-loss.mjs`.
- **Test Verification**: Covered in `scripts/__tests__/data-loss-detection.test.js`.
