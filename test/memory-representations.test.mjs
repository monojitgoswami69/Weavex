import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildRepresentations } from '../src/memory-representations.mjs';

function fixture() {
  return {
    worktreeKey: 'rev1',
    files: { 'src/api.mjs': {}, 'src/db.mjs': {}, 'test/api.test.mjs': {} },
    nodes: [
      { id: 'application:api', type: 'application', name: 'api', file: 'src/api.mjs', communityId: 1, metadata: { kind: 'service', root: 'src' } },
      { id: 'route:src/api.mjs:GET:%2Fusers', type: 'route', name: 'GET /users', file: 'src/api.mjs', line: 10, communityId: 1, metadata: { method: 'GET', path: '/users' } },
      { id: 'function:src/api.mjs:listUsers', type: 'function', name: 'listUsers', file: 'src/api.mjs', line: 12, endLine: 20, symbolHash: 'sh1', signature: 'async function listUsers(req)', docstring: 'List all users from the database.', communityId: 1 },
      { id: 'function:src/api.mjs:trivial', type: 'function', name: 'trivial', file: 'src/api.mjs', line: 30, symbolHash: 'shT', communityId: 1 },
      { id: 'function:src/db.mjs:query', type: 'function', name: 'query', file: 'src/db.mjs', line: 5, symbolHash: 'sh2', communityId: 1 },
      { id: 'database:users', type: 'database', name: 'users', file: 'src/db.mjs', communityId: 1 },
      { id: 'test_suite:api', type: 'test_suite', name: 'api tests', file: 'test/api.test.mjs', communityId: 1 },
    ],
    edges: [
      { source: 'file:src/api.mjs', target: 'function:src/api.mjs:listUsers', label: 'exports', provenance: 'EXTRACTED' },
      { source: 'file:src/db.mjs', target: 'function:src/db.mjs:query', label: 'exports', provenance: 'EXTRACTED' },
      { source: 'application:api', target: 'route:src/api.mjs:GET:%2Fusers', label: 'exposes', provenance: 'EXTRACTED' },
      { source: 'route:src/api.mjs:GET:%2Fusers', target: 'function:src/api.mjs:listUsers', label: 'handles', provenance: 'RESOLVED' },
      { source: 'function:src/api.mjs:listUsers', target: 'function:src/db.mjs:query', label: 'calls', provenance: 'RESOLVED' },
      { source: 'function:src/db.mjs:query', target: 'database:users', label: 'reads_from', provenance: 'INFERRED' },
      { source: 'test_suite:api', target: 'function:src/api.mjs:listUsers', label: 'tests', provenance: 'RESOLVED' },
    ],
  };
}

test('representations cover all priority categories', () => {
  const recs = buildRepresentations(fixture(), { repoId: 'r1', project: 'demo' });
  const kinds = new Set(recs.map((r) => r.kind));
  for (const k of ['overview', 'service', 'route', 'symbol', 'resource', 'test']) assert.ok(kinds.has(k), `category ${k}`);
});

test('symbol record is grounded in docstring/signature/relationships, not invented purpose', () => {
  const recs = buildRepresentations(fixture(), { repoId: 'r1', project: 'demo' });
  const sym = recs.find((r) => r.nodeId === 'function:src/api.mjs:listUsers');
  assert.ok(sym, 'exported function included');
  assert.ok(sym.text.includes('listUsers'));
  assert.ok(sym.text.includes('src/api.mjs:12'), 'file:line');
  assert.ok(sym.text.includes('List all users from the database'), 'existing docstring used');
  assert.ok(sym.text.includes('async function listUsers(req)'), 'signature used');
  assert.ok(sym.text.includes('calls query'), 'verified relationship');
  assert.ok(sym.text.includes('Exported'));
});

