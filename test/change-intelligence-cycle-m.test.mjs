// Cycle-M regression tests for two HIGH findings in change-intelligence.mjs:
//
//   M-ST-01 (regression from L-1 survivorProvides): the deleted-module survivor check consulted
//     afterSigs.exportedNamesByFile, which extractJsDeclSignatureMap builds from ESM export SYNTAX
//     only. A CJS survivor (module.exports = fn / exports.load = …) gets a DEFINED-BUT-EMPTY Set, so
//     exp.has('default'|'load') was false → fabricated HIGH on a valid ESM->CJS migration (and
//     `check --strict` blocked it). Fix: consult BOTH analyzer export surfaces — the ESM-syntax
//     surface AND the resolved `_fileFacts[target].js.exports` (covers CJS + ESM declarations);
//     CJS interop always binds module.exports as the default import (js.cjsSurface).
//
//   M-ST-02 (new-path fabrication from the L-2 from-of-module arm; root partially pre-existing):
//     the arm flagged alias.oldName() without checking whether the renamed module still provides
//     oldName via a top-level ASSIGNMENT ALIAS (`load = fetch` / `load = other.x`), which the
//     analyzer records in _pythonMeta[renamed].varAssignments / callableAliases. Fix: if the renamed
//     module still provides oldName via a top-level assignment, the consumer is a valid compat
//     migration → benign. Covers from-of-module AND the pre-existing from-of-symbol analog.
//
// All B–L batteries stay green (no fabrication/hiding/double-count, JS rename byte-for-byte,
// L-6 fresh+persisted parity). Uses analyzer ground truth, not heuristics.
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

