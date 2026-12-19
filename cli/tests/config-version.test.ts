import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { ConfigValidationError, loadConfig, migrateConfig } from '../src/config';

const CONTRACT = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';

function project(config: Record<string, unknown>): { cwd: string; file: string; bytes: string } {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'iln-config-version-'));
  const file = path.join(cwd, '.ilnrc.json');
  const bytes = JSON.stringify(config, null, 2);
  writeFileSync(file, bytes);
  return { cwd, file, bytes };
}

const base = {
  network: 'testnet',
  contractIds: { invoice: CONTRACT },
  deployer: { keypairPath: '/tmp/iln-test-key.json' },
};

describe('config schema version handling (#1662)', () => {
  it('loads a current version 2 config without rewriting it', () => {
    const { cwd, file, bytes } = project({ ...base, version: 2 });
    expect(loadConfig({ cwd, env: {} }).contractId).toBe(CONTRACT);
    expect(readFileSync(file, 'utf8')).toBe(bytes);
  });

  it('treats a missing version as legacy and migrates it to 2', () => {
    const { cwd, file } = project({ ...base });
    expect(loadConfig({ cwd, env: {} }).contractId).toBe(CONTRACT);
    expect(JSON.parse(readFileSync(file, 'utf8')).version).toBe(2);
  });

  it('migrates a version 1 config and keeps unrelated keys', () => {
    const { cwd, file } = project({
      version: 1,
      network: 'testnet',
      contractId: CONTRACT,
      keypairPath: '/tmp/iln-test-key.json',
      autoUpdate: false,
      aliases: { sub: 'submit' },
      horizonUrl: 'https://horizon-testnet.stellar.org',
    });

    const config = loadConfig({ cwd, env: {} });
    expect(config.contractId).toBe(CONTRACT);
    expect(config.keypairPath).toBe('/tmp/iln-test-key.json');

    const migrated = JSON.parse(readFileSync(file, 'utf8'));
    expect(migrated.version).toBe(2);
    expect(migrated.contractIds.invoice).toBe(CONTRACT);
    expect(migrated.deployer.keypairPath).toBe('/tmp/iln-test-key.json');
    expect(migrated.autoUpdate).toBe(false);
    expect(migrated.aliases).toEqual({ sub: 'submit' });
    expect(migrated.horizonUrl).toBe('https://horizon-testnet.stellar.org');
  });

  it.each([3, 99])('fails closed on future version %s and leaves the file untouched', (version) => {
    const { cwd, file, bytes } = project({ ...base, version, futureSigning: { mode: 'hsm' } });

    let error: unknown;
    try {
      loadConfig({ cwd, env: {} });
    } catch (e) {
      error = e;
    }

    expect(error).toBeInstanceOf(ConfigValidationError);
    const message = (error as Error).message;
    expect(message).toContain(`Unsupported config version ${version}`);
    expect(message).toContain('.ilnrc.json');
    expect(message).not.toContain(path.dirname(file));
    expect(message).toContain('supports config versions 1-2');
    expect(message).toMatch(/upgrade @invoice-liquidity\/cli/);
    expect(readFileSync(file, 'utf8')).toBe(bytes);
  });

  it.each([0, -1, 1.5, '2', null])('rejects invalid version %j without rewriting', (version) => {
    const { cwd, file, bytes } = project({ ...base, version });
    expect(() => loadConfig({ cwd, env: {} })).toThrow(/supports config versions 1-2/);
    expect(readFileSync(file, 'utf8')).toBe(bytes);
  });

  it('guards direct migrateConfig callers as well', () => {
    const { file, bytes } = project({ ...base, version: 3 });
    expect(() => migrateConfig({ ...base, version: 3 }, file)).toThrow(ConfigValidationError);
    expect(readFileSync(file, 'utf8')).toBe(bytes);
  });
});
