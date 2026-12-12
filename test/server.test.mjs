import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { initStore, openStore } from '../src/store.mjs';
import { analyze } from '../src/analyze.mjs';
import { sync } from '../src/sync.mjs';
import { startServer } from '../src/server.mjs';

test('weavex serve exposes API endpoints, static Explorer HTML, and shuts down cleanly', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'weavex-serve-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: root });
  writeFileSync(join(root, 'index.js'), 'function greet() { return "hi"; }\nfunction main() { return greet(); }\nmain();\n');

  initStore(root);
  const store = openStore(root);
  t.after(() => store.close());
  await sync(root, store, analyze);

  const srv = await startServer({ root, store, port: 0, openBrowser: false, enableWatch: false });
  t.after(() => srv.close());

  const health = await (await fetch(`${srv.url}/api/health`)).json();
  assert.equal(health.ok, true);
  assert.equal(health.revisionCount, 1);

  const revs = await (await fetch(`${srv.url}/api/revisions`)).json();
  assert.equal(revs.revisions[0].revision, 'WORKTREE');
  assert.ok(revs.revisions[0].nodeCount >= 3);

  const graph = await (await fetch(`${srv.url}/api/graph?revision=WORKTREE`)).json();
  assert.ok(graph.nodes.length >= 3);
  assert.ok(graph.edges.length >= 2);

  const search = await (await fetch(`${srv.url}/api/search?q=greet`)).json();
  assert.ok(search.results.some(n => n.name === 'greet'));

  const imp = await (await fetch(`${srv.url}/api/impact?symbol=greet`)).json();
  assert.ok(imp.results.some(r => r.name === 'main'));

  const assistant = await (await fetch(`${srv.url}/api/assistant`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ question: 'greet', revision: 'WORKTREE' }),
  })).json();
  assert.equal(assistant.mode, 'local-search');
  assert.ok(assistant.nodes.some(n => n.name === 'greet'));

  const html = await (await fetch(`${srv.url}/`)).text();
  assert.match(html, /Weavex/i);
});
