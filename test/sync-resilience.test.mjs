// Regression tests for ST-01 (livelock cap + preview suppression), ST-03 (idle
// watcher quiescence), ST-04 (debounce maxWait + SKIP_DIRS filtering), ST-06
// (cross-mode acceptance in live refreshes), ST-09 (retention), ST-14 (semantic
// cache reattach after external writes).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { initStore, openStore } from '../src/store.mjs';
import { sync, watch, history, DEFAULT_SNAPSHOT_RETENTION } from '../src/sync.mjs';
import { analyze } from '../src/analyze.mjs';
import { createWorktreeAnalyzer } from '../src/worktree.mjs';

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

function makeRepo(t, files = { 'main.js': 'export const v = 0;' }) {
  const root = mkdtempSync(join(tmpdir(), 'weavex-sync-resilience-'));
  execFileSync('git', ['init', '-q'], { cwd: root });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(root, name), text);
  initStore(root);
  const store = openStore(root);
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  return { root, store };
}

const fastAnalyzer = (stats) => {
  const fn = async (files, previous, onStructure) => {
    stats.calls++;
    if (onStructure) { stats.previews++; onStructure({ phase: 'structural', nodes: [], edges: [], files: {} }); }
    await pause(25);
    return { nodes: [], edges: [], files: { ...files }, phase: 'complete' };
  };
  return fn;
};

test('ST-01: continuous edits cannot livelock sync; previews are suppressed on retries', async (t) => {
  const { root, store } = makeRepo(t);
  const stats = { calls: 0, previews: 0 };
  const analyzer = fastAnalyzer(stats);
  // Commit an initial snapshot so a committed fallback exists.
  await sync(root, store, analyzer);
  const committed = store.load('WORKTREE');
  stats.calls = 0; stats.previews = 0;

  let n = 0;
  const editor = setInterval(() => writeFileSync(join(root, 'main.js'), `export const v = ${++n};`), 5);
  await pause(15); // ensure the worktree differs from the committed snapshot
  const started = Date.now();
  const result = await sync(root, store, analyzer, () => {});
  clearInterval(editor);
  const elapsed = Date.now() - started;

  assert.ok(result, 'sync must return the last committed snapshot instead of looping forever');
  assert.equal(result.worktreeKey, committed.worktreeKey, 'fallback is the committed snapshot, never a discarded analysis');
  assert.ok(stats.calls <= 8, `attempt budget enforced (calls=${stats.calls})`);
  assert.ok(stats.previews <= 1, `retry iterations must not broadcast previews (previews=${stats.previews})`);
  assert.ok(elapsed < 15000, `bounded termination (elapsed=${elapsed}ms)`);
  assert.equal(store.load('WORKTREE').worktreeKey, committed.worktreeKey, 'no stale snapshot persisted');
});

test('ST-01: with nothing ever committed, an unsettled worktree returns null (watchers re-enter)', async (t) => {
  const { root, store } = makeRepo(t);
  const stats = { calls: 0, previews: 0 };
  const analyzer = fastAnalyzer(stats);
  let n = 0;
  const editor = setInterval(() => writeFileSync(join(root, 'main.js'), `export const v = ${++n};`), 5);
  const result = await sync(root, store, analyzer);
  clearInterval(editor);
  assert.equal(result, null);
  assert.ok(stats.calls <= 8);
});

test('ST-03: an idle watcher performs no refresh work; FS events still trigger refresh', async (t) => {
  const { root, store } = makeRepo(t, { 'main.py': 'def hello():\n    return 1\n', 'app.ts': 'export const x: number = 1;' });
  let syncs = 0;
  const realStamp = store.changeStamp.bind(store);
  store.changeStamp = () => { syncs++; return realStamp(); };
  const analyzer = async (files) => ({ nodes: [], edges: [], files: { ...files }, phase: 'complete' });
  const stop = await watch(root, store, analyzer, () => {});
  t.after(() => stop());
  await pause(300);
  const baseline = syncs;
  // 6.5s covers the old unconditional 5s fallback poll: idle must stay quiet.
  await pause(6500);
  assert.equal(syncs - baseline, 0, 'idle watcher must not run full refresh scans');
  writeFileSync(join(root, 'main.py'), 'def hello():\n    return 2\n');
  const deadline = Date.now() + 4000;
  while (syncs === baseline && Date.now() < deadline) await pause(50);
  assert.ok(syncs > baseline, 'a real FS event must still trigger a refresh');
});

test('ST-04: maxWait breaks debounce starvation; ignored directories never trigger work', async (t) => {
  const { root, store } = makeRepo(t);
  let syncs = 0;
  const realStamp = store.changeStamp.bind(store);
  store.changeStamp = () => { syncs++; return realStamp(); };
  const analyzer = async (files) => ({ nodes: [], edges: [], files: { ...files }, phase: 'complete' });
  const stop = await watch(root, store, analyzer, () => {});
  t.after(() => stop());
  await pause(200);
  const baseline = syncs;

  let n = 0;
  const editor = setInterval(() => writeFileSync(join(root, 'main.js'), `export const v = ${++n};`), 30);
  await pause(1700);
  const during = syncs - baseline;
  clearInterval(editor);
  assert.ok(during >= 1, `continuous activity must not starve updates (syncs during activity=${during})`);
  await pause(400);

  // SKIP_DIRS events are filtered: no refresh work at all.
  const before = syncs;
  for (const dir of ['node_modules/pkg', 'dist', '.next/cache', 'build']) {
    execFileSync('mkdir', ['-p', join(root, dir)]);
    writeFileSync(join(root, dir, 'junk.js'), 'changed');
  }
  await pause(600);
  assert.equal(syncs - before, 0, 'node_modules/dist/.next/build events must be ignored');
});

