// Cycle-G regression tests for G-DIFF-01: the exported-name surface was extracted by the
// LOCAL binding name (el.propertyName) instead of the PUBLIC exported name (el.name) at
// change-intelligence.mjs:323. For `export { local as exported }`, TypeScript sets
// propertyName=local, name=exported, so the before/after exported-name sets were wrong:
//   - HIDING: removing an aliased export (`export { greet as hello }`) was never checked,
//     so a surviving `import { hello }` broke at module link time but the strict guard passed.
//   - FABRICATION: a benign backward-compat rename that keeps the old name as an alias
//     (`export { formatName as greet }`) appeared to remove `greet`, fabricating a HIGH break.
// Fix: record el.name.text (the public export name), mirroring the import side's intent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { analyzeChangeReport } from '../src/change-intelligence.mjs';

function makeRepo(t) {
  const root = mkdtempSync(join(tmpdir(), 'weavex-cycle-g-ci-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q');
  git('config', 'user.email', 'cycle-g@example.invalid');
  git('config', 'user.name', 'Cycle G');
  git('config', 'commit.gpgSign', 'false');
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

const GREET_FN = "function greet(name) { return 'hi ' + name; }\n";
const IMPORT_HELLO = "import { hello } from './lib.js';\nexport function run() { return hello('x'); }\n";
const IMPORT_GREET = "import { greet } from './lib.js';\nexport function run() { return greet('x'); }\n";

// --- HIDING direction: removing an aliased export with a surviving importer must break ---
test('G-DIFF-01: removing aliased export { greet as hello } with surviving import is HIGH', async (t) => {
  const report = await scenario(t,
    { 'lib.js': GREET_FN + 'export { greet as hello };\n', 'caller.js': IMPORT_HELLO },
    { 'lib.js': GREET_FN, 'caller.js': IMPORT_HELLO });
  assert.ok(report.summary.breakingChanges >= 1, 'removing a used aliased export must break');
  const f = report.findings.find((x) => x.category === 'removed-export');
  assert.ok(f, 'removed-export finding must fire for the removed aliased export');
  assert.equal(f.severity, 'HIGH');
  assert.equal(f.before?.export, 'hello', 'the PUBLIC exported name (hello), not the local (greet), is reported');
});

test('G-DIFF-01: removing one of several aliases breaks only the removed public name', async (t) => {
  const report = await scenario(t,
    { 'lib.js': "function a(){return 1;}\nfunction b(){return 2;}\nexport { a as x, b as y };\n",
      'caller.js': "import { y } from './lib.js';\nexport function run() { return y(); }\n" },
    { 'lib.js': "function a(){return 1;}\nfunction b(){return 2;}\nexport { a as x };\n",
      'caller.js': "import { y } from './lib.js';\nexport function run() { return y(); }\n" });
  assert.ok(report.summary.breakingChanges >= 1, 'removing used alias y must break');
  const f = report.findings.find((x) => x.category === 'removed-export');
  assert.ok(f && f.before?.export === 'y', 'reports the removed public name y');
});

// --- FABRICATION direction: keeping the old name as an alias must stay benign ---
test('G-DIFF-01: rename + keep old name as alias { formatName as greet } stays benign', async (t) => {
  const report = await scenario(t,
    { 'lib.js': "export function greet(name) { return 'hi ' + name; }\n", 'caller.js': IMPORT_GREET },
    { 'lib.js': "export function formatName(name) { return 'hi ' + name; }\nexport { formatName as greet };\n", 'caller.js': IMPORT_GREET });
  assert.equal(report.summary.breakingChanges, 0, 'greet is still exported via the alias — no break');
  assert.ok(!report.findings.some((x) => x.category === 'removed-export'), 'no fabricated removed-export for the kept alias');
});

test('G-DIFF-01: aliased export unchanged stays benign', async (t) => {
  const lib = GREET_FN + 'export { greet as hello };\n';
  const report = await scenario(t,
    { 'lib.js': lib, 'caller.js': IMPORT_HELLO },
    { 'lib.js': lib + '// trailing comment\n', 'caller.js': IMPORT_HELLO });
  assert.equal(report.summary.breakingChanges, 0, 'an unchanged aliased export must not break');
});

// --- Controls: non-aliased behavior preserved ---
test('G-DIFF-01 control: removing a plain used export is still HIGH', async (t) => {
  const report = await scenario(t,
    { 'lib.js': "export function greet(name) { return 'hi ' + name; }\n", 'caller.js': IMPORT_GREET },
    { 'lib.js': "export function formatName(name) { return 'hi ' + name; }\n", 'caller.js': IMPORT_GREET });
  assert.ok(report.summary.breakingChanges >= 1, 'removing a used plain export must break');
  assert.ok(report.findings.some((x) => x.category === 'removed-export' && x.severity === 'HIGH'));
});

test('G-DIFF-01 control: removing an aliased export with NO importer is not a break', async (t) => {
  const report = await scenario(t,
    { 'lib.js': GREET_FN + 'export { greet as hello };\n' },
    { 'lib.js': GREET_FN });
  assert.equal(report.summary.breakingChanges, 0, 'an unused removed export is not a production break');
  assert.ok(!report.findings.some((x) => x.category === 'removed-export' && x.severity === 'HIGH'));
});