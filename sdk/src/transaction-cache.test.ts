import { describe, expect, it, vi } from 'vitest';
import { ILNTransactionBuilder, type SimulationResult } from './transaction';

const result: SimulationResult = {
  success: true,
  fee: 10,
  resources: { cpu: 1, memory: 2, readBytes: 3, writeBytes: 4 },
  minResourceFee: 5,
};

function fakeTransaction(xdr = 'same-envelope') {
  return { toXDR: () => xdr } as never;
}

function builder(simulate = vi.fn().mockResolvedValue(result), options?: { maxSize?: number }) {
  return new ILNTransactionBuilder(
    { getAccount: vi.fn(), simulateTransaction: simulate },
    options,
  );
}

describe('SimulationCache boundaries', () => {
  it('returns isolated nested resources on cache hits', async () => {
    const simulate = vi.fn().mockResolvedValue(result);
    const transactionBuilder = builder(simulate);
    const first = await transactionBuilder.simulateWithCache(fakeTransaction());
    first.resources.cpu = 999;

    const second = await transactionBuilder.simulateWithCache(fakeTransaction());
    expect(second.resources.cpu).toBe(1);
    expect(second.cached).toBe(true);
    expect(simulate).toHaveBeenCalledTimes(1);
  });

  it('does not retain results when maxSize is zero', async () => {
    const simulate = vi.fn().mockResolvedValue(result);
    const transactionBuilder = builder(simulate, { maxSize: 0 });
    await transactionBuilder.simulateWithCache(fakeTransaction());
    await transactionBuilder.simulateWithCache(fakeTransaction());
    expect(transactionBuilder.cacheSize).toBe(0);
    expect(simulate).toHaveBeenCalledTimes(2);
  });

  it('rejects negative, fractional, and non-finite cache limits', () => {
    expect(() => builder(vi.fn(), { maxSize: -1 })).toThrow(/maxSize/);
    expect(() => builder(vi.fn(), { maxSize: 1.5 })).toThrow(/maxSize/);
    expect(() => builder(vi.fn(), { maxSize: Number.POSITIVE_INFINITY })).toThrow(/maxSize/);
  });

  it('includes network context in cache identity', async () => {
    const simulate = vi.fn().mockResolvedValue(result);
    const transactionBuilder = builder(simulate);
    const tx = fakeTransaction();
    await transactionBuilder.simulateWithCache(tx, 'Test SDF Network ; September 2015');
    await transactionBuilder.simulateWithCache(tx, 'Public Global Stellar Network ; September 2015');
    await transactionBuilder.simulateWithCache(tx, 'Test SDF Network ; September 2015');
    expect(simulate).toHaveBeenCalledTimes(2);
  });
});