test('ST-06: live refresh accepts a foreign-mode snapshot of the unchanged worktree', async (t) => {
  const { root, store } = makeRepo(t, { 'app.ts': 'export function run(x: number) { return x + 1; }\n' });
  let calls = 0;
  const base = createWorktreeAnalyzer({ store, analysisMode: 'auto' });
  const spy = async (files, prev, onS) => { calls++; return base(files, prev, onS); };
  spy.pipelineVersion = base.pipelineVersion;
  spy.analysisMode = 'auto';
  spy.supportsAnalysisCapability = true;
  const stop = await watch(root, store, spy, () => {});
  t.after(() => stop());
  const initial = calls;

  // Another process publishes the SAME worktree in structural mode.
  const other = openStore(root);
  const current = other.load('WORKTREE');
  current.analysis = { ...current.analysis, mode: 'structural', capabilityKey: 'foreign-cap' };
  other.save('WORKTREE', current);
  other.close();

  // Touch triggers an FS event without changing content.
  const now = new Date();
  utimesSync(join(root, 'app.ts'), now, now);
  await pause(700);
  assert.equal(calls - initial, 0, 'unchanged worktree must be accepted across modes in live refresh');
  assert.equal(store.load('WORKTREE').analysis.mode, 'structural', 'foreign snapshot not overwritten');

  // One-shot explicit mode transitions still re-analyze (frozen contract).
  const structural = createWorktreeAnalyzer({ store, analysisMode: 'structural' });
  let structCalls = 0;
  const structSpy = async (files, prev, onS) => { structCalls++; return structural(files, prev, onS); };
  structSpy.pipelineVersion = structural.pipelineVersion;
  structSpy.analysisMode = 'structural';
  structSpy.supportsAnalysisCapability = true;
  const g = await sync(root, store, structSpy);
  assert.equal(g.analysis.mode, 'structural');
  assert.equal(structCalls, 1, 'explicit one-shot mode switch still re-analyzes');
  assert.notEqual(g.analysis.capabilityKey, 'foreign-cap', 'foreign capability marker replaced by a real analysis');
});

test('ST-09: history honors explicit limits; sync prunes to the retention default', async (t) => {
  const { root, store } = makeRepo(t, { 'f.js': 'export const v = 0;' });
  execFileSync('git', ['config', 'user.email', 't@t'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 't'], { cwd: root });
  const spy = async (files) => ({ nodes: [], edges: [], files: { ...files }, phase: 'complete', pipelineVersion: 12 });
  spy.pipelineVersion = 12;
  for (let i = 0; i < 25; i++) {
    writeFileSync(join(root, 'f.js'), `export const v = ${i};`);
    execFileSync('git', ['add', '-A'], { cwd: root });
    execFileSync('git', ['commit', '-qm', `c${i}`, '--no-gpg-sign'], { cwd: root });
  }
  await history(root, store, spy, 25);
  assert.equal(store.list().length, 25, 'explicit history limit honored (25 commits; no WORKTREE yet)');
  writeFileSync(join(root, 'f.js'), 'export const v = 999;');
  await sync(root, store, spy);
  const list = store.list();
  assert.equal(list.length, DEFAULT_SNAPSHOT_RETENTION + 1, 'sync prunes to retention default + WORKTREE');
  assert.ok(list.includes('WORKTREE'));

  // Configurable via options and environment (limit below retention here).
  await history(root, store, spy, 3, { retention: 5 });
  assert.equal(store.list().length, 6, 'options.retention overrides the default');
  process.env.WEAVEX_SNAPSHOT_RETENTION = '3';
  try {
    writeFileSync(join(root, 'f.js'), 'export const v = 1000;');
    await sync(root, store, spy);
    assert.equal(store.list().length, 4, 'WEAVEX_SNAPSHOT_RETENTION honored');
  } finally {
    delete process.env.WEAVEX_SNAPSHOT_RETENTION;
  }
});

test('ST-14: semantic TS cache is reattached to DB-loaded snapshots after external writes', async (t) => {
  const { root, store } = makeRepo(t, {
    'big.ts': Array.from({ length: 40 }, (_, i) => `export function fn${i}(x: number) { return x + ${i}; }`).join('\n'),
    'worker.py': 'def process():\n    return 1\n',
  });
  const g1 = await sync(root, store, analyze);
  const program1 = g1._jsSnapshot?.program;
  assert.ok(program1, 'first analysis builds a TS program');

  // External process republishes identical content (stamp bump, hidden caches lost).
  const other = openStore(root);
  other.save('WORKTREE', JSON.parse(JSON.stringify(g1)));
  other.close();

  // Python-only edit: jsKey unchanged, so the TS program must be reused.
  writeFileSync(join(root, 'worker.py'), 'def process():\n    return 2\n');
  const g2 = await sync(root, store, analyze);
  assert.ok(g2._jsSnapshot?.program, 'second analysis carries a TS program');
  assert.equal(g2._jsSnapshot.program, program1, 'process-local TS program reattached and reused');
  assert.equal(g2.analysis.engines.typescript, 'active');
});

test('ST-12: watcher close releases caches and later syncs still work', async (t) => {
  const { root, store } = makeRepo(t);
  const analyzer = async (files) => ({ nodes: [], edges: [], files: { ...files }, phase: 'complete' });
  const stop = await watch(root, store, analyzer, () => {});
  await stop();
  writeFileSync(join(root, 'main.js'), 'export const v = 7;');
  const g = await sync(root, store, analyzer);
  assert.ok(g.worktreeKey, 'sync after watcher close rebuilds cleanly');
  assert.equal(store.load('WORKTREE').worktreeKey, g.worktreeKey);
});
