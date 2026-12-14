// Cycle-L regression tests for L-1/L-2 (regressions from the K fixes that HID breaks) and
// L-3 (a residual K-4 gap). Root-cause fix: drive the Python rename-consumer scan and the
// deleted-module pass from the ANALYZER'S RESOLVED GROUND TRUTH — `_pythonMeta[file].imports`
// carries resolvedFile on the entry AND on names-as-modules (`from pkg import mod`), and the
// analyzer creates resolved imports edges — instead of heuristic imp.module re-resolution.
//
//   L-1: the K-3 AFTER-survivor guard suppressed a deleted-module break whenever the specifier
//        resolved to a surviving file, without checking the survivor PROVIDES the imported
//        binding. A .js->.ts / dir-index / .jsx->.tsx migration that DROPS the default/named
//        export leaves the consumer broken at runtime. Fix: require the survivor to export the
//        imported binding (default/named) via the AFTER export surface.
//   L-2: K-2 gated the attribute-call path on imp.kind==='import' and the from-import path on
//        imported-SYMBOL name only, dropping from-import-of-MODULE (`from pkg import mod` +
//        mod.oldName()). Fix: names[].resolvedFile === renamed module identifies a module
//        binding; flag attribute calls using the real local alias.
//   L-3: the K-4 deletion pass resolved only imp.module, never names-as-modules, so deleting a
//        declaration-less module imported via `from pkg import cfg` stayed hidden. Fix: use
//        BEFORE/AFTER resolvedFile on entries/names to confirm the import targeted the deleted
//        module and no longer resolves to a survivor.
//
// All B–K change-intel batteries stay green (no fabrication, no hiding, no double-count, JS
// rename byte-for-byte). The disclosed below-bar P4 exotic PEP-420 namespace case is unchanged.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { analyzeChangeReport } from '../src/change-intelligence.mjs';

