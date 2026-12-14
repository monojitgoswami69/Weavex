// Cycle-K regression tests for K-1/K-2/K-3 (regressions from the J-2/J-3 fixes that
// FABRICATED HIGH breaks) and K-4 (a pre-existing Python parity gap in the deleted-module
// check). Guiding principle: the AFTER graph's RESOLVED imports/calls edges are ground truth;
// a break exists only when a consumer genuinely still depends on the removed/renamed
// symbol/module AND has not migrated.
//
//   K-1: `from mod import other as load` is a valid compat-alias migration (imports the NEW
//        symbol, binds it locally as the old name). Only n.name (imported symbol), not
//        n.asname (local alias), determines whether the old symbol is still imported.
//   K-2: an unrelated module sharing the renamed module's base name (a/util.py vs b/util.py)
//        must not be blamed; target by full module-path resolution, not a last-segment match.
//   K-3: a deleted module whose specifier still resolves to a SURVIVING alternative in AFTER
//        (.js->.ts mapping, directory index) is NOT a break.
//   K-4: a declaration-less Python module deleted while a surviving importer no longer
//        resolves it IS a break (ModuleNotFoundError), parity with the JS J-3 check.
//
// The J-2/J-3 legitimate-break tests and the I-DIFF-01/E/F/G/H-DIFF batteries stay green.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { analyzeChangeReport } from '../src/change-intelligence.mjs';

