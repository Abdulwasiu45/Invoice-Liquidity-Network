import * as fs from 'node:fs';
import * as nodeOs from 'node:os';
import * as path from 'node:path';

import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Point the user-scoped environments file at an isolated temporary home.
const home = vi.hoisted(() => ({ dir: '' }));
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, homedir: () => home.dir };
});

import { EnvironmentConfigError, getCurrentEnvironment, registerEnvCommands } from '../src/env';

const CONTRACT = `G${'A'.repeat(55)}`;
const SECRET = 'tok_env_secret_1660';
const TESTNET = 'Test SDF Network ; September 2015';
const PUBLIC = 'Public Global Stellar Network ; September 2015';
const STANDALONE = 'Standalone Network ; February 2017';

function configPath(): string {
  return path.join(home.dir, '.iln', 'environments.json');
}

function writeConfig(content: string): void {
  fs.mkdirSync(path.dirname(configPath()), { recursive: true });
  fs.writeFileSync(configPath(), content);
}

function readConfig(): any {
  return JSON.parse(fs.readFileSync(configPath(), 'utf8'));
}

// Capture each commander action so tests can call it directly.
function buildProgram(): Command {
  const program = new Command();
  const original = Command.prototype.action;
  Command.prototype.action = function (this: Command, fn: (...args: any[]) => any) {
    (this as any).__rawAction = fn;
    return original.call(this, fn);
  };
  try {
    registerEnvCommands(program);
  } finally {
    Command.prototype.action = original;
  }
  return program;
}

function run(program: Command, sub: string, ...args: unknown[]): void {
  const env = program.commands.find((c) => c.name() === 'env')!;
  const command = env.commands.find((c) => c.name() === sub)!;
  (command as any).__rawAction(...args);
}

let errors: string[];
let logs: string[];

beforeEach(() => {
  home.dir = fs.mkdtempSync(path.join(nodeOs.tmpdir(), 'iln-env-home-'));
  errors = [];
  logs = [];
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => {
    errors.push(a.join(' '));
  });
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => {
    logs.push(a.join(' '));
  });
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    throw new Error(`process.exit(${code})`);
  }) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(home.dir, { recursive: true, force: true });
});

function create(rpcUrl: string, passphrase = TESTNET, name = 'dev'): void {
  run(buildProgram(), 'create', name, {
    contractId: CONTRACT,
    rpcUrl,
    networkPassphrase: passphrase,
  });
}

describe('iln env create RPC URL transport policy (#1660)', () => {
  it.each([
    ['http://localhost:8000/soroban/rpc', STANDALONE],
    ['http://127.0.0.1:8000/soroban/rpc', STANDALONE],
    ['http://[::1]:8000/soroban/rpc', STANDALONE],
    ['https://soroban-testnet.stellar.org', TESTNET],
    ['https://mainnet.sorobanrpc.com', PUBLIC],
  ])('accepts %s', (rpcUrl, passphrase) => {
    create(rpcUrl, passphrase);
    expect(readConfig().environments.dev.rpcUrl).toBe(rpcUrl);
  });

  it.each([
    'ftp://rpc.example.com/soroban',
    'ws://rpc.example.com/soroban',
    'file:///etc/passwd',
    'javascript:alert(1)',
  ])('rejects unsupported scheme %s without saving', (rpcUrl) => {
    expect(() => create(rpcUrl)).toThrow('process.exit(1)');
    expect(errors.join('\n')).toMatch(/RPC URL \(--rpc-url\) must use http or https/);
    expect(fs.existsSync(configPath())).toBe(false);
  });

  it('rejects a malformed URL with a field-specific error', () => {
    expect(() => create('not a url')).toThrow('process.exit(1)');
    expect(errors.join('\n')).toMatch(/Invalid RPC URL \(--rpc-url\).*not a valid URL/);
    expect(fs.existsSync(configPath())).toBe(false);
  });

  it.each(['http://rpc.example.com', 'http://localhost:8000'])(
    'applies the shared mainnet https requirement to %s',
    (rpcUrl) => {
      expect(() => create(rpcUrl, PUBLIC)).toThrow('process.exit(1)');
      expect(errors.join('\n')).toMatch(/Mainnet RPC URL \(--rpc-url\) must use https/);
    }
  );

  it.each([
    `ftp://user:${SECRET}@rpc.example.com/`,
    `http://user:${SECRET}@rpc.example.com/`,
    `not a url ${SECRET}`,
  ])('does not echo credentials when rejecting %s', (rpcUrl) => {
    expect(() => create(rpcUrl, PUBLIC)).toThrow('process.exit(1)');
    expect(errors.length).toBeGreaterThan(0);
    expect([...errors, ...logs].join('\n')).not.toContain(SECRET);
  });
});

