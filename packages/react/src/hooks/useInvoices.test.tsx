import { describe, it, expect, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import type { ILNClient, Invoice } from '@iln/sdk';
import {
  useInvoices,
  normalizeInvoicePagination,
  DEFAULT_INVOICE_PAGE_SIZE,
  MAX_INVOICE_PAGE_SIZE,
  LP_ACTIVE_POSITION_STATUSES,
  PAYER_HISTORY_STATUSES,
} from './useInvoices';
import type { UseInvoicesOptions } from './useInvoices';
import { createMockILNClient } from '../test/mocks';
import { TestWrapper } from '../test/wrapper';

const ISSUER = 'GISSUER0000000000000000000000000000000000000000000000000';
const LP_A = 'GLPA00000000000000000000000000000000000000000000000000000';
const LP_B = 'GLPB00000000000000000000000000000000000000000000000000000';
const PAYER_A = 'GPAYERA000000000000000000000000000000000000000000000000';
const PAYER_B = 'GPAYERB000000000000000000000000000000000000000000000000';

const ALL_STATUSES = [
  'Pending',
  'PartiallyFunded',
  'Funded',
  'Paid',
  'Defaulted',
  'Appealed',
  'Disputed',
  'Expired',
  'Cancelled',
] as const;

function invoice(id: number, status: string, payer: string, funder: string | null): Invoice {
  return {
    id: BigInt(id),
    freelancer: ISSUER,
    payer,
    funder,
    status,
    amount: 100n,
    amountFunded: funder ? 100n : 0n,
  } as unknown as Invoice;
}

/** Client whose getInvoicesByStatus filters a fixed fixture by status. */
function clientFor(fixture: Invoice[], overrides: Partial<Record<string, unknown>> = {}) {
  return createMockILNClient({
    getInvoicesByStatus: vi.fn(async (status: string) =>
      fixture.filter((inv) => inv.status === status)
    ),
    getInvoicesByIssuer: vi.fn(async () => fixture),
    ...overrides,
  });
}

function render(client: ILNClient, address: string, options?: UseInvoicesOptions) {
  return renderHook(() => useInvoices(address, options), {
    wrapper: ({ children }) => <TestWrapper client={client}>{children}</TestWrapper>,
  });
}

async function loaded(client: ILNClient, address: string, options?: UseInvoicesOptions) {
  const hook = render(client, address, options);
  await waitFor(() => expect(hook.result.current.isLoading).toBe(false));
  return hook.result.current;
}

const ids = (list: Invoice[] | undefined) => (list ?? []).map((inv) => Number(inv.id));

// One invoice per status for each payer; LP_A funds even ids, LP_B odd ids
// (when the status implies funding).
const FUNDED_STATES = new Set([
  'PartiallyFunded',
  'Funded',
  'Paid',
  'Defaulted',
  'Appealed',
  'Disputed',
]);
const fixture: Invoice[] = [];
let nextId = 1;
for (const payer of [PAYER_A, PAYER_B]) {
  for (const status of ALL_STATUSES) {
    const id = nextId++;
    const funder = FUNDED_STATES.has(status) ? (id % 2 === 0 ? LP_A : LP_B) : null;
    fixture.push(invoice(id, status, payer, funder));
  }
}

describe('useInvoices — lp role (#1665)', () => {
  const lpFixture = [
    invoice(1, 'Funded', PAYER_A, LP_A),
    invoice(2, 'Funded', PAYER_A, LP_B),
    invoice(3, 'PartiallyFunded', PAYER_B, LP_A),
    invoice(4, 'PartiallyFunded', PAYER_B, LP_B),
    invoice(5, 'Pending', PAYER_A, null),
    invoice(6, 'Disputed', PAYER_A, LP_A),
    invoice(7, 'Paid', PAYER_A, LP_A),
  ];

  it('includes funded and partially funded invoices for the requested LP', async () => {
    const result = await loaded(clientFor(lpFixture), LP_A, { role: 'lp' });
    expect(ids(result.data)).toEqual([1, 3, 6]);
    expect(result.totalCount).toBe(3);
  });

  it('excludes invoices funded by a different LP', async () => {
    const result = await loaded(clientFor(lpFixture), LP_B, { role: 'lp' });
    expect(ids(result.data)).toEqual([2, 4]);
    for (const inv of result.data ?? []) {
      expect(inv.funder).toBe(LP_B);
    }
  });

  it('does not leak positions to an address with none', async () => {
    const result = await loaded(clientFor(lpFixture), PAYER_A, { role: 'lp' });
    expect(result.data).toEqual([]);
    expect(result.totalCount).toBe(0);
  });

  it('only queries active position statuses', async () => {
    const client = clientFor(lpFixture);
    await loaded(client, LP_A, { role: 'lp' });
    const queried = vi.mocked(client.getInvoicesByStatus).mock.calls.map(([s]) => s);
    expect(queried.sort()).toEqual([...LP_ACTIVE_POSITION_STATUSES].sort());
  });

  it('paginates over the filtered set', async () => {
    const result = await loaded(clientFor(lpFixture), LP_A, { role: 'lp', page: 2, pageSize: 2 });
    expect(ids(result.data)).toEqual([6]);
    expect(result.totalCount).toBe(3);
    expect(result.hasNextPage).toBe(false);
    expect(result.hasPreviousPage).toBe(true);
  });
});

describe('useInvoices — payer role (#1666)', () => {
  it('returns the payer history across every canonical status', async () => {
    const result = await loaded(clientFor(fixture), PAYER_A, { role: 'payer', pageSize: 50 });
    const statuses = (result.data ?? []).map((inv) => inv.status);
    expect(statuses.sort()).toEqual([...ALL_STATUSES].sort());
    expect(result.totalCount).toBe(ALL_STATUSES.length);
    for (const inv of result.data ?? []) {
      expect(inv.payer).toBe(PAYER_A);
    }
  });

  it('keeps Pending, Funded and Paid invoices visible', async () => {
    const result = await loaded(clientFor(fixture), PAYER_B, { role: 'payer', pageSize: 50 });
    const statuses = new Set((result.data ?? []).map((inv) => inv.status));
    expect(statuses.has('Pending')).toBe(true);
    expect(statuses.has('Funded')).toBe(true);
    expect(statuses.has('Paid')).toBe(true);
  });

  it('excludes invoices owed by another payer', async () => {
    const result = await loaded(clientFor(fixture), PAYER_B, { role: 'payer', pageSize: 50 });
    expect((result.data ?? []).every((inv) => inv.payer === PAYER_B)).toBe(true);
    expect(result.totalCount).toBe(ALL_STATUSES.length);
  });

  it('queries every history status', async () => {
    const client = clientFor(fixture);
    await loaded(client, PAYER_A, { role: 'payer' });
    const queried = vi.mocked(client.getInvoicesByStatus).mock.calls.map(([s]) => s);
    expect(queried.sort()).toEqual([...PAYER_HISTORY_STATUSES].sort());
  });

  it('de-duplicates an invoice returned by multiple status queries and orders by id', async () => {
    const shared = invoice(10, 'Funded', PAYER_A, LP_A);
    const client = createMockILNClient({
      getInvoicesByStatus: vi.fn(async (status: string) => {
        if (status === 'Pending') return [invoice(12, 'Pending', PAYER_A, null), shared];
        if (status === 'Funded') return [shared, invoice(11, 'Funded', PAYER_A, LP_B)];
        return [];
      }),
    });
    const result = await loaded(client, PAYER_A, { role: 'payer' });
    expect(ids(result.data)).toEqual([10, 11, 12]);
    expect(result.totalCount).toBe(3);
  });

  it('reports pagination counts for the complete filtered history', async () => {
    const result = await loaded(clientFor(fixture), PAYER_A, {
      role: 'payer',
      page: 1,
      pageSize: 4,
    });
    expect(result.data).toHaveLength(4);
    expect(result.totalCount).toBe(ALL_STATUSES.length);
    expect(result.hasNextPage).toBe(true);
  });
});

describe('useInvoices — issuer role is unchanged', () => {
  it('returns getInvoicesByIssuer results', async () => {
    const client = clientFor(fixture);
    const result = await loaded(client, ISSUER, { role: 'issuer', pageSize: 100 });
    expect(client.getInvoicesByIssuer).toHaveBeenCalledWith(ISSUER);
    expect(result.totalCount).toBe(fixture.length);
    expect(client.getInvoicesByStatus).not.toHaveBeenCalled();
  });
});

describe('normalizeInvoicePagination (#1667)', () => {
  it('keeps the defaults', () => {
    expect(normalizeInvoicePagination()).toEqual({ page: 1, pageSize: 10 });
  });

  it('passes valid values through', () => {
    expect(normalizeInvoicePagination(3, 25)).toEqual({ page: 3, pageSize: 25 });
  });

  it.each([0, -1, -100])('clamps page %s to 1', (page) => {
    expect(normalizeInvoicePagination(page, 10).page).toBe(1);
  });

  it.each([NaN, Infinity, -Infinity, '2' as unknown as number])(
    'falls back to page 1 for %s',
    (page) => {
      expect(normalizeInvoicePagination(page, 10).page).toBe(1);
    }
  );

  it('floors fractional values', () => {
    expect(normalizeInvoicePagination(2.7, 5.9)).toEqual({ page: 2, pageSize: 5 });
  });

  it.each([0, -5, 0.5, NaN, Infinity])('falls back to the default page size for %s', (size) => {
    expect(normalizeInvoicePagination(1, size).pageSize).toBe(DEFAULT_INVOICE_PAGE_SIZE);
  });

  it('caps oversized page sizes', () => {
    expect(normalizeInvoicePagination(1, 10_000).pageSize).toBe(MAX_INVOICE_PAGE_SIZE);
  });
});

describe('useInvoices — pagination (#1667)', () => {
  const rows = Array.from({ length: 25 }, (_, i) => invoice(i + 1, 'Pending', PAYER_A, null));

  it('uses the default page and page size', async () => {
    const result = await loaded(clientFor(rows), ISSUER);
    expect(result.page).toBe(1);
    expect(result.pageSize).toBe(10);
    expect(ids(result.data)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it('selects the same rows for a valid page', async () => {
    const result = await loaded(clientFor(rows), ISSUER, { page: 2, pageSize: 10 });
    expect(ids(result.data)).toEqual([11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
  });

  it('returns the partial last page', async () => {
    const result = await loaded(clientFor(rows), ISSUER, { page: 3, pageSize: 10 });
    expect(ids(result.data)).toEqual([21, 22, 23, 24, 25]);
    expect(result.hasNextPage).toBe(false);
    expect(result.hasPreviousPage).toBe(true);
  });

  it.each([0, -3])('treats page %s as page 1 and reports it', async (page) => {
    const result = await loaded(clientFor(rows), ISSUER, { page, pageSize: 5 });
    expect(result.page).toBe(1);
    expect(ids(result.data)).toEqual([1, 2, 3, 4, 5]);
    expect(result.hasPreviousPage).toBe(false);
  });

  it('does not produce odd slices for fractional or non-finite input', async () => {
    const fractional = await loaded(clientFor(rows), ISSUER, { page: 1.5, pageSize: 2.5 });
    expect(fractional.page).toBe(1);
    expect(fractional.pageSize).toBe(2);
    expect(ids(fractional.data)).toEqual([1, 2]);

    const nonFinite = await loaded(clientFor(rows), ISSUER, { page: NaN, pageSize: Infinity });
    expect(nonFinite.page).toBe(1);
    expect(nonFinite.pageSize).toBe(DEFAULT_INVOICE_PAGE_SIZE);
    expect(ids(nonFinite.data)).toHaveLength(DEFAULT_INVOICE_PAGE_SIZE);
  });

  it('bounds an oversized page size and reports the effective value', async () => {
    const many = Array.from({ length: 150 }, (_, i) => invoice(i + 1, 'Pending', PAYER_A, null));
    const result = await loaded(clientFor(many), ISSUER, { pageSize: 1_000 });
    expect(result.pageSize).toBe(MAX_INVOICE_PAGE_SIZE);
    expect(result.data).toHaveLength(MAX_INVOICE_PAGE_SIZE);
    expect(result.hasNextPage).toBe(true);
  });
});
