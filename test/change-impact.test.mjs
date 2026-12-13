import test from 'node:test';
import assert from 'node:assert/strict';
import { getChangeImpact } from '../src/change-impact.mjs';

const service = { id: 'app:api', type: 'application', name: 'API', metadata: { root: 'api' } };
const frontend = { id: 'app:web', type: 'application', name: 'Web', metadata: { root: 'web' } };
const handler = { id: 'function:api/index.js:handler', name: 'handler', type: 'function', file: 'api/index.js', line: 4, symbolHash: 'old-hash' };
const unchanged = { id: 'function:api/index.js:unchanged', name: 'unchanged', type: 'function', file: 'api/index.js', line: 9, symbolHash: 'same-hash' };
const endpoint = { id: 'route:GET:/summary', name: 'GET /summary', type: 'route', file: 'api/routes.js', line: 7 };
const client = { id: 'function:web/index.js:loadSummary', name: 'loadSummary', type: 'function', file: 'web/index.js', line: 12 };
const edges = [
  { source: endpoint.id, target: handler.id, label: 'handles', provenance: 'RESOLVED', file: endpoint.file, line: 8 },
  { source: client.id, target: endpoint.id, label: 'fetches', provenance: 'EXTRACTED', file: client.file, line: 14 },
];

function snapshots() {
  const before = {
    nodes: [service, frontend, handler, unchanged, endpoint, client],
    edges,
    files: { [handler.file]: 'old-file', [endpoint.file]: 'unchanged-route', [client.file]: 'unchanged-web' },
  };
  const after = {
    ...before,
    nodes: [service, frontend, { ...handler, symbolHash: 'new-hash' }, { ...unchanged, line: 10 }, endpoint, client],
    files: { ...before.files, [handler.file]: 'new-file' },
  };
  return { before, after };
}

test('body-only edit traces callers across services and retains the exact edge evidence', () => {
  const { before, after } = snapshots();
  const result = getChangeImpact(before, after);
  assert.equal(result.fileCount, 1);
  assert.deepEqual(result.changes.map(({ status, node }) => [status, node.id]), [['modified', handler.id]]);
  assert.equal(result.paths[0].crossService, true);
  assert.equal(result.paths[0].application, 'Web');
  assert.deepEqual(result.highlightPath, [handler.id, endpoint.id, client.id]);
  assert.deepEqual(result.paths[0].relations.map(({ label, file, line }) => [label, file, line]), [
    ['handles', endpoint.file, 8], ['fetches', client.file, 14],
  ]);
});

test('legacy snapshots fall back to file evidence and removals preserve the HEAD path', () => {
  const { before, after } = snapshots();
  const oldGraph = {
    ...before,
    nodes: before.nodes.map(({ symbolHash, ...node }) => node),
  };
  assert.deepEqual(getChangeImpact(oldGraph, after).changes.map(({ basis, node }) => [basis, node.file]), [['file', handler.file]]);

  const removedGraph = { ...after, nodes: after.nodes.filter(node => node.id !== handler.id), edges: edges.slice(1) };
  const removed = getChangeImpact(before, removedGraph);
  assert.equal(removed.changes[0].status, 'removed');
  assert.equal(removed.paths[0].revision, 'HEAD');
  assert.deepEqual(removed.paths[0].path, [handler.id, endpoint.id, client.id]);
  assert.deepEqual(removed.highlightPath, []);
  assert.ok([endpoint.id, client.id].includes(removed.focusNodeId));
});
