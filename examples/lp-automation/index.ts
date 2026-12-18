#!/usr/bin/env ts-node
/**
 * LP Funding Automation Script
 *
 * Queries the ILN indexer for pending invoices, filters by criteria,
 * sorts by yield descending, and funds the top N invoices.
 *
 * Demonstrates SDK-level backoff/retry for RPC calls to prevent
 * accidental self-DoS when hammering endpoints with retries.
 *
 * Usage:
 *   SECRET_KEY=S... INDEXER_URL=https://... ts-node index.ts [--dry-run] [--top-n 5]
 */

import axios from 'axios';
import { Command, InvalidArgumentError } from 'commander';
import {
  ILNSdk,
  createKeypairSigner,
  ILN_TESTNET,
  withBackoff,
  isTransientError,
} from '@iln/sdk';
import type { NetworkConfig } from '@iln/sdk';

// ─── Types ────────────────────────────────────────────────────────────────────

/** Indexer invoice shape (amount as string, snake_case). */
export interface IndexerInvoice {
  id: number;
  freelancer: string;
  payer: string;
  amount: string;
  due_date: number;
  discount_rate: number;
  status: string;
  funder: string | null;
  /** Token address when the indexer exposes it (multi-token deployments). */
  token?: string;
  /** Reputation score when the indexer already returns one. */
  reputation?: number;
  submitter_reputation?: number;
}

/** LP funding criteria — all fields optional, defaults applied at runtime. */
export interface LPCriteria {
  /** Minimum yield in basis points (default 100 = 1%). */
  minYieldBps: number;
  /** Maximum invoice amount in stroops (default 10_000 USDC = 100_000_000_000 stroops). */
  maxAmount: bigint;
  /** Minimum freelancer reputation score 0–100 (default 0 — no filter). */
  minReputation: number;
  /** Whitelisted token addresses. Empty array = accept any. */
  allowedTokens: string[];
  /** Maximum total spend per run in stroops (hard safety cap). */
  maxSpendPerRun: bigint;
  /** Maximum invoices to fund per run. */
  topN: number;
}

/** An invoice excluded by a criterion, with the reason for dry-run output. */
export interface SkippedInvoice {
  invoice: IndexerInvoice;
  reason: string;
}

// ─── Config ───────────────────────────────────────────────────────────────────

export const DEFAULT_CRITERIA: LPCriteria = {
  minYieldBps: 100, // 1%
  maxAmount: 100_000_000_000n, // 10,000 USDC in stroops
  minReputation: 0,
  allowedTokens: [],
  maxSpendPerRun: 500_000_000_000n, // 50,000 USDC
  topN: 5,
};

export const INDEXER_URL = process.env.INDEXER_URL ?? 'https://iln-indexer.up.railway.app';
const SECRET_KEY = process.env.SECRET_KEY ?? '';

/**
 * Network configuration must be selected as one unit: either all defaults
 * (ILN testnet) or an explicit contract ID + RPC URL + passphrase together.
 * Pairing a custom contract ID with the testnet RPC/passphrase is rejected.
 */
