import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { stripSpecHeader, isGeneratedFile } from '../check-generated-types.mjs';

const REPO = join(import.meta.dirname, '..', '..');
const SCRIPT = join(REPO, 'scripts', 'check-generated-types.mjs');
const OUT = 'sdk/src/generated/types.ts';
const SNAP = 'sdk/src/generated/spec.snapshot.json';

let root;
const run = (args = [], env = {}) =>
  spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: root,
    env: { ...process.env, ILN_REPO_ROOT: root, ...env },
    encoding: 'utf8',
  });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'iln-gentypes-test-'));
  mkdirSync(join(root, 'scripts'), { recursive: true });
  mkdirSync(join(root, 'sdk/src/generated'), { recursive: true });
  cpSync(join(REPO, 'scripts/generate-types.ts'), join(root, 'scripts/generate-types.ts'));
  cpSync(join(REPO, SNAP), join(root, SNAP));
  cpSync(join(REPO, OUT), join(root, OUT));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('check-generated-types (#1033)', () => {
  it('passes on the committed repo files', () => {
    const r = run();
    assert.equal(r.status, 0, r.stderr);
  });

  it('fails when a generated file is edited by hand', () => {
    writeFileSync(join(root, OUT), readFileSync(join(root, OUT), 'utf8') + '\nexport const hacked = 1;\n');
    const r = run();
    assert.equal(r.status, 1);
    assert.match(r.stderr, /must not be edited by hand/);
  });

  it('fails when the AUTO-GENERATED header is removed', () => {
    const body = readFileSync(join(root, OUT), 'utf8').split('\n').slice(1).join('\n');
    writeFileSync(join(root, OUT), body);
    const r = run();
    assert.equal(r.status, 1);
    assert.match(r.stderr, /lost its AUTO-GENERATED header/);
  });

  it('fails when the spec snapshot changes without regenerating', () => {
    const snap = JSON.parse(readFileSync(join(root, SNAP), 'utf8'));
    snap[0].cases.push({ name: 'Paused', value: 11 });
    writeFileSync(join(root, SNAP), JSON.stringify(snap, null, 2));
    assert.equal(run().status, 1);
    assert.equal(run(['--update']).status, 0);
    assert.match(readFileSync(join(root, OUT), 'utf8'), /Paused = 11/);
    assert.equal(run().status, 0);
  });

  it('fails when the live contract spec differs from the committed output', () => {
    const live = JSON.parse(readFileSync(join(root, SNAP), 'utf8'));
    live[0].cases[0].name = 'RenamedOnChain';
    mkdirSync(join(root, 'backend/target'), { recursive: true });
    writeFileSync(join(root, 'backend/target/spec.json'), JSON.stringify(live));
    const r = run();
    assert.equal(r.status, 1);
    assert.match(r.stderr, /out of sync with backend\/target\/spec\.json/);
  });

  it('passes with an identical live spec even though header paths differ', () => {
    mkdirSync(join(root, 'backend/target'), { recursive: true });
    cpSync(join(root, SNAP), join(root, 'backend/target/spec.json'));
    assert.equal(run().status, 0);
  });

  it('fails instead of skipping when ILN_REQUIRE_LIVE_SPEC=1 and no live spec exists', () => {
    const r = run([], { ILN_REQUIRE_LIVE_SPEC: '1' });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /ILN_REQUIRE_LIVE_SPEC/);
  });

  it('fails when the snapshot or output is missing', () => {
    rmSync(join(root, SNAP));
    assert.equal(run().status, 1);
  });

  it('helpers', () => {
    assert.equal(isGeneratedFile(OUT), true);
    assert.equal(isGeneratedFile('sdk/src/types.ts'), false);
    assert.equal(stripSpecHeader('// Source: a\n// Spec hash: b\nx'), 'x');
  });
});
