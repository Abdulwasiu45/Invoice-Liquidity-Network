import { describe, it, expect, beforeEach, vi } from 'vitest';
import { MockInvoiceClient, MIN_INVOICE_AMOUNT, UnknownTokenError } from '../src/mock-invoice-client.js';
import { ALICE, BOB, CAROL, DAVE, EVE, USDC_ID, EURC_ID } from '../src/seed.js';
import type { SubmitInvoiceArgs } from '../src/types.js';

function makeClient() {
  return new MockInvoiceClient();
}

describe('MockInvoiceClient — invoice reads', () => {
  it('getInvoiceCount returns 13 (seed size)', async () => {
    const client = makeClient();
    expect(await client.getInvoiceCount()).toBe(13n);
  });

  it('getInvoice returns the correct invoice', async () => {
    const client = makeClient();
    const inv = await client.getInvoice(1n);
    expect(inv.id).toBe(1n);
    expect(inv.status).toBe('Pending');
    expect(inv.freelancer).toBe(ALICE);
    expect(inv.payer).toBe(BOB);
  });

  it('getInvoice throws for unknown id', async () => {
    const client = makeClient();
    await expect(client.getInvoice(999n)).rejects.toThrow('not found');
  });

  it('getAllInvoices returns 13 entries', async () => {
    const client = makeClient();
    const all = await client.getAllInvoices();
    expect(all).toHaveLength(13);
  });

  it('getAllInvoices covers all statuses', async () => {
    const client = makeClient();
    const all = await client.getAllInvoices();
    const statuses = new Set(all.map((i) => i.status));
    expect(statuses).toContain('Pending');
    expect(statuses).toContain('Funded');
    expect(statuses).toContain('Paid');
    expect(statuses).toContain('Defaulted');
    expect(statuses).toContain('Cancelled');
    expect(statuses).toContain('Expired');
  });
});

describe('MockInvoiceClient — token reads', () => {
  it('getApprovedTokenIds returns USDC and EURC', async () => {
    const client = makeClient();
    const ids = await client.getApprovedTokenIds();
    expect(ids).toContain(USDC_ID);
    expect(ids).toContain(EURC_ID);
  });

  it('getTokenMetadata returns correct data for USDC', async () => {
    const client = makeClient();
    const meta = await client.getTokenMetadata(USDC_ID);
    expect(meta.symbol).toBe('USDC');
    expect(meta.decimals).toBe(7);
    expect(meta.contractId).toBe(USDC_ID);
  });

  it('getTokenMetadata returns known metadata for EURC', async () => {
    const client = makeClient();
    const meta = await client.getTokenMetadata(EURC_ID);
    expect(meta.symbol).toBe('EURC');
    expect(meta.contractId).toBe(EURC_ID);
  });

  it('getTokenMetadata rejects an unknown token without guessing metadata', async () => {
    const client = makeClient();
    const UNKNOWN = 'CUNKNOWNTOKENADDRESSFORTEST000000000000000000000000000000';
    const err = await client.getTokenMetadata(UNKNOWN).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnknownTokenError);
    expect((err as UnknownTokenError).contractId).toBe(UNKNOWN);
    expect((err as Error).message).toContain(UNKNOWN);
  });

  it('getTokenMetadata does not treat prototype keys as known tokens', async () => {
    const client = makeClient();
    await expect(client.getTokenMetadata('constructor')).rejects.toBeInstanceOf(UnknownTokenError);
  });

  it('getTokenBalance returns non-zero for seeded address', async () => {
    const client = makeClient();
    const bal = await client.getTokenBalance(ALICE, USDC_ID);
    expect(bal).toBeGreaterThan(0n);
  });

  it('getTokenBalance returns 0 for unknown address', async () => {
    const client = makeClient();
    const bal = await client.getTokenBalance('GNOBODY', USDC_ID);
    expect(bal).toBe(0n);
  });

  it('getTokenAllowance returns seeded allowance', async () => {
    const client = makeClient();
    const allowance = await client.getTokenAllowance({
      owner: CAROL,
      spender: 'CONTRACT',
      tokenId: USDC_ID,
    });
    expect(allowance).toBeGreaterThan(0n);
  });
});

