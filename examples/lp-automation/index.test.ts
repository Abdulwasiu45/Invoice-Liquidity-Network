import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  DEFAULT_CRITERIA,
  filterInvoices,
  applyReputationFilter,
  sortByYieldDesc,
  parseCountOption,
  parseStroopsOption,
  resolveNetworkConfig,
  type IndexerInvoice,
  type LPCriteria,
} from './index';

function makeInvoice(overrides: Partial<IndexerInvoice> = {}): IndexerInvoice {
  return {
    id: 1,
    freelancer: 'GAFREELANCER',
    payer: 'GAPAYER',
    amount: '1000000',
    due_date: 1_800_000_000,
    discount_rate: 500, // 5%
    status: 'Pending',
    funder: null,
    ...overrides,
  };
}

function makeCriteria(overrides: Partial<LPCriteria> = {}): LPCriteria {
  return { ...DEFAULT_CRITERIA, ...overrides };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('filterInvoices — token allowlist', () => {
  const criteria = makeCriteria({ allowedTokens: ['CAAA', 'CBBB'] });

  it('admits an invoice whose token is in the allowlist', () => {
    const { eligible, skipped } = filterInvoices(
      [makeInvoice({ id: 1, token: 'CAAA' })],
      criteria
    );
    expect(eligible.map((i) => i.id)).toEqual([1]);
    expect(skipped).toHaveLength(0);
  });

  it('rejects an invoice whose token is not in the allowlist', () => {
    const { eligible, skipped } = filterInvoices(
      [makeInvoice({ id: 2, token: 'COTHER' })],
      criteria
    );
    expect(eligible).toHaveLength(0);
    expect(skipped[0].reason).toContain('not in allowedTokens');
  });

  it('fails closed when the token is unknown and the allowlist is non-empty', () => {
    const { eligible, skipped } = filterInvoices([makeInvoice({ id: 3 })], criteria);
    expect(eligible).toHaveLength(0);
    expect(skipped[0].reason).toContain('token unknown');
  });

  it('accepts any token when the allowlist is empty', () => {
    const { eligible } = filterInvoices(
      [makeInvoice({ id: 4, token: 'CANYTHING' }), makeInvoice({ id: 5 })],
      makeCriteria({ allowedTokens: [] })
    );
    expect(eligible.map((i) => i.id)).toEqual([4, 5]);
  });
});

describe('applyReputationFilter', () => {
  it('skips invoices below minReputation and keeps eligible order', async () => {
    const invoices = [
      makeInvoice({ id: 1, freelancer: 'GLOW', discount_rate: 900 }),
      makeInvoice({ id: 2, freelancer: 'GHIGH', discount_rate: 100 }),
      makeInvoice({ id: 3, freelancer: 'GMID', discount_rate: 500 }),
    ];
    const sorted = sortByYieldDesc(invoices);
    const lookup = vi.fn(async (addr: string) =>
      ({ GLOW: 10, GHIGH: 90, GMID: 50 })[addr]
    );
    const { eligible, skipped } = await applyReputationFilter(
      sorted,
      makeCriteria({ minReputation: 40 }),
      lookup
    );
    // Sorted by yield desc (900, 500, 100 bps); #1 skipped, order preserved.
    expect(eligible.map((i) => i.id)).toEqual([3, 2]);
    expect(skipped.map((s) => s.invoice.id)).toEqual([1]);
    expect(lookup).toHaveBeenCalledTimes(3);
  });

  it('fails closed when the reputation score is unavailable', async () => {
    const { eligible, skipped } = await applyReputationFilter(
      [makeInvoice({ id: 7 })],
      makeCriteria({ minReputation: 10 }),
      async () => undefined
    );
    expect(eligible).toHaveLength(0);
    expect(skipped[0].reason).toContain('reputation unavailable');
  });

  it('uses an indexer-returned reputation field without calling lookup', async () => {
    const lookup = vi.fn(async () => 0);
    const { eligible } = await applyReputationFilter(
      [makeInvoice({ id: 8, reputation: 75 })],
      makeCriteria({ minReputation: 50 }),
      lookup
    );
    expect(eligible.map((i) => i.id)).toEqual([8]);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('memoizes lookups per freelancer address', async () => {
    const lookup = vi.fn(async () => 80);
    await applyReputationFilter(
      [
        makeInvoice({ id: 9, freelancer: 'GSAME' }),
        makeInvoice({ id: 10, freelancer: 'GSAME' }),
      ],
      makeCriteria({ minReputation: 50 }),
      lookup
    );
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it('does not call lookup when minReputation is 0', async () => {
    const lookup = vi.fn(async () => 0);
    const invoices = [makeInvoice({ id: 11 })];
    const { eligible } = await applyReputationFilter(
      invoices,
      makeCriteria({ minReputation: 0 }),
      lookup
    );
    expect(eligible).toEqual(invoices);
    expect(lookup).not.toHaveBeenCalled();
  });
});

describe('numeric option parsing', () => {
  const count = parseCountOption('--top-n');
  const stroops = parseStroopsOption('--max-amount');

  it('accepts valid non-negative integers', () => {
    expect(count('0')).toBe(0);
    expect(count('5')).toBe(5);
    expect(stroops('0')).toBe(0n);
    expect(stroops('123456789012345678901234567890')).toBe(
      123456789012345678901234567890n
    );
  });

  it.each(['3items', '-1', '1.5', '', 'abc', ' 5'])(
    'rejects invalid count %j',
    (value) => {
      expect(() => count(value)).toThrow(/non-negative integer/);
    }
  );

  it.each(['-5', '1.5', 'abc', '1e3', ''])(
    'rejects invalid stroops %j',
    (value) => {
      expect(() => stroops(value)).toThrow(/non-negative integer/);
    }
  );

  it('rejects counts beyond the safe integer range', () => {
    expect(() => count('9007199254740993')).toThrow(/safe integer/);
  });
});

describe('resolveNetworkConfig', () => {
  it('defaults to ILN testnet when no overrides are set', () => {
    vi.stubEnv('CONTRACT_ID', '');
    vi.stubEnv('RPC_URL', '');
    vi.stubEnv('NETWORK_PASSPHRASE', '');
    const network = resolveNetworkConfig();
    expect(network.contractId).toBeTruthy();
    expect(network.rpcUrl).toContain('stellar');
  });

  it('rejects a partial custom network (contract ID without RPC/passphrase)', () => {
    vi.stubEnv('CONTRACT_ID', 'CCUSTOM');
    vi.stubEnv('RPC_URL', '');
    vi.stubEnv('NETWORK_PASSPHRASE', '');
    expect(() => resolveNetworkConfig()).toThrow(/set together/);
  });

  it('accepts a fully specified custom network', () => {
    vi.stubEnv('CONTRACT_ID', 'CCUSTOM');
    vi.stubEnv('RPC_URL', 'https://rpc.example.com');
    vi.stubEnv('NETWORK_PASSPHRASE', 'Custom Passphrase');
    const network = resolveNetworkConfig();
    expect(network).toEqual({
      contractId: 'CCUSTOM',
      rpcUrl: 'https://rpc.example.com',
      networkPassphrase: 'Custom Passphrase',
    });
  });
});
