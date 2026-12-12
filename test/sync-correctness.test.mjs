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

test('forced enrichment refreshes unchanged worktrees while reusing valid summaries', async (t) => {
  const repo = makeRepo(t);
  writeFileSync(join(repo.root, 'main.js'), 'export function main() { return 1; }');
  const oldUrl = process.env.WEAVEX_AI_URL;
  const oldModel = process.env.WEAVEX_AI_MODEL;
  const oldFetch = globalThis.fetch;
  let requests = 0;
  process.env.WEAVEX_AI_URL = 'http://localhost/v1/chat/completions';
  process.env.WEAVEX_AI_MODEL = 'test-model';
  globalThis.fetch = async () => {
    requests++;
    return Response.json({ choices: [{ message: { content: 'A stable summary.' } }] });
  };
  t.after(() => {
    globalThis.fetch = oldFetch;
    if (oldUrl === undefined) delete process.env.WEAVEX_AI_URL; else process.env.WEAVEX_AI_URL = oldUrl;
    if (oldModel === undefined) delete process.env.WEAVEX_AI_MODEL; else process.env.WEAVEX_AI_MODEL = oldModel;
  });

  let enriched = 0;
  const analyzer = createWorktreeAnalyzer({ store: repo.store, enableEnrich: true, onEnrichSummary: () => enriched++ });
  const first = await sync(repo.root, repo.store, analyzer);
  assert.ok(first.nodes.some(node => node.summary));
  const firstRequestCount = requests;
  assert.ok(firstRequestCount > 0);

  const second = await sync(repo.root, repo.store, analyzer);
  assert.notEqual(second, first, 'explicit enrichment should bypass the unchanged-tree cache');
  assert.equal(enriched, 2, 'the analyzer should run on both explicit requests');
  assert.equal(requests, firstRequestCount, 'valid cached summary digests should avoid repeat AI requests');
  assert.ok(second.nodes.some(node => node.summary));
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

test('cache checks pipeline version and adopts same-input summaries saved by another process', async (t) => {
  const repo = makeRepo(t);
  writeFileSync(join(repo.root, 'main.js'), 'current source');
  let calls = 0;
  const analyze = async (files) => {
    calls++;
    return { pipelineVersion: analyze.pipelineVersion, nodes: [{ id: 'main', name: files['main.js'] }], edges: [], files: { 'main.js': files['main.js'] } };
  };
  analyze.pipelineVersion = 'v1';
  await sync(repo.root, repo.store, analyze);

  const externallyEnriched = repo.store.load('WORKTREE');
  externallyEnriched.nodes[0].summary = 'Saved by another process';
  repo.store.save('WORKTREE', externallyEnriched);
  const reused = await sync(repo.root, repo.store, analyze);
  assert.equal(reused.nodes[0].summary, 'Saved by another process');
  assert.equal(calls, 1, 'same inputs and same pipeline should use the persisted enriched snapshot');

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
