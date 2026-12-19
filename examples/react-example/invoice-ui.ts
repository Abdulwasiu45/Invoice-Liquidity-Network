import { formatAmount, parseAmount, type InvoiceStatus, type Token } from '@iln/sdk';

export const USDC_TOKEN: Token = {
  address: 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA',
  symbol: 'USDC',
  decimals: 6,
  logo: '/tokens/usdc.svg',
};

export type StatusTone = 'success' | 'info' | 'danger' | 'warning' | 'neutral';

export interface StatusPresentation {
  label: string;
  tone: StatusTone;
  backgroundColor: string;
  color: string;
}

const STATUS_PRESENTATION: Record<InvoiceStatus, StatusPresentation> = {
  Pending: { label: 'Pending', tone: 'warning', backgroundColor: '#b45309', color: '#ffffff' },
  PartiallyFunded: {
    label: 'Partially funded',
    tone: 'info',
    backgroundColor: '#0f766e',
    color: '#ffffff',
  },
  Funded: { label: 'Funded', tone: 'info', backgroundColor: '#1d4ed8', color: '#ffffff' },
  Paid: { label: 'Paid', tone: 'success', backgroundColor: '#166534', color: '#ffffff' },
  Defaulted: { label: 'Defaulted', tone: 'danger', backgroundColor: '#b91c1c', color: '#ffffff' },
  Appealed: { label: 'Appealed', tone: 'warning', backgroundColor: '#92400e', color: '#ffffff' },
  Disputed: { label: 'Disputed', tone: 'danger', backgroundColor: '#7c2d12', color: '#ffffff' },
  Expired: { label: 'Expired', tone: 'neutral', backgroundColor: '#4b5563', color: '#ffffff' },
  Cancelled: { label: 'Cancelled', tone: 'neutral', backgroundColor: '#374151', color: '#ffffff' },
};

export function getInvoiceStatusPresentation(status: string): StatusPresentation {
  if (status in STATUS_PRESENTATION) {
    return STATUS_PRESENTATION[status as InvoiceStatus];
  }
  return {
    label: status || 'Unknown',
    tone: 'neutral',
    backgroundColor: '#374151',
    color: '#ffffff',
  };
}

export function parseInvoiceAmountInput(display: string, token: Token = USDC_TOKEN): bigint {
  const trimmed = display.trim();
  if (!/^\d+(\.\d+)?$/.test(trimmed)) {
    throw new RangeError('Amount must be a positive decimal number');
  }
  const amount = parseAmount(trimmed, token);
  if (amount <= 0n) {
    throw new RangeError('Amount must be greater than zero');
  }
  return amount;
}

export function formatInvoiceAmount(amount: bigint, token: Token = USDC_TOKEN): string {
  return formatAmount(amount, token);
}

export function amountInputStep(decimals: number): string {
  if (decimals <= 0) return '1';
  return `0.${'0'.repeat(decimals - 1)}1`;
}
