// Cycle-E regression tests for E-DIFF-01: a high-confidence rename suppressed the
// removed-used break check. diff.mjs detectRenames pairs an internal function replaced
// in-place (same line + same span, score 0.85) as a rename; change-intelligence.mjs then
// filtered the old node out of `removed` (renamedOldIds) and the removed-used check only
// fired for status:'removed', so callers still referencing the OLD name were left broken
// (ReferenceError at runtime) while the change was reported as a benign LOW rename.
// Fix: when a confident rename is detected, scan surviving AFTER source for identifier
// references to the OLD name (un-migrated callers) and report HIGH removed-used instead of
// suppressing it. A genuinely migrated rename (all callers use the new name) stays benign.
// Controls: pure removal and different-span replacement still fire; exported rename fires
// removed-export. Cross-file internal references have no graph `calls` edge, so the check
// uses the parser on surviving source rather than graph impact alone.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { analyze } from '../src/analyze.mjs';
import { diffGraphs } from '../src/diff.mjs';
import { analyzeChangeReport, buildChangeReport } from '../src/change-intelligence.mjs';

function makeRepo(t) {
  const root = mkdtempSync(join(tmpdir(), 'weavex-cycle-e-diff-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q');
  git('config', 'user.email', 'cycle-e@example.invalid');
  git('config', 'user.name', 'Cycle E');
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

const GREET = "function greet(name) { return 'hi ' + name; }\n";
const FORMAT = "function formatName(name) { return 'hi ' + name; }\n";
const EXPORT_GREET = "export function greet(name) { return 'hi ' + name; }\n";
const EXPORT_FORMAT = "export function formatName(name) { return 'hi ' + name; }\n";
const UNMIGRATED_CALLER = "export function run() { return greet('x'); }\n";
const MIGRATED_CALLER = "export function run() { return formatName('x'); }\n";
const IMPORT_CALLER = "import { greet } from './lib.js';\nexport function run() { return greet('x'); }\n";
const IMPORT_MIGRATED = "import { formatName } from './lib.js';\nexport function run() { return formatName('x'); }\n";

function assertRenameBreak(report, label) {
  assert.ok(report.changes.some((c) => c.status === 'renamed'), `${label}: the rename must still be detected`);
  assert.ok(report.summary.breakingChanges >= 1, `${label}: un-migrated callers must produce a breaking change`);
  const f = report.findings.find((x) => x.category === 'removed-used-symbol');
  assert.ok(f, `${label}: a removed-used-symbol finding must fire for the un-migrated rename`);
  assert.equal(f.severity, 'HIGH', `${label}: breaking an un-migrated production caller is HIGH`);
  assert.ok(f.consumers.some((c) => c.name === 'run'), `${label}: the surviving caller run() must be listed`);
}

function assertBenignRename(report, label) {
  assert.ok(report.changes.some((c) => c.status === 'renamed'), `${label}: a migrated rename is still detected as a rename`);
  assert.equal(report.summary.breakingChanges, 0, `${label}: a genuinely migrated rename must NOT fabricate a break`);
  assert.ok(!report.findings.some((f) => f.category === 'removed-used-symbol'), `${label}: no removed-used finding for a migrated rename`);
}

// ---------------------------------------------------------------------------
// Core defect: confident in-place rename with an un-migrated surviving caller
// ---------------------------------------------------------------------------
test('E-DIFF-01: same-span internal rename with un-migrated cross-file caller is HIGH (not benign)', async (t) => {
  const report = await scenario(t,
    { 'lib.js': GREET, 'caller.js': UNMIGRATED_CALLER },
    { 'lib.js': FORMAT, 'caller.js': UNMIGRATED_CALLER });
  assertRenameBreak(report, 'cross-file internal rename');
});

test('E-DIFF-01: same-file internal rename with un-migrated caller is HIGH', async (t) => {
  const report = await scenario(t,
    { 'lib.js': GREET + UNMIGRATED_CALLER },
    { 'lib.js': FORMAT + UNMIGRATED_CALLER });
  assertRenameBreak(report, 'same-file internal rename');
});

test('E-DIFF-01: diffGraphs still pairs the in-place replacement as a rename (0.85 same-line+span)', async () => {
  const before = await analyze({ 'lib.js': GREET, 'caller.js': UNMIGRATED_CALLER });
  const after = await analyze({ 'lib.js': FORMAT, 'caller.js': UNMIGRATED_CALLER });
  const diff = diffGraphs(before, after);
  const r = diff.renamedNodes.find((x) => x.fromName === 'greet' && x.toName === 'formatName');
  assert.ok(r, 'detectRenames must pair greet -> formatName');
  assert.ok(r.confidence >= 0.6, 'rename confidence must be confident');
  // The break is reported downstream by buildChangeReport, not by suppressing the rename.
  const rep = buildChangeReport({ beforeGraph: before, afterGraph: after, beforeFiles: { 'lib.js': GREET, 'caller.js': UNMIGRATED_CALLER }, afterFiles: { 'lib.js': FORMAT, 'caller.js': UNMIGRATED_CALLER } });
  assert.ok(rep.findings.some((f) => f.category === 'removed-used-symbol' && f.severity === 'HIGH'));
});

// ---------------------------------------------------------------------------
// Negative: genuinely migrated renames must remain benign (no fabricated breaks)
// ---------------------------------------------------------------------------
test('E-DIFF-01 negative: migrated internal rename (caller uses new name) stays benign', async (t) => {
  const report = await scenario(t,
    { 'lib.js': GREET, 'caller.js': UNMIGRATED_CALLER },
    { 'lib.js': FORMAT, 'caller.js': MIGRATED_CALLER });
  assertBenignRename(report, 'migrated internal rename');
});

test('E-DIFF-01 negative: migrated exported rename stays benign', async (t) => {
  const report = await scenario(t,
    { 'lib.js': EXPORT_GREET, 'caller.js': IMPORT_CALLER },
    { 'lib.js': EXPORT_FORMAT, 'caller.js': IMPORT_MIGRATED });
  assertBenignRename(report, 'migrated exported rename');
});

test('E-DIFF-01 negative: old name only in a comment/string of a migrated caller stays benign', async (t) => {
  const report = await scenario(t,
    { 'lib.js': GREET, 'caller.js': UNMIGRATED_CALLER },
    { 'lib.js': FORMAT, 'caller.js': "// greet used to live here\nexport const tag = \"greet\";\n" + MIGRATED_CALLER });
  assertBenignRename(report, 'old name in comment/string only');
});

test('E-DIFF-01 negative: unrelated same-named declaration elsewhere is not blamed', async (t) => {
  // Another file declares its OWN greet (a binding, not a reference to the renamed one)
  // and nothing references the renamed-away greet -> no fabricated break.
  const report = await scenario(t,
    { 'lib.js': GREET, 'caller.js': UNMIGRATED_CALLER },
    { 'lib.js': FORMAT, 'caller.js': MIGRATED_CALLER, 'other.js': "function greet() { return 1; }\n" });
  assertBenignRename(report, 'unrelated same-named declaration');
});

// ---------------------------------------------------------------------------
// Controls: removal / replacement / export paths still fire as before
// ---------------------------------------------------------------------------
test('E-DIFF-01 control: pure removal (exported+imported) is HIGH removed-used', async (t) => {
  const report = await scenario(t,
    { 'lib.js': EXPORT_GREET, 'caller.js': IMPORT_CALLER },
    { 'caller.js': IMPORT_CALLER });
  assert.ok(report.summary.breakingChanges >= 1, 'pure removal must break');
  const f = report.findings.find((x) => x.category === 'removed-used-symbol');
  assert.ok(f && f.severity === 'HIGH', 'pure removal fires HIGH removed-used');
});

test('E-DIFF-01 control: different-span replacement (exported+imported) is HIGH', async (t) => {
  const report = await scenario(t,
    { 'lib.js': EXPORT_GREET, 'caller.js': IMPORT_CALLER },
    { 'lib.js': "export function formatName(name) {\n  return 'hi ' + name;\n}\n", 'caller.js': IMPORT_CALLER });
  assert.ok(report.summary.breakingChanges >= 1, 'different-span replacement must break');
  assert.ok(report.findings.some((f) => f.severity === 'HIGH'), 'a HIGH finding fires');
});

test('E-DIFF-01 control: exported rename with un-migrated importer is HIGH removed-export (no double count)', async (t) => {
  const report = await scenario(t,
    { 'lib.js': EXPORT_GREET, 'caller.js': IMPORT_CALLER },
    { 'lib.js': EXPORT_FORMAT, 'caller.js': IMPORT_CALLER });
  assert.ok(report.summary.breakingChanges >= 1, 'exported rename with un-migrated importer must break');
  const exp = report.findings.find((f) => f.category === 'removed-export');
  assert.ok(exp && exp.severity === 'HIGH', 'removed-export fires HIGH');
  // The rename break check must not double-count the same break already covered by removed-export.
  assert.equal(report.summary.breakingChanges, 1, 'exactly one HIGH finding for the exported rename break');
});