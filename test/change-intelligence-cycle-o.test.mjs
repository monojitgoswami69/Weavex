// Cycle-O regression tests for three HIGH findings in change-intelligence.mjs:
//
//   O-ST-01 (REGRESSION from N-ST-02): the removal/rename alias gate suppressed removed-used whenever
//     the removed name was still assigned at module top level, WITHOUT validating the assignment
//     TARGET exists. `load = fetch` with fetch deleted (or a typo) raises NameError at import yet was
//     hidden. Fix: pyProvidesNameViaAlias now follows the RHS chain (local def/class, import binding,
//     transitive assignment) with a visited-set and requires it to resolve to a SURVIVING AFTER name;
//     an attribute chain `other.fetch` requires `other` to be a surviving import binding whose resolved
//     target provides `fetch`. Shared by the removal path AND the M-ST-02 rename path. JS unchanged.
//
//   O-ST-02 (pre-existing, N-ST-01 form-parity residual): the CJS deleted-module pass read ONLY
//     js.imports, so bare side-effect require('./mod') (facts.imports) and module.exports=require('./b')
//     (js.reexports) were hidden. Fix: form-agnostic discovery reads js.imports (cjs) OR js.reexports
//     OR facts.imports.
//
//   O-1 (pre-existing): an auth-header-like path segment ('Basic Auth/', 'Token Service/', 'Bearer
//     Utils/') makes sanitizeString redact node ids/edge endpoints (file:Basic [REDACTED]), so gates
//     comparing the INTACT `file:${file}` against redacted edge targets never matched -> CJS/Python
//     deleted-module AND removed-export breaks hidden. Fix: drive discovery from INTACT resolved
//     specifiers / resolvedFile / node.file (which sanitizeSpecifier excludes from the header pattern),
//     mirroring the robust ESM J-3 approach, instead of sanitizable edge-target strings.
//
// All B–N batteries stay green. Analyzer ground truth; no fabrication/hiding/double-count.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { analyze } from '../src/analyze.mjs';
import { buildChangeReport, analyzeChangeReport } from '../src/change-intelligence.mjs';
import { initStore, openStore } from '../src/store.mjs';

const CLI = new URL('../src/cli.mjs', import.meta.url).pathname;
const breaking = (r) => r.summary.breakingChanges;
const findCat = (r, cat) => r.findings.find((f) => f.category === cat);
const findId = (r, id) => r.findings.find((f) => f.id === id);

