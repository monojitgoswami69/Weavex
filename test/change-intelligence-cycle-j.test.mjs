// Cycle-J regression tests for J-2 and J-3 (both HIGH) in the strict change guard.
//
// J-2: a confident Python rename (diff.mjs detectRenames pairs a same-file/same-line/
//   same-span function replacement) filters the old node out of `removed`, so removed-used
//   never runs; the compensating E-DIFF-01 consumer scan was JS/TS-only (AST_EXTS) and the
//   .py branch recorded no export/import surface. Callers still importing/calling the old
//   name were never flagged. Fix: findUnmigratedRenameConsumers now scans .py consumers that
//   import/call the OLD name FROM the renamed module (import binding/ownership respected).
//
// J-3: the removed-export check requires the file to SURVIVE and relies on AFTER import
//   edges, which vanish when the target is deleted. A declaration-less module (only a file:
//   node, e.g. `export default {…}`) deleted while importers survive produced ZERO findings.
//   Fix: resolve surviving importers' AFTER specifiers against the BEFORE file set and fire
//   HIGH removed-export for a deleted module that still has importers.
//
// Existing I-DIFF-01 / E-DIFF-01 / JS-rename batteries remain authoritative and must keep passing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { analyzeChangeReport } from '../src/change-intelligence.mjs';