describe('corrupt environments file handling (#1661)', () => {
  it('uses the empty default when the file is missing', () => {
    run(buildProgram(), 'list', {});
    expect(logs.join('\n')).toMatch(/No environments configured/);
    expect(getCurrentEnvironment()).toBeNull();
  });

  it('reports malformed JSON and preserves the file bytes on create', () => {
    const original = `{"current":"prod","environments":{"prod":{"rpcUrl":"https://u:${SECRET}@x"`;
    writeConfig(original);

    expect(() => create('https://soroban-testnet.stellar.org')).toThrow('process.exit(1)');

    const message = errors.join('\n');
    expect(message).toMatch(/is not valid JSON/);
    expect(message).toContain(configPath());
    expect(message).toMatch(/\.bak/);
    expect(message).not.toContain(SECRET);
    expect(fs.readFileSync(configPath(), 'utf8')).toBe(original);
  });

  it('does not overwrite a malformed file on use', () => {
    const original = '{ not json';
    writeConfig(original);
    expect(() => run(buildProgram(), 'use', 'prod')).toThrow('process.exit(1)');
    expect(fs.readFileSync(configPath(), 'utf8')).toBe(original);
  });

  it('rejects JSON with the wrong shape without rewriting it', () => {
    const original = '[1, 2, 3]';
    writeConfig(original);
    expect(() => create('https://soroban-testnet.stellar.org')).toThrow('process.exit(1)');
    expect(errors.join('\n')).toMatch(/does not contain a valid environment list/);
    expect(fs.readFileSync(configPath(), 'utf8')).toBe(original);
  });

  it('exposes typed errors to programmatic callers', () => {
    writeConfig('{ not json');
    expect(() => getCurrentEnvironment()).toThrow(EnvironmentConfigError);
    try {
      getCurrentEnvironment();
    } catch (error) {
      expect((error as EnvironmentConfigError).reason).toBe('malformed');
    }
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'distinguishes an unreadable file from a malformed one',
    () => {
      const original = JSON.stringify({ current: null, environments: {} });
      writeConfig(original);
      fs.chmodSync(configPath(), 0o000);
      try {
        expect(() => create('https://soroban-testnet.stellar.org')).toThrow('process.exit(1)');
        expect(errors.join('\n')).toMatch(/Cannot read environments file .*permission denied/);
        expect(() => getCurrentEnvironment()).toThrow(
          expect.objectContaining({ reason: 'unreadable' })
        );
      } finally {
        fs.chmodSync(configPath(), 0o600);
      }
      expect(fs.readFileSync(configPath(), 'utf8')).toBe(original);
    }
  );

  it('keeps valid existing environments unchanged', () => {
    const existing = {
      current: 'prod',
      environments: {
        prod: {
          name: 'prod',
          contractId: CONTRACT,
          rpcUrl: 'https://mainnet.sorobanrpc.com',
          networkPassphrase: PUBLIC,
          keypairPath: '/keys/prod.json',
          isActive: false,
        },
      },
    };
    writeConfig(JSON.stringify(existing));

    expect(getCurrentEnvironment()).toEqual(existing.environments.prod);
    create('https://soroban-testnet.stellar.org', TESTNET, 'dev');

    const saved = readConfig();
    expect(saved.current).toBe('prod');
    expect(saved.environments.prod).toEqual(existing.environments.prod);
    expect(saved.environments.dev.rpcUrl).toBe('https://soroban-testnet.stellar.org');
  });
});
