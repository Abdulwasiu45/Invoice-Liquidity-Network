import { Networks } from '@stellar/stellar-sdk';

export type KnownNetworkName = 'testnet' | 'mainnet';

const KNOWN_PASSPHRASES: Record<KnownNetworkName, string> = {
  testnet: Networks.TESTNET,
  mainnet: Networks.PUBLIC,
};

export function getNetworkLabel(networkPassphrase: string): string {
  if (networkPassphrase === Networks.TESTNET) return 'Testnet';
  if (networkPassphrase === Networks.PUBLIC) return 'Mainnet';
  return 'Custom';
}

export function resolveNetworkLabel(options: {
  networkPassphrase: string;
  networkName?: string;
}): string {
  const { networkPassphrase, networkName } = options;
  const normalizedName = networkName?.trim().toLowerCase();

  if (normalizedName) {
    if (normalizedName === 'custom' || normalizedName === 'standalone') {
      if (
        networkPassphrase === Networks.TESTNET ||
        networkPassphrase === Networks.PUBLIC
      ) {
        throw new Error(
          `Network name "${normalizedName}" conflicts with public network passphrase`
        );
      }
      return normalizedName === 'standalone' ? 'Standalone' : 'Custom';
    }

    if (normalizedName === 'testnet' || normalizedName === 'mainnet') {
      const expected = KNOWN_PASSPHRASES[normalizedName];
      if (networkPassphrase !== expected) {
        throw new Error(
          `Network name "${normalizedName}" does not match the provided network passphrase`
        );
      }
      return normalizedName === 'testnet' ? 'Testnet' : 'Mainnet';
    }

    throw new Error(`Unsupported network name "${networkName}"`);
  }

  return getNetworkLabel(networkPassphrase);
}
