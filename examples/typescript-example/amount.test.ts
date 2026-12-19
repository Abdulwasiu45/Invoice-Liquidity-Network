import { describe, expect, it } from 'vitest';
import { formatAmount } from '@iln/sdk';
import { formatUsdcAmount, USDC_TOKEN } from './amount';

describe('typescript example amount formatting', () => {
  it('formats a normal USDC amount readably', () => {
    expect(formatUsdcAmount(10_000_000n)).toBe('1 USDC');
  });

  it('preserves fractional base units', () => {
    expect(formatUsdcAmount(1_500_000n)).toBe('1.5 USDC');
    expect(formatUsdcAmount(1n)).toBe('0.000001 USDC');
  });

  it('renders large bigint amounts exactly', () => {
    const large = 12_345_678_901_234_567_890n;
    expect(formatUsdcAmount(large)).toBe('12345678901234.56789 USDC');
    expect(formatUsdcAmount(large)).toBe(`${formatAmount(large, USDC_TOKEN)} USDC`);
  });

  it('does not use Number conversion for formatting', async () => {
    const fs = await import('node:fs');
    const source = fs.readFileSync(new URL('./amount.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/\bNumber\(/);
  });
});