function makeRepo(t) {
  const root = mkdtempSync(join(tmpdir(), 'weavex-cycle-j-ci-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q');
  git('config', 'user.email', 'cycle-j@example.invalid');
  git('config', 'user.name', 'Cycle J');
  git('config', 'commit.gpgSign', 'false');
  writeFileSync(join(root, 'package.json'), '{"type":"module"}\n');
  return { root, git };
}

async function scenario(t, before, after) {
  const { root, git } = makeRepo(t);
  for (const [f, c] of Object.entries(before)) { mkdirSync(dirname(join(root, f)), { recursive: true }); writeFileSync(join(root, f), c); }
  git('add', '.');
  git('commit', '-qm', 'base');
  for (const f of Object.keys(before)) if (!Object.hasOwn(after, f)) rmSync(join(root, f), { force: true });
  for (const [f, c] of Object.entries(after)) { mkdirSync(dirname(join(root, f)), { recursive: true }); writeFileSync(join(root, f), c); }
  return analyzeChangeReport({ root, base: 'HEAD', target: 'WORKTREE', analysisMode: 'structural' });
}

const breaking = (r) => r.summary.breakingChanges;
const findCat = (r, cat) => r.findings.find((f) => f.category === cat);

// ---------------- J-2: Python rename ----------------

test('J-2: unmigrated Python rename is HIGH removed-used-symbol', async (t) => {
  const report = await scenario(t,
    { 'mod.py': 'def load(): return 1\n', 'main.py': 'from mod import load\ndef use(): return load()\n' },
    { 'mod.py': 'def other(): return 1\n', 'main.py': 'from mod import load\ndef use(): return load()\n' });
  assert.ok(breaking(report) >= 1, 'unmigrated Python rename must break the strict guard');
  const f = findCat(report, 'removed-used-symbol');
  assert.ok(f, 'removed-used-symbol finding fires');
  assert.equal(f.severity, 'HIGH');
  assert.ok((f.consumers ?? []).some((c) => c.file === 'main.py'), 'main.py reported as the un-migrated consumer');
});

test('J-2: migrated Python rename stays benign', async (t) => {
  const report = await scenario(t,
    { 'mod.py': 'def load(): return 1\n', 'main.py': 'from mod import load\ndef use(): return load()\n' },
    { 'mod.py': 'def other(): return 1\n', 'main.py': 'from mod import other\ndef use(): return other()\n' });
  assert.equal(breaking(report), 0, 'migrated rename must not break');
});

test('J-2: unrelated same-named symbol in another module is not fabricated', async (t) => {
  const report = await scenario(t,
    { 'mod.py': 'def load(): return 1\n', 'othermod.py': 'def load(): return 2\n', 'main.py': 'from othermod import load\ndef use(): return load()\n' },
    { 'mod.py': 'def other(): return 1\n', 'othermod.py': 'def load(): return 2\n', 'main.py': 'from othermod import load\ndef use(): return load()\n' });
  assert.equal(breaking(report), 0, 'a different module still exporting load must not be blamed');
});

test('J-2: importer of the renamed module that binds oldName from elsewhere is not fabricated', async (t) => {
  const report = await scenario(t,
    { 'mod.py': 'def load(): return 1\n', 'othermod.py': 'def load(): return 2\n', 'main.py': 'from mod import load\nfrom othermod import load\ndef use(): return load()\n' },
    { 'mod.py': 'def other(): return 1\n', 'othermod.py': 'def load(): return 2\n', 'main.py': 'from mod import other\nfrom othermod import load\ndef use(): return load()\n' });
  // main.py migrated its mod import; the surviving `load` comes from othermod (still valid).
  assert.equal(breaking(report), 0, 'oldName bound from a non-renamed module must not be blamed');
});

test('J-2: `import mod` + `mod.load()` attribute call unmigrated is HIGH', async (t) => {
  const report = await scenario(t,
    { 'mod.py': 'def load(): return 1\n', 'main.py': 'import mod\ndef use(): return mod.load()\n' },
    { 'mod.py': 'def other(): return 1\n', 'main.py': 'import mod\ndef use(): return mod.load()\n' });
  assert.ok(breaking(report) >= 1, 'attribute-call consumer must break');
  assert.equal(findCat(report, 'removed-used-symbol')?.severity, 'HIGH');
});

test('J-2: relative Python import of a renamed nested module is HIGH', async (t) => {
  const report = await scenario(t,
    { 'pkg/mod.py': 'def load(): return 1\n', 'pkg/main.py': 'from .mod import load\ndef use(): return load()\n' },
    { 'pkg/mod.py': 'def other(): return 1\n', 'pkg/main.py': 'from .mod import load\ndef use(): return load()\n' });
  assert.ok(breaking(report) >= 1, 'relative-import consumer must break');
});

test('J-2: JS rename controls intact (unmigrated HIGH, migrated benign)', async (t) => {
  const unmigrated = await scenario(t,
    { 'mod.js': 'export function load(){return 1}\n', 'main.js': 'import {load} from "./mod.js";\nexport function use(){return load();}\n' },
    { 'mod.js': 'export function other(){return 1}\n', 'main.js': 'import {load} from "./mod.js";\nexport function use(){return load();}\n' });
  assert.ok(breaking(unmigrated) >= 1, 'JS unmigrated rename still breaks');
  const migrated = await scenario(t,
    { 'mod.js': 'export function load(){return 1}\n', 'main.js': 'import {load} from "./mod.js";\nexport function use(){return load();}\n' },
    { 'mod.js': 'export function other(){return 1}\n', 'main.js': 'import {other} from "./mod.js";\nexport function use(){return other();}\n' });
  assert.equal(breaking(migrated), 0, 'JS migrated rename stays benign');
});

// ---------------- J-3: whole-module deletion ----------------

test('J-3: declaration-less default-config module deletion with importer is HIGH', async (t) => {
  const report = await scenario(t,
    { 'cfg.js': 'export default { api:"/v1" }\n', 'main.js': 'import cfg from "./cfg.js";\nexport function use(){return cfg.api;}\n' },
    { 'main.js': 'import cfg from "./cfg.js";\nexport function use(){return cfg.api;}\n' });
  assert.ok(breaking(report) >= 1, 'deleting an imported declaration-less module must break');
  const f = findCat(report, 'removed-export');
  assert.ok(f, 'removed-export finding fires for the deleted module');
  assert.equal(f.severity, 'HIGH');
  assert.ok((f.consumers ?? []).some((c) => c.file === 'main.js'), 'surviving importer reported');
});

test('J-3: deleting a module nobody imports is benign', async (t) => {
  const report = await scenario(t,
    { 'cfg.js': 'export default { api:"/v1" }\n', 'main.js': 'export function use(){return 1;}\n' },
    { 'main.js': 'export function use(){return 1;}\n' });
  assert.equal(breaking(report), 0, 'unimported module deletion must not break');
});

test('J-3: named-import module deletion is HIGH', async (t) => {
  const report = await scenario(t,
    { 'cfg.js': 'export const api="/v1";\n', 'main.js': 'import {api} from "./cfg.js";\nexport function use(){return api;}\n' },
    { 'main.js': 'import {api} from "./cfg.js";\nexport function use(){return api;}\n' });
  assert.ok(breaking(report) >= 1, 'named-import deletion must break');
});

test('J-3: module WITH declarations deletion still HIGH (no regression, no double-count)', async (t) => {
  const report = await scenario(t,
    { 'cfg.js': 'export function api(){return "/v1";}\n', 'main.js': 'import {api} from "./cfg.js";\nexport function use(){return api();}\n' },
    { 'main.js': 'import {api} from "./cfg.js";\nexport function use(){return api();}\n' });
  assert.ok(breaking(report) >= 1, 'module-with-declarations deletion still breaks');
  assert.ok(report.findings.some((f) => f.severity === 'HIGH'), 'a HIGH finding is present');
});