describe('MockInvoiceClient — reputation reads', () => {
  it('getPayerScore returns score for known payer', async () => {
    const client = makeClient();
    const score = await client.getPayerScore(BOB);
    expect(score).not.toBeNull();
    expect(score!.score).toBeGreaterThan(0);
  });

  it('getPayerScore returns null for unknown payer', async () => {
    const client = makeClient();
    const score = await client.getPayerScore('GNOBODY');
    expect(score).toBeNull();
  });

  it('getPayerScoresBatch returns correct map', async () => {
    const client = makeClient();
    const result = await client.getPayerScoresBatch([BOB, DAVE, 'GNOBODY']);
    expect(result.size).toBe(3);
    expect(result.get(BOB)).not.toBeNull();
    expect(result.get(DAVE)).not.toBeNull();
    expect(result.get('GNOBODY')).toBeNull();
  });
});

describe('MockInvoiceClient — write operations', () => {
  it('submitInvoice creates a new invoice and increments count', async () => {
    const client = makeClient();
    const result = await client.submitInvoice({
      freelancer: ALICE,
      payer: BOB,
      amount: 1_000_000_000n,
      dueDate: Math.floor(Date.now() / 1000) + 86_400 * 30,
      discountRate: 300,
      token: USDC_ID,
    });
    expect(result.invoiceId).toBe(14n);
    expect(result.txHash).toHaveLength(64);
    expect(await client.getInvoiceCount()).toBe(14n);
  });

  it('fundInvoice transitions Pending → Funded', async () => {
    const client = makeClient();
    await client.fundInvoice(CAROL, 1n);
    const inv = await client.getInvoice(1n);
    expect(inv.status).toBe('Funded');
    expect(inv.funder).toBe(CAROL);
    expect(inv.funded_at).not.toBeNull();
  });

  it('fundInvoice rejects non-Pending invoice', async () => {
    const client = makeClient();
    // Invoice 3 is already Funded in seed
    await expect(client.fundInvoice(CAROL, 3n)).rejects.toThrow(/expected status "Pending"/);
  });

  it('markPaid transitions Funded → Paid', async () => {
    const client = makeClient();
    // Invoice 3 is Funded, BOB is the payer
    await client.markPaid(BOB, 3n);
    const inv = await client.getInvoice(3n);
    expect(inv.status).toBe('Paid');
  });

  it('markPaid rejects wrong payer', async () => {
    const client = makeClient();
    await expect(client.markPaid(DAVE, 3n)).rejects.toThrow(/not the payer/);
  });

  it('claimDefault on past-due funded invoice transitions to Defaulted', async () => {
    const client = makeClient();
    const start = Date.now();
    // Submit with a valid future due date, fund it, then move the clock past it.
    const { invoiceId } = await client.submitInvoice({
      freelancer: ALICE,
      payer: BOB,
      amount: 1_000_000_000n,
      dueDate: Math.floor(start / 1000) + 2 * 86_400,
      discountRate: 500,
      token: USDC_ID,
    });
    await client.fundInvoice(CAROL, invoiceId);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(start + 3 * 86_400_000);
      await client.claimDefault(CAROL, invoiceId);
    } finally {
      vi.useRealTimers();
    }
    const inv = await client.getInvoice(invoiceId);
    expect(inv.status).toBe('Defaulted');
  });

  it('claimDefault on future-due invoice fails', async () => {
    const client = makeClient();
    // Invoice 3 is Funded but due in the future
    await expect(client.claimDefault(CAROL, 3n)).rejects.toThrow(/not past its due date/);
  });

  it('cancelInvoice transitions Pending → Cancelled', async () => {
    const client = makeClient();
    await client.cancelInvoice(ALICE, 1n);
    const inv = await client.getInvoice(1n);
    expect(inv.status).toBe('Cancelled');
  });

  it('cancelInvoice rejects wrong freelancer', async () => {
    const client = makeClient();
    await expect(client.cancelInvoice(EVE, 1n)).rejects.toThrow(/not the freelancer/);
  });

  it('updateInvoice mutates amount and due_date', async () => {
    const client = makeClient();
    await client.updateInvoice({
      freelancer: ALICE,
      invoiceId: 1n,
      amount: 9_999_999n,
      dueDate: Math.floor(Date.now() / 1000) + 86_400 * 60,
      discountRate: 200,
    });
    const inv = await client.getInvoice(1n);
    expect(inv.amount).toBe(9_999_999n);
    expect(inv.discount_rate).toBe(200);
  });

  it('approveToken sets allowance', async () => {
    const client = makeClient();
    await client.approveToken({
      owner: BOB,
      amount: 5_000_000_000n,
      spender: 'CONTRACT',
      tokenId: USDC_ID,
    });
    const allowance = await client.getTokenAllowance({
      owner: BOB,
      spender: 'CONTRACT',
      tokenId: USDC_ID,
    });
    expect(allowance).toBe(5_000_000_000n);
  });

  it('markPaid updates payer reputation score', async () => {
    const client = makeClient();
    const before = await client.getPayerScore(BOB);
    // Invoice 3 is Funded, BOB is payer
    await client.markPaid(BOB, 3n);
    const after = await client.getPayerScore(BOB);
    expect(after!.settled_on_time).toBe(before!.settled_on_time + 1);
  });
});

