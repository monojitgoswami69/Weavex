import test from 'node:test';
import assert from 'node:assert/strict';
import { enrichGraph, edgeConfidence, symbolComplexity } from '../src/metrics.mjs';
import { analyze } from '../src/analyze.mjs';

test('edgeConfidence maps provenance to a bounded confidence and bumps for evidence', () => {
  assert.equal(edgeConfidence({ provenance: 'RESOLVED' }), 0.95);
  assert.equal(edgeConfidence({ provenance: 'EXTRACTED' }), 0.9);
  assert.equal(edgeConfidence({ provenance: 'INFERRED' }), 0.6);
  assert.equal(edgeConfidence({ provenance: 'UNRESOLVED' }), 0.2);
  assert.ok(edgeConfidence({ provenance: 'EXTRACTED', evidence: [{}, {}, {}] }) > 0.9);
  assert.ok(edgeConfidence({ provenance: 'OBSERVED', evidence: [{}, {}, {}, {}, {}, {}] }) <= 1);
});

test('symbolComplexity counts decision points in the declaration span + 1', () => {
  const source = ['function f(x) {', '  if (x) { return 1; }', '  for (let i=0;i<x;i++) {}', '  return x ? 1 : 0;', '}'].join('\n');
  const node = { line: 1, endLine: 5 };
  const c = symbolComplexity(source, node);
  assert.ok(c >= 4, `expected >=4 decisions+1, got ${c}`);
  assert.equal(symbolComplexity(source, { line: 0, endLine: 5 }), null);
  assert.equal(symbolComplexity('', node), null);
});

test('enrichGraph computes semantic fan-in/out, centrality, test linkage and provenance profile', () => {
  const graph = {
    nodes: [
      { id: 'file:a.js', name: 'a.js', type: 'file', file: 'a.js' },
      { id: 'function:a.js:leaf', name: 'leaf', type: 'function', file: 'a.js', line: 1, endLine: 3 },
      { id: 'function:a.js:caller', name: 'caller', type: 'function', file: 'a.js', line: 5, endLine: 7 },
      { id: 'test_case:a.test.js:t', name: 't', type: 'test_case', file: 'a.test.js' },
    ],
    edges: [
      { source: 'file:a.js', target: 'function:a.js:leaf', label: 'contains', provenance: 'EXTRACTED' },
      { source: 'function:a.js:caller', target: 'function:a.js:leaf', label: 'calls', provenance: 'RESOLVED' },
      { source: 'test_case:a.test.js:t', target: 'function:a.js:leaf', label: 'tests', provenance: 'EXTRACTED' },
    ],
  };
  enrichGraph(graph, { sources: {} });
  const leaf = graph.nodes.find(n => n.id === 'function:a.js:leaf');
  const m = leaf.metadata.metrics;
  // contains is structural (impactDirection none) and must NOT count as fan-in.
  assert.equal(m.fanIn, 2); // calls + tests
  assert.equal(m.testCount, 1);
  assert.equal(m.tested, true);
  assert.equal(m.weightedFanIn, 3 + 2); // RESOLVED=3, EXTRACTED=2
  assert.ok(m.centrality > 0 && m.centrality <= 1);
  assert.ok(m.provenance.RESOLVED >= 1);
  assert.ok(m.confidence > 0 && m.confidence <= 1);
  // every edge gained a confidence
  for (const e of graph.edges) assert.ok(typeof e.confidence === 'number');
  // graph-level summary
  assert.ok(graph.stats.metrics.topCentral.length >= 1);
  assert.equal(graph.stats.metrics.testedSymbols, 1);
});

test('analyze() attaches node metrics and edge confidence end-to-end', async () => {
  const files = {
    'a.js': 'export function busy(x) {\n  if (x) { return 1; }\n  while (x) { x--; }\n  return x;\n}\n',
    'b.js': 'import { busy } from "./a.js";\nexport function use() { return busy(3); }\n',
  };
  const graph = await analyze(files);
  const busy = graph.nodes.find(n => n.name === 'busy' && n.type === 'function');
  assert.ok(busy, 'busy function extracted');
  assert.ok(busy.metadata.metrics, 'metrics attached');
  assert.ok(busy.metadata.metrics.complexity >= 3, 'complexity from branches');
  assert.ok(graph.edges.every(e => typeof e.confidence === 'number'), 'all edges have confidence');
  assert.ok(graph.stats.metrics, 'graph metrics summary present');
});