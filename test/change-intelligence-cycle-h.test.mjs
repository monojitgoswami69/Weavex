// Cycle-H regression tests for H-DIFF-01 / H-DIFF-02 (one root cause): default exports were
// recorded by their LOCAL binding name (or not at all for `export default <expr>`) instead of
// the PUBLIC name 'default'. The import side records imported:'default', so:
//   H-DIFF-01 (hiding): removing a default export while the declaration survives was invisible
//     to the strict guard (every default importer fails at module-link time).
//   H-DIFF-02 (fabrication, G-DIFF-01 regression): after G made `export { impl as default }`
//     record 'default', a benign rewrite to `export default function impl` fabricated a HIGH
//     removed-export "default" because the two sides of the identical surface disagreed.
// Fix: record 'default' for DefaultKeyword declarations and for ExportAssignment (export default
// <expr>, not `export =`). The signature `exported` flag is write-only/inert.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { analyzeChangeReport } from '../src/change-intelligence.mjs';

function makeRepo(t) {
  const root = mkdtempSync(join(tmpdir(), 'weavex-cycle-h-ci-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q');
  git('config', 'user.email', 'cycle-h@example.invalid');
  git('config', 'user.name', 'Cycle H');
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

const CALLER = "import impl from './lib.js';\nexport function run() { return impl(); }\n";
const DEFAULT_FN = 'export default function impl() { return 42; }\n';
const PLAIN_FN = 'function impl() { return 42; }\n';
const ALIAS_DEFAULT = 'function impl() { return 42; }\nexport { impl as default };\n';

function assertRemovedDefaultHigh(report, label) {
  assert.ok(report.summary.breakingChanges >= 1, `${label}: removing a used default export must break`);
  const f = report.findings.find((x) => x.category === 'removed-export');
  assert.ok(f, `${label}: removed-export finding must fire`);
  assert.equal(f.severity, 'HIGH', `${label}: production default importer is HIGH`);
  assert.equal(f.before?.export, 'default', `${label}: the public name 'default' is reported`);
}

// --- H-DIFF-01: removing a default export (declaration survives) must break ---
test('H-DIFF-01: removing `export default` keyword from a function is HIGH', async (t) => {
  const report = await scenario(t, { 'lib.js': DEFAULT_FN, 'caller.js': CALLER }, { 'lib.js': PLAIN_FN, 'caller.js': CALLER });
  assertRemovedDefaultHigh(report, 'default function');
});

test('H-DIFF-01: removing `export default impl` (const) is HIGH', async (t) => {
  const report = await scenario(t,
    { 'lib.js': 'const impl = () => 42;\nexport default impl;\n', 'caller.js': CALLER },
    { 'lib.js': 'const impl = () => 42;\n', 'caller.js': CALLER });
  assertRemovedDefaultHigh(report, 'default const');
});

test('H-DIFF-01: removing `export default class` is HIGH', async (t) => {
  const caller = "import Impl from './lib.js';\nexport function run() { return new Impl().m(); }\n";
  const report = await scenario(t,
    { 'lib.js': 'export default class Impl { m() { return 42; } }\n', 'caller.js': caller },
    { 'lib.js': 'class Impl { m() { return 42; } }\n', 'caller.js': caller });
  assertRemovedDefaultHigh(report, 'default class');
});

test('H-DIFF-01: removing an anonymous `export default function(){}` is HIGH', async (t) => {
  const report = await scenario(t,
    { 'lib.js': 'export default function () { return 42; }\n', 'caller.js': CALLER },
    { 'lib.js': 'export const other = 1;\n', 'caller.js': CALLER });
  assertRemovedDefaultHigh(report, 'anonymous default');
});

// --- H-DIFF-02: benign rewrites between default-export forms must NOT fabricate ---
test('H-DIFF-02: { impl as default } -> export default function stays benign', async (t) => {
  const report = await scenario(t, { 'lib.js': ALIAS_DEFAULT, 'caller.js': CALLER }, { 'lib.js': DEFAULT_FN, 'caller.js': CALLER });
  assert.equal(report.summary.breakingChanges, 0, 'identical public default surface — no break');
  assert.ok(!report.findings.some((x) => x.category === 'removed-export'), 'no fabricated removed-export');
});

test('H-DIFF-02: { impl as default } -> export default const stays benign', async (t) => {
  const report = await scenario(t, { 'lib.js': ALIAS_DEFAULT, 'caller.js': CALLER },
    { 'lib.js': 'const impl = () => 42;\nexport default impl;\n', 'caller.js': CALLER });
  assert.equal(report.summary.breakingChanges, 0);
  assert.ok(!report.findings.some((x) => x.category === 'removed-export'));
});

test('H-DIFF-02: export default function -> { impl as default } stays benign', async (t) => {
  const report = await scenario(t, { 'lib.js': DEFAULT_FN, 'caller.js': CALLER }, { 'lib.js': ALIAS_DEFAULT, 'caller.js': CALLER });
  assert.equal(report.summary.breakingChanges, 0);
  assert.ok(!report.findings.some((x) => x.category === 'removed-export'));
});

// --- Controls ---
test('H-DIFF control: default export unchanged stays benign', async (t) => {
  const report = await scenario(t, { 'lib.js': DEFAULT_FN, 'caller.js': CALLER }, { 'lib.js': DEFAULT_FN + '// trailing comment\n', 'caller.js': CALLER });
  assert.equal(report.summary.breakingChanges, 0);
});

test('H-DIFF control: deleting the whole imported module still breaks', async (t) => {
  const report = await scenario(t, { 'lib.js': DEFAULT_FN, 'caller.js': CALLER }, { 'caller.js': CALLER });
  assert.ok(report.summary.breakingChanges >= 1, 'a deleted imported module must break its consumer');
});

test('H-DIFF control: removing a default export with NO importer is not a break', async (t) => {
  const report = await scenario(t, { 'lib.js': DEFAULT_FN }, { 'lib.js': PLAIN_FN });
  assert.equal(report.summary.breakingChanges, 0, 'an unused removed default export is not a production break');
});

test('H-DIFF control: named export removal still HIGH (G-DIFF-01 intact)', async (t) => {
  const report = await scenario(t,
    { 'lib.js': 'export function greet(n){ return n; }\n', 'caller.js': "import { greet } from './lib.js';\nexport function run(){ return greet('x'); }\n" },
    { 'lib.js': 'export function other(n){ return n; }\n', 'caller.js': "import { greet } from './lib.js';\nexport function run(){ return greet('x'); }\n" });
  assert.ok(report.summary.breakingChanges >= 1);
  assert.ok(report.findings.some((x) => x.category === 'removed-export' && x.severity === 'HIGH'));
});