function makeRepo(t) {
  const root = mkdtempSync(join(tmpdir(), 'weavex-cycle-m-ci-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q');
  git('config', 'user.email', 'cycle-m@example.invalid');
  git('config', 'user.name', 'Cycle M');
  git('config', 'commit.gpgSign', 'false');
  writeFileSync(join(root, 'package.json'), '{"type":"module"}\n');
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

// Graph-level persistence round-trip for fresh-vs-persisted parity (L-6: _pythonMeta/js facts persist).
async function persistedPair(t, before, after) {
  const dir = mkdtempSync(join(tmpdir(), 'weavex-cycle-m-persist-'));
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

const D_USE = 'import load from "./mod";\nexport function use(){return load();}\n';
const N_USE = 'import {load} from "./mod";\nexport function use(){return load();}\n';
const CFG_USE = 'import config from "./config.js";\nexport function use(){return config.api;}\n';

// ---------------- M-ST-01: CJS survivor export surface ----------------

test('M-ST-01: ESM->CJS default migration (module.exports = fn) is benign', async (t) => {
  const report = await scenario(t,
    { 'mod.js': 'export default function load(){return 1;}', 'main.mjs': D_USE },
    { 'mod.cjs': 'module.exports = function load(){return 1;};', 'main.mjs': D_USE });
  assert.equal(breaking(report), 0, 'default import of a CJS module is valid (js.exports.default)');
});

test('M-ST-01: ESM->CJS named migration (exports.load = fn) is benign', async (t) => {
  const report = await scenario(t,
    { 'mod.js': 'export function load(){return 1;}', 'main.mjs': N_USE },
    { 'mod.cjs': 'exports.load = function load(){return 1;};', 'main.mjs': N_USE });
  assert.equal(breaking(report), 0, 'named import resolved via js.exports.load');
});

test('M-ST-01: .ts importer ESM->CJS default migration is benign', async (t) => {
  const report = await scenario(t,
    { 'mod.js': 'export default function load(){return 1;}', 'main.ts': D_USE },
    { 'mod.cjs': 'module.exports = function load(){return 1;};', 'main.ts': D_USE });
  assert.equal(breaking(report), 0, '.ts importer resolves the CJS survivor identically');
});

test('M-ST-01: CJS->ESM default migration is benign', async (t) => {
  const report = await scenario(t,
    { 'mod.cjs': 'module.exports = function load(){return 1;};', 'main.mjs': D_USE },
    { 'mod.js': 'export default function load(){return 1;}', 'main.mjs': D_USE });
  assert.equal(breaking(report), 0, 'CJS->ESM keeps the default export');
});

test('M-ST-01: CJS object-literal survivor satisfies default import (module.exports interop)', async (t) => {
  const report = await scenario(t,
    { 'mod.js': 'export default function load(){return 1;}', 'main.mjs': D_USE },
    { 'mod.cjs': 'module.exports = {load(){return 1;}};', 'main.mjs': D_USE });
  assert.equal(breaking(report), 0, 'CJS default import binds module.exports (cjsSurface)');
});

test('M-ST-01: ESM->ESM export-drop still HIGH (no hiding)', async (t) => {
  const report = await scenario(t,
    { 'config.js': 'export default {api:"/v1"};', 'main.js': CFG_USE },
    { 'config.ts': 'export const api="/v2";', 'main.js': CFG_USE });
  assert.ok(breaking(report) >= 1, 'survivor drops the default export -> real break');
  assert.equal(findCat(report, 'removed-export')?.severity, 'HIGH');
});

test('M-ST-01: genuine deletion (no survivor) still HIGH', async (t) => {
  const report = await scenario(t,
    { 'mod.js': 'export default function load(){return 1;}', 'main.mjs': D_USE },
    { 'main.mjs': D_USE });
  assert.ok(breaking(report) >= 1, 'no survivor -> module-not-found');
});

test('M-ST-01: benign same-surface ESM migration is 0', async (t) => {
  const report = await scenario(t,
    { 'config.js': 'export default {api:"/v1"};', 'main.js': CFG_USE },
    { 'config.ts': 'export default {api:"/v2"};', 'main.js': CFG_USE });
  assert.equal(breaking(report), 0, 'survivor keeps the default export (ESM literal surface)');
});

test('M-ST-01: CJS survivor missing the named export is HIGH (no hiding)', async (t) => {
  const report = await scenario(t,
    { 'mod.js': 'export function load(){return 1;}', 'main.mjs': N_USE },
    { 'mod.cjs': 'exports.other = function(){};', 'main.mjs': N_USE });
  assert.ok(breaking(report) >= 1, 'CJS survivor does not provide the imported named binding');
});

test('M-ST-01: ESM->CJS default fresh==persisted parity', async (t) => {
  const { fresh, persisted } = await persistedPair(t,
    { 'mod.js': 'export default function load(){return 1;}', 'main.mjs': D_USE },
    { 'mod.cjs': 'module.exports = function load(){return 1;};', 'main.mjs': D_USE });
  assert.equal(breaking(fresh), 0);
  assert.equal(breaking(persisted), breaking(fresh), 'persisted parity (js facts survive the store)');
});

// ---------------- M-ST-02: assignment-alias compat migration ----------------

const PY_CONS = 'from pkg import mod\n\ndef use():\n    return mod.load()';
const PY_MOD_BEFORE = 'def load():\n    return 1';

test('M-ST-02: from-of-module assignment-alias compat (load = fetch) is benign', async (t) => {
  const report = await scenario(t,
    { 'pkg/__init__.py': '', 'pkg/mod.py': PY_MOD_BEFORE, 'consumer.py': PY_CONS },
    { 'pkg/__init__.py': '', 'pkg/mod.py': 'def fetch():\n    return 1\n\nload = fetch', 'consumer.py': PY_CONS });
  assert.equal(breaking(report), 0, 'mod.load still resolves via the top-level assignment alias');
});

test('M-ST-02: from-of-symbol assignment-alias compat (load = fetch) is benign', async (t) => {
  const report = await scenario(t,
    { 'mod.py': PY_MOD_BEFORE, 'main.py': 'from mod import load\ndef use(): return load()' },
    { 'mod.py': 'def fetch():\n    return 1\n\nload = fetch', 'main.py': 'from mod import load\ndef use(): return load()' });
  assert.equal(breaking(report), 0, 'from-of-symbol analog: oldName still provided via assignment');
});

test('M-ST-02: rename + chain assignment alias (load = other.fetch) is benign', async (t) => {
  const report = await scenario(t,
    { 'pkg/__init__.py': '', 'pkg/mod.py': PY_MOD_BEFORE, 'other.py': 'def fetch():\n    return 1', 'consumer.py': PY_CONS },
    { 'pkg/__init__.py': '', 'pkg/mod.py': 'import other\n\ndef renamed():\n    return 1\n\nload = other.fetch', 'other.py': 'def fetch():\n    return 1', 'consumer.py': PY_CONS });
  assert.equal(breaking(report), 0, 'valid chain alias: other is imported and other.fetch survives (O-ST-01 validates the RHS resolves)');
});

test('M-ST-02: genuine unmigrated from-of-module rename (no alias) is HIGH', async (t) => {
  const report = await scenario(t,
    { 'pkg/__init__.py': '', 'pkg/mod.py': PY_MOD_BEFORE, 'consumer.py': PY_CONS },
    { 'pkg/__init__.py': '', 'pkg/mod.py': 'def other():\n    return 1', 'consumer.py': PY_CONS });
  assert.ok(breaking(report) >= 1, 'oldName truly gone, no alias -> unmigrated consumer');
  assert.equal(findCat(report, 'removed-used-symbol')?.severity, 'HIGH');
});

test('M-ST-02: genuine unmigrated from-of-symbol rename (no alias) is HIGH', async (t) => {
  const report = await scenario(t,
    { 'mod.py': PY_MOD_BEFORE, 'main.py': 'from mod import load\ndef use(): return load()' },
    { 'mod.py': 'def other():\n    return 1', 'main.py': 'from mod import load\ndef use(): return load()' });
  assert.ok(breaking(report) >= 1, 'from-of-symbol oldName gone, no alias -> HIGH');
});

test('M-ST-02: compat-alias import (other as load) stays benign', async (t) => {
  const report = await scenario(t,
    { 'mod.py': PY_MOD_BEFORE, 'main.py': 'from mod import load\ndef use(): return load()' },
    { 'mod.py': 'def other():\n    return 1', 'main.py': 'from mod import other as load\ndef use(): return load()' });
  assert.equal(breaking(report), 0, 'imports the NEW symbol under the old local alias (K-1)');
});

test('M-ST-02: same-base-name different-package stays benign', async (t) => {
  const before = { 'a/util.py': 'def load(): return 1\n', 'b/util.py': 'def load(): return 2\n', 'main.py': 'from a.util import load\nfrom b.util import load as bl\ndef use(): return load() + bl()\n' };
  const after = { 'a/util.py': 'def other(): return 1\n', 'b/util.py': 'def load(): return 2\n', 'main.py': 'from a.util import other\nfrom b.util import load as bl\ndef use(): return other() + bl()\n' };
  const report = await scenario(t, before, after);
  assert.equal(breaking(report), 0, 'surviving load comes from b.util which still defines it (K-2)');
});

test('M-ST-02: from-of-module assignment-alias fresh==persisted parity', async (t) => {
  const { fresh, persisted } = await persistedPair(t,
    { 'pkg/__init__.py': '', 'pkg/mod.py': PY_MOD_BEFORE, 'consumer.py': PY_CONS },
    { 'pkg/__init__.py': '', 'pkg/mod.py': 'def fetch():\n    return 1\n\nload = fetch', 'consumer.py': PY_CONS });
  assert.equal(breaking(fresh), 0);
  assert.equal(breaking(persisted), breaking(fresh), 'persisted parity (varAssignments ground truth survives)');
});

test('M-ST-02: genuine unmigrated rename HIGH fresh==persisted parity (no hiding)', async (t) => {
  const { fresh, persisted } = await persistedPair(t,
    { 'pkg/__init__.py': '', 'pkg/mod.py': PY_MOD_BEFORE, 'consumer.py': PY_CONS },
    { 'pkg/__init__.py': '', 'pkg/mod.py': 'def other():\n    return 1', 'consumer.py': PY_CONS });
  assert.ok(breaking(fresh) >= 1);
  assert.equal(breaking(persisted), breaking(fresh), 'persisted genuine rename still HIGH');
});