import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { initStore, openStore } from '../src/store.mjs';
import { sync } from '../src/sync.mjs';
import { createWorktreeAnalyzer } from '../src/worktree.mjs';

function makeRepo(t) {
  const root = mkdtempSync(join(tmpdir(), 'weavex-sync-correctness-'));
  execFileSync('git', ['init', '-q'], { cwd: root });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const snapshots = new Map();
  const saves = [];
  const store = {
    save(revision, graph) { saves.push({ revision, graph: structuredClone(graph) }); snapshots.set(revision, structuredClone(graph)); },
    load(revision = 'WORKTREE') { const graph = snapshots.get(revision); return graph && structuredClone(graph); },
  };
  return { root, store, snapshots, saves };
}

const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};

test('sync skips redundant analysis when worktree matches while forceRefresh rebuilds cleanly', async (t) => {
  const repo = makeRepo(t);
  writeFileSync(join(repo.root, 'main.js'), 'export function main() { return 1; }');
  let runs = 0;
  const analyzer = async (files) => {
    runs++;
    return {
      pipelineVersion: 99,
      nodes: [{ id: 'function:main.js:main', name: 'main', type: 'function', file: 'main.js' }],
      edges: [],
      files: { ...files },
    };
  };
  analyzer.pipelineVersion = 99;

  const first = await sync(repo.root, repo.store, analyzer);
  assert.equal(runs, 1);
  assert.equal(first.nodes[0].name, 'main');

  const cachedSame = await sync(repo.root, repo.store, analyzer);
  assert.equal(runs, 1, 'unchanged worktree should reuse cached snapshot');
  assert.equal(cachedSame.nodes[0].name, 'main');

  const forced = await sync(repo.root, repo.store, analyzer, undefined, { forceRefresh: true });
  assert.notEqual(forced, cachedSame);
  assert.equal(runs, 2);
});

test('sync retries after overlapping source changes and never saves a stale analysis', async (t) => {
  const repo = makeRepo(t);
  writeFileSync(join(repo.root, 'main.js'), 'old source');
  const started = deferred();
  const release = deferred();
  let calls = 0;
  const analyze = async (files) => {
    calls++;
    const content = files['main.js'];
    if (calls === 1) {
      started.resolve();
      await release.promise;
    }
    return { nodes: [{ id: content, name: content }], edges: [], files: { 'main.js': content } };
  };

  const older = sync(repo.root, repo.store, analyze);
  await started.promise;
  writeFileSync(join(repo.root, 'main.js'), 'new source');
  const newer = await sync(repo.root, repo.store, analyze);
  release.resolve();
  const retried = await older;

  assert.equal(newer.nodes[0].name, 'new source');
  assert.equal(retried.nodes[0].name, 'new source');
  assert.ok(calls >= 2, 'the changed snapshot should be analyzed while the stale run is in flight');
  assert.ok(repo.saves.length >= 1);
  assert.ok(repo.saves.every(({ graph }) => graph.nodes[0].name === 'new source'), 'no stale source snapshot should be persisted');
});

test('cache checks pipeline version and reuses compatible structural snapshots across processes', async (t) => {
  const repo = makeRepo(t);
  writeFileSync(join(repo.root, 'main.js'), 'current source');
  let calls = 0;
  const analyze = async (files) => {
    calls++;
    return { pipelineVersion: analyze.pipelineVersion, nodes: [{ id: 'main', name: files['main.js'] }], edges: [], files: { 'main.js': files['main.js'] } };
  };
  analyze.pipelineVersion = 'v1';
  await sync(repo.root, repo.store, analyze);

  const savedByAnother = repo.store.load('WORKTREE');
  savedByAnother.nodes[0].kind = 'external-tag';
  repo.store.save('WORKTREE', savedByAnother);
  const reused = await sync(repo.root, repo.store, analyze);
  assert.equal(reused.nodes[0].kind, 'external-tag');
  assert.equal(calls, 1, 'same inputs and same pipeline should use the persisted snapshot');

  analyze.pipelineVersion = 'v2';
  const rebuilt = await sync(repo.root, repo.store, analyze);
  assert.equal(rebuilt.pipelineVersion, 'v2');
  assert.equal(calls, 2, 'a pipeline version change must invalidate the in-memory cache');
});

test('stale snapshot writes are rejected atomically across SQLite connections', t => {
  const { root } = makeRepo(t);
  initStore(root);
  const first = openStore(root);
  const second = openStore(root);
  t.after(() => { first.close(); second.close(); });
  const before = first.changeStamp();
  const snapshot = { nodes: [], edges: [], files: {}, phase: 'complete' };
  second.save('WORKTREE', { ...snapshot, worktreeKey: 'newer' });
  assert.equal(first.save('WORKTREE', snapshot, before), false);
  assert.equal(first.load().worktreeKey, 'newer');
  assert.equal(first.save('WORKTREE', snapshot, first.changeStamp()), 'WORKTREE');
});
