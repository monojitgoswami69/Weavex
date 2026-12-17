import test from 'node:test';
import assert from 'node:assert/strict';
import { planChange } from '../src/plan.mjs';

function graph() {
  const nodes = [
    { id: 'function:a.js:hub', name: 'hub', type: 'function', file: 'a.js', line: 1, endLine: 30, metadata: { metrics: { centrality: 0.9, complexity: 12, tested: false, fanIn: 6 } } },
  ];
  const edges = [];
  for (let i = 0; i < 6; i++) {
    nodes.push({ id: `function:a.js:c${i}`, name: `c${i}`, type: 'function', file: 'a.js', line: 40 + i, endLine: 42 + i, metadata: { metrics: { tested: i < 2 } } });
    edges.push({ source: `function:a.js:c${i}`, target: 'function:a.js:hub', label: 'calls', provenance: 'RESOLVED', confidence: 0.95 });
  }
  return { nodes, edges, files: { 'a.js': '' } };
}

test('planChange returns an ordered safe sequence ending in verify', () => {
  const p = planChange(graph(), 'hub', { intent: 'rename hub' });
  assert.equal(p.symbol, 'function:a.js:hub');
  assert.equal(p.intent, 'rename hub');
  assert.ok(p.riskScore > 0);
  assert.ok(p.steps.length >= 2);
  assert.equal(p.steps[0].action, 'review-blast-radius');
  assert.equal(p.steps[p.steps.length - 1].action, 'verify-change');
  // orders are sequential
  p.steps.forEach((s, i) => assert.equal(s.order, i + 1));
  // a complex, partly-untested hub should advise tests + shim
  const actions = p.steps.map(s => s.action);
  assert.ok(actions.includes('add-or-run-tests'));
  assert.ok(actions.includes('keep-compatible-shim'));
});

test('planChange errors for missing symbol', () => {
  assert.throws(() => planChange(graph(), 'nope'), /not found/);
});