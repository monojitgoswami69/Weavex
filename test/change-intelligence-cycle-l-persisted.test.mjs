// Cycle-L follow-up (L-6) regression tests: the Python change detectors must fire on BOTH
// fresh AND persisted graphs. Root cause: `_pythonMeta` (the analyzer's RESOLVED import ground
// truth — resolvedFile on entries AND names-as-modules) was NON-ENUMERABLE, so JSON.stringify
// dropped it at persist time and it was never reattached. On loaded snapshots the K-4 deleted-
// module pass and the L-2/L-3 from-import-of-module arms read `_pythonMeta` and silently saw
// nothing → HIGH hidden (CLI check after init+sync, MCP, served /api/changes cache-miss).
//
// Fix (fundamental, option b): make `_pythonMeta` enumerable so it persists with the snapshot
// (it is fully JSON-serializable), and redact its imports[].module specifiers in sanitizeGraph
// at save/load (J-1/L-4 contract). Fresh-graph correctness is unchanged (exact ground truth, no
// heuristics); persisted graphs now carry the same ground truth → CLI/MCP/served parity.
//
// These tests exercise the REAL persistence round-trip (store.save → store.load) and the real
// init+sync→rm→sync CLI path, plus fresh-vs-persisted parity and benign controls.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { analyze } from '../src/analyze.mjs';
import { buildChangeReport, analyzeChangeReport } from '../src/change-intelligence.mjs';
import { initStore, openStore } from '../src/store.mjs';
import { sync } from '../src/sync.mjs';
import { createWorktreeAnalyzer } from '../src/worktree.mjs';
import { sanitizePythonMeta } from '../src/sanitize.mjs';

const breaking = (r) => r.summary.breakingChanges;
const findCat = (r, cat) => r.findings.find((f) => f.category === cat);

// Graph-level persistence round-trip: analyze fresh, save+load through the store (the exact
// path that dropped non-enumerable _pythonMeta), and build reports from both for parity.
async function persistedPair(t, before, after) {
  const dir = mkdtempSync(join(tmpdir(), 'weavex-l-persist-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  initStore(dir);
  const store = openStore(dir);
  const bg = await analyze(before, null, null, { analysisMode: 'structural' });
  const ag = await analyze(after, null, null, { analysisMode: 'structural' });
  const fresh = buildChangeReport({ beforeGraph: bg, afterGraph: ag, beforeFiles: before, afterFiles: after });
  store.save('HEAD', bg);
  store.save('WORKTREE', ag);
  const lb = store.load('HEAD');
  const la = store.load('WORKTREE');
  const persisted = buildChangeReport({ beforeGraph: lb, afterGraph: la, beforeFiles: before, afterFiles: after });
  store.close();
  return { fresh, persisted, loadedBefore: lb, loadedAfter: la };
}

function makeRepo(t) {
  const root = mkdtempSync(join(tmpdir(), 'weavex-l-persist-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q');
  git('config', 'user.email', 'l-persist@example.invalid');
  git('config', 'user.name', 'L Persist');
  git('config', 'commit.gpgSign', 'false');
  const write = (rel, data) => { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), data); };
  return { root, git, write };
}

// Real CLI-equivalent persisted path: init+sync (persist pre-change), apply change, sync again
// (persist post-change WORKTREE), then analyzeChangeReport against the store (base HEAD→WORKTREE).
async function cliPersisted(t, before, after) {
  const { root, git, write } = makeRepo(t);
  write('package.json', '{"type":"module"}\n');
  for (const [f, c] of Object.entries(before)) write(f, c);
  git('add', '.'); git('commit', '-qm', 'base');
  initStore(root);
  const store = openStore(root);
  await sync(root, store, createWorktreeAnalyzer({ store }));
  for (const f of Object.keys(before)) if (!Object.hasOwn(after, f)) rmSync(join(root, f), { force: true });
  for (const [f, c] of Object.entries(after)) write(f, c);
  await sync(root, store, createWorktreeAnalyzer({ store }));
  const report = await analyzeChangeReport({ root, store, base: 'HEAD', target: 'WORKTREE', analysisMode: 'structural' });
  store.close();
  return report;
}

const L3_BEFORE = { 'pkg/cfg.py': 'VALUE = 42\n', 'main.py': 'from pkg import cfg\ndef use(): return cfg.VALUE\n' };
const L3_AFTER = { 'main.py': 'from pkg import cfg\ndef use(): return cfg.VALUE\n' };
const L2_BEFORE = { 'pkg/mod.py': 'def load(): return 1\n', 'main.py': 'from pkg import mod\ndef use(): return mod.load()\n' };
const L2_AFTER = { 'pkg/mod.py': 'def other(): return 1\n', 'main.py': 'from pkg import mod\ndef use(): return mod.load()\n' };

// ---------------- persisted _pythonMeta availability ----------------

test('L-6: _pythonMeta survives the store round-trip with resolvedFile ground truth', async (t) => {
  const { loadedAfter } = await persistedPair(t, L2_BEFORE, L2_AFTER);
  assert.ok(loadedAfter._pythonMeta, '_pythonMeta must be persisted (enumerable), not dropped');
  const imp = loadedAfter._pythonMeta['main.py'].imports.find((i) => i.kind === 'from');
  assert.equal(imp.names[0].resolvedFile, 'pkg/mod.py', 'names-as-module resolvedFile preserved');
});

// ---------------- persisted HIGH detection + fresh parity ----------------

test('L-6: persisted L-3 from-import-of-module deletion is HIGH (parity with fresh)', async (t) => {
  const { fresh, persisted } = await persistedPair(t, L3_BEFORE, L3_AFTER);
  assert.ok(breaking(fresh) >= 1, 'fresh ground truth');
  assert.equal(breaking(persisted), breaking(fresh), 'persisted parity');
  assert.equal(findCat(persisted, 'removed-export')?.severity, 'HIGH');
});

test('L-6: persisted K-4 plain `import cfg` deletion is HIGH (parity with fresh)', async (t) => {
  const before = { 'cfg.py': 'VALUE = 42\n', 'main.py': 'import cfg\ndef use(): return cfg.VALUE\n' };
  const after = { 'main.py': 'import cfg\ndef use(): return cfg.VALUE\n' };
  const { fresh, persisted } = await persistedPair(t, before, after);
  assert.ok(breaking(fresh) >= 1);
  assert.equal(breaking(persisted), breaking(fresh), 'persisted parity');
  assert.equal(findCat(persisted, 'removed-export')?.severity, 'HIGH');
});

test('L-6: persisted L-2 from-import-of-module rename is HIGH (parity with fresh)', async (t) => {
  const { fresh, persisted } = await persistedPair(t, L2_BEFORE, L2_AFTER);
  assert.ok(breaking(fresh) >= 1);
  assert.equal(breaking(persisted), breaking(fresh), 'persisted parity');
  assert.equal(findCat(persisted, 'removed-used-symbol')?.severity, 'HIGH');
});

test('L-6: persisted L-1 .js->.ts export-drop is HIGH (parity with fresh)', async (t) => {
  const use = 'import config from "./config.js";\nexport function use(){return config.api;}\n';
  const before = { 'config.js': 'export default {api:"/v1"};\n', 'main.js': use };
  const after = { 'config.ts': 'export const api="/v2";\n', 'main.js': use };
  const { fresh, persisted } = await persistedPair(t, before, after);
  assert.ok(breaking(fresh) >= 1);
  assert.equal(breaking(persisted), breaking(fresh), 'persisted parity');
});

// ---------------- real init+sync→rm→sync CLI path ----------------

test('L-6: real init+sync then rm — persisted L-3 deletion HIGH via analyzeChangeReport(store)', async (t) => {
  const report = await cliPersisted(t, L3_BEFORE, L3_AFTER);
  assert.ok(breaking(report) >= 1, 'CLI-equivalent persisted path must report the deletion HIGH');
  assert.equal(findCat(report, 'removed-export')?.severity, 'HIGH');
});

test('L-6: real init+sync then edit — persisted L-2 rename HIGH via analyzeChangeReport(store)', async (t) => {
  const report = await cliPersisted(t, L2_BEFORE, L2_AFTER);
  assert.ok(breaking(report) >= 1, 'CLI-equivalent persisted path must report the rename HIGH');
  assert.equal(findCat(report, 'removed-used-symbol')?.severity, 'HIGH');
});

// ---------------- benign controls on persisted graphs (no fabrication) ----------------

test('L-6: persisted compat-alias migration is benign', async (t) => {
  const before = { 'mod.py': 'def load(): return 1\n', 'main.py': 'from mod import load\ndef use(): return load()\n' };
  const after = { 'mod.py': 'def other(): return 1\n', 'main.py': 'from mod import other as load\ndef use(): return load()\n' };
  const { fresh, persisted } = await persistedPair(t, before, after);
  assert.equal(breaking(fresh), 0);
  assert.equal(breaking(persisted), 0, 'persisted compat-alias must stay benign');
});

test('L-6: persisted same-base-name different-package is benign', async (t) => {
  const before = { 'a/util.py': 'def load(): return 1\n', 'b/util.py': 'def load(): return 2\n', 'main.py': 'from a.util import load\nfrom b.util import load as bl\ndef use(): return load() + bl()\n' };
  const after = { 'a/util.py': 'def other(): return 1\n', 'b/util.py': 'def load(): return 2\n', 'main.py': 'from a.util import other\nfrom b.util import load as bl\ndef use(): return other() + bl()\n' };
  const { fresh, persisted } = await persistedPair(t, before, after);
  assert.equal(breaking(fresh), 0);
  assert.equal(breaking(persisted), 0, 'persisted same-base-name must stay benign');
});

test('L-6: persisted package __init__ alternative (from-import-of-module) is benign', async (t) => {
  const before = { 'pkg/cfg.py': 'VALUE = 42\n', 'main.py': 'from pkg import cfg\ndef use(): return cfg.VALUE\n' };
  const after = { 'pkg/cfg/__init__.py': 'VALUE = 43\n', 'main.py': 'from pkg import cfg\ndef use(): return cfg.VALUE\n' };
  const { fresh, persisted } = await persistedPair(t, before, after);
  assert.equal(breaking(fresh), 0);
  assert.equal(breaking(persisted), 0, 'persisted package alternative must stay benign');
});

test('L-6: persisted migrated importer (removed the import) is benign', async (t) => {
  const after = { 'main.py': 'def use(): return 42\n' };
  const { fresh, persisted } = await persistedPair(t, L3_BEFORE, after);
  assert.equal(breaking(fresh), 0);
  assert.equal(breaking(persisted), 0, 'persisted migrated importer must stay benign');
});

// ---------------- sanitization preserved when _pythonMeta is persisted ----------------

test('L-6: persisted _pythonMeta imports[].module is redacted; legitimate modules byte-identical', async (t) => {
  const CRED = 'sk_live_FULLCREDENTIAL999';
  const files = {
    'pkg/__init__.py': '',
    'pkg/mod.py': 'def fetch_data():\n    return 1\n',
    'pkg/consumer.py': `from pkg.mod import fetch_data\nimport ${CRED}\nprint(fetch_data())\n`,
  };
  const { loadedAfter } = await persistedPair(t, files, files);
  const imports = loadedAfter._pythonMeta['pkg/consumer.py'].imports;
  const legit = imports.find((i) => i.module === 'pkg.mod');
  assert.ok(legit, 'legitimate dotted module preserved byte-identical');
  const cred = imports.find((i) => i.kind === 'import');
  assert.ok(!cred.module.includes(CRED), 'credential-bearing module specifier redacted at persist/load');
  // Direct sanitizer contract: idempotent, only module touched, resolvedFile paths preserved.
  const meta = { 'm.py': { imports: [{ kind: 'from', module: 'pkg.mod', names: [{ name: 'mod', resolvedFile: 'pkg/mod.py' }], resolvedFile: 'pkg/mod.py' }] } };
  sanitizePythonMeta(meta);
  assert.equal(meta['m.py'].imports[0].module, 'pkg.mod');
  assert.equal(meta['m.py'].imports[0].names[0].resolvedFile, 'pkg/mod.py', 'resolvedFile target path never redacted');
});