export function resolveNetworkConfig(): NetworkConfig {
  const contractId = process.env.CONTRACT_ID;
  const rpcUrl = process.env.RPC_URL;
  const networkPassphrase = process.env.NETWORK_PASSPHRASE;
  const provided = [contractId, rpcUrl, networkPassphrase].filter(Boolean).length;

  if (provided === 0) return ILN_TESTNET;
  if (provided !== 3) {
    throw new Error(
      'Custom network configuration requires CONTRACT_ID, RPC_URL and ' +
        'NETWORK_PASSPHRASE to be set together (or none of them for testnet defaults).'
    );
  }
  return { contractId: contractId!, rpcUrl: rpcUrl!, networkPassphrase: networkPassphrase! };
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Effective yield for an invoice in bps, based on discount_rate alone. */
export function yieldBps(invoice: IndexerInvoice): number {
  return invoice.discount_rate;
}

/** Compute amount the LP pays (amount minus the discount). */
export function lpCost(invoice: IndexerInvoice): bigint {
  const amount = BigInt(invoice.amount);
  return amount - (amount * BigInt(invoice.discount_rate)) / 10_000n;
}

export function log(msg: string): void {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

// ─── Core logic ───────────────────────────────────────────────────────────────

async function fetchPendingInvoices(indexerUrl: string): Promise<IndexerInvoice[]> {
  const { result } = await withBackoff(
    async () => {
      const { data } = await axios.get<{ invoices: IndexerInvoice[] }>(
        `${indexerUrl}/invoices?status=Pending`
      );
      return data.invoices;
    },
    {
      maxRetries: 3,
      baseDelayMs: 1_000,
      maxDelayMs: 10_000,
      isRetryable: (error) => {
        if (axios.isAxiosError(error)) {
          const status = error.response?.status;
          if (status === 429 || (status !== undefined && status >= 500)) return true;
        }
        return isTransientError(error);
      },
      onRetry: (attempt, error, delayMs) => {
        log(
          `Retrying indexer fetch (attempt ${attempt}) after ${delayMs}ms: ${
            error instanceof Error ? error.message : String(error)
          }`
        );
      },
    }
  );
  return result;
}

/**
 * Apply the cheap per-invoice criteria: minimum yield, maximum amount, and
 * the token allowlist. A non-empty allowlist admits only invoices whose token
 * is explicitly present in the list; when the token is unknown the invoice is
 * excluded (fail closed). An empty allowlist accepts any token.
 */
export function filterInvoices(
  invoices: IndexerInvoice[],
  criteria: LPCriteria
): { eligible: IndexerInvoice[]; skipped: SkippedInvoice[] } {
  const eligible: IndexerInvoice[] = [];
  const skipped: SkippedInvoice[] = [];

  for (const inv of invoices) {
    if (yieldBps(inv) < criteria.minYieldBps) {
      skipped.push({ invoice: inv, reason: `yield ${yieldBps(inv)}bps < minYieldBps ${criteria.minYieldBps}` });
      continue;
    }
    if (BigInt(inv.amount) > criteria.maxAmount) {
      skipped.push({ invoice: inv, reason: `amount ${inv.amount} > maxAmount ${criteria.maxAmount}` });
      continue;
    }
    if (criteria.allowedTokens.length > 0) {
      const token = inv.token;
      if (!token) {
        skipped.push({ invoice: inv, reason: 'token unknown; cannot evaluate non-empty allowedTokens' });
        continue;
      }
      if (!criteria.allowedTokens.includes(token)) {
        skipped.push({ invoice: inv, reason: `token ${token} not in allowedTokens` });
        continue;
      }
    }
    eligible.push(inv);
  }

  return { eligible, skipped };
}

/**
 * Apply the minimum freelancer reputation criterion.
 *
 * Reputation comes from an indexer-returned field when present
 * (`reputation` / `submitter_reputation`), otherwise from `lookup`, which is
 * expected to resolve the canonical on-chain score (e.g. `sdk.getReputation`).
 * Lookups run in parallel per unique freelancer address and are memoized, so
 * invoices sharing a freelancer cost one read. Invoices whose score cannot be
 * determined are skipped (fail closed) rather than funded on a guess.
 *
 * A non-positive `minReputation` disables the check entirely and `lookup` is
 * never invoked.
 */
export async function applyReputationFilter(
  invoices: IndexerInvoice[],
  criteria: LPCriteria,
  lookup: (address: string) => Promise<number | undefined>
): Promise<{ eligible: IndexerInvoice[]; skipped: SkippedInvoice[] }> {
  if (criteria.minReputation <= 0) return { eligible: invoices, skipped: [] };

  const inlineScore = (inv: IndexerInvoice): number | undefined => {
    const score = inv.reputation ?? inv.submitter_reputation;
    return typeof score === 'number' ? score : undefined;
  };

  const needsLookup = invoices.filter((inv) => inlineScore(inv) === undefined);
  const addresses = [...new Set(needsLookup.map((inv) => inv.freelancer))];
  const scores = new Map<string, number | undefined>();
  await Promise.all(
    addresses.map(async (address) => {
      scores.set(
        address,
        await lookup(address).catch(() => undefined)
      );
    })
  );

  const eligible: IndexerInvoice[] = [];
  const skipped: SkippedInvoice[] = [];
  for (const inv of invoices) {
    const score = inlineScore(inv) ?? scores.get(inv.freelancer);
    if (score === undefined) {
      skipped.push({
        invoice: inv,
        reason: `reputation unavailable for freelancer ${inv.freelancer}`,
      });
    } else if (score < criteria.minReputation) {
      skipped.push({
        invoice: inv,
        reason: `reputation ${score} < minReputation ${criteria.minReputation}`,
      });
    } else {
      eligible.push(inv);
    }
  }
  return { eligible, skipped };
}

export function sortByYieldDesc(invoices: IndexerInvoice[]): IndexerInvoice[] {
  return [...invoices].sort((a, b) => yieldBps(b) - yieldBps(a));
}

async function run(criteria: LPCriteria, dryRun: boolean): Promise<void> {
  if (criteria.topN === 0) {
    log('topN is 0 — nothing to fund. Exiting.');
    return;
  }

  const network = resolveNetworkConfig();
  log(`Network: contractId=${network.contractId} rpcUrl=${network.rpcUrl}`);
  log(`Network: networkPassphrase=${network.networkPassphrase} indexer=${INDEXER_URL}`);
  log(`Starting LP automation. dry-run=${dryRun}`);
  log(
    `Criteria: minYieldBps=${criteria.minYieldBps}, maxAmount=${criteria.maxAmount}, ` +
      `minReputation=${criteria.minReputation}, allowedTokens=[${criteria.allowedTokens.join(',')}], ` +
      `maxSpendPerRun=${criteria.maxSpendPerRun}, topN=${criteria.topN}`
  );

  // 1. Fetch pending invoices from indexer
  const pending = await fetchPendingInvoices(INDEXER_URL);
  log(`Fetched ${pending.length} pending invoices from indexer`);

  // 2. Filter by cheap criteria, then reputation, preserving yield order
  const { eligible, skipped } = filterInvoices(pending, criteria);
  for (const { invoice, reason } of skipped) {
    log(`Skipped invoice #${invoice.id}: ${reason}`);
  }

  // Reputation reads use a signer-less SDK so dry-run works without a secret.
  let readSdk: ILNSdk | null = null;
  const reputationOf = async (address: string): Promise<number | undefined> => {
    readSdk ??= new ILNSdk(network);
    return readSdk.getReputation(address);
  };
  const repResult = await applyReputationFilter(sortByYieldDesc(eligible), criteria, reputationOf);
  for (const { invoice, reason } of repResult.skipped) {
    log(`Skipped invoice #${invoice.id}: ${reason}`);
  }

  const candidates = repResult.eligible.slice(0, criteria.topN);
  log(`${candidates.length} invoices match criteria after filtering`);

  if (candidates.length === 0) {
    log('Nothing to fund. Exiting.');
    return;
  }

  // 3. Set up SDK (only needed for live run)
  let sdk: ILNSdk | null = null;
  let funderAddress = '';

  if (!dryRun) {
    if (!SECRET_KEY) {
      throw new Error('SECRET_KEY env var is required for live mode.');
    }
    const signer = createKeypairSigner(SECRET_KEY);
    funderAddress = await signer.getPublicKey();
    sdk = new ILNSdk({
      ...network,
      signer,
      // SDK-level backoff prevents accidental self-DoS from retry loops.
      // Retries up to 3 times with exponential backoff and jitter.
      backoff: {
        maxRetries: 3,
        baseDelayMs: 500,
        maxDelayMs: 10_000,
        jitter: 0.25,
      },
    });
    log(`Funding as: ${funderAddress}`);
  }

  // 4. Fund (or simulate) each candidate, respecting the spend cap
  let totalSpent = 0n;
  const results: Array<{ id: number; status: string; cost?: bigint; error?: string }> = [];

  for (const invoice of candidates) {
    const cost = lpCost(invoice);

    if (totalSpent + cost > criteria.maxSpendPerRun) {
      log(`Invoice #${invoice.id}: would exceed maxSpendPerRun cap — stopping`);
      break;
    }

    if (dryRun) {
      log(
        `[DRY-RUN] Would fund invoice #${invoice.id}  ` +
          `yield=${yieldBps(invoice)}bps  amount=${invoice.amount}  cost=${cost}  ` +
          `token=${invoice.token ?? 'unknown'}`
      );
      results.push({ id: invoice.id, status: 'dry-run', cost });
      totalSpent += cost;
      continue;
    }

    // Live: attempt to fund; skip on simulation/tx failure
    try {
      await sdk!.fundInvoice({ funder: funderAddress, invoiceId: BigInt(invoice.id) });
      log(`✓ Funded invoice #${invoice.id}  cost=${cost} stroops`);
      results.push({ id: invoice.id, status: 'funded', cost });
      totalSpent += cost;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log(`✗ Skipped invoice #${invoice.id}: ${message}`);
      results.push({ id: invoice.id, status: 'skipped', error: message });
    }
  }

  // 5. Summary
  log('─── Run summary ───────────────────────────────────────');
  log(`Total invoices evaluated : ${candidates.length}`);
  log(`Funded                   : ${results.filter((r) => r.status === 'funded').length}`);
  log(`Dry-run (would fund)     : ${results.filter((r) => r.status === 'dry-run').length}`);
  log(`Skipped (errors)         : ${results.filter((r) => r.status === 'skipped').length}`);
  log(`Total spent              : ${totalSpent} stroops`);
  log('───────────────────────────────────────────────────────');
}

// ─── CLI ──────────────────────────────────────────────────────────────────────

/** Strict non-negative integer parser — rejects prefixes like "3items". */
export function parseCountOption(name: string) {
  return (value: string): number => {
    if (!/^\d+$/.test(value)) {
      throw new InvalidArgumentError(`${name} must be a non-negative integer`);
    }
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed)) {
      throw new InvalidArgumentError(`${name} exceeds the safe integer range`);
    }
    return parsed;
  };
}

