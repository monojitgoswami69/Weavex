// Cycle-I regression tests for I-DIFF-01: extractJsDeclSignatureMap recorded the export/import
// surface only for files in `declsByFile` (files with >=1 non-file graph node). A file whose only
// export is `export default <literal>` produces ONLY a `file:` node, so the gate skipped it and the
// H-DIFF-01 ExportAssignment handler (inside the gated loop) never ran:
//   A (hiding): removing a literal default export while a default importer survives passed the guard.
//   B (fabrication): rewriting `export default function impl` to `export default {…}` (default STILL
//     exported) fabricated a HIGH removed-export "default".
// Fix: iterate EVERY eligible source file (declsByFile keys + all source files), with nodes=[] for
// declaration-less files, so the export/import surface is always recorded.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { analyzeChangeReport } from '../src/change-intelligence.mjs';

function makeRepo(t) {
  const root = mkdtempSync(join(tmpdir(), 'weavex-cycle-i-ci-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q');
  git('config', 'user.email', 'cycle-i@example.invalid');
  git('config', 'user.name', 'Cycle I');
  git('config', 'commit.gpgSign', 'false');
  writeFileSync(join(root, 'package.json'), '{"type":"module"}\n');
  return { root, git };
}

async function scenario(t, before, after) {
  const { root, git } = makeRepo(t);
  for (const [f, c] of Object.entries(before)) writeFileSync(join(root, f), c);
  git('add', '.');
  git('commit', '-qm', 'base');
  for (const f of Object.keys(before)) if (!Object.hasOwn(after, f)) rmSync(join(root, f));
  for (const [f, c] of Object.entries(after)) writeFileSync(join(root, f), c);
  return analyzeChangeReport({ root, base: 'HEAD', target: 'WORKTREE' });
}

const CALLER = "import val from './lib.js';\nexport function run(){ return val; }\n";

function assertRemovedDefaultHigh(report, label) {
  assert.ok(report.summary.breakingChanges >= 1, `${label}: removing a used literal default export must break`);
  const f = report.findings.find((x) => x.category === 'removed-export');
  assert.ok(f, `${label}: removed-export finding must fire`);
  assert.equal(f.severity, 'HIGH', `${label}: production default importer is HIGH`);
  assert.equal(f.before?.export, 'default', `${label}: public name 'default' reported`);
}

// --- A (hiding): removing a literal default export (declaration-less file) must break ---
for (const lit of ['{ foo: 1 }', '[1, 2]', '42', "'str'", 'true', '`tpl`', 'null', '{ a: { b: 1 } }']) {
  test(`I-DIFF-01 A: removing literal default ${lit} is HIGH`, async (t) => {
    const report = await scenario(t,
      { 'lib.js': `export default ${lit};\n`, 'caller.js': CALLER },
      { 'lib.js': 'export const other = 1;\n', 'caller.js': CALLER });
    assertRemovedDefaultHigh(report, `literal ${lit}`);
  });
}

// --- B (fabrication): function default -> literal default (default still exported) stays benign ---
test('I-DIFF-01 B: export default function -> export default object stays benign', async (t) => {
  const report = await scenario(t,
    { 'lib.js': 'export default function impl(){ return {foo:1}; }\n', 'caller.js': CALLER },
    { 'lib.js': 'export default { foo: 1 };\n', 'caller.js': CALLER });
  assert.equal(report.summary.breakingChanges, 0, 'default is still exported — no break');
  assert.ok(!report.findings.some((x) => x.category === 'removed-export'), 'no fabricated removed-export');
});

test('I-DIFF-01 B: literal default -> export default function stays benign', async (t) => {
  const report = await scenario(t,
    { 'lib.js': 'export default { foo: 1 };\n', 'caller.js': CALLER },
    { 'lib.js': 'export default function impl(){ return {foo:1}; }\n', 'caller.js': CALLER });
  assert.equal(report.summary.breakingChanges, 0);
  assert.ok(!report.findings.some((x) => x.category === 'removed-export'));
});

// --- Controls ---
test('I-DIFF control: function default removal still HIGH (H-DIFF intact)', async (t) => {
  const report = await scenario(t,
    { 'lib.js': 'export default function impl(){ return 42; }\n', 'caller.js': CALLER },
    { 'lib.js': 'function impl(){ return 42; }\n', 'caller.js': CALLER });
  assertRemovedDefaultHigh(report, 'function default');
});

test('I-DIFF control: literal default kept benign', async (t) => {
  const report = await scenario(t,
    { 'lib.js': 'export default { foo: 1 };\n', 'caller.js': CALLER },
    { 'lib.js': 'export default { foo: 1 };\n// trailing comment\n', 'caller.js': CALLER });
  assert.equal(report.summary.breakingChanges, 0);
});

test('I-DIFF control: named export removal still HIGH (G-DIFF intact)', async (t) => {
  const report = await scenario(t,
    { 'lib.js': 'export function greet(n){return n;}\n', 'caller.js': "import { greet } from './lib.js';\nexport function run(){return greet('x');}\n" },
    { 'lib.js': 'export function other(n){return n;}\n', 'caller.js': "import { greet } from './lib.js';\nexport function run(){return greet('x');}\n" });
  assert.ok(report.summary.breakingChanges >= 1);
  assert.ok(report.findings.some((x) => x.category === 'removed-export' && x.severity === 'HIGH'));
});

test('I-DIFF control: removing a literal default with NO importer is not a break', async (t) => {
  const report = await scenario(t, { 'lib.js': 'export default { foo: 1 };\n' }, { 'lib.js': 'export const other = 1;\n' });
  assert.equal(report.summary.breakingChanges, 0, 'an unused removed default export is not a production break');
});