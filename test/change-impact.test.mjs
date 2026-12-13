import test from 'node:test';
import assert from 'node:assert/strict';
import { getChangeImpact } from '../src/change-impact.mjs';
import { answerQuestion } from '../src/server.mjs';

const question = 'What did I just change and what could break?';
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

function graphLoader(before, after) {
  return {
    loadRevision: revision => ({ HEAD: before, WORKTREE: after, historical: before })[revision],
    listRevisions: () => ['WORKTREE', 'historical'],
  };
}

function configureAi(t, fetchMock) {
  const fetchOriginal = globalThis.fetch;
  const values = { WEAVEX_AI_URL: 'https://model.example/chat', WEAVEX_AI_MODEL: 'mock', WEAVEX_AI_REASONING_EFFORT: 'none' };
  const prior = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  Object.assign(process.env, values);
  globalThis.fetch = fetchMock;
  t.after(() => {
    globalThis.fetch = fetchOriginal;
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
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

test('local answers contain cited, clickable change evidence and support selected-node follow-ups', async () => {
  const { before, after } = snapshots();
  const loader = graphLoader(before, after);
  const result = await answerQuestion({ question }, loader);
  assert.equal(result.mode, 'local-search');
  assert.equal(result.toolCalls[0].name, 'get_change_impact');
  assert.match(result.answer, /handler \(api\/index\.js:4\)/);
  assert.match(result.answer, /Cross-service path into Web/);
  assert.match(result.answer, /loadSummary \(web\/index\.js:12\)/);
  const path = [handler.id, endpoint.id, client.id];
  assert.deepEqual(result.highlightPath, path);
  assert.equal(result.focusNodeId, path[0]);
  assert.ok(path.every(id => result.nodes.some(node => node.id === id)));

  const followUp = await answerQuestion({ question: 'What breaks if I change this?', selectedId: handler.id }, loader);
  assert.equal(followUp.toolCalls[0].name, 'get_impact');
  assert.equal(followUp.focusNodeId, handler.id);
  assert.deepEqual(followUp.highlightPath, path);
});

test('AI receives verified change evidence and direct ungrounded prose falls back to local search', async (t) => {
  const { before, after } = snapshots();
  const requests = [];
  configureAi(t, async (_url, init) => {
    assert.ok(init.signal instanceof AbortSignal);
    requests.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ choices: [{ message: { content: 'Check the Web caller.' } }] }));
  });

  const loader = graphLoader(before, after);
  const result = await answerQuestion({ question }, loader);
  assert.equal(result.mode, 'ai');
  assert.equal(requests[0].reasoning_effort, 'none');
  const evidence = JSON.parse(requests[0].messages.find(message => message.role === 'tool').content);
  assert.deepEqual(evidence.highlightPath, [handler.id, endpoint.id, client.id]);
  assert.ok(evidence.paths[0].crossService);
  assert.deepEqual(result.highlightPath, evidence.highlightPath);
  assert.match(result.answer, /Cross-service path into Web/);

  const direct = await answerQuestion({ question: 'handler', revision: 'historical' }, loader);
  assert.equal(direct.mode, 'local-search');
  assert.ok(direct.nodes.some(node => node.id === handler.id));
  assert.doesNotMatch(direct.answer, /Check the Web caller/);
  assert.ok(!requests[1].tools.some(tool => tool.function.name === 'get_change_impact'));
});
