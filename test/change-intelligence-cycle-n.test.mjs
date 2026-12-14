// Cycle-N regression tests for two HIGH findings in change-intelligence.mjs:
//
//   N-ST-01 (NEW hiding vector, pre-existing): a CJS require() importer of a deleted
//     DECLARATION-LESS module was invisible to the strict guard. The J-3 deleted-module JS loop
//     discovered importers only from afterSigs.importedNamesByFile, which extractJsDeclSignatureMap
//     populates from ESM import declarations ONLY — never require(). Ground truth exists but was
//     ignored: the analyzer emits a BEFORE imports edge file:app.js -> file:mod.js AND
//     _fileFacts['app.js'].js.imports=[{source:'./mod', cjs:true, …}]. Fix: a CJS require() pass
//     mirrors the Python deletion branch — BEFORE edge confirms the importer targeted the deleted
//     module; AFTER resolution via resolveJsModuleTarget; require() binds the whole module.exports
//     so a surviving alternative module satisfies it (existence). ESM J-3 unchanged; no double-count.
//
//   N-ST-02 (UPGRADED from the cycle-M disclosed below-bar candidate; pre-existing): the
//     removal-context assignment alias fabricated a break. mod.py REMOVES def load and adds
//     `import other` + `load = other.fetch` (compat alias, no local rename); consumer mod.load() /
//     `from mod import load` still works at runtime, yet the removed-used check fired HIGH because
//     it never consulted varAssignments/callableAliases (M-ST-02 fixed ONLY the rename path). Fix:
//     the removed-used path consults pyProvidesNameViaAlias (top-level target===name, !scope) for
//     PYTHON files only — JS removed-used is byte-for-byte unaffected (a .js file has no Python meta).
//
// All B–M batteries stay green (no fabrication/hiding/double-count, JS rename byte-for-byte,
// L-6 fresh+persisted parity, M-ST-01 survivor matrix, M-ST-02 rename matrix). Analyzer ground truth.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { analyze } from '../src/analyze.mjs';
import { buildChangeReport, analyzeChangeReport } from '../src/change-intelligence.mjs';
import { initStore, openStore } from '../src/store.mjs';

const breaking = (r) => r.summary.breakingChanges;
const findCat = (r, cat) => r.findings.find((f) => f.category === cat);
const findId = (r, id) => r.findings.find((f) => f.id === id);

