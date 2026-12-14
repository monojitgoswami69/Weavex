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

test('C-SEC-02: SSE connected payload sanitizes secret literals in the change report', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'weavex-serve-sse-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...a) => execFileSync('git', a, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q');
  git('config', 'user.email', 'sse@example.invalid');
  git('config', 'user.name', 'SSE');
  git('config', 'commit.gpgSign', 'false');
  const SECRET = 'ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345';
  const route = (body) => `const express = require('express');\nconst app = express();\napp.get('/api/user', (req, res) => {\n  res.json(${body});\n});\n`;
  const consumer = "export async function loadUser() {\n  const r = await fetch('/api/user');\n  const j = await r.json();\n  return j.token;\n}\n";
  writeFileSync(join(root, 'api.js'), route(`{ token: "${SECRET}", name: "alice" }`));
  writeFileSync(join(root, 'consumer.js'), consumer);
  git('add', '.');
  git('commit', '-qm', 'base');
  // Remove the token field -> a breaking contract change whose before.rhs carries the secret.
  writeFileSync(join(root, 'api.js'), route('{ name: "alice" }'));
  initStore(root);
  const store = openStore(root);
  t.after(() => store.close());
  await sync(root, store, analyze);
  const srv = await startServer({ root, store, port: 0, openBrowser: false, enableWatch: false });
  t.after(() => srv.close());
  const port = new URL(srv.url).port;
  // Populate lastChangeReport through the canonical (sanitized) API egress.
  const changes = await (await fetch(`${srv.url}/api/changes?base=HEAD&target=WORKTREE`)).json();
  assert.ok(JSON.stringify(changes).includes('[REDACTED]'), 'fixture must exercise secret redaction in the change report');
  // Read the SSE `connected` event and assert it is sanitized too.
  const connected = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('SSE connected timeout')), 8000);
    const r = http.request({ hostname: '127.0.0.1', port, path: '/api/events', method: 'GET', headers: { Accept: 'text/event-stream' } }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (c) => {
        buf += c;
        const m = buf.match(/event: connected\ndata: (.*)\n/);
        if (m) { clearTimeout(timer); r.destroy(); resolve(JSON.parse(m[1])); }
      });
    });
    r.on('error', (e) => { if (e.code !== 'ECONNRESET') { clearTimeout(timer); reject(e); } });
    r.end();
  });
  const serialized = JSON.stringify(connected.changeReport ?? {});
  assert.ok(!serialized.includes(SECRET), 'SSE connected must not leak the raw secret literal');
  assert.ok(serialized.includes('[REDACTED]'), 'SSE connected change report must be redacted like other egress');
});
