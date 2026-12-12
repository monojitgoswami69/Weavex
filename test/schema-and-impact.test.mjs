import test from 'node:test';
import assert from 'node:assert/strict';
import { GraphBuilder, validateAndReconcile, makeEvidence } from '../src/schema.mjs';
import { impact, neighborhood } from '../src/impact.mjs';
import { diffGraphs } from '../src/diff.mjs';

test('GraphBuilder merges evidence and promotes higher provenance without duplicate edges', () => {
  const graph = { nodes: [], edges: [], files: { 'a.ts': 'h1', 'b.ts': 'h2' }, unresolved: [], diagnostics: [] };
  const b = new GraphBuilder(graph);
  b.addNode({ id: 'file:a.ts', name: 'a.ts', type: 'file', file: 'a.ts' });
  b.addNode({ id: 'file:b.ts', name: 'b.ts', type: 'file', file: 'b.ts' });
  b.addEdge({
    source: 'file:a.ts', target: 'file:b.ts', label: 'imports', provenance: 'INFERRED',
    file: 'a.ts', line: 1, detector: 'd1',
    evidence: [makeEvidence({ file: 'a.ts', line: 1, detector: 'd1', provenance: 'INFERRED' })],
  });
  b.addEdge({
    source: 'file:a.ts', target: 'file:b.ts', label: 'imports', provenance: 'RESOLVED',
    file: 'a.ts', line: 4, detector: 'd2',
    evidence: [makeEvidence({ file: 'a.ts', line: 4, detector: 'd2', provenance: 'RESOLVED' })],
  });
  b.commit();
  validateAndReconcile(graph);

  assert.equal(graph.edges.length, 1);
  assert.equal(graph.edges[0].provenance, 'RESOLVED');
  assert.equal(graph.edges[0].evidence.length, 2);
  assert.equal(graph.stats.nodeCount, 2);
  assert.equal(graph.stats.edgeCount, 1);
});

test('validateAndReconcile drops self-imports and dangling edges', () => {
  const graph = {
    nodes: [{ id: 'file:a.ts', name: 'a.ts', type: 'file', file: 'a.ts' }],
    edges: [
      { source: 'file:a.ts', target: 'file:a.ts', label: 'imports', provenance: 'EXTRACTED' },
      { source: 'file:a.ts', target: 'file:missing.ts', label: 'calls', provenance: 'EXTRACTED' },
    ],
    files: { 'a.ts': 'h1' },
    unresolved: [],
    diagnostics: [],
  };
  validateAndReconcile(graph);
  assert.equal(graph.edges.length, 0);
  assert.equal(graph.diagnostics.length, 1);
});

test('relationship-aware impact traverses full DB -> fn -> route -> client -> test chain without containment explosion', () => {
  const graph = {
    nodes: [
      { id: 'repo:root', name: 'repo', type: 'repository' },
      { id: 'table:orders', name: 'orders', type: 'table' },
      { id: 'function:svc.ts:getOrders', name: 'getOrders', type: 'function', file: 'svc.ts', line: 1 },
      { id: 'route:api.ts:GET:%2Fapi%2Forders', name: 'GET /api/orders', type: 'route', file: 'api.ts', line: 1 },
      { id: 'function:ui.tsx:OrdersPage', name: 'OrdersPage', type: 'function', file: 'ui.tsx', line: 1 },
      { id: 'test_suite:orders.test.ts', name: 'orders.test.ts', type: 'test_suite', file: 'orders.test.ts', line: 1 },
      { id: 'function:unrelated.ts:helper', name: 'helper', type: 'function', file: 'unrelated.ts', line: 1 },
    ],
    edges: [
      { source: 'repo:root', target: 'function:unrelated.ts:helper', label: 'contains', provenance: 'EXTRACTED' },
      { source: 'repo:root', target: 'table:orders', label: 'contains', provenance: 'EXTRACTED' },
      { source: 'function:svc.ts:getOrders', target: 'table:orders', label: 'reads_from', provenance: 'EXTRACTED' },
      { source: 'route:api.ts:GET:%2Fapi%2Forders', target: 'function:svc.ts:getOrders', label: 'handles', provenance: 'RESOLVED' },
      { source: 'function:ui.tsx:OrdersPage', target: 'route:api.ts:GET:%2Fapi%2Forders', label: 'fetches', provenance: 'RESOLVED' },
      { source: 'test_suite:orders.test.ts', target: 'function:svc.ts:getOrders', label: 'tests', provenance: 'RESOLVED' },
    ],
    files: {},
  };

  // Note: handles is forward (route -> handler), so reverse from getOrders reaches test_suite, NOT unrelated!
  const hits = impact(graph, 'table:orders');
  const ids = hits.map(h => h.node.id);
  assert.ok(ids.includes('function:svc.ts:getOrders'));
  assert.ok(ids.includes('test_suite:orders.test.ts'));
  assert.ok(!ids.includes('repo:root'), 'must not propagate through contains');
  assert.ok(!ids.includes('function:unrelated.ts:helper'), 'must not mark unrelated nodes');

  const testsOnly = impact(graph, 'table:orders', { onlyTests: true });
  assert.equal(testsOnly.length, 1);
  assert.equal(testsOnly[0].node.id, 'test_suite:orders.test.ts');

  const limited = impact(graph, 'table:orders', { maxDepth: 1 });
  assert.deepEqual(limited.map(h => h.node.id), ['function:svc.ts:getOrders']);

  const hood = neighborhood(graph, 'function:svc.ts:getOrders');
  assert.equal(hood.dependencies.length, 1);
  assert.equal(hood.dependents.length, 2);
});

test('diffGraphs reports added, removed, and changed nodes and edges', () => {
  const before = {
    nodes: [
      { id: 'file:a.ts', name: 'a.ts', type: 'file', file: 'a.ts', line: 1 },
      { id: 'file:old.ts', name: 'old.ts', type: 'file', file: 'old.ts', line: 1 },
    ],
    edges: [{ source: 'file:a.ts', target: 'file:old.ts', label: 'imports', provenance: 'EXTRACTED' }],
    files: { 'a.ts': 'hash1', 'old.ts': 'hash2' },
  };
  const after = {
    nodes: [
      { id: 'file:a.ts', name: 'a.ts', type: 'file', file: 'a.ts', line: 1 },
      { id: 'file:new.ts', name: 'new.ts', type: 'file', file: 'new.ts', line: 1 },
    ],
    edges: [{ source: 'file:a.ts', target: 'file:new.ts', label: 'imports', provenance: 'EXTRACTED' }],
    files: { 'a.ts': 'hash1-modified', 'new.ts': 'hash3' },
  };
  const diff = diffGraphs(before, after);
  assert.equal(diff.summary.addedNodes, 1);
  assert.equal(diff.summary.removedNodes, 1);
  assert.equal(diff.summary.changedNodes, 1);
  assert.equal(diff.summary.addedEdges, 1);
  assert.equal(diff.summary.removedEdges, 1);
});
