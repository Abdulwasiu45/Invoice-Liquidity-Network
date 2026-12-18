import type {
  Invoice,
  InvoiceClient,
  InvoiceStatus,
  PayerScore,
  SubmitInvoiceArgs,
  SubmittedInvoiceResult,
  TokenMetadata,
  UpdateInvoiceArgs,
} from './types.js';

import {
  SEED_INVOICES,
  SEED_REPUTATION,
  SEED_BALANCES,
  SEED_ALLOWANCES,
  TOKEN_METADATA_MAP,
  USDC_ID,
} from './seed.js';

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Thrown when a token contract ID has no registered metadata. The mock does not
 * guess a name, symbol or decimal count for such tokens.
 */
export class UnknownTokenError extends Error {
  readonly contractId: string;

  constructor(contractId: string) {
    super(`Unknown token ${contractId}: no metadata is registered in the mock`);
    this.name = 'UnknownTokenError';
    this.contractId = contractId;
  }
}

/**
 * Bounds for submit_invoice, from docs/contracts/invoice-contract.md. Validation
 * runs before any ID is allocated, so a rejected submission changes nothing.
 */
export const MIN_INVOICE_AMOUNT = 1_000_000n; // stroops
export const MIN_INVOICE_LEAD_SECONDS = 24 * 60 * 60;
export const MAX_INVOICE_LEAD_SECONDS = 365 * 24 * 60 * 60;
export const MIN_DISCOUNT_RATE_BPS = 1;
export const MAX_DISCOUNT_RATE_BPS = 5_000;

function validateSubmitInvoiceArgs(args: SubmitInvoiceArgs, nowSec: number): void {
  if (args.amount < MIN_INVOICE_AMOUNT) {
    throw new Error(`InvalidAmount: amount must be at least ${MIN_INVOICE_AMOUNT} stroops`);
  }
  if (!Number.isSafeInteger(args.dueDate)) {
    throw new Error('InvalidDueDate: due date must be a whole Unix timestamp');
  }
  const lead = args.dueDate - nowSec;
  if (lead < MIN_INVOICE_LEAD_SECONDS) {
    throw new Error('DueDateTooSoon: due date must be at least 24 hours in the future');
  }
  if (lead > MAX_INVOICE_LEAD_SECONDS) {
    throw new Error('DueDateTooFar: due date must be at most 365 days in the future');
  }
  if (
    !Number.isInteger(args.discountRate) ||
    args.discountRate < MIN_DISCOUNT_RATE_BPS ||
    args.discountRate > MAX_DISCOUNT_RATE_BPS
  ) {
    throw new Error(
      `InvalidDiscountRate: discount rate must be between ${MIN_DISCOUNT_RATE_BPS} and ${MAX_DISCOUNT_RATE_BPS} bps`
    );
  }
}

function fakeTxHash(): string {
  return Array.from({ length: 32 }, () =>
    Math.floor(Math.random() * 256)
      .toString(16)
      .padStart(2, '0')
  ).join('');
}

/** Default simulated latency in ms, used when the constructor does not set one. */
const DEFAULT_LATENCY_MS = 80;

function delay(ms = DEFAULT_LATENCY_MS): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Largest invoice ID the contract can allocate (u64). */
const MAX_INVOICE_ID = (1n << 64n) - 1n;

/**
 * Copies an invoice so callers cannot mutate stored state through it.
 * Arrays and byte buffers are copied; bigint and other scalar values are kept
 * as they are, so bigint fields keep their type and value.
 */
function cloneInvoice(invoice: Invoice): Invoice {
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(invoice)) {
    if (Array.isArray(value)) {
      copy[key] = [...value];
    } else if (ArrayBuffer.isView(value)) {
      copy[key] = (value as unknown as { slice(): unknown }).slice();
    } else {
      copy[key] = value;
    }
  }
  return copy as unknown as Invoice;
}

// ─── MockInvoiceClient ────────────────────────────────────────────────────────

/**
 * In-memory implementation of {@link InvoiceClient}.
 * All state lives in JavaScript Maps — no Stellar node required.
 *
 * Mutating operations (submit, fund, markPaid, claimDefault, cancel, update)
 * update in-memory state and return a synthetic tx hash so the frontend can
 * treat the mock the same way it treats real contract responses.
 */
export class MockInvoiceClient implements InvoiceClient {
  /** Invoice store keyed by id */
  private readonly invoices: Map<bigint, Invoice>;

  /** Reputation scores keyed by payer address */
  private readonly reputation: Map<string, PayerScore>;

  /** Token balances keyed by `${tokenId}:${address}` */
  private readonly balances: Map<string, bigint>;

  /** Token allowances keyed by `${tokenId}:${owner}:${spender}` */
  private readonly allowances: Map<string, bigint>;

  /** Default spender contract ID used for allowance lookups */
  private readonly contractId: string;

