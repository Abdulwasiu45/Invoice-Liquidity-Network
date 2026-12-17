import { describe, it, expect, vi } from 'vitest';
import { FailoverRpcServer, normalizeRpcEndpoints, isEndpointFailure } from './rpc-failover';
import { NetworkError } from './errors';
import type { RpcServerLike } from './types';

function fakeServer(overrides: Partial<RpcServerLike> = {}): RpcServerLike {
  return {
    getAccount: vi.fn(async () => ({ id: 'acct' })),
    simulateTransaction: vi.fn(async () => ({ ok: true })),
    prepareTransaction: vi.fn(async () => ({ toXDR: () => 'xdr' })),
    sendTransaction: vi.fn(async () => ({ hash: 'h', status: 'PENDING' })),
    pollTransaction: vi.fn(async () => ({ status: 'SUCCESS' })),
    ...overrides,
  };
}
const down = () => Object.assign(new Error('Bad Gateway'), { status: 502 });

function build(servers: Record<string, RpcServerLike>, opts: Record<string, unknown> = {}) {
  let t = 0;
  const clock = { advance: (ms: number) => (t += ms) };
  const fo = new FailoverRpcServer(
    Object.keys(servers).map((url) => ({ url })),
    { now: () => t, serverFactory: (u) => servers[u], ...opts }
  );
  return { fo, clock };
}

describe('normalizeRpcEndpoints', () => {
  it('puts rpcUrl first, dedupes (trailing slash) and keeps list order as priority', () => {
    const out = normalizeRpcEndpoints('https://a/', ['https://b', 'https://a', { url: 'https://c', priority: 9 }]);
    expect(out).toEqual([
      { url: 'https://a/', priority: 0 },
      { url: 'https://b', priority: 1 },
      { url: 'https://c', priority: 9 },
    ]);
  });
  it('rejects empty URLs', () => {
    expect(() => normalizeRpcEndpoints('https://a', [' '])).toThrow();
  });
});

describe('isEndpointFailure', () => {
  it('flags 5xx/429/network but not contract-style errors', () => {
    expect(isEndpointFailure(down())).toBe(true);
    expect(isEndpointFailure(Object.assign(new Error('x'), { status: 429 }))).toBe(true);
    expect(isEndpointFailure(new Error('fetch failed'))).toBe(true);
    expect(isEndpointFailure(new Error('HostError: Error(Contract, #3)'))).toBe(false);
  });
});