function makeRepo(t) {
  const root = mkdtempSync(join(tmpdir(), 'weavex-cycle-n-ci-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q');
  git('config', 'user.email', 'cycle-n@example.invalid');
  git('config', 'user.name', 'Cycle N');
  git('config', 'commit.gpgSign', 'false');
  writeFileSync(join(root, 'package.json'), '{}\n');
  return { root, git };
}

async function scenario(t, before, after) {
  const { root, git } = makeRepo(t);
  for (const [f, c] of Object.entries(before)) { mkdirSync(dirname(join(root, f)), { recursive: true }); writeFileSync(join(root, f), c); }
  git('add', '.'); git('commit', '-qm', 'base');
  for (const f of Object.keys(before)) if (!Object.hasOwn(after, f)) rmSync(join(root, f), { force: true });
  for (const [f, c] of Object.entries(after)) { mkdirSync(dirname(join(root, f)), { recursive: true }); writeFileSync(join(root, f), c); }
  return analyzeChangeReport({ root, base: 'HEAD', target: 'WORKTREE', analysisMode: 'structural' });
}

async function persistedPair(t, before, after) {
  const dir = mkdtempSync(join(tmpdir(), 'weavex-cycle-n-persist-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  initStore(dir);
  const store = openStore(dir);
  const bg = await analyze(before, null, null, { analysisMode: 'structural' });
  const ag = await analyze(after, null, null, { analysisMode: 'structural' });
  const fresh = buildChangeReport({ beforeGraph: bg, afterGraph: ag, beforeFiles: before, afterFiles: after });
  store.save('HEAD', bg); store.save('WORKTREE', ag);
  const persisted = buildChangeReport({ beforeGraph: store.load('HEAD'), afterGraph: store.load('WORKTREE'), beforeFiles: before, afterFiles: after });
  store.close();
  return { fresh, persisted };
}

const CJS_APP = 'const { API_URL } = require("./mod");\nmodule.exports = { API_URL };';
const CJS_MOD = 'module.exports = { API_URL: "http://x" };';

// ---------------- N-ST-01: CJS require() importer of deleted declaration-less module ----------------

test('N-ST-01: CJS require() of deleted declaration-less module is HIGH', async (t) => {
  const report = await scenario(t, { 'mod.js': CJS_MOD, 'app.js': CJS_APP }, { 'app.js': CJS_APP });
  assert.ok(breaking(report) >= 1, 'runtime require("./mod") -> Cannot find module');
  const f = findId(report, 'module:removed:mod.js');
  assert.ok(f, 'module:removed finding for the deleted CJS module');
  assert.equal(f.severity, 'HIGH');
  assert.equal(f.category, 'removed-export');
});

test('N-ST-01: CJS require() deletion HIGH fresh==persisted parity', async (t) => {
  const { fresh, persisted } = await persistedPair(t, { 'mod.js': CJS_MOD, 'app.js': CJS_APP }, { 'app.js': CJS_APP });
  assert.ok(breaking(fresh) >= 1);
  assert.equal(breaking(persisted), breaking(fresh), 'js.imports cjs facts survive the store (L-6)');
  assert.ok(findId(persisted, 'module:removed:mod.js'));
});

test('N-ST-01: ESM import of deleted declaration-less module is HIGH (J-3 control)', async (t) => {
  const report = await scenario(t,
    { 'mod.js': 'export const API_URL = "http://x";', 'app.mjs': 'import { API_URL } from "./mod.js";\nexport const u = API_URL;' },
    { 'app.mjs': 'import { API_URL } from "./mod.js";\nexport const u = API_URL;' });
  assert.ok(breaking(report) >= 1, 'ESM J-3 path still works');
  assert.ok(findId(report, 'module:removed:mod.js'));
});

test('N-ST-01: deleted module WITH declarations -> removed-used HIGH, no double-count', async (t) => {
  const report = await scenario(t,
    { 'mod.js': 'export function api(){return 1;}', 'app.js': 'import {api} from "./mod.js";\nexport function use(){return api();}' },
    { 'app.js': 'import {api} from "./mod.js";\nexport function use(){return api();}' });
  assert.ok(breaking(report) >= 1);
  assert.equal(findCat(report, 'removed-used-symbol')?.severity, 'HIGH', 'removed-used covers the declaration');
  assert.equal(findId(report, 'module:removed:mod.js'), undefined, 'no module:removed double-count');
});

test('N-ST-01: nobody imports the deleted module -> benign', async (t) => {
  const report = await scenario(t,
    { 'mod.js': CJS_MOD, 'app.js': 'module.exports = { x: 1 };' },
    { 'app.js': 'module.exports = { x: 1 };' });
  assert.equal(breaking(report), 0, 'no surviving importer -> benign deletion');
});

test('N-ST-01: require() still resolves to a surviving alternative -> benign', async (t) => {
  const report = await scenario(t,
    { 'mod.js': CJS_MOD, 'app.js': CJS_APP },
    { 'mod.cjs': 'module.exports = { API_URL: "http://y" };', 'app.js': CJS_APP });
  assert.equal(breaking(report), 0, 'require("./mod") resolves to mod.cjs (module exists)');
});

test('N-ST-01: migrated importer (require removed in AFTER) -> benign', async (t) => {
  const report = await scenario(t,
    { 'mod.js': CJS_MOD, 'app.js': CJS_APP },
    { 'app.js': 'module.exports = { API_URL: "http://y" };' });
  assert.equal(breaking(report), 0, 'importer no longer requires the deleted module');
});

test('N-ST-01: migrated importer (require source changed) -> benign', async (t) => {
  const report = await scenario(t,
    { 'mod.js': CJS_MOD, 'mod2.js': 'module.exports = { API_URL: "http://z" };', 'app.js': CJS_APP },
    { 'mod2.js': 'module.exports = { API_URL: "http://z" };', 'app.js': 'const { API_URL } = require("./mod2");\nmodule.exports = { API_URL };' });
  assert.equal(breaking(report), 0, 'require now targets a surviving module');
});

test('N-ST-01: two CJS importers -> single module:removed finding (no double-count)', async (t) => {
  const report = await scenario(t,
    { 'mod.js': CJS_MOD, 'a.js': 'const { API_URL } = require("./mod");\nmodule.exports={API_URL};', 'b.js': 'const m = require("./mod");\nmodule.exports={m};' },
    { 'a.js': 'const { API_URL } = require("./mod");\nmodule.exports={API_URL};', 'b.js': 'const m = require("./mod");\nmodule.exports={m};' });
  assert.equal(breaking(report), 1, 'one finding for the deleted module');
  assert.equal(report.findings.filter((f) => f.id === 'module:removed:mod.js').length, 1);
  assert.equal(findId(report, 'module:removed:mod.js').consumers.length, 2, 'both importers listed once');
});

// ---------------- N-ST-02: removal-context assignment-alias compat ----------------

const PY_CONS = 'from pkg import mod\n\ndef use():\n    return mod.load()';
const PY_FROM_SYM = 'from mod import load\ndef use(): return load()';

test('N-ST-02: removal-context from-of-module chain alias (load = other.fetch) is benign', async (t) => {
  const report = await scenario(t,
    { 'pkg/__init__.py': '', 'pkg/mod.py': 'def load():\n    return 1', 'other.py': 'def fetch():\n    return 1', 'consumer.py': PY_CONS },
    { 'pkg/__init__.py': '', 'pkg/mod.py': 'import other\n\nload = other.fetch', 'other.py': 'def fetch():\n    return 1', 'consumer.py': PY_CONS });
  assert.equal(breaking(report), 0, 'mod.load still resolves via the top-level assignment alias');
});

test('N-ST-02: removal-context from-of-symbol chain alias (load = other.fetch) is benign', async (t) => {
  const report = await scenario(t,
    { 'mod.py': 'def load():\n    return 1', 'other.py': 'def fetch():\n    return 1', 'main.py': PY_FROM_SYM },
    { 'mod.py': 'import other\n\nload = other.fetch', 'other.py': 'def fetch():\n    return 1', 'main.py': PY_FROM_SYM });
  assert.equal(breaking(report), 0, 'from mod import load still resolves via the assignment alias');
});

test('N-ST-02: local assignment alias (load = renamed) is benign', async (t) => {
  const report = await scenario(t,
    { 'pkg/__init__.py': '', 'pkg/mod.py': 'def load():\n    return 1', 'consumer.py': PY_CONS },
    { 'pkg/__init__.py': '', 'pkg/mod.py': 'def renamed():\n    return 1\n\nload = renamed', 'consumer.py': PY_CONS });
  assert.equal(breaking(report), 0, 'oldName provided via top-level assignment alias');
});

test('N-ST-02: genuine removed-used (function truly gone, no alias) is HIGH', async (t) => {
  const report = await scenario(t,
    { 'mod.py': 'def load():\n    return 1', 'main.py': PY_FROM_SYM },
    { 'mod.py': 'def other():\n    return 1', 'main.py': PY_FROM_SYM });
  assert.ok(breaking(report) >= 1, 'no alias -> genuine removed-used break');
  assert.equal(findCat(report, 'removed-used-symbol')?.severity, 'HIGH');
});

test('N-ST-02: genuine removed-used HIGH fresh==persisted parity (no hiding)', async (t) => {
  const { fresh, persisted } = await persistedPair(t,
    { 'mod.py': 'def load():\n    return 1', 'main.py': PY_FROM_SYM },
    { 'mod.py': 'def other():\n    return 1', 'main.py': PY_FROM_SYM });
  assert.ok(breaking(fresh) >= 1);
  assert.equal(breaking(persisted), breaking(fresh));
});

test('N-ST-02: removal-context alias fresh==persisted parity (benign)', async (t) => {
  const { fresh, persisted } = await persistedPair(t,
    { 'pkg/__init__.py': '', 'pkg/mod.py': 'def load():\n    return 1', 'other.py': 'def fetch():\n    return 1', 'consumer.py': PY_CONS },
    { 'pkg/__init__.py': '', 'pkg/mod.py': 'import other\n\nload = other.fetch', 'other.py': 'def fetch():\n    return 1', 'consumer.py': PY_CONS });
  assert.equal(breaking(fresh), 0);
  assert.equal(breaking(persisted), breaking(fresh), 'varAssignments ground truth survives the store');
});

test('N-ST-02: JS removed-used control stays HIGH (byte-for-byte, Python-only guard)', async (t) => {
  const report = await scenario(t,
    { 'mod.js': 'export function api(){return 1;}', 'app.js': 'import {api} from "./mod.js";\nexport function use(){return api();}' },
    { 'mod.js': 'export const unrelated = 1;', 'app.js': 'import {api} from "./mod.js";\nexport function use(){return api();}' });
  assert.ok(breaking(report) >= 1, 'JS removed-used unaffected by the Python-only alias guard');
  assert.equal(findCat(report, 'removed-used-symbol')?.severity, 'HIGH');
});