function makeRepo(t) {
  const root = mkdtempSync(join(tmpdir(), 'weavex-cycle-k-ci-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q');
  git('config', 'user.email', 'cycle-k@example.invalid');
  git('config', 'user.name', 'Cycle K');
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

// ---------------- K-1: Python compat-alias rename ----------------

test('K-1: compat-alias migration `from mod import other as load` is benign', async (t) => {
  const report = await scenario(t,
    { 'mod.py': 'def load(): return 1\n', 'main.py': 'from mod import load\ndef use(): return load()\n' },
    { 'mod.py': 'def other(): return 1\n', 'main.py': 'from mod import other as load\ndef use(): return load()\n' });
  assert.equal(breaking(report), 0, 'importing the NEW symbol under the old local alias is a valid migration');
});

test('K-1: unmigrated Python rename is still HIGH removed-used-symbol', async (t) => {
  const report = await scenario(t,
    { 'mod.py': 'def load(): return 1\n', 'main.py': 'from mod import load\ndef use(): return load()\n' },
    { 'mod.py': 'def other(): return 1\n', 'main.py': 'from mod import load\ndef use(): return load()\n' });
  assert.ok(breaking(report) >= 1, 'still importing the gone old symbol must break');
  assert.equal(findCat(report, 'removed-used-symbol')?.severity, 'HIGH');
});

test('K-1: aliasing the OLD symbol (`from mod import load as x`) is still HIGH', async (t) => {
  const report = await scenario(t,
    { 'mod.py': 'def load(): return 1\n', 'main.py': 'from mod import load as x\ndef use(): return x()\n' },
    { 'mod.py': 'def other(): return 1\n', 'main.py': 'from mod import load as x\ndef use(): return x()\n' });
  assert.ok(breaking(report) >= 1, 'the imported symbol is still the gone old name regardless of local alias');
});

test('K-1: JS compat-alias control `import {other as load}` is benign (parity)', async (t) => {
  const report = await scenario(t,
    { 'mod.js': 'export function load(){return 1}\n', 'main.js': 'import {load} from "./mod.js";\nexport function use(){return load();}\n' },
    { 'mod.js': 'export function other(){return 1}\n', 'main.js': 'import {other as load} from "./mod.js";\nexport function use(){return load();}\n' });
  assert.equal(breaking(report), 0, 'JS compat-alias migration stays benign');
});

// ---------------- K-2: same-base-name different-package ----------------

test('K-2: surviving oldName import from a different same-base-name package is benign', async (t) => {
  const report = await scenario(t,
    { 'a/util.py': 'def load(): return 1\n', 'b/util.py': 'def load(): return 2\n', 'main.py': 'from a.util import load\nfrom b.util import load as bl\ndef use(): return load() + bl()\n' },
    { 'a/util.py': 'def other(): return 1\n', 'b/util.py': 'def load(): return 2\n', 'main.py': 'from a.util import other\nfrom b.util import load as bl\ndef use(): return other() + bl()\n' });
  assert.equal(breaking(report), 0, 'consumer migrated its a.util import; surviving load comes from b.util which still defines it');
});

test('K-2: genuine unmigrated import from the renamed package is still HIGH', async (t) => {
  const report = await scenario(t,
    { 'a/util.py': 'def load(): return 1\n', 'b/util.py': 'def load(): return 2\n', 'main.py': 'from a.util import load\nfrom b.util import load as bl\ndef use(): return load() + bl()\n' },
    { 'a/util.py': 'def other(): return 1\n', 'b/util.py': 'def load(): return 2\n', 'main.py': 'from a.util import load\nfrom b.util import load as bl\ndef use(): return load() + bl()\n' });
  assert.ok(breaking(report) >= 1, 'still importing a.util.load (gone) must break');
  assert.equal(findCat(report, 'removed-used-symbol')?.severity, 'HIGH');
});

// ---------------- K-3: deleted module with a surviving alternative ----------------

test('K-3: .js->.ts migration (deleted util.js, surviving util.ts) is benign', async (t) => {
  const report = await scenario(t,
    { 'util.ts': 'export const api="/v2";\n', 'util.js': 'export const api="/v1";\n', 'main.ts': 'import {api} from "./util.js";\nexport function use(){return api;}\n' },
    { 'util.ts': 'export const api="/v2";\n', 'main.ts': 'import {api} from "./util.js";\nexport function use(){return api;}\n' });
  assert.equal(breaking(report), 0, '"./util.js" still resolves to surviving util.ts in AFTER');
});

test('K-3: directory-index alternative (deleted util.js, surviving util/index.js) is benign', async (t) => {
  const report = await scenario(t,
    { 'util.js': 'export const api="/v1";\n', 'util/index.js': 'export const api="/v2";\n', 'main.js': 'import {api} from "./util";\nexport function use(){return api;}\n' },
    { 'util/index.js': 'export const api="/v2";\n', 'main.js': 'import {api} from "./util";\nexport function use(){return api;}\n' });
  assert.equal(breaking(report), 0, '"./util" still resolves to surviving util/index.js in AFTER');
});

test('K-3: genuine deletion with no surviving alternative is still HIGH', async (t) => {
  const report = await scenario(t,
    { 'util.js': 'export const api="/v1";\n', 'main.js': 'import {api} from "./util.js";\nexport function use(){return api;}\n' },
    { 'main.js': 'import {api} from "./util.js";\nexport function use(){return api;}\n' });
  assert.ok(breaking(report) >= 1, 'no surviving alternative -> real module-not-found break');
  assert.equal(findCat(report, 'removed-export')?.severity, 'HIGH');
});

// ---------------- K-4: declaration-less Python module deletion ----------------

test('K-4: declaration-less Python module deletion with importer is HIGH', async (t) => {
  const report = await scenario(t,
    { 'cfg.py': 'VALUE = 42\n', 'main.py': 'import cfg\ndef use(): return cfg.VALUE\n' },
    { 'main.py': 'import cfg\ndef use(): return cfg.VALUE\n' });
  assert.ok(breaking(report) >= 1, 'deleting an imported constants-only .py module must break (ModuleNotFoundError)');
  const f = findCat(report, 'removed-export');
  assert.ok(f, 'removed-export finding fires for the deleted Python module');
  assert.equal(f.severity, 'HIGH');
  assert.ok((f.consumers ?? []).some((c) => c.file === 'main.py'), 'surviving importer reported');
});

test('K-4: Python from-import module deletion is HIGH', async (t) => {
  const report = await scenario(t,
    { 'cfg.py': 'VALUE = 42\n', 'main.py': 'from cfg import VALUE\ndef use(): return VALUE\n' },
    { 'main.py': 'from cfg import VALUE\ndef use(): return VALUE\n' });
  assert.ok(breaking(report) >= 1, 'from-import of a deleted module must break');
});

test('K-4: deleting a Python module nobody imports is benign', async (t) => {
  const report = await scenario(t,
    { 'cfg.py': 'VALUE = 42\n', 'main.py': 'def use(): return 1\n' },
    { 'main.py': 'def use(): return 1\n' });
  assert.equal(breaking(report), 0, 'unimported module deletion must not break');
});

test('K-4: Python module WITH declarations deletion still HIGH (no regression, no double-count)', async (t) => {
  const report = await scenario(t,
    { 'cfg.py': 'def api():\n    return "/v1"\n', 'main.py': 'from cfg import api\ndef use(): return api()\n' },
    { 'main.py': 'from cfg import api\ndef use(): return api()\n' });
  assert.ok(breaking(report) >= 1, 'module-with-declarations deletion still breaks');
  assert.ok(report.findings.some((f) => f.severity === 'HIGH'), 'a HIGH finding is present');
});

test('K-4: Python package alternative survives (cfg.py -> cfg/__init__.py) is benign', async (t) => {
  const report = await scenario(t,
    { 'cfg.py': 'VALUE = 42\n', 'main.py': 'import cfg\ndef use(): return cfg.VALUE\n' },
    { 'cfg/__init__.py': 'VALUE = 43\n', 'main.py': 'import cfg\ndef use(): return cfg.VALUE\n' });
  assert.equal(breaking(report), 0, '`import cfg` still resolves to surviving cfg/__init__.py');
});

test('K-4: migrated Python importer (removed the import) is benign', async (t) => {
  const report = await scenario(t,
    { 'cfg.py': 'VALUE = 42\n', 'main.py': 'import cfg\ndef use(): return cfg.VALUE\n' },
    { 'main.py': 'def use(): return 42\n' });
  assert.equal(breaking(report), 0, 'importer no longer depends on the deleted module');
});