function makeRepo(t) {
  const root = mkdtempSync(join(tmpdir(), 'weavex-cycle-o-ci-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q');
  git('config', 'user.email', 'cycle-o@example.invalid');
  git('config', 'user.name', 'Cycle O');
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
  const dir = mkdtempSync(join(tmpdir(), 'weavex-cycle-o-persist-'));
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

// Real CLI `check --strict` exit code (the flagship strict guard).
function cliStrict(t, before, after) {
  const { root, git } = makeRepo(t);
  for (const [f, c] of Object.entries(before)) { mkdirSync(dirname(join(root, f)), { recursive: true }); writeFileSync(join(root, f), c); }
  git('add', '.'); git('commit', '-qm', 'base');
  const env = { ...process.env, TERM: 'xterm-256color' }; delete env.NO_COLOR;
  const run = (args) => spawnSync(process.execPath, [CLI, ...args], { cwd: root, encoding: 'utf8', env });
  run(['init']);
  for (const f of Object.keys(before)) if (!Object.hasOwn(after, f)) rmSync(join(root, f), { force: true });
  for (const [f, c] of Object.entries(after)) { mkdirSync(dirname(join(root, f)), { recursive: true }); writeFileSync(join(root, f), c); }
  const res = run(['check', '--strict', '--json']);
  let breakingCount = null;
  try { breakingCount = JSON.parse(res.stdout).summary.breakingChanges; } catch { /* non-JSON */ }
  return { status: res.status, breaking: breakingCount };
}

const MAIN = 'from mod import load\ndef use(): return load()';
const PY_BOTH = { 'mod.py': 'def load():\n    return 1\ndef fetch():\n    return 2', 'main.py': MAIN };

// ---------------- O-ST-01: alias RHS target validation ----------------

test('O-ST-01: broken local alias (load = fetch, fetch deleted) is HIGH', async (t) => {
  const report = await scenario(t, PY_BOTH, { 'mod.py': 'load = fetch', 'main.py': MAIN });
  assert.ok(breaking(report) >= 1, 'fetch does not survive -> NameError at import');
  assert.equal(findCat(report, 'removed-used-symbol')?.severity, 'HIGH');
});

test('O-ST-01: broken local alias HIGH fresh==persisted parity', async (t) => {
  const { fresh, persisted } = await persistedPair(t, PY_BOTH, { 'mod.py': 'load = fetch', 'main.py': MAIN });
  assert.ok(breaking(fresh) >= 1);
  assert.equal(breaking(persisted), breaking(fresh));
});

test('O-ST-01: typo alias (load = fecth) is HIGH', async (t) => {
  const report = await scenario(t, PY_BOTH, { 'mod.py': 'load = fecth', 'main.py': MAIN });
  assert.ok(breaking(report) >= 1, 'typo target does not exist');
});

test('O-ST-01: valid compat alias (fetch survives) is benign', async (t) => {
  const report = await scenario(t, PY_BOTH, { 'mod.py': 'def fetch():\n    return 2\n\nload = fetch', 'main.py': MAIN });
  assert.equal(breaking(report), 0, 'fetch survives -> load resolves');
});

test('O-ST-01: valid compat alias fresh==persisted parity (benign)', async (t) => {
  const { fresh, persisted } = await persistedPair(t, PY_BOTH, { 'mod.py': 'def fetch():\n    return 2\n\nload = fetch', 'main.py': MAIN });
  assert.equal(breaking(fresh), 0);
  assert.equal(breaking(persisted), 0);
});

test('O-ST-01: import alias target-missing (other.fetch, fetch gone) is HIGH', async (t) => {
  const report = await scenario(t, PY_BOTH,
    { 'mod.py': 'import other\n\nload = other.fetch', 'other.py': 'def gone():\n    return 1', 'main.py': MAIN });
  assert.ok(breaking(report) >= 1, 'other survives but fetch does not -> AttributeError');
});

test('O-ST-01: import alias target-survives (other.fetch) is benign', async (t) => {
  const report = await scenario(t, PY_BOTH,
    { 'mod.py': 'import other\n\nload = other.fetch', 'other.py': 'def fetch():\n    return 1', 'main.py': MAIN });
  assert.equal(breaking(report), 0, 'other.fetch resolves');
});

test('O-ST-01: transitive chain terminating in a missing name is HIGH', async (t) => {
  const report = await scenario(t, PY_BOTH,
    { 'mod.py': 'import other\n\nload = other.fetch', 'other.py': 'fetch = missing', 'main.py': MAIN });
  assert.ok(breaking(report) >= 1, 'chain load->other.fetch->missing terminates in a non-existent name');
});

test('O-ST-01: transitive chain terminating in a surviving def is benign', async (t) => {
  const report = await scenario(t, PY_BOTH,
    { 'mod.py': 'import other\n\nload = other.fetch', 'other.py': 'fetch = real\n\ndef real():\n    return 1', 'main.py': MAIN });
  assert.equal(breaking(report), 0, 'chain load->other.fetch->real terminates in a surviving def');
});

test('O-ST-01: genuine no-alias removal is HIGH', async (t) => {
  const report = await scenario(t, PY_BOTH, { 'mod.py': 'def other():\n    return 1', 'main.py': MAIN });
  assert.ok(breaking(report) >= 1);
  assert.equal(findCat(report, 'removed-used-symbol')?.severity, 'HIGH');
});

test('O-ST-01: unrelated alias (h = helper) does not suppress removed load', async (t) => {
  const report = await scenario(t, PY_BOTH, { 'mod.py': 'h = helper', 'main.py': MAIN });
  assert.ok(breaking(report) >= 1, 'the alias is for a different name; load is genuinely removed');
});

test('O-ST-01: nested-scope alias does not provide a module name', async (t) => {
  const report = await scenario(t, PY_BOTH, { 'mod.py': 'def f():\n    load = fetch', 'main.py': MAIN });
  assert.ok(breaking(report) >= 1, 'a function-scoped assignment is not a module-level compat alias');
});

test('O-ST-01: rename-path broken alias (load = gone) is HIGH (shared validated helper)', async (t) => {
  const report = await scenario(t,
    { 'mod.py': 'def load():\n    return 1', 'main.py': MAIN },
    { 'mod.py': 'def fetch():\n    return 1\n\nload = gone', 'main.py': MAIN });
  assert.ok(breaking(report) >= 1, 'M-ST-02 rename gate now validates the alias target too');
});

test('O-ST-01: rename-path valid alias (load = fetch) stays benign', async (t) => {
  const report = await scenario(t,
    { 'mod.py': 'def load():\n    return 1', 'main.py': MAIN },
    { 'mod.py': 'def fetch():\n    return 1\n\nload = fetch', 'main.py': MAIN });
  assert.equal(breaking(report), 0);
});

test('O-ST-01: JS removed-used control stays HIGH (Python-only guard, byte-for-byte)', async (t) => {
  const report = await scenario(t,
    { 'mod.js': 'export function api(){return 1;}', 'app.js': 'import {api} from "./mod.js";\nexport function use(){return api();}' },
    { 'mod.js': 'export const unrelated = 1;', 'app.js': 'import {api} from "./mod.js";\nexport function use(){return api();}' });
  assert.ok(breaking(report) >= 1);
  assert.equal(findCat(report, 'removed-used-symbol')?.severity, 'HIGH');
});

// ---------------- O-ST-02: form-agnostic CJS require discovery ----------------

const CJS_MOD = 'module.exports={A:1};';

test('O-ST-02: bare side-effect require() deletion is HIGH', async (t) => {
  const report = await scenario(t,
    { 'mod.js': CJS_MOD, 'app.js': 'require("./mod");\nmodule.exports={x:1};' },
    { 'app.js': 'require("./mod");\nmodule.exports={x:1};' });
  assert.ok(breaking(report) >= 1, 'bare require -> Cannot find module');
  assert.ok(findId(report, 'module:removed:mod.js'));
});

test('O-ST-02: bare require deletion HIGH fresh==persisted parity', async (t) => {
  const b = { 'mod.js': CJS_MOD, 'app.js': 'require("./mod");\nmodule.exports={x:1};' };
  const a = { 'app.js': 'require("./mod");\nmodule.exports={x:1};' };
  const { fresh, persisted } = await persistedPair(t, b, a);
  assert.ok(breaking(fresh) >= 1);
  assert.equal(breaking(persisted), breaking(fresh));
});

test('O-ST-02: re-export-chain require() deletion is HIGH', async (t) => {
  const report = await scenario(t,
    { 'b.js': CJS_MOD, 'a.js': 'module.exports = require("./b");', 'c.js': 'const a=require("./a");\nmodule.exports={a};' },
    { 'a.js': 'module.exports = require("./b");', 'c.js': 'const a=require("./a");\nmodule.exports={a};' });
  assert.ok(breaking(report) >= 1, 'loading a.js throws -> c.js breaks');
  assert.ok(findId(report, 'module:removed:b.js'));
});

test('O-ST-02: re-export-chain deletion HIGH fresh==persisted parity', async (t) => {
  const b = { 'b.js': CJS_MOD, 'a.js': 'module.exports = require("./b");', 'c.js': 'const a=require("./a");\nmodule.exports={a};' };
  const a = { 'a.js': 'module.exports = require("./b");', 'c.js': 'const a=require("./a");\nmodule.exports={a};' };
  const { fresh, persisted } = await persistedPair(t, b, a);
  assert.ok(breaking(fresh) >= 1);
  assert.equal(breaking(persisted), breaking(fresh));
});

test('O-ST-02: binding-require deletion is HIGH (N-ST-01 control)', async (t) => {
  const app = 'const { API_URL } = require("./mod");\nmodule.exports = { API_URL };';
  const report = await scenario(t, { 'mod.js': 'module.exports={API_URL:1};', 'app.js': app }, { 'app.js': app });
  assert.ok(breaking(report) >= 1);
  assert.ok(findId(report, 'module:removed:mod.js'));
});

test('O-ST-02: nobody imports the deleted module -> benign', async (t) => {
  const report = await scenario(t, { 'mod.js': CJS_MOD, 'app.js': 'module.exports={x:1};' }, { 'app.js': 'module.exports={x:1};' });
  assert.equal(breaking(report), 0);
});

test('O-ST-02: migrated importer (require removed) -> benign', async (t) => {
  const report = await scenario(t,
    { 'mod.js': CJS_MOD, 'app.js': 'require("./mod");\nmodule.exports={x:1};' },
    { 'app.js': 'module.exports={x:1};' });
  assert.equal(breaking(report), 0);
});

test('O-ST-02: require still resolves to a surviving alternative -> benign', async (t) => {
  const report = await scenario(t,
    { 'mod.js': CJS_MOD, 'app.js': 'require("./mod");\nmodule.exports={x:1};' },
    { 'mod.cjs': 'module.exports={A:2};', 'app.js': 'require("./mod");\nmodule.exports={x:1};' });
  assert.equal(breaking(report), 0, 'extensionless require probes .cjs');
});

test('O-ST-02: overlapping require forms -> single module:removed (no double-count)', async (t) => {
  const app = 'require("./mod");\nconst {A}=require("./mod");\nmodule.exports={A};';
  const report = await scenario(t, { 'mod.js': CJS_MOD, 'app.js': app }, { 'app.js': app });
  assert.equal(breaking(report), 1);
  assert.equal(report.findings.filter((f) => f.id === 'module:removed:mod.js').length, 1);
});

// ---------------- O-1: auth-path sanitization robustness ----------------

const AUTH_APP = 'const { API } = require("./Basic Auth/cjsmod");\nmodule.exports = { API };';
const AUTH_BEFORE = { 'Basic Auth/cjsmod.js': 'module.exports = { API: 1 };', 'app.js': AUTH_APP };

test('O-1: auth-path (Basic Auth/) CJS require deletion is HIGH', async (t) => {
  const report = await scenario(t, AUTH_BEFORE, { 'app.js': AUTH_APP });
  assert.ok(breaking(report) >= 1, 'redacted edge target must not hide the break');
  assert.ok(findId(report, 'module:removed:Basic Auth/cjsmod.js'));
});

test('O-1: auth-path CJS deletion HIGH fresh==persisted parity', async (t) => {
  const { fresh, persisted } = await persistedPair(t, AUTH_BEFORE, { 'app.js': AUTH_APP });
  assert.ok(breaking(fresh) >= 1);
  assert.equal(breaking(persisted), breaking(fresh));
});

test('O-1: auth-path CJS deletion blocks CLI check --strict (exit 1)', (t) => {
  const { status, breaking: bc } = cliStrict(t, AUTH_BEFORE, { 'app.js': AUTH_APP });
  assert.equal(status, 1, 'strict guard must fail the breaking commit');
  assert.ok(bc >= 1);
});

test('O-1: Token Service/ path variant is HIGH', async (t) => {
  const app = 'const { API } = require("./Token Service/cjsmod");\nmodule.exports = { API };';
  const report = await scenario(t, { 'Token Service/cjsmod.js': 'module.exports = { API: 1 };', 'app.js': app }, { 'app.js': app });
  assert.ok(breaking(report) >= 1);
});

test('O-1: Bearer Utils/ path variant is HIGH', async (t) => {
  const app = 'const { API } = require("./Bearer Utils/cjsmod");\nmodule.exports = { API };';
  const report = await scenario(t, { 'Bearer Utils/cjsmod.js': 'module.exports = { API: 1 };', 'app.js': app }, { 'app.js': app });
  assert.ok(breaking(report) >= 1);
});

test('O-1: non-auth require deletion control is HIGH', async (t) => {
  const app = 'const { API } = require("./mod");\nmodule.exports = { API };';
  const report = await scenario(t, { 'mod.js': 'module.exports = { API: 1 };', 'app.js': app }, { 'app.js': app });
  assert.ok(breaking(report) >= 1);
});

test('O-1: ESM auth-path deletion control is HIGH (J-3 unaffected)', async (t) => {
  const app = 'import { API } from "./Basic Auth/esmmod.js";\nexport const u = API;';
  const report = await scenario(t, { 'Basic Auth/esmmod.js': 'export const API = 1;', 'app.mjs': app }, { 'app.mjs': app });
  assert.ok(breaking(report) >= 1);
  assert.ok(findId(report, 'module:removed:Basic Auth/esmmod.js'));
});

test('O-1: auth-path removed-export (surviving module drops export) is HIGH', async (t) => {
  const app = 'import { API } from "./Basic Auth/esmmod.js";\nexport const u = API;';
  const report = await scenario(t,
    { 'Basic Auth/esmmod.js': 'export const API=1;\nexport const OTHER=2;', 'app.mjs': app },
    { 'Basic Auth/esmmod.js': 'export const OTHER=2;', 'app.mjs': app });
  assert.ok(breaking(report) >= 1, 'removed-export gate must use intact specifier, not redacted edge');
  assert.ok(findId(report, 'export:removed:Basic Auth/esmmod.js:API'));
});

test('O-1: benign auth-path migration (alternative resolves) is not fabricated', async (t) => {
  const report = await scenario(t, AUTH_BEFORE, { 'Basic Auth/cjsmod.cjs': 'module.exports = { API: 2 };', 'app.js': AUTH_APP });
  assert.equal(breaking(report), 0, 'extensionless require resolves to the surviving .cjs alternative');
});

test('O-1: bare auth-path require deletion is HIGH', async (t) => {
  const app = 'require("./Basic Auth/cjsmod");\nmodule.exports={x:1};';
  const report = await scenario(t, { 'Basic Auth/cjsmod.js': CJS_MOD, 'app.js': app }, { 'app.js': app });
  assert.ok(breaking(report) >= 1);
});

test('O-1: auth-path re-export-chain require deletion is HIGH', async (t) => {
  const report = await scenario(t,
    { 'Basic Auth/b.js': CJS_MOD, 'a.js': 'module.exports = require("./Basic Auth/b");', 'c.js': 'const a=require("./a");\nmodule.exports={a};' },
    { 'a.js': 'module.exports = require("./Basic Auth/b");', 'c.js': 'const a=require("./a");\nmodule.exports={a};' });
  assert.ok(breaking(report) >= 1);
});