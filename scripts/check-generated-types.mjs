#!/usr/bin/env node
/**
 * check-generated-types.mjs (#1033)
 *
 * Fails when a committed generated-types file no longer matches what the
 * generator produces. This also catches manual edits: a hand edit to a
 * generated file can only survive this check if it equals the generator output.
 *
 * Two comparisons per registered target:
 *   1. SNAPSHOT (always runs): regenerate from the committed spec snapshot and
 *      require a byte-identical file. Never vacuous, needs no submodule.
 *   2. LIVE (only when backend/target/spec.json exists): regenerate from the
 *      contract spec and require the same body (the `Source:`/`Spec hash:`
 *      header lines are ignored because they name the spec path). Catches a
 *      contract change that was not regenerated.
 *      Set ILN_REQUIRE_LIVE_SPEC=1 to fail instead of skipping when it is absent.
 *
 * Usage: node scripts/check-generated-types.mjs [--update]
 *   --update  regenerate the committed files from the snapshot (maintainers).
 * Exit: 0 clean, 1 drift/violation, 2 tooling error.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';

export const ROOT_DIR = resolve(process.env.ILN_REPO_ROOT || join(import.meta.dirname, '..'));

/** Registry of generated files. Add new generated outputs here. */
export const GENERATED_TARGETS = [
  {
    name: 'sdk-types',
    output: 'sdk/src/generated/types.ts',
    generator: 'scripts/generate-types.ts',
    snapshotSpec: 'sdk/src/generated/spec.snapshot.json',
    liveSpec: 'backend/target/spec.json',
    outFlag: '--output',
  },
];

export const GENERATED_MARKER = '// !! AUTO-GENERATED — do not edit by hand.';

/** Drops the header lines that depend on which spec file was used. */
export function stripSpecHeader(text) {
  return text
    .split('\n')
    .filter((line) => !/^\/\/ (Source|Spec hash): /.test(line))
    .join('\n');
}

function runGenerator(target, specPath, outPath) {
  const generator = join(ROOT_DIR, target.generator);
  const [major, minor] = process.versions.node.split('.').map(Number);
  const canStrip = major > 22 || (major === 22 && minor >= 6);
  const cmd = canStrip
    ? [process.execPath, ['--experimental-strip-types', '--no-warnings', generator]]
    : ['pnpm', ['exec', 'ts-node', '--esm', generator]];
  const result = spawnSync(
    cmd[0],
    [...cmd[1], '--spec', specPath, target.outFlag, outPath],
    { cwd: ROOT_DIR, encoding: 'utf8' }
  );
  if (result.status !== 0) {
    throw new Error(
      `generator failed for ${target.name} (exit ${result.status}): ${result.stderr || result.stdout}`
    );
  }
}

export function checkTarget(target, { update = false, requireLive = false } = {}) {
  const problems = [];
  const committedPath = join(ROOT_DIR, target.output);
  const snapshotPath = join(ROOT_DIR, target.snapshotSpec);
  const livePath = join(ROOT_DIR, target.liveSpec);

  if (!existsSync(snapshotPath)) {
    return [`${target.name}: spec snapshot ${target.snapshotSpec} is missing`];
  }

  if (update) {
    runGenerator(target, relative(ROOT_DIR, snapshotPath), relative(ROOT_DIR, committedPath));
    return [];
  }

  if (!existsSync(committedPath)) {
    return [`${target.name}: generated file ${target.output} is missing`];
  }
  const committed = readFileSync(committedPath, 'utf8');
  if (!committed.startsWith(GENERATED_MARKER)) {
    problems.push(`${target.name}: ${target.output} lost its AUTO-GENERATED header`);
  }

  const dir = mkdtempSync(join(tmpdir(), 'iln-gentypes-'));
  try {
    // 1. snapshot: byte-identical (header path is relative to ROOT_DIR/cwd).
    const snapOut = join(dir, 'snapshot.ts');
    runGenerator(target, relative(ROOT_DIR, snapshotPath), snapOut);
    if (readFileSync(snapOut, 'utf8') !== committed) {
      problems.push(
        `${target.name}: ${target.output} differs from the generator output for ${target.snapshotSpec}. ` +
          `Generated files must not be edited by hand. Run: node scripts/check-generated-types.mjs --update`
      );
    }

    // 2. live contract spec
    if (existsSync(livePath)) {
      const liveOut = join(dir, 'live.ts');
      runGenerator(target, relative(ROOT_DIR, livePath), liveOut);
      if (stripSpecHeader(readFileSync(liveOut, 'utf8')) !== stripSpecHeader(committed)) {
        problems.push(
          `${target.name}: ${target.output} is out of sync with ${target.liveSpec}. ` +
            `Copy the new spec to ${target.snapshotSpec} and run: node scripts/check-generated-types.mjs --update`
        );
      }
    } else if (requireLive) {
      problems.push(`${target.name}: ${target.liveSpec} not found and ILN_REQUIRE_LIVE_SPEC=1`);
    } else {
      console.log(`ℹ ${target.name}: ${target.liveSpec} not present, live-spec comparison skipped`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return problems;
}

/** True when `file` (repo-relative, posix) is a registered generated output. */
export const isGeneratedFile = (file) => GENERATED_TARGETS.some((t) => t.output === file);

export function main(argv = process.argv.slice(2)) {
  const update = argv.includes('--update');
  const requireLive = process.env.ILN_REQUIRE_LIVE_SPEC === '1';
  let problems = [];
  try {
    for (const target of GENERATED_TARGETS) {
      problems = problems.concat(checkTarget(target, { update, requireLive }));
    }
  } catch (error) {
    console.error(`❌ ${error.message}`);
    return 2;
  }
  if (problems.length) {
    for (const p of problems) console.error(`❌ ${p}`);
    return 1;
  }
  console.log(update ? '✅ Generated types regenerated' : '✅ Generated types are in sync');
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  process.exitCode = main();
}
