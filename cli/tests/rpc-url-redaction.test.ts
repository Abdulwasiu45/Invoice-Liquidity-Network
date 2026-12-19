import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { describeConfig } from '../src/format';
import { INVALID_URL_MARKER, REDACTED_VALUE, redactRpcUrlField, redactUrl } from '../src/redact';
import type { ResolvedConfig } from '../src/types';

const mockFs = vi.hoisted(() => ({
  readFileSync: vi.fn(),
  writeFileSync: vi.fn(),
  existsSync: vi.fn(() => true),
  mkdirSync: vi.fn(),
}));

vi.mock('fs', () => mockFs);

const { registerEnvCommands } = await import('../src/env');

const SECRET_USER = 'alice';
const SECRET_PASS = 's3cr3t-pass';
const SECRET_TOKEN = 'tok_abcdef123456';

const URLS = {
  normal: 'https://soroban-testnet.stellar.org',
  normalWithPath: 'https://rpc.example.com/soroban/rpc',
  userinfo: `https://${SECRET_USER}:${SECRET_PASS}@rpc.example.com/soroban`,
  userOnly: `https://${SECRET_TOKEN}@rpc.example.com`,
  tokenQuery: `https://rpc.example.com/rpc?apikey=${SECRET_TOKEN}&network=testnet`,
  accessToken: `https://rpc.example.com/?access_token=${SECRET_TOKEN}`,
  fragment: `https://rpc.example.com/rpc#${SECRET_TOKEN}`,
  invalid: `not a url ${SECRET_TOKEN}`,
};

const SECRETS = [SECRET_USER, SECRET_PASS, SECRET_TOKEN];

function expectSafe(output: string): void {
  for (const secret of SECRETS) {
    expect(output).not.toContain(secret);
  }
}

describe('redactUrl', () => {
  it('returns URLs without credentials unchanged', () => {
    expect(redactUrl(URLS.normal)).toBe(URLS.normal);
    expect(redactUrl(URLS.normalWithPath)).toBe(URLS.normalWithPath);
    expect(redactUrl('http://localhost:8000/soroban/rpc')).toBe(
      'http://localhost:8000/soroban/rpc'
    );
  });

  it('removes username and password', () => {
    expect(redactUrl(URLS.userinfo)).toBe('https://rpc.example.com/soroban');
    expect(redactUrl(URLS.userOnly)).toBe('https://rpc.example.com');
  });

  it('redacts every query value but keeps keys', () => {
    expect(redactUrl(URLS.tokenQuery)).toBe(
      `https://rpc.example.com/rpc?apikey=${REDACTED_VALUE}&network=${REDACTED_VALUE}`
    );
    expect(redactUrl(URLS.accessToken)).toBe(
      `https://rpc.example.com?access_token=${REDACTED_VALUE}`
    );
  });

  it('drops fragments', () => {
    expect(redactUrl(URLS.fragment)).toBe('https://rpc.example.com/rpc');
  });

  it('redacts userinfo and query together', () => {
    const out = redactUrl(
      `https://${SECRET_USER}:${SECRET_PASS}@h.example:8443/x?key=${SECRET_TOKEN}`
    );
    expect(out).toBe(`https://h.example:8443/x?key=${REDACTED_VALUE}`);
  });

  it('prints a marker instead of the raw invalid input', () => {
    expect(redactUrl(URLS.invalid)).toBe(INVALID_URL_MARKER);
    expect(redactUrl('')).toBe(INVALID_URL_MARKER);
  });

  it('never leaks secrets for any credential-bearing form', () => {
    for (const url of Object.values(URLS)) {
      expectSafe(redactUrl(url));
    }
  });
});

describe('redactRpcUrlField', () => {
  it('returns a copy and leaves the original object untouched', () => {
    const original = { rpcUrl: URLS.userinfo, other: 1 };
    const redacted = redactRpcUrlField(original);
    expect(redacted).not.toBe(original);
    expect(redacted.rpcUrl).toBe('https://rpc.example.com/soroban');
    expect(original.rpcUrl).toBe(URLS.userinfo);
  });
});

describe('describeConfig', () => {
  const base: ResolvedConfig = {
    network: 'testnet',
    rpcUrl: URLS.normal,
    networkPassphrase: 'Test SDF Network ; September 2015',
    contractId: 'CCONTRACT',
    keypairPath: '/tmp/key',
  } as ResolvedConfig;

  it('displays a URL without credentials as before', () => {
    expect(describeConfig(base)).toBe(`testnet | ${URLS.normal} | CCONTRACT`);
  });

  it.each(['userinfo', 'userOnly', 'tokenQuery', 'accessToken', 'invalid'] as const)(
    'does not print secrets for %s URLs and leaves the config unchanged',
    (kind) => {
      const config = { ...base, rpcUrl: URLS[kind] };
      expectSafe(describeConfig(config));
      expect(config.rpcUrl).toBe(URLS[kind]);
    }
  );
});

// --- env list / show / use -------------------------------------------------

function withCapturedActions<T>(fn: () => T): T {
  const original = Command.prototype.action;
  Command.prototype.action = function (
    this: Command,
    actionFn: (...args: unknown[]) => void | Promise<void>
  ) {
    (this as unknown as { __rawAction: typeof actionFn }).__rawAction = actionFn;
    return original.call(this, actionFn);
  };
  try {
    return fn();
  } finally {
    Command.prototype.action = original;
  }
}

function getEnvSubcommand(name: string): Command {
  const program = new Command();
  withCapturedActions(() => registerEnvCommands(program));
  const env = program.commands.find((c) => c.name() === 'env')!;
  return env.commands.find((c) => c.name() === name)!;
}

function run(command: Command, ...args: unknown[]): void {
  (command as unknown as { __rawAction: (...a: unknown[]) => void }).__rawAction(...args);
}

function makeEnvFile(rpcUrl: string) {
  return {
    current: 'custom',
    environments: {
      custom: {
        name: 'custom',
        contractId: 'GABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRSTUVW',
        rpcUrl,
        networkPassphrase: 'Test SDF Network ; September 2015',
        isActive: true,
      },
    },
  };
}

describe('env command output', () => {
  let logs: string[];

  beforeEach(() => {
    logs = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.join(' '));
    });
    mockFs.writeFileSync.mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const cases = ['normal', 'userinfo', 'tokenQuery', 'accessToken', 'invalid'] as const;

  describe.each(cases)('with a %s RPC URL', (kind) => {
    const rpcUrl = URLS[kind];

    beforeEach(() => {
      mockFs.readFileSync.mockReturnValue(JSON.stringify(makeEnvFile(rpcUrl)));
    });

    it('env list (human) is redacted', () => {
      run(getEnvSubcommand('list'), {});
      const out = logs.join('\n');
      expectSafe(out);
      expect(out).toContain(`RPC URL: ${redactUrl(rpcUrl)}`);
    });

    it('env list --json is redacted', () => {
      run(getEnvSubcommand('list'), { json: true });
      const parsed = JSON.parse(logs.join('\n'));
      expect(parsed.data.environments.custom.rpcUrl).toBe(redactUrl(rpcUrl));
      expect(parsed.data.current).toBe('custom');
      expectSafe(logs.join('\n'));
    });

    it('env show (human) is redacted', () => {
      run(getEnvSubcommand('show'), 'custom', {});
      const out = logs.join('\n');
      expectSafe(out);
      expect(out).toContain(`RPC URL: ${redactUrl(rpcUrl)}`);
    });

    it('env show --json is redacted', () => {
      run(getEnvSubcommand('show'), 'custom', { json: true });
      const parsed = JSON.parse(logs.join('\n'));
      expect(parsed.data.rpcUrl).toBe(redactUrl(rpcUrl));
      expect(parsed.data.isActive).toBe(true);
      expectSafe(logs.join('\n'));
    });

    it('env use echoes a redacted URL but persists the original', () => {
      run(getEnvSubcommand('use'), 'custom');
      const out = logs.join('\n');
      expectSafe(out);
      expect(out).toContain(`RPC URL: ${redactUrl(rpcUrl)}`);

      expect(mockFs.writeFileSync).toHaveBeenCalledTimes(1);
      const persisted = JSON.parse(mockFs.writeFileSync.mock.calls[0][1] as string);
      expect(persisted.environments.custom.rpcUrl).toBe(rpcUrl);
    });
  });

  it('prints a normal URL exactly as before', () => {
    mockFs.readFileSync.mockReturnValue(JSON.stringify(makeEnvFile(URLS.normal)));
    run(getEnvSubcommand('show'), 'custom', {});
    expect(logs.join('\n')).toContain(`RPC URL: ${URLS.normal}`);
  });
});
