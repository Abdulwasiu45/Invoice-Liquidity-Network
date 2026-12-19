import { describe, expect, it } from 'vitest';
import { BigAmount } from './amounts';

describe('BigAmount token identity', () => {
  it('allows anonymous units with matching precision for compatibility', () => {
    expect(BigAmount.from(1n, { decimals: 6 }).add(BigAmount.from(2n, { decimals: 6 })).toRaw()).toBe(3n);
  });

  it('rejects same-decimal amounts from different assets', () => {
    const usdc = BigAmount.from(1n, { decimals: 6, assetId: 'USDC' });
    const eurc = BigAmount.from(2n, { decimals: 6, assetId: 'EURC' });
    expect(() => usdc.add(eurc)).toThrow(/different token identities/);
    expect(() => usdc.compare(eurc)).toThrow(/different token identities/);
  });

  it('rejects mixing an identified asset with an anonymous unit', () => {
    const identified = BigAmount.from(1n, { decimals: 6, assetId: 'USDC' });
    const anonymous = BigAmount.from(2n, { decimals: 6 });
    expect(() => identified.subtract(anonymous)).toThrow(/different token identities/);
  });

  it('still rejects different precision for the same asset', () => {
    const usdc6 = BigAmount.from(1n, { decimals: 6, assetId: 'USDC' });
    const usdc7 = BigAmount.from(2n, { decimals: 7, assetId: 'USDC' });
    expect(() => usdc6.add(usdc7)).toThrow(/different token decimals/);
  });
});
