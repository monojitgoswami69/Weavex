import test from 'node:test';
import assert from 'node:assert/strict';
import { impact } from '../src/impact.mjs';

const graph = {
  nodes: [
    { id: 'f:leaf', name: 'leaf', type: 'function' },
    { id: 'f:mid', name: 'middle', type: 'function' },
    { id: 'f:top', name: 'top', type: 'function' },
    { id: 'f:other', name: 'other', type: 'function' },
    { id: 'f:isolated', name: 'isolated', type: 'function' },
  ],
  edges: [
    { source: 'f:mid', target: 'f:leaf', label: 'calls' },
    { source: 'f:top', target: 'f:mid', label: 'CALLS' },
    { source: 'f:other', target: 'f:leaf', label: 'calls' },
    { source: 'f:mid', target: 'f:top', label: 'calls' }, // cycle
  ],
};

test('returns reverse callers with shortest target-to-caller paths and handles cycles', () => {
  const result = impact(graph, 'f:leaf');
  assert.deepEqual(result.map(({ node, path }) => [node.id, path]), [
    ['f:mid', ['f:leaf', 'f:mid']],
    ['f:other', ['f:leaf', 'f:other']],
    ['f:top', ['f:leaf', 'f:mid', 'f:top']],
  ]);
});

test('resolves a unique name and errors helpfully for ambiguous and missing symbols', () => {
  assert.equal(impact(graph, 'leaf').length, 3);
  const duplicate = { ...graph, nodes: [...graph.nodes, { id: 'f:leaf2', name: 'leaf' }] };
  assert.throws(() => impact(duplicate, 'leaf'), /Ambiguous symbol.*f:leaf.*f:leaf2/);
  assert.throws(() => impact(graph, 'nope'), /not found by exact ID or unique name/);
});
