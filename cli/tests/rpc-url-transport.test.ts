import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { loadConfig } from '../src/config';
import { describeConfig } from '../src/format';

const TOKEN = 'tok_transport_secret_42';
const CONTRACT = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';

function emptyProject(): string {
  return mkdtempSync(path.join(os.tmpdir(), 'iln-rpc-redaction-'));
}

describe('RPC URL redaction is display-only (#1664)', () => {
  it.each([
    `https://user:${TOKEN}@rpc.example.com/soroban`,
    `https://rpc.example.com/rpc?apikey=${TOKEN}`,
  ])('keeps the original transport URL %s in the resolved config', (rpcUrl) => {
    const config = loadConfig({
      cwd: emptyProject(),
      env: {
        ILN_RPC_URL: rpcUrl,
        ILN_CONTRACT_ID: CONTRACT,
        ILN_KEYPAIR_PATH: '/tmp/iln-test-key.json',
      },
    });
    expect(config.rpcUrl).toBe(rpcUrl);
    expect(describeConfig(config)).not.toContain(TOKEN);
  });

  it('does not echo an invalid RPC URL in the validation error', () => {
    const rpcUrl = `not a url ${TOKEN}`;
    let message = '';
    try {
      loadConfig({
        cwd: emptyProject(),
        env: {
          ILN_RPC_URL: rpcUrl,
          ILN_CONTRACT_ID: CONTRACT,
          ILN_KEYPAIR_PATH: '/tmp/iln-test-key.json',
        },
      });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/Invalid RPC URL/);
    expect(message).not.toContain(TOKEN);
  });
});