describe('MockInvoiceClient — submitInvoice input validation', () => {
  const nowSec = () => Math.floor(Date.now() / 1000);
  const valid = (overrides: Partial<SubmitInvoiceArgs> = {}): SubmitInvoiceArgs => ({
    freelancer: ALICE,
    payer: BOB,
    amount: 1_000_000_000n,
    dueDate: nowSec() + 30 * 86_400,
    discountRate: 300,
    token: USDC_ID,
    ...overrides,
  });

  async function expectRejectedWithoutChange(
    client: MockInvoiceClient,
    args: SubmitInvoiceArgs,
    pattern: RegExp
  ) {
    const before = await client.getInvoiceCount();
    await expect(client.submitInvoice(args)).rejects.toThrow(pattern);
    expect(await client.getInvoiceCount()).toBe(before);
  }

  it('rejects zero and negative amounts and leaves the invoice count unchanged', async () => {
    const client = makeClient();
    await expectRejectedWithoutChange(client, valid({ amount: 0n }), /InvalidAmount/);
    await expectRejectedWithoutChange(client, valid({ amount: -5_000_000n }), /InvalidAmount/);
  });

  it('rejects an amount just below the minimum and accepts the minimum', async () => {
    const client = makeClient();
    await expectRejectedWithoutChange(
      client,
      valid({ amount: MIN_INVOICE_AMOUNT - 1n }),
      /InvalidAmount/
    );
    await expect(client.submitInvoice(valid({ amount: MIN_INVOICE_AMOUNT }))).resolves.toBeDefined();
  });

  it('rejects a due date less than 24 hours away', async () => {
    const client = makeClient();
    await expectRejectedWithoutChange(
      client,
      valid({ dueDate: nowSec() + 3_600 }),
      /DueDateTooSoon/
    );
  });

  it('rejects a due date in the past', async () => {
    const client = makeClient();
    await expectRejectedWithoutChange(
      client,
      valid({ dueDate: nowSec() - 86_400 }),
      /DueDateTooSoon/
    );
  });

  it('accepts a due date just over 24 hours away', async () => {
    const client = makeClient();
    await expect(
      client.submitInvoice(valid({ dueDate: nowSec() + 86_400 + 60 }))
    ).resolves.toBeDefined();
  });

  it('rejects a due date more than 365 days away', async () => {
    const client = makeClient();
    await expectRejectedWithoutChange(
      client,
      valid({ dueDate: nowSec() + 366 * 86_400 }),
      /DueDateTooFar/
    );
  });

  it('rejects discount rates outside 1–5000 bps and accepts the bounds', async () => {
    const client = makeClient();
    await expectRejectedWithoutChange(client, valid({ discountRate: 0 }), /InvalidDiscountRate/);
    await expectRejectedWithoutChange(client, valid({ discountRate: 5_001 }), /InvalidDiscountRate/);
    await expect(client.submitInvoice(valid({ discountRate: 1 }))).resolves.toBeDefined();
    await expect(client.submitInvoice(valid({ discountRate: 5_000 }))).resolves.toBeDefined();
  });

  it('a rejected submission does not consume an invoice ID', async () => {
    const client = makeClient();
    const before = await client.getInvoiceCount();
    await expect(client.submitInvoice(valid({ amount: 0n }))).rejects.toThrow(/InvalidAmount/);
    const { invoiceId } = await client.submitInvoice(valid());
    expect(invoiceId).toBe(before + 1n);
  });

  it('a valid submission stores every input field', async () => {
    const client = makeClient();
    const dueDate = nowSec() + 10 * 86_400;
    const { invoiceId } = await client.submitInvoice(
      valid({ amount: 2_500_000_000n, dueDate, discountRate: 425, token: EURC_ID })
    );
    const invoice = await client.getInvoice(invoiceId);
    expect(invoice.freelancer).toBe(ALICE);
    expect(invoice.payer).toBe(BOB);
    expect(invoice.amount).toBe(2_500_000_000n);
    expect(invoice.due_date).toBe(BigInt(dueDate));
    expect(invoice.discount_rate).toBe(425);
    expect(invoice.token).toBe(EURC_ID);
    expect(invoice.status).toBe('Pending');
  });
});

// ─── Snapshot isolation (#1608) and ID allocation (#1601) ─────────────────────

describe('MockInvoiceClient — snapshot isolation', () => {
  it('changing a returned invoice scalar does not mutate stored state', async () => {
    const client = makeClient();
    const inv = await client.getInvoice(1n);
    inv.status = 'Paid';
    expect((await client.getInvoice(1n)).status).toBe('Pending');
  });

  it('changing an array returned by getInvoice does not mutate stored state', async () => {
    const seed = await makeClient().getInvoice(1n);
    const client = new MockInvoiceClient({
      invoices: [{ ...seed, tags: ['a'] } as never],
    });
    const inv = (await client.getInvoice(1n)) as unknown as { tags: string[] };
    inv.tags.push('b');
    const again = (await client.getInvoice(1n)) as unknown as { tags: string[] };
    expect(again.tags).toEqual(['a']);
  });

  it('changing nested data from getAllInvoices does not mutate stored state', async () => {
    const seed = (await new MockInvoiceClient().getInvoice(1n)) as unknown as Record<string, unknown>;
    const client = new MockInvoiceClient({
      invoices: [{ ...seed, id: 1n, tags: ['a'] } as never],
    });
    const all = await client.getAllInvoices();
    (all[0] as unknown as { tags: string[] }).tags.push('b');
    const again = await client.getAllInvoices();
    expect((again[0] as unknown as { tags: string[] }).tags).toEqual(['a']);
  });

  it('bigint fields keep their type and value', async () => {
    const inv = await makeClient().getInvoice(1n);
    expect(typeof inv.amount).toBe('bigint');
    expect(typeof inv.id).toBe('bigint');
    expect(inv.id).toBe(1n);
  });

  it('supported writes remain observable through later reads', async () => {
    const client = makeClient();
    await client.fundInvoice(CAROL, 1n);
    expect((await client.getInvoice(1n)).status).toBe('Funded');
  });
});

describe('MockInvoiceClient — invoice ID allocation', () => {
  const args = {
    freelancer: ALICE,
    payer: BOB,
    amount: 1_000n,
    dueDate: 2_000_000_000,
    discountRate: 500,
  };

  it('an empty seed allocates ID 1', async () => {
    const client = new MockInvoiceClient({ invoices: [] });
    const { invoiceId } = await client.submitInvoice(args);
    expect(invoiceId).toBe(1n);
  });

  it('sparse seeds do not overwrite an existing invoice', async () => {
    const seed = await makeClient().getInvoice(1n);
    const client = new MockInvoiceClient({
      invoices: [
        { ...seed, id: 1n },
        { ...seed, id: 3n, status: 'Cancelled' },
      ],
    });
    const { invoiceId } = await client.submitInvoice(args);
    expect(invoiceId).toBe(4n);
    expect((await client.getInvoice(3n)).status).toBe('Cancelled');
    expect((await client.getInvoice(1n)).status).toBe('Pending');
    expect((await client.getInvoice(4n)).amount).toBe(1_000n);
  });

  it('a high bigint seed stays exact and increments the count by one', async () => {
    const seed = await makeClient().getInvoice(1n);
    const high = (1n << 40n) + 7n;
    const client = new MockInvoiceClient({ invoices: [{ ...seed, id: high }] });
    const before = await client.getInvoiceCount();
    const { invoiceId } = await client.submitInvoice(args);
    expect(invoiceId).toBe(high + 1n);
    expect(await client.getInvoiceCount()).toBe(before + 1n);
    expect((await client.getInvoice(invoiceId)).id).toBe(invoiceId);
  });
});
