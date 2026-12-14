// Regression tests for ST-02 (stamp-keyed WORKTREE cache), ST-13 (published-state
// delta consistency), and ST-12 (bounded commit-revision LRU) in src/server.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { initStore, openStore } from '../src/store.mjs';
import { startServer } from '../src/server.mjs';

function makeGraph(n, key, tag) {
  const nodes = []; const edges = []; const files = {};
  for (let i = 0; i < n; i++) {
    const f = `src/mod-${i}.js`;
    files[f] = `hash-${i}`;
    nodes.push({ id: `file:${f}`, type: 'file', name: `mod-${i}.js`, file: f, line: 1, endLine: 10 });
    nodes.push({ id: `function:${f}:fn${i}`, type: 'function', name: `fn${i}`, file: f, line: 2, endLine: 8 });
    edges.push({ source: `file:${f}`, target: `function:${f}:fn${i}`, label: 'contains' });
    if (i > 0) edges.push({ source: `function:${f}:fn${i}`, target: `function:src/mod-${i - 1}.js:fn${i - 1}`, label: 'calls' });
  }
  return {
    nodes, edges, files, phase: 'complete', worktreeKey: key, pipelineVersion: 12,
    stats: { tag, totalNodes: nodes.length }, analysis: { mode: 'auto', capabilityKey: 'cap-1' },
  };
}

async function makeServer(t, { graph, enableWatch = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'weavex-server-cache-'));
  execFileSync('git', ['init', '-q'], { cwd: root });
  writeFileSync(join(root, 'placeholder.js'), 'export const x = 1;');
  initStore(root);
  const store = openStore(root);
  if (graph) store.save('WORKTREE', graph);
  let loads = 0;
  const realLoad = store.load.bind(store);
  store.load = (rev) => { loads++; return realLoad(rev); };
  const srv = await startServer({ root, store, port: 0, openBrowser: false, enableWatch });
  t.after(async () => { await srv.close(); store.close(); rmSync(root, { recursive: true, force: true }); });
  return { root, store, srv, loads: () => loads };
}

test('ST-02: unchanged WORKTREE stamp serves cached graph across endpoints; a new stamp reloads', async (t) => {
  const { root, store, srv, loads } = await makeServer(t, { graph: makeGraph(150, 'KEY-1', 'v1') });
  const baseline = loads(); // startup load
  for (let i = 0; i < 5; i++) {
    const g = await (await fetch(`${srv.url}/api/graph`)).json();
    assert.equal(g.stats.tag, 'v1');
    await (await fetch(`${srv.url}/api/node?id=function:src/mod-10.js:fn10`)).json();
    await (await fetch(`${srv.url}/api/search?q=fn1`)).json();
    await (await fetch(`${srv.url}/api/impact?symbol=fn10&depth=2`)).json();
  }
  assert.equal(loads(), baseline, 'no store re-read/parse/sanitize while the stamp is unchanged');

  // Another process publishes a new snapshot: the stamp changes and content refreshes.
  const other = openStore(root);
  other.save('WORKTREE', makeGraph(150, 'KEY-2', 'v2'));
  other.close();
  const g2 = await (await fetch(`${srv.url}/api/graph`)).json();
  assert.equal(g2.stats.tag, 'v2', 'stamp change invalidates the cache');
  assert.ok(loads() > baseline);
  const after = loads();
  await (await fetch(`${srv.url}/api/graph`)).json();
  assert.equal(loads(), after, 'new stamp cached again');
});

test('ST-13: sinceVersion deltas never mix another process\'s newer stats into published versions', async (t) => {
  const { root, store, srv } = await makeServer(t, { graph: makeGraph(60, 'KEY-1', 'published-v1') });
  const g0 = await (await fetch(`${srv.url}/api/graph`)).json();
  assert.equal(g0.version, 1);

  // Foreign process publishes a DIFFERENT worktree: deltas cannot describe it.
  const other = openStore(root);
  other.save('WORKTREE', makeGraph(60, 'KEY-2', 'foreign-v2'));
  other.close();
  const ahead = await (await fetch(`${srv.url}/api/graph?sinceVersion=1`)).json();
  assert.equal(ahead.mode, 'full', 'DB ahead of published state must force full mode');
  assert.equal(ahead.stats.tag, 'foreign-v2');

  // Same-worktree republication: delta stats stay the PUBLISHED ones.
  const root2 = mkdtempSync(join(tmpdir(), 'weavex-server-delta2-'));
  t.after(() => rmSync(root2, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: root2 });
  initStore(root2);
  const store2 = openStore(root2);
  t.after(() => store2.close());
  store2.save('WORKTREE', makeGraph(30, 'SAME-KEY', 'published-stats'));
  const srv2 = await startServer({ root: root2, store: store2, port: 0, openBrowser: false, enableWatch: false });
  t.after(() => srv2.close());
  const other2 = openStore(root2);
  const sameKey = makeGraph(30, 'SAME-KEY', 'foreign-stats');
  other2.save('WORKTREE', sameKey);
  other2.close();
  const delta = await (await fetch(`${srv2.url}/api/graph?sinceVersion=1`)).json();
  assert.equal(delta.mode, 'delta');
  assert.deepEqual(delta.stats, { tag: 'published-stats', totalNodes: 60 }, 'delta stats come from the published snapshot');
});

test('ST-12: commit-revision graph cache is LRU-bounded and stays correct past the cap', async (t) => {
  const { root, store, srv, loads } = await makeServer(t);
  for (let i = 0; i < 12; i++) store.save(`rev-${i}`, makeGraph(20, `K${i}`, `tag-${i}`));
  const baseline = loads();
  for (let i = 0; i < 12; i++) {
    const g = await (await fetch(`${srv.url}/api/graph?revision=rev-${i}`)).json();
    assert.equal(g.stats.tag, `tag-${i}`);
  }
  assert.equal(loads() - baseline, 12, 'each distinct revision loaded once');
  // rev-0 was evicted by the LRU (cap 8): re-request reloads it correctly.
  const again = await (await fetch(`${srv.url}/api/graph?revision=rev-0`)).json();
  assert.equal(again.stats.tag, 'tag-0');
  assert.equal(loads() - baseline, 13, 'evicted revision reloaded from store');
  // Recent revisions still cached.
  const recent = await (await fetch(`${srv.url}/api/graph?revision=rev-11`)).json();
  assert.equal(recent.stats.tag, 'tag-11');
  assert.equal(loads() - baseline, 13, 'recent revision served from LRU cache');
});