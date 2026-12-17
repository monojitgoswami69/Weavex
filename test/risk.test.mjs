import test from 'node:test';
import assert from 'node:assert/strict';
import { assessChange } from '../src/risk.mjs';

function graph() {
  const nodes = [
    { id: 'function:a.js:hub', name: 'hub', type: 'function', file: 'a.js', line: 1, endLine: 20, metadata: { metrics: { centrality: 0.9, complexity: 12, tested: false, fanIn: 6 } } },
  ];
  const edges = [];
  for (let i = 0; i < 6; i++) {
    const tested = i < 2;
    nodes.push({ id: `function:a.js:c${i}`, name: `c${i}`, type: 'function', file: 'a.js', line: 30 + i, endLine: 32 + i, metadata: { metrics: { tested } } });
    edges.push({ source: `function:a.js:c${i}`, target: 'function:a.js:hub', label: 'calls', provenance: i < 4 ? 'RESOLVED' : 'INFERRED', confidence: i < 4 ? 0.95 : 0.6 });
  }
  return { nodes, edges };
}

test('assessChange quantifies risk for a connected, complex, partly-untested hub', () => {
  const a = assessChange(graph(), 'hub');
  assert.equal(a.symbol, 'function:a.js:hub');
  assert.equal(a.blastTotal, 6);
  assert.equal(a.untestedAffected, 4);
  assert.equal(a.possiblePaths, 2);
  assert.ok(a.riskScore > 20 && a.riskScore <= 100, `score ${a.riskScore}`);
  assert.ok(['moderate', 'high', 'critical'].includes(a.verdict));
  assert.ok(a.factors.hub > 0.8);
  assert.ok(a.factors.complexity > 0.5);
  assert.ok(a.recommendations.length >= 1);
  // proof paths carry per-hop provenance + confidence
  assert.ok(a.proofPaths.length > 0);
  const hop = a.proofPaths[0].path[0];
  assert.ok(hop.provenance);
  assert.ok(typeof hop.confidence === 'number');
});

test('assessChange reports low risk for an isolated leaf', () => {
  const g = { nodes: [{ id: 'function:a.js:leaf', name: 'leaf', type: 'function', file: 'a.js', metadata: { metrics: { centrality: 0, complexity: 1 } } }], edges: [] };
  const a = assessChange(g, 'leaf');
  assert.equal(a.blastTotal, 0);
  assert.equal(a.verdict, 'low');
  assert.equal(a.reviewRequired, false);
});

test('assessChange errors helpfully for missing and ambiguous symbols', () => {
  assert.throws(() => assessChange(graph(), 'nope'), /not found/);
  const g = graph();
  g.nodes.push({ id: 'function:b.js:hub', name: 'hub', type: 'function', file: 'b.js' });
  assert.throws(() => assessChange(g, 'hub'), /Ambiguous/);
});