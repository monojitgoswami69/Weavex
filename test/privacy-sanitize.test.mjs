// Regression tests for ST-05 (shared DAG references) and MCP-06 (structural node
// field whitelist) in src/sanitize.mjs. Existing privacy-boundaries tests remain
// authoritative for secret redaction and must keep passing unchanged.
import test from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeValue, sanitizeGraph, sanitizeString } from '../src/sanitize.mjs';

test('ST-05: shared non-cyclic references survive sanitization instead of being dropped', () => {
  const shared = { name: 'shared-config', retries: 3 };
  const out = sanitizeValue({ a: shared, b: shared, list: [shared, shared] }, 'root');
  assert.deepEqual(out.a, shared);
  assert.deepEqual(out.b, shared, 'second occurrence of a shared object must not be dropped');
  assert.deepEqual(out.list[0], shared);
  assert.deepEqual(out.list[1], shared, 'shared array items must not become null/undefined');
});

test('ST-05: true cycles are still cut and depth bound still applies', () => {
  const cyc = { name: 'cyc' };
  cyc.self = cyc;
  const out = sanitizeValue(cyc, 'root');
  assert.equal(out.name, 'cyc');
  assert.equal(out.self, undefined, 'ancestor cycle must be cut');

  const a = { name: 'a' }; const b = { name: 'b', a }; a.b = b;
  const cut = sanitizeValue(a, 'root');
  assert.equal(cut.b.a, undefined, 'mutual cycle must be cut');

  let deep = { leaf: true };
  for (let i = 0; i < 12; i++) deep = { nested: deep };
  const bounded = sanitizeValue(deep, 'root');
  let cursor = bounded; let depth = 0;
  while (cursor?.nested) { cursor = cursor.nested; depth++; }
  assert.ok(depth <= 9, 'depth bound must still limit recursion');
});

test('ST-05: sanitization stays idempotent with shared references', () => {
  const shared = { token: 'ghp_123456789012345678901234567890123456', note: 'ok' };
  const input = { x: shared, y: shared };
  const once = sanitizeValue(input, 'root');
  const twice = sanitizeValue(once, 'root');
  assert.deepEqual(twice, once);
  assert.equal(twice.x.token, undefined, 'secrets inside shared objects stay redacted');
  assert.equal(twice.y.note, 'ok');
});

test('MCP-06: node-shaped objects keep structural signature/code/state fields', () => {
  const brief = {
    id: 'function:app.js:handler', type: 'function', name: 'handler',
    signature: '(req, res) => void', code: 'handler-body', state: 'active',
  };
  const out = sanitizeValue({ results: [brief] }, 'payload');
  assert.equal(out.results[0].signature, '(req, res) => void');
  assert.equal(out.results[0].code, 'handler-body');
  assert.equal(out.results[0].state, 'active');
});

test('MCP-06: secret values inside whitelisted node fields are still redacted', () => {
  const node = {
    id: 'x', type: 'oauth',
    signature: 'Bearer abcdef123456789',
    code: 'https://user:pass@host/path?token=abc',
    state: 'ghp_123456789012345678901234567890123456',
  };
  const out = sanitizeValue(node, 'node');
  assert.equal(out.signature, 'Bearer [REDACTED]');
  assert.ok(!out.code.includes('pass@'), 'connection-string userinfo redacted');
  assert.ok(!out.code.includes('token=abc'), 'query values redacted');
  assert.equal(out.state, '[REDACTED]');
});

test('MCP-06: non-node objects and sensitive containers keep full redaction', () => {
  const evidence = { metadata: { signature: 'abc', code: 'xyz', state: 's' }, token: 't', password: 'p' };
  const out = sanitizeValue(evidence, 'evidence');
  assert.deepEqual(out.metadata, {}, 'plain metadata objects still drop signature/code/state');
  assert.equal(out.token, undefined);
  assert.equal(out.password, undefined);

  const nodeWithContainers = { id: 'n', type: 'function', headers: { authorization: 'Bearer zzzzzzzzzzz' }, token: 'abc', signature: 'ok' };
  const nodeOut = sanitizeValue(nodeWithContainers, 'node');
  assert.equal(nodeOut.headers, undefined, 'sensitive containers dropped even on nodes');
  assert.equal(nodeOut.token, undefined);
  assert.equal(nodeOut.signature, 'ok');

  // Objects lacking the node shape (no string id+type) get no whitelist.
  const fake = { id: 42, type: 'function', signature: 'secret-sig' };
  assert.equal(sanitizeValue(fake, 'x').signature, undefined);
});

test('MCP-06 + ST-05: sanitizeGraph round-trip keeps signatures and shared metadata', () => {
  const sharedMeta = { context: { category: 'production', runtime: 'server' } };
  const graph = {
    nodes: [
      { id: 'file:a.js', type: 'file', name: 'a.js', metadata: sharedMeta },
      { id: 'function:a.js:fn', type: 'function', name: 'fn', signature: '(x: number) => number', metadata: sharedMeta },
    ],
    edges: [{ source: 'file:a.js', target: 'function:a.js:fn', label: 'contains', metadata: sharedMeta }],
    files: { 'a.js': 'h' },
  };
  sanitizeGraph(graph);
  const again = JSON.parse(JSON.stringify(graph));
  sanitizeGraph(again);
  assert.deepEqual(again, graph, 'sanitizeGraph must stay round-trip stable');
  assert.equal(graph.nodes[1].signature, '(x: number) => number');
  assert.deepEqual(graph.nodes[0].metadata, sharedMeta);
  assert.deepEqual(graph.nodes[1].metadata, sharedMeta, 'shared metadata preserved on every node');
  assert.equal(sanitizeString('Bearer abcdef123456789'), 'Bearer [REDACTED]');
});