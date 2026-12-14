import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

  const assistant = await fetch(`${srv.url}/api/assistant`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ question: 'greet', revision: 'WORKTREE' }),
  });
  assert.equal(assistant.status, 404);
  assert.equal('aiConfigured' in health, false);

  const html = await (await fetch(`${srv.url}/`)).text();
  assert.match(html, /Weavex/i);
});

function rawGet(port, path) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path, method: 'GET' }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('CW-20: static serving hardens traversal and tolerates malformed URIs', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'weavex-serve-sec-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: root });
  writeFileSync(join(root, 'index.js'), 'function greet(){return "hi";}\n');
  const base = mkdtempSync(join(tmpdir(), 'weavex-static-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const staticDir = join(base, 'dist');
  const sibling = join(base, 'dist-secret');
  mkdirSync(staticDir, { recursive: true });
  mkdirSync(sibling, { recursive: true });
  writeFileSync(join(staticDir, 'index.html'), '<html>Weavex</html>');
  writeFileSync(join(staticDir, 'app.js'), 'console.log(1);');
  writeFileSync(join(sibling, 'leak.txt'), 'TOP-SECRET');

  initStore(root);
  const store = openStore(root);
  t.after(() => store.close());
  await sync(root, store, analyze);
  const srv = await startServer({ root, store, port: 0, openBrowser: false, enableWatch: false, staticDir });
  t.after(() => srv.close());
  const port = new URL(srv.url).port;

  const ok = await rawGet(port, '/app.js');
  assert.equal(ok.status, 200);
  assert.match(ok.body, /console\.log/);

  // A sibling directory sharing the static-dir prefix must not be servable.
  const leak = await rawGet(port, '/%2e%2e/dist-secret/leak.txt');
  assert.ok(!leak.body.includes('TOP-SECRET'), 'sibling-prefix traversal must not leak');
  const leak2 = await rawGet(port, '/../dist-secret/leak.txt');
  assert.ok(!leak2.body.includes('TOP-SECRET'));

  // Malformed percent-encoding must fall back to the SPA shell, not a 500.
  const malformed = await rawGet(port, '/%ZZ');
  assert.ok(malformed.status < 500, `malformed URI should not 500 (got ${malformed.status})`);
});

test('SEC-01: server rejects non-loopback Host/Origin (DNS-rebinding defense)', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'weavex-serve-sec01-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: root });
  writeFileSync(join(root, 'index.js'), 'function greet(){return "hi";}\n');
  initStore(root);
  const store = openStore(root);
  t.after(() => store.close());
  await sync(root, store, analyze);
  const srv = await startServer({ root, store, port: 0, openBrowser: false, enableWatch: false });
  t.after(() => srv.close());
  const port = new URL(srv.url).port;

  const req = (headers) => new Promise((resolve, reject) => {
    const r = http.request({ hostname: '127.0.0.1', port, path: '/api/graph', method: 'GET', headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    r.on('error', reject);
    r.end();
  });

  assert.equal((await req({ Host: `127.0.0.1:${port}` })).status, 200, 'loopback Host allowed');
  assert.equal((await req({ Host: `localhost:${port}` })).status, 200, 'localhost Host allowed');
  const rebinding = await req({ Host: `weavex-attack.example:${port}` });
  assert.equal(rebinding.status, 403, 'DNS-rebinding Host rejected');
  assert.ok(!rebinding.body.includes('nodes'), 'must not leak graph data');
  assert.equal((await req({ Host: `127.0.0.1:${port}`, Origin: 'http://weavex-attack.example' })).status, 403, 'cross-origin Origin rejected');
  assert.equal((await req({ Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}` })).status, 200, 'same-origin Origin allowed');
});
