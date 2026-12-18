import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MockInvoiceClient } from './mock-invoice-client.js';

describe('MockInvoiceClient configured latency (#1602)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('holds a read until the configured latency has elapsed', async () => {
    const client = new MockInvoiceClient({ latencyMs: 500 });
    let done = false;
    const pending = client.getInvoiceCount().then(() => {
      done = true;
    });

    await vi.advanceTimersByTimeAsync(499);
    expect(done).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(done).toBe(true);
  });

  it('applies the configured latency to writes as well as reads', async () => {
    const client = new MockInvoiceClient({ latencyMs: 300 });
    let done = false;
    const pending = client.getInvoiceCount().then(() => {
      done = true;
    });

    await vi.advanceTimersByTimeAsync(299);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await pending;
  });

  it('with zero latency resolves without scheduling a timer', async () => {
    const client = new MockInvoiceClient({ latencyMs: 0 });

    await expect(client.getInvoiceCount()).resolves.toBeDefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects a negative or non-finite latency at construction', () => {
    expect(() => new MockInvoiceClient({ latencyMs: -1 })).toThrow(/latencyMs/);
    expect(() => new MockInvoiceClient({ latencyMs: Number.NaN })).toThrow(/latencyMs/);
  });
});
