import { formatAmount, parseAmount, type Token } from '@iln/sdk';

export const USDC_TOKEN: Token = {
  address: 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA',
  symbol: 'USDC',
  decimals: 6,
  logo: '/tokens/usdc.svg',
};

export function formatUsdcAmount(amount: bigint): string {
  return `${formatAmount(amount, USDC_TOKEN)} USDC`;
}

export function parseUsdcAmount(display: string): bigint {
  return parseAmount(display, USDC_TOKEN);
}