function makeRepo(t) {
  const root = mkdtempSync(join(tmpdir(), 'weavex-cycle-l-ci-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q');
  git('config', 'user.email', 'cycle-l@example.invalid');
  git('config', 'user.name', 'Cycle L');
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
const highCount = (r) => r.findings.filter((f) => f.severity === 'HIGH' || f.severity === 'CRITICAL').length;
const findCat = (r, cat) => r.findings.find((f) => f.category === cat);

const USE_DEFAULT = 'import config from "./config.js";\nexport function use(){return config.api;}\n';

// ---------------- L-1: deleted module whose surviving alternative DROPS the binding ----------------

test('L-1: .js->.ts migration dropping the default export is HIGH', async (t) => {
  const report = await scenario(t,
    { 'config.js': 'export default {api:"/v1"};\n', 'main.js': USE_DEFAULT },
    { 'config.ts': 'export const api="/v2";\n', 'main.js': USE_DEFAULT });
  assert.ok(breaking(report) >= 1, 'surviving config.ts has no default export -> ESM link error');
  assert.equal(findCat(report, 'removed-export')?.severity, 'HIGH');
});

test('L-1: dir-index alternative dropping the named export is HIGH', async (t) => {
  const use = 'import {api} from "./util";\nexport function use(){return api;}\n';
  const report = await scenario(t,
    { 'util.js': 'export const api="/v1";\n', 'util/index.js': 'export const other="/v2";\n', 'main.js': use },
    { 'util/index.js': 'export const other="/v2";\n', 'main.js': use });
  assert.ok(breaking(report) >= 1, 'surviving util/index.js does not provide named export api');
});

test('L-1: .jsx->.tsx migration dropping the default export is HIGH', async (t) => {
  const use = 'import C from "./comp.jsx";\nexport function use(){return C();}\n';
  const report = await scenario(t,
    { 'comp.jsx': 'export default function C(){return null;}\n', 'main.jsx': use },
    { 'comp.tsx': 'export const C=()=>null;\n', 'main.jsx': use });
  assert.ok(breaking(report) >= 1, 'surviving comp.tsx has no default export');
});

test('L-1: benign same-surface default migration (.js->.ts keeps default) is 0', async (t) => {
  const report = await scenario(t,
    { 'config.js': 'export default {api:"/v1"};\n', 'main.js': USE_DEFAULT },
    { 'config.ts': 'export default {api:"/v2"};\n', 'main.js': USE_DEFAULT });
  assert.equal(breaking(report), 0, 'survivor provides the default export -> benign migration');
});

test('L-1: benign same-surface named migration (.js->.ts keeps named) is 0', async (t) => {
  const use = 'import {api} from "./util.js";\nexport function use(){return api;}\n';
  const report = await scenario(t,
    { 'util.js': 'export const api="/v1";\n', 'main.js': use },
    { 'util.ts': 'export const api="/v2";\n', 'main.js': use });
  assert.equal(breaking(report), 0, 'survivor provides the named export -> benign migration');
});

test('L-1: genuine deletion with no surviving alternative is HIGH', async (t) => {
  const report = await scenario(t,
    { 'config.js': 'export default {api:"/v1"};\n', 'main.js': USE_DEFAULT },
    { 'main.js': USE_DEFAULT });
  assert.ok(breaking(report) >= 1, 'no survivor -> real module-not-found break');
});

test('L-1: cross-package module deletion is HIGH', async (t) => {
  const use = 'import {api} from "../a/util.js";\nexport function use(){return api();}\n';
  const report = await scenario(t,
    { 'packages/a/util.js': 'export function api(){return 1;}\n', 'packages/b/main.js': use },
    { 'packages/b/main.js': use });
  assert.ok(breaking(report) >= 1, 'cross-package deletion still breaks the surviving importer');
});

// ---------------- L-2: from-import-of-MODULE rename consumers ----------------

test('L-2: from-import-of-module rename (`from pkg import mod` + mod.load()) is HIGH', async (t) => {
  const report = await scenario(t,
    { 'pkg/mod.py': 'def load(): return 1\n', 'main.py': 'from pkg import mod\ndef use(): return mod.load()\n' },
    { 'pkg/mod.py': 'def other(): return 1\n', 'main.py': 'from pkg import mod\ndef use(): return mod.load()\n' });
  assert.ok(breaking(report) >= 1, 'module binding mod still calls the renamed-away load');
  assert.equal(findCat(report, 'removed-used-symbol')?.severity, 'HIGH');
});

test('L-2: relative from-import-of-module (`from . import mod`) rename is HIGH', async (t) => {
  const report = await scenario(t,
    { 'pkg/mod.py': 'def load(): return 1\n', 'pkg/main.py': 'from . import mod\ndef use(): return mod.load()\n' },
    { 'pkg/mod.py': 'def other(): return 1\n', 'pkg/main.py': 'from . import mod\ndef use(): return mod.load()\n' });
  assert.ok(breaking(report) >= 1, 'relative module binding still calls the old name');
});

test('L-2: nested from-import-of-module (`from a.b import mod`) rename is HIGH', async (t) => {
  const report = await scenario(t,
    { 'a/b/mod.py': 'def load(): return 1\n', 'main.py': 'from a.b import mod\ndef use(): return mod.load()\n' },
    { 'a/b/mod.py': 'def other(): return 1\n', 'main.py': 'from a.b import mod\ndef use(): return mod.load()\n' });
  assert.ok(breaking(report) >= 1, 'nested module binding still calls the old name');
});

test('L-2: `import mod as m` + m.load() rename is HIGH (K-2 improvement kept)', async (t) => {
  const report = await scenario(t,
    { 'mod.py': 'def load(): return 1\n', 'main.py': 'import mod as m\ndef use(): return m.load()\n' },
    { 'mod.py': 'def other(): return 1\n', 'main.py': 'import mod as m\ndef use(): return m.load()\n' });
  assert.ok(breaking(report) >= 1, 'aliased module import still calls the old name');
});

test('L-2: compat-alias migration (`from mod import other as load`) is benign', async (t) => {
  const report = await scenario(t,
    { 'mod.py': 'def load(): return 1\n', 'main.py': 'from mod import load\ndef use(): return load()\n' },
    { 'mod.py': 'def other(): return 1\n', 'main.py': 'from mod import other as load\ndef use(): return load()\n' });
  assert.equal(breaking(report), 0, 'imports the NEW symbol under the old local alias');
});

test('L-2: unmigrated from-import-of-symbol (`from mod import load`) is HIGH', async (t) => {
  const report = await scenario(t,
    { 'mod.py': 'def load(): return 1\n', 'main.py': 'from mod import load\ndef use(): return load()\n' },
    { 'mod.py': 'def other(): return 1\n', 'main.py': 'from mod import load\ndef use(): return load()\n' });
  assert.ok(breaking(report) >= 1, 'still imports the gone old symbol');
});

test('L-2: same-base-name different-package surviving import is benign', async (t) => {
  const before = { 'a/util.py': 'def load(): return 1\n', 'b/util.py': 'def load(): return 2\n', 'main.py': 'from a.util import load\nfrom b.util import load as bl\ndef use(): return load() + bl()\n' };
  const after = { 'a/util.py': 'def other(): return 1\n', 'b/util.py': 'def load(): return 2\n', 'main.py': 'from a.util import other\nfrom b.util import load as bl\ndef use(): return other() + bl()\n' };
  const report = await scenario(t, before, after);
  assert.equal(breaking(report), 0, 'surviving load comes from b.util which still defines it');
});

// ---------------- L-3: from-import-of-MODULE deletion ----------------

test('L-3: from-import-of-module deletion (`from pkg import cfg`) is HIGH', async (t) => {
  const report = await scenario(t,
    { 'pkg/cfg.py': 'VALUE = 42\n', 'main.py': 'from pkg import cfg\ndef use(): return cfg.VALUE\n' },
    { 'main.py': 'from pkg import cfg\ndef use(): return cfg.VALUE\n' });
  assert.ok(breaking(report) >= 1, 'deleting a module imported via from-import-of-module must break');
  const f = findCat(report, 'removed-export');
  assert.ok(f, 'removed-export finding fires');
  assert.equal(f.severity, 'HIGH');
  assert.ok((f.consumers ?? []).some((c) => c.file === 'main.py'), 'surviving importer reported');
});

test('L-3: relative from-import-of-module deletion (`from . import cfg`) is HIGH', async (t) => {
  const report = await scenario(t,
    { 'pkg/cfg.py': 'VALUE = 42\n', 'pkg/main.py': 'from . import cfg\ndef use(): return cfg.VALUE\n' },
    { 'pkg/main.py': 'from . import cfg\ndef use(): return cfg.VALUE\n' });
  assert.ok(breaking(report) >= 1, 'relative from-import-of-module deletion must break');
});

test('L-3: plain `import cfg` deletion is HIGH', async (t) => {
  const report = await scenario(t,
    { 'cfg.py': 'VALUE = 42\n', 'main.py': 'import cfg\ndef use(): return cfg.VALUE\n' },
    { 'main.py': 'import cfg\ndef use(): return cfg.VALUE\n' });
  assert.ok(breaking(report) >= 1, 'plain import deletion must break');
});

test('L-3: from-import-of-symbol deletion (`from cfg import VALUE`) is HIGH', async (t) => {
  const report = await scenario(t,
    { 'cfg.py': 'VALUE = 42\n', 'main.py': 'from cfg import VALUE\ndef use(): return VALUE\n' },
    { 'main.py': 'from cfg import VALUE\ndef use(): return VALUE\n' });
  assert.ok(breaking(report) >= 1, 'from-import-of-symbol deletion must break');
});

test('L-3: package __init__ alternative survives (from-import-of-module) is benign', async (t) => {
  const report = await scenario(t,
    { 'pkg/cfg.py': 'VALUE = 42\n', 'main.py': 'from pkg import cfg\ndef use(): return cfg.VALUE\n' },
    { 'pkg/cfg/__init__.py': 'VALUE = 43\n', 'main.py': 'from pkg import cfg\ndef use(): return cfg.VALUE\n' });
  assert.equal(breaking(report), 0, '`from pkg import cfg` still resolves to surviving pkg/cfg/__init__.py');
});

test('L-3: module WITH declarations deletion yields exactly one HIGH (no double-count)', async (t) => {
  const report = await scenario(t,
    { 'cfg.py': 'def api():\n    return 1\n', 'main.py': 'from cfg import api\ndef use(): return api()\n' },
    { 'main.py': 'from cfg import api\ndef use(): return api()\n' });
  assert.equal(highCount(report), 1, 'exactly one HIGH finding, no double-count');
});

test('L-3: migrated Python importer (removed the import) is benign', async (t) => {
  const report = await scenario(t,
    { 'pkg/cfg.py': 'VALUE = 42\n', 'main.py': 'from pkg import cfg\ndef use(): return cfg.VALUE\n' },
    { 'main.py': 'def use(): return 42\n' });
  assert.equal(breaking(report), 0, 'importer no longer depends on the deleted module');
});