  constructor(options?: {
    /** Replace seed invoices with a custom set. */
    invoices?: Invoice[];
    /** Replace seed reputation with a custom map. */
    reputation?: Map<string, PayerScore>;
    /** Replace seed balances with a custom map. */
    balances?: Map<string, bigint>;
    /** Replace seed allowances with a custom map. */
    allowances?: Map<string, bigint>;
    /** Simulated contract address used as the default spender. */
    contractId?: string;
    /** Simulated network latency in ms (default 80). */
    latencyMs?: number;
  }) {
    const seedInvoices = options?.invoices ?? SEED_INVOICES;
    this.invoices = new Map(seedInvoices.map((inv) => [inv.id, cloneInvoice(inv)]));
    this.reputation = options?.reputation ?? new Map(SEED_REPUTATION);
    this.balances = options?.balances ?? new Map(SEED_BALANCES);
    this.allowances = options?.allowances ?? new Map(SEED_ALLOWANCES);
    this.contractId = options?.contractId ?? 'MOCK_CONTRACT';
    const latency = options?.latencyMs ?? DEFAULT_LATENCY_MS;
    if (!Number.isFinite(latency) || latency < 0) {
      throw new Error(`latencyMs must be a non-negative finite number, got ${latency}`);
    }
    this.latencyMs = latency;
  }

  /** Simulated latency applied to every client call. Zero means no timer at all. */
  private readonly latencyMs: number;

  private pause(): Promise<void> {
    return this.latencyMs > 0 ? delay(this.latencyMs) : Promise.resolve();
  }

  // ─── Read: invoices ─────────────────────────────────────────────────────────

  async getInvoiceCount(): Promise<bigint> {
    await this.pause();
    return BigInt(this.invoices.size);
  }

  async getInvoice(id: bigint): Promise<Invoice> {
    await this.pause();
    const invoice = this.invoices.get(id);
    if (!invoice) {
      throw new Error(`Invoice ${id} not found`);
    }
    return cloneInvoice(invoice);
  }

  async getAllInvoices(): Promise<Invoice[]> {
    await this.pause();
    return [...this.invoices.values()].map((inv) => cloneInvoice(inv));
  }

  // ─── Read: tokens ───────────────────────────────────────────────────────────

  async getApprovedTokenIds(): Promise<string[]> {
    await this.pause();
    return Object.keys(TOKEN_METADATA_MAP);
  }

  async getTokenMetadata(tokenId: string): Promise<TokenMetadata> {
    await this.pause();
    if (!Object.prototype.hasOwnProperty.call(TOKEN_METADATA_MAP, tokenId)) {
      throw new UnknownTokenError(tokenId);
    }
    return { contractId: tokenId, ...TOKEN_METADATA_MAP[tokenId]! };
  }

  async getTokenBalance(address: string, tokenId: string = USDC_ID): Promise<bigint> {
    await this.pause();
    return this.balances.get(`${tokenId}:${address}`) ?? 0n;
  }

  async getTokenAllowance({
    owner,
    spender,
    tokenId = USDC_ID,
  }: {
    owner: string;
    spender?: string;
    tokenId?: string;
  }): Promise<bigint> {
    await this.pause();
    const resolvedSpender = spender ?? this.contractId;
    return this.allowances.get(`${tokenId}:${owner}:${resolvedSpender}`) ?? 0n;
  }

  // ─── Read: reputation ───────────────────────────────────────────────────────

  async getPayerScore(payerAddress: string): Promise<PayerScore | null> {
    await this.pause();
    return this.reputation.get(payerAddress) ?? null;
  }

  async getPayerScoresBatch(addresses: string[]): Promise<Map<string, PayerScore | null>> {
    await this.pause();
    const result = new Map<string, PayerScore | null>();
    for (const addr of addresses) {
      result.set(addr, this.reputation.get(addr) ?? null);
    }
    return result;
  }

  // ─── Write: invoices ────────────────────────────────────────────────────────

  async submitInvoice(args: SubmitInvoiceArgs): Promise<SubmittedInvoiceResult> {
    await this.pause();
    validateSubmitInvoiceArgs(args, Math.floor(Date.now() / 1000));

    const nextId = this.nextInvoiceId();
    const invoice: Invoice = {
      id: nextId,
      freelancer: args.freelancer,
      payer: args.payer,
      amount: args.amount,
      due_date: BigInt(args.dueDate),
      discount_rate: args.discountRate,
      status: 'Pending',
      funder: null,
      funded_at: null,
      token: args.token ?? USDC_ID,
    };

    this.invoices.set(nextId, invoice);
    return { invoiceId: nextId, txHash: fakeTxHash() };
  }

  async fundInvoice(funder: string, invoiceId: bigint): Promise<{ txHash: string }> {
    await this.pause();

    const invoice = this.requireInvoice(invoiceId);
    this.assertStatus(invoice, 'Pending', 'fund');

    invoice.status = 'Funded';
    invoice.funder = funder;
    invoice.funded_at = BigInt(Math.floor(Date.now() / 1000));
    this.invoices.set(invoiceId, invoice);

    return { txHash: fakeTxHash() };
  }

