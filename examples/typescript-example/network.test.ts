import { describe, expect, it } from 'vitest';
import { Networks } from '@stellar/stellar-sdk';
import { getNetworkLabel, resolveNetworkLabel } from './network';

describe('typescript example network label', () => {
  it('labels public passphrases', () => {
    expect(getNetworkLabel(Networks.TESTNET)).toBe('Testnet');
    expect(getNetworkLabel(Networks.PUBLIC)).toBe('Mainnet');
  });

  it('does not label custom/standalone passphrases as mainnet', () => {
    expect(getNetworkLabel('Standalone Network ; February 2017')).toBe('Custom');
    expect(getNetworkLabel('My Custom Passphrase')).toBe('Custom');
  });

  it('resolves explicit network names when they match', () => {
    expect(
      resolveNetworkLabel({ networkPassphrase: Networks.TESTNET, networkName: 'testnet' }),
    ).toBe('Testnet');
    expect(
      resolveNetworkLabel({ networkPassphrase: Networks.PUBLIC, networkName: 'mainnet' }),
    ).toBe('Mainnet');
    expect(
      resolveNetworkLabel({
        networkPassphrase: 'Standalone Network ; February 2017',
        networkName: 'standalone',
      }),
    ).toBe('Standalone');
  });

  it('rejects conflicting name/passphrase combinations', () => {
    expect(() =>
      resolveNetworkLabel({ networkPassphrase: Networks.PUBLIC, networkName: 'testnet' }),
    ).toThrow(/does not match/);
    expect(() =>
      resolveNetworkLabel({ networkPassphrase: Networks.TESTNET, networkName: 'custom' }),
    ).toThrow(/conflicts/);
  });
});
