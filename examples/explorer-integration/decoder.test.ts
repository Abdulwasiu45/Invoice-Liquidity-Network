import { describe, it, expect } from 'vitest';
import { xdr } from '@stellar/stellar-sdk';
import { decodeEvent, formatTokenAmount, stroopsToAmount } from './decoder';

const makeRawEvent = (idStr: string, type = 'funded') => ({
  id: 'evt-1',
  topic: [xdr.ScVal.scvSymbol(type)],
  value: xdr.ScVal.scvU64(xdr.Uint64.fromString(idStr)),
  ledger: 1234,
  ledgerClosedAt: '2026-01-01T00:00:00Z',
});

describe('explorer-integration decoder', () => {
  it('preserves small and >MAX_SAFE_INTEGER u64 invoice IDs losslessly (#1645)', () => {
    expect(decodeEvent(makeRawEvent('1'))?.invoiceId).toBe('1');
    expect(decodeEvent(makeRawEvent('9007199254740993'))?.invoiceId).toBe('9007199254740993');
    const bad = { ...makeRawEvent('1'), value: xdr.ScVal.scvSymbol('not-an-id') };
    expect(decodeEvent(bad)).toBeNull();
  });

  it('builds network-aware explorer links and omits unknown/local (#1646)', () => {
    expect(decodeEvent(makeRawEvent('1'))?.explorerUrl).toBe(
      'https://stellar.expert/explorer/testnet/ledger/1234',
    );
    expect(decodeEvent(makeRawEvent('1'), { network: 'mainnet' })?.explorerUrl).toBe(
      'https://stellar.expert/explorer/public/ledger/1234',
    );
    expect(decodeEvent(makeRawEvent('1'), { network: 'local' })?.explorerUrl).toBeNull();
    expect(
      decodeEvent(makeRawEvent('1'), { explorerBaseUrl: 'https://custom.example/ledger/' })?.explorerUrl,
    ).toBe('https://custom.example/ledger/1234');
  });

  it('formats token amounts with explicit decimals and validates precision (#1647)', () => {
    expect(stroopsToAmount('10000000')).toBe('1.0000000');
    expect(formatTokenAmount('1234567', 6)).toBe('1.234567');
    expect(formatTokenAmount('42', 0)).toBe('42');
    expect(formatTokenAmount('1000000000000000001', 18)).toBe('1.000000000000000001');
    expect(formatTokenAmount('90071992547409930000000', 7)).toBe('9007199254740993.0000000');
    expect(() => formatTokenAmount('100', -1)).toThrow(RangeError);
    expect(() => formatTokenAmount('100', 19)).toThrow(RangeError);
  });
});
