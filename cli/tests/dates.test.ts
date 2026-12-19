import { describe, expect, it } from 'vitest';

import { formatDate, formatTimestamp, INVALID_TIMESTAMP, isValidTimestamp } from '../src/dates';
import { formatInvoiceDetails, formatInvoiceList } from '../src/format';
import type { Invoice, ListedInvoice } from '../src/types';

describe('timestamp formatting (#1663)', () => {
  it('formats valid Unix seconds as ISO-8601', () => {
    expect(formatTimestamp(0)).toBe('1970-01-01T00:00:00.000Z');
    expect(formatTimestamp(1767225599)).toBe('2025-12-31T23:59:59.000Z');
    expect(formatDate(1767225599)).toBe('2025-12-31');
  });

  it('accepts the edges of the Date range', () => {
    expect(formatTimestamp(8.64e12)).toBe('+275760-09-13T00:00:00.000Z');
    expect(formatTimestamp(-8.64e12)).toBe('-271821-04-20T00:00:00.000Z');
  });

  it.each([
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['-Infinity', Number.NEGATIVE_INFINITY],
    ['out of range', 8.64e12 + 1],
    ['unsafe integer', Number.MAX_SAFE_INTEGER + 2],
    ['fractional', 1.5],
    ['non-number', '1767225599' as unknown as number],
  ])('returns a visible placeholder for %s instead of throwing', (_label, value) => {
    expect(isValidTimestamp(value)).toBe(false);
    expect(() => formatTimestamp(value)).not.toThrow();
    expect(formatTimestamp(value)).toBe(INVALID_TIMESTAMP);
    expect(formatDate(value)).toBe(INVALID_TIMESTAMP);
  });
});

function listed(id: number, dueDate: number): ListedInvoice {
  return {
    id: BigInt(id),
    role: 'freelancer',
    status: 'Pending',
    amount: 1_000_0000n,
    dueDate,
    freelancer: 'GFREELANCER',
    payer: 'GPAYER',
  } as unknown as ListedInvoice;
}

describe('invoice rendering with malformed timestamps (#1663)', () => {
  it('renders valid rows and flags the malformed row in a list', () => {
    const output = formatInvoiceList([
      listed(1, 1767225599),
      listed(2, Number.NaN),
      listed(3, 1e20),
      listed(4, 1767225599),
    ]);
    const lines = output.split('\n');
    const rowFor = (id: string) => lines.find((line) => line.trimStart().startsWith(`${id} `));

    expect(rowFor('1')).toContain('2025-12-31');
    expect(rowFor('2')).toContain(INVALID_TIMESTAMP);
    expect(rowFor('3')).toContain(INVALID_TIMESTAMP);
    expect(rowFor('4')).toContain('2025-12-31');
  });

  it('renders invoice details with an invalid funded-at time', () => {
    const invoice = {
      ...listed(7, 1767225599),
      amountFunded: 0n,
      discountRate: 300,
      funder: null,
      token: 'CTOKEN',
      fundedAt: Number.POSITIVE_INFINITY,
    } as unknown as Invoice;
    const output = formatInvoiceDetails(invoice);
    expect(output).toContain('2025-12-31T23:59:59.000Z');
    expect(output).toContain(INVALID_TIMESTAMP);
  });
});