/** Strict non-negative stroops parser — keeps amounts as BigInt. */
export function parseStroopsOption(name: string) {
  return (value: string): bigint => {
    if (!/^\d+$/.test(value)) {
      throw new InvalidArgumentError(`${name} must be a non-negative integer (stroops)`);
    }
    return BigInt(value);
  };
}

// Only bootstrap the CLI when executed directly, not when imported by tests.
const invokedAsScript =
  typeof process.argv[1] === 'string' && /(^|[/\\])index\.(ts|js)$/.test(process.argv[1]);

if (invokedAsScript) {
  const program = new Command();

  program
    .name('lp-automation')
    .description('Automatically fund ILN invoices matching LP criteria')
    .option('--dry-run', 'Log what would be funded without submitting transactions', false)
    .option(
      '--top-n <n>',
      'Maximum invoices to fund per run (0 = fund nothing)',
      parseCountOption('--top-n'),
      DEFAULT_CRITERIA.topN
    )
    .option(
      '--min-yield <bps>',
      'Minimum yield in basis points',
      parseCountOption('--min-yield'),
      DEFAULT_CRITERIA.minYieldBps
    )
    .option(
      '--max-amount <stroops>',
      'Maximum invoice amount in stroops',
      parseStroopsOption('--max-amount'),
      DEFAULT_CRITERIA.maxAmount
    )
    .option(
      '--max-spend <stroops>',
      'Maximum total spend per run in stroops',
      parseStroopsOption('--max-spend'),
      DEFAULT_CRITERIA.maxSpendPerRun
    )
    .parse(process.argv);

  const opts = program.opts<{
    dryRun: boolean;
    topN: number;
    minYield: number;
    maxAmount: bigint;
    maxSpend: bigint;
  }>();

  const criteria: LPCriteria = {
    ...DEFAULT_CRITERIA,
    topN: opts.topN,
    minYieldBps: opts.minYield,
    maxAmount: opts.maxAmount,
    maxSpendPerRun: opts.maxSpend,
  };

  run(criteria, opts.dryRun).catch((err) => {
    console.error('Fatal:', err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