test('exported symbol included even without docstring; trivial unexported excluded', () => {
  const recs = buildRepresentations(fixture(), { repoId: 'r1', project: 'demo' });
  assert.ok(recs.some((r) => r.nodeId === 'function:src/db.mjs:query'), 'exported query included');
  assert.ok(!recs.some((r) => r.nodeId === 'function:src/api.mjs:trivial'), 'trivial unexported excluded');
});

test('route record carries method/path/handler/service', () => {
  const recs = buildRepresentations(fixture(), { repoId: 'r1', project: 'demo' });
  const route = recs.find((r) => r.kind === 'route');
  assert.ok(route.text.includes('GET /users'));
  assert.ok(route.text.includes('listUsers'), 'handler');
  assert.ok(route.text.includes('api'), 'service');
});

test('inferred relationships are labelled', () => {
  const recs = buildRepresentations(fixture(), { repoId: 'r1', project: 'demo' });
  const db = recs.find((r) => r.nodeId === 'database:users');
  assert.ok(db.text.includes('(inferred)'), 'INFERRED reads_from labelled');
});

test('external_id rules: weavex prefix, not file:, <=300, no newline, stable, long ids hashed', () => {
  const recs = buildRepresentations(fixture(), { repoId: 'r1', project: 'demo' });
  for (const r of recs) {
    assert.ok(r.external_id.startsWith('weavex:r1:'));
    assert.ok(!r.external_id.startsWith('file:'));
    assert.ok(r.external_id.length <= 300);
    assert.ok(!/[\r\n]/.test(r.external_id));
  }
  const again = buildRepresentations(fixture(), { repoId: 'r1', project: 'demo' });
  assert.equal(recs.find((r) => r.kind === 'symbol').external_id, again.find((r) => r.kind === 'symbol').external_id, 'stable');
  const longGraph = fixture();
  longGraph.nodes[2].id = 'function:' + 'x'.repeat(400) + ':name';
  longGraph.edges = longGraph.edges.map((e) => ({ ...e, source: e.source === 'function:src/api.mjs:listUsers' ? longGraph.nodes[2].id : e.source, target: e.target === 'function:src/api.mjs:listUsers' ? longGraph.nodes[2].id : e.target }));
  const longRecs = buildRepresentations(longGraph, { repoId: 'r1', project: 'demo' });
  const longSym = longRecs.find((r) => r.nodeId === longGraph.nodes[2].id);
  assert.ok(longSym.external_id.length <= 300, 'long id hashed to <=300');
});

test('labels carry project/category/kind/entity for resolution', () => {
  const recs = buildRepresentations(fixture(), { repoId: 'r1', project: 'demo' });
  const sym = recs.find((r) => r.nodeId === 'function:src/api.mjs:listUsers');
  assert.equal(sym.labels.project, 'demo');
  assert.equal(sym.labels.category, 'symbol');
  assert.equal(sym.labels.entity, 'function:src/api.mjs:listUsers');
  assert.equal(sym.labels.language, 'javascript');
});

test('no full source uploaded; records are concise', () => {
  const recs = buildRepresentations(fixture(), { repoId: 'r1', project: 'demo' });
  for (const r of recs) assert.ok(r.text.length < 2000, `record concise (${r.text.length})`);
});

test('record hash changes when entity content (symbolHash) changes → incremental trigger', () => {
  const a = buildRepresentations(fixture(), { repoId: 'r1', project: 'demo' });
  const g2 = fixture();
  g2.nodes.find((n) => n.id === 'function:src/api.mjs:listUsers').symbolHash = 'sh1-changed';
  const b = buildRepresentations(g2, { repoId: 'r1', project: 'demo' });
  const ha = a.find((r) => r.nodeId === 'function:src/api.mjs:listUsers').hash;
  const hb = b.find((r) => r.nodeId === 'function:src/api.mjs:listUsers').hash;
  assert.notEqual(ha, hb, 'hash reflects entity content change');
  assert.equal(a.find((r) => r.nodeId === 'function:src/api.mjs:listUsers').nodeHash, 'sh1');
});