describe('FailoverRpcServer', () => {
  it('uses the primary while healthy and never touches the backup', async () => {
    const a = fakeServer(), b = fakeServer();
    const { fo } = build({ 'https://a': a, 'https://b': b });
    await fo.getAccount('G');
    expect(a.getAccount).toHaveBeenCalledOnce();
    expect(b.getAccount).not.toHaveBeenCalled();
  });

  it('fails over transparently on an outage and reports it', async () => {
    const a = fakeServer({ simulateTransaction: vi.fn(async () => { throw down(); }) });
    const b = fakeServer();
    const onFailover = vi.fn();
    const { fo } = build({ 'https://a': a, 'https://b': b }, { onFailover });
    await expect(fo.simulateTransaction({})).resolves.toEqual({ ok: true });
    expect(onFailover).toHaveBeenCalledWith(expect.objectContaining({ from: 'https://a', to: 'https://b', operation: 'simulateTransaction' }));
  });

  it('does not fail over on contract/request errors and does not penalise health', async () => {
    const a = fakeServer({ simulateTransaction: vi.fn(async () => { throw new Error('HostError: bad arg'); }) });
    const b = fakeServer();
    const { fo } = build({ 'https://a': a, 'https://b': b });
    await expect(fo.simulateTransaction({})).rejects.toThrow('HostError');
    expect(b.simulateTransaction).not.toHaveBeenCalled();
    expect(fo.getHealth().find((h) => h.url === 'https://a')!.failures).toBe(0);
  });

  it('opens the circuit after repeated failures, routes away, then probes after cooldown and recovers', async () => {
    let healthy = false;
    const a = fakeServer({ getAccount: vi.fn(async () => { if (!healthy) throw down(); return { id: 'a' }; }) });
    const b = fakeServer();
    const { fo, clock } = build({ 'https://a': a, 'https://b': b }, { failureThreshold: 2, cooldownMs: 1000 });

    await fo.getAccount('G'); await fo.getAccount('G');
    expect(fo.getHealth().find((h) => h.url === 'https://a')!.circuit).toBe('open');

    (a.getAccount as any).mockClear();
    await fo.getAccount('G');
    expect(a.getAccount).not.toHaveBeenCalled(); // skipped while open

    healthy = true; clock.advance(1001);
    expect(fo.getHealth().find((h) => h.url === 'https://a')!.circuit).toBe('half-open');
    await fo.getAccount('G'); await fo.getAccount('G');
    const ha = fo.getHealth().find((h) => h.url === 'https://a')!;
    expect(ha.circuit).toBe('closed');
    expect(a.getAccount).toHaveBeenCalled();
  });

  it('prefers a much faster endpoint over the higher-priority slow one (latency scoring)', async () => {
    let t = 0;
    const slow = fakeServer({ getAccount: vi.fn(async () => { t += 5000; return {}; }) });
    const fast = fakeServer();
    const fo = new FailoverRpcServer([{ url: 's' }, { url: 'f' }], {
      now: () => t, serverFactory: (u) => (u === 's' ? slow : fast), latencyBudgetMs: 1000, smoothing: 1,
    });
    await fo.getAccount('G'); // slow sample: score drops to 0.6
    expect(fo.getHealth()[0].url).toBe('f');
  });

  it('re-sends the identical signed tx to the next endpoint; DUPLICATE is passed through', async () => {
    const tx = { hash: () => Buffer.from('ab', 'hex') };
    const a = fakeServer({ sendTransaction: vi.fn(async () => { throw new Error('socket hang up'); }) });
    const b = fakeServer({ sendTransaction: vi.fn(async () => ({ hash: 'ab', status: 'DUPLICATE' })) });
    const { fo } = build({ 'https://a': a, 'https://b': b });
    await expect(fo.sendTransaction(tx)).resolves.toEqual({ hash: 'ab', status: 'DUPLICATE' });
    expect(b.sendTransaction).toHaveBeenCalledWith(tx);
  });

  it('when every endpoint fails mid-submission the error carries the tx hash (no silent drop)', async () => {
    const tx = { hash: () => Buffer.from('cafe', 'hex') };
    const bad = () => fakeServer({ sendTransaction: vi.fn(async () => { throw down(); }) });
    const { fo } = build({ 'https://a': bad(), 'https://b': bad() });
    const err = await fo.sendTransaction(tx).catch((e) => e);
    expect(err).toBeInstanceOf(NetworkError);
    expect(err.message).toContain('cafe');
    expect(err.message).toContain('may still have been accepted');
  });

  it('poll falls through to a healthy node when the first one drops mid-poll', async () => {
    const a = fakeServer({ pollTransaction: vi.fn(async () => { throw new Error('ECONNRESET'); }) });
    const b = fakeServer();
    const { fo } = build({ 'https://a': a, 'https://b': b });
    await expect(fo.pollTransaction('h')).resolves.toEqual({ status: 'SUCCESS' });
  });

  it('still tries the best endpoint when every circuit is open', async () => {
    const a = fakeServer({ getAccount: vi.fn(async () => { throw down(); }) });
    const { fo } = build({ 'https://a': a }, { failureThreshold: 1 });
    await expect(fo.getAccount('G')).rejects.toBeInstanceOf(NetworkError);
    await expect(fo.getAccount('G')).rejects.toBeInstanceOf(NetworkError);
    expect(a.getAccount).toHaveBeenCalledTimes(2);
  });
});
