import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { Invoice, InvoiceStatus } from '@iln/sdk';
import {
  amountInputStep,
  formatInvoiceAmount,
  getInvoiceStatusPresentation,
  parseInvoiceAmountInput,
  USDC_TOKEN,
} from './invoice-ui';

vi.mock('@iln/sdk', async () => {
  const actual = await vi.importActual<typeof import('@iln/sdk')>('@iln/sdk');
  return {
    ...actual,
    createFreighterSigner: () => ({ getPublicKey: async () => 'GMOCK', signTransaction: async (x: string) => x }),
    ILNSdk: class { getProtocolConfig() { return Promise.resolve(null); } getInvoice() { return Promise.resolve(null); } },
    ILN_TESTNET: { contractId: 'C', rpcUrl: 'https://example.com', networkPassphrase: 'Test' },
  };
});

import { InvoiceList } from './index';

const ALL_STATUSES: InvoiceStatus[] = [
  'Pending',
  'PartiallyFunded',
  'Funded',
  'Paid',
  'Defaulted',
  'Appealed',
  'Disputed',
  'Expired',
  'Cancelled',
];

describe('react example status presentation', () => {
  it('maps every canonical status to a stable label', () => {
    const labels = ALL_STATUSES.map((s) => getInvoiceStatusPresentation(s).label);
    expect(labels).toEqual([
      'Pending',
      'Partially funded',
      'Funded',
      'Paid',
      'Defaulted',
      'Appealed',
      'Disputed',
      'Expired',
      'Cancelled',
    ]);
  });

  it('does not collapse distinct lifecycle categories into one color', () => {
    const by = (s: InvoiceStatus) => getInvoiceStatusPresentation(s).backgroundColor;
    expect(by('Paid')).not.toBe(by('Funded'));
    expect(by('Defaulted')).not.toBe(by('Pending'));
    expect(by('Disputed')).not.toBe(by('Pending'));
    expect(by('Cancelled')).not.toBe(by('Pending'));
    expect(by('Expired')).not.toBe(by('Pending'));
    expect(by('Appealed')).not.toBe(by('Pending'));
  });

  it('keeps unknown future values visible with a neutral fallback', () => {
    const p = getInvoiceStatusPresentation('SomethingNew');
    expect(p.label).toBe('SomethingNew');
    expect(p.backgroundColor).toBeTruthy();
    expect(p.color).toBe('#ffffff');
  });

  it('renders a row for each canonical status with visible label and accessible text', () => {
    const invoices: Invoice[] = ALL_STATUSES.map((status, i) => ({
      id: BigInt(i + 1),
      freelancer: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
      payer: 'GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
      token: USDC_TOKEN.address,
      amount: 1_500_000n,
      dueDate: 1_800_000_000,
      discountRate: 500,
      status,
      funder: null,
      fundedAt: null,
      amountFunded: 0n,
      amountPaid: 0n,
      submitterReputation: 0,
      referralCode: null,
      allowedLps: null,
      isAuction: false,
      auctionStartRate: null,
      auctionMinRate: null,
      auctionRateDecayPerHour: null,
      auctionStartedAt: null,
    }));

    const tree = InvoiceList({ invoices }) as any;
    const html = JSON.stringify(tree);
    for (const status of ALL_STATUSES) {
      const label = getInvoiceStatusPresentation(status).label;
      expect(html).toContain(label);
      expect(html).toContain(`Status: ${label}`);
    }
    // every row rendered
    const renderedIds = invoices.map((inv) => String(inv.id));
    for (const id of renderedIds) {
      expect(html).toContain(id);
    }
  });
});

describe('react example amount parsing', () => {
  it('parses simple decimal input to exact base units', () => {
    expect(parseInvoiceAmountInput('10', USDC_TOKEN)).toBe(10_000_000n);
    expect(parseInvoiceAmountInput('0.01', USDC_TOKEN)).toBe(10_000n);
  });

  it('preserves fractional values exactly up to token precision', () => {
    expect(parseInvoiceAmountInput('0.1', USDC_TOKEN)).toBe(100_000n);
    expect(parseInvoiceAmountInput('0.000001', USDC_TOKEN)).toBe(1n);
    expect(parseInvoiceAmountInput('1.234567', { ...USDC_TOKEN, decimals: 7 } as any)).toBe(12_345_670n);
  });

  it('rejects excess decimal places instead of flooring', () => {
    expect(() => parseInvoiceAmountInput('0.0000001', USDC_TOKEN)).toThrow(/decimal/);
    expect(() => parseInvoiceAmountInput('1.1234567', USDC_TOKEN)).toThrow();
  });

  it('keeps large values exact', () => {
    expect(parseInvoiceAmountInput('123456789012.345678', USDC_TOKEN)).toBe(123_456_789_012_345_678n);
  });

  it('rejects invalid or non-positive values', () => {
    expect(() => parseInvoiceAmountInput('', USDC_TOKEN)).toThrow();
    expect(() => parseInvoiceAmountInput('-1', USDC_TOKEN)).toThrow();
    expect(() => parseInvoiceAmountInput('0', USDC_TOKEN)).toThrow();
    expect(() => parseInvoiceAmountInput('abc', USDC_TOKEN)).toThrow();
  });

  it('formats amounts without Number rounding', () => {
    expect(formatInvoiceAmount(1n, USDC_TOKEN)).toBe('0.000001');
    expect(formatInvoiceAmount(12_345_678_901_234_567_890n, USDC_TOKEN)).toBe('12345678901234.56789');
  });

  it('exposes an input step aligned with token precision', () => {
    expect(amountInputStep(USDC_TOKEN.decimals)).toBe('0.000001');
    expect(amountInputStep(7)).toBe('0.0000001');
  });
});