  async markPaid(payer: string, invoiceId: bigint): Promise<{ txHash: string }> {
    await this.pause();

    const invoice = this.requireInvoice(invoiceId);
    if (invoice.payer !== payer) {
      throw new Error(`Address ${payer} is not the payer for invoice ${invoiceId}`);
    }
    this.assertStatus(invoice, 'Funded', 'mark as paid');

    invoice.status = 'Paid';
    this.invoices.set(invoiceId, invoice);

    // Update reputation for the payer
    const existing = this.reputation.get(payer) ?? { score: 50, settled_on_time: 0, defaults: 0 };
    const settled = existing.settled_on_time + 1;
    this.reputation.set(payer, {
      score: Math.min(100, Math.round((settled / (settled + existing.defaults)) * 100)),
      settled_on_time: settled,
      defaults: existing.defaults,
    });

    return { txHash: fakeTxHash() };
  }

  async claimDefault(funder: string, invoiceId: bigint): Promise<{ txHash: string }> {
    await this.pause();

    const invoice = this.requireInvoice(invoiceId);
    if (invoice.funder !== funder) {
      throw new Error(`Address ${funder} is not the funder for invoice ${invoiceId}`);
    }
    this.assertStatus(invoice, 'Funded', 'claim default');

    const nowSec = BigInt(Math.floor(Date.now() / 1000));
    if (invoice.due_date > nowSec) {
      throw new Error(`Invoice ${invoiceId} is not past its due date yet`);
    }

    invoice.status = 'Defaulted';
    this.invoices.set(invoiceId, invoice);

    // Update reputation for the payer
    const payer = invoice.payer;
    const existing = this.reputation.get(payer) ?? { score: 50, settled_on_time: 0, defaults: 0 };
    const defaults = existing.defaults + 1;
    const total = existing.settled_on_time + defaults;
    this.reputation.set(payer, {
      score: total > 0 ? Math.max(0, Math.round((existing.settled_on_time / total) * 100)) : 0,
      settled_on_time: existing.settled_on_time,
      defaults,
    });

    return { txHash: fakeTxHash() };
  }

  async cancelInvoice(freelancer: string, invoiceId: bigint): Promise<{ txHash: string }> {
    await this.pause();

    const invoice = this.requireInvoice(invoiceId);
    if (invoice.freelancer !== freelancer) {
      throw new Error(`Address ${freelancer} is not the freelancer for invoice ${invoiceId}`);
    }
    this.assertStatus(invoice, 'Pending', 'cancel');

    invoice.status = 'Cancelled';
    this.invoices.set(invoiceId, invoice);
    return { txHash: fakeTxHash() };
  }

  async updateInvoice(args: UpdateInvoiceArgs): Promise<{ txHash: string }> {
    await this.pause();

    const invoice = this.requireInvoice(args.invoiceId);
    if (invoice.freelancer !== args.freelancer) {
      throw new Error(
        `Address ${args.freelancer} is not the freelancer for invoice ${args.invoiceId}`
      );
    }
    this.assertStatus(invoice, 'Pending', 'update');

    invoice.amount = args.amount;
    invoice.due_date = BigInt(args.dueDate);
    invoice.discount_rate = args.discountRate;
    this.invoices.set(args.invoiceId, invoice);
    return { txHash: fakeTxHash() };
  }

  async approveToken(args: {
    owner: string;
    amount: bigint;
    spender?: string;
    tokenId?: string;
  }): Promise<{ txHash: string }> {
    await this.pause();

    const tokenId = args.tokenId ?? USDC_ID;
    const spender = args.spender ?? this.contractId;
    this.allowances.set(`${tokenId}:${args.owner}:${spender}`, args.amount);
    return { txHash: fakeTxHash() };
  }

  // ─── Internal helpers ───────────────────────────────────────────────────────

  /**
   * Next unused ID: one above the largest existing key. Seeds may be sparse,
   * so the map size cannot be used. An empty store starts at 1.
   */
  private nextInvoiceId(): bigint {
    let max = 0n;
    for (const id of this.invoices.keys()) {
      if (id > max) max = id;
    }
    if (max >= MAX_INVOICE_ID) {
      throw new Error('No invoice IDs left to allocate');
    }
    return max + 1n;
  }

  private requireInvoice(id: bigint): Invoice {
    const invoice = this.invoices.get(id);
    if (!invoice) {
      throw new Error(`Invoice ${id} not found`);
    }
    return cloneInvoice(invoice);
  }

  private assertStatus(invoice: Invoice, expected: InvoiceStatus, action: string): void {
    if (invoice.status !== expected) {
      throw new Error(
        `Cannot ${action} invoice ${invoice.id}: expected status "${expected}", got "${invoice.status}"`
      );
    }
  }
}
