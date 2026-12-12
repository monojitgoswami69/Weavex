import test from 'node:test';
import assert from 'node:assert/strict';
import { enrich, retainSummaries } from '../src/enrich.mjs';

const envKeys = ['WEAVEX_AI_URL', 'WEAVEX_AI_MODEL', 'WEAVEX_AI_KEY'];
const saveEnv = () => Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
const restoreEnv = (saved) => envKeys.forEach((key) => saved[key] === undefined ? delete process.env[key] : process.env[key] = saved[key]);
const configure = () => {
  process.env.WEAVEX_AI_URL = 'https://ai.example/v1/chat/completions';
  process.env.WEAVEX_AI_MODEL = 'mock-model';
  process.env.WEAVEX_AI_KEY = 'test-secret';
};
const graphOf = () => ({
  files: { 'src/app.ts': 'app-hash', 'src/util.ts': 'util-hash' },
  nodes: [
    { id: 'file:src/app.ts', type: 'file', name: 'app.ts', file: 'src/app.ts' },
    { id: 'function:src/app.ts:run', type: 'function', name: 'run', file: 'src/app.ts', line: 1, endLine: 4 },
    { id: 'function:src/util.ts:work', type: 'function', name: 'work', file: 'src/util.ts', line: 2, endLine: 3 },
  ],
  edges: [{ source: 'function:src/app.ts:run', target: 'function:src/util.ts:work', label: 'calls' }],
  diagnostics: [],
});
const mockResponse = (text) => ({ ok: true, json: async () => ({ choices: [{ message: { content: text } }] }) });

test('enriches bottom up using graph metadata only and caches matching summaries', async () => {
  const saved = saveEnv();
  const originalFetch = globalThis.fetch;
  configure();
  const calls = [];
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    calls.push({ url: String(url), options, body });
    const user = JSON.parse(body.messages[1].content);
    return mockResponse(`Summary for ${user.symbol.name}`);
  };
  try {
    const graph = graphOf();
    graph.secretSourceText = 'must never be sent';
    await enrich(graph);
    assert.deepEqual(calls.map((call) => JSON.parse(call.body.messages[1].content).symbol.id), [
      'function:src/util.ts:work', 'function:src/app.ts:run',
    ]);
    assert.equal(calls[0].url, process.env.WEAVEX_AI_URL);
    assert.equal(calls[0].options.headers.authorization, 'Bearer test-secret');
    assert.equal(JSON.stringify(calls.map((call) => call.body)).includes('must never be sent'), false);
    const runPayload = JSON.parse(calls[1].body.messages[1].content);
    assert.equal(runPayload.dependencies[0].summary, 'Summary for work');
    assert.ok(graph.nodes.find((node) => node.id.endsWith(':run')).summaryDigest);

    const next = graphOf();
    await enrich(next, graph);
    assert.equal(calls.length, 2, 'unchanged summaries should be retained without requests');
    assert.equal(next.nodes.find((node) => node.id.endsWith(':run')).summary, 'Summary for run');
  } finally {
    globalThis.fetch = originalFetch;
    restoreEnv(saved);
  }
});

test('invalidates summaries when a callee file hash changes and retains valid summaries with opt-in off', async () => {
  const saved = saveEnv();
  const originalFetch = globalThis.fetch;
  configure();
  let count = 0;
  globalThis.fetch = async () => { count++; return mockResponse('updated'); };
  try {
    const previous = graphOf();
    await enrich(previous);
    const changed = graphOf();
    changed.files['src/util.ts'] = 'new-util-hash';
    await enrich(changed, previous);
    assert.equal(count, 4, 'changed callee and its caller should both be refreshed');
    assert.equal(changed.nodes.find((node) => node.id.endsWith(':run')).summary, 'updated');

    delete process.env.WEAVEX_AI_URL;
    delete process.env.WEAVEX_AI_MODEL;
    const same = graphOf();
    await retainSummaries(same, previous);
    assert.equal(same.nodes.find((node) => node.id.endsWith(':work')).summary, 'updated');
  } finally {
    globalThis.fetch = originalFetch;
    restoreEnv(saved);
  }
});

test('handles recursive call cycles and does not call the endpoint when disabled', async () => {
  const saved = saveEnv();
  const originalFetch = globalThis.fetch;
  configure();
  const payloads = [];
  globalThis.fetch = async (_url, options) => {
    payloads.push(JSON.parse(options.body));
    return mockResponse('cycle summary');
  };
  try {
    const graph = graphOf();
    graph.edges.push({ source: 'function:src/util.ts:work', target: 'function:src/app.ts:run', label: 'calls' });
    await enrich(graph);
    assert.equal(payloads.length, 2);
    assert.ok(payloads.every((body) => JSON.parse(body.messages[1].content).cycleMembers.length === 2));
    delete process.env.WEAVEX_AI_URL;
    const noOptIn = graphOf();
    await enrich(noOptIn);
    assert.equal(payloads.length, 2);
  } finally {
    globalThis.fetch = originalFetch;
    restoreEnv(saved);
  }
});
