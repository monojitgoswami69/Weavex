import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { enrich } from '../src/enrich.mjs';

const ENV = [
  'WEAVEX_AI_URL', 'WEAVEX_AI_MODEL', 'WEAVEX_AI_KEY', 'WEAVEX_AI_MODE', 'WEAVEX_AI_MAX_REQUESTS',
  'WEAVEX_AI_CONCURRENCY', 'WEAVEX_AI_THINK', 'WEAVEX_AI_REASONING_EFFORT',
  'WEAVEX_AI_REQUEST_TIMEOUT_MS', 'WEAVEX_AI_TOTAL_TIMEOUT_MS',
];
const hash = (text) => createHash('sha256').update(text).digest('hex');
const placement = (name, type = 'function') => ({ id: name, type, name });
const response = (content) => ({ ok: true, json: async () => ({ choices: [{ message: { content } }] }) });
const evidence = (options) => JSON.parse(JSON.parse(options.body).messages[1].content);
const waitTurn = () => new Promise((resolve) => setImmediate(resolve));

function provider(t, impl) {
  const saved = new Map(ENV.map((key) => [key, process.env[key]]));
  const original = globalThis.fetch;
  for (const key of ENV) delete process.env[key];
  process.env.WEAVEX_AI_URL = 'https://ai.example/v1/chat/completions';
  process.env.WEAVEX_AI_MODEL = 'mock-model';
  globalThis.fetch = impl;
  t.after(() => {
    globalThis.fetch = original;
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

test('runs independent callees in parallel before a route handler and reports the request budget', async (t) => {
  const calls = [];
  const completed = [];
  let peak = 0;
  let active = 0;
  provider(t, async (_url, options) => {
    const input = evidence(options);
    const { id } = input.symbol;
    calls.push(id);
    peak = Math.max(peak, ++active);
    await waitTurn();
    if (id === 'handler') assert.deepEqual(input.dependencies.map((dep) => dep.summary), ['summarize core', 'summarize helper']);
    if (id === 'route') assert.equal(input.dependencies[0].summary, 'summarize handler');
    completed.push(id);
    active--;
    return response(`summarize ${id}`);
  });
  process.env.WEAVEX_AI_CONCURRENCY = '2';
  process.env.WEAVEX_AI_MAX_REQUESTS = '4';
  const graph = {
    nodes: [placement('route', 'route'), ...['lowPriority', 'handler', 'core', 'helper'].map((id) => placement(id))],
    edges: [
      { source: 'route', target: 'handler', label: 'handles' },
      { source: 'handler', target: 'core', label: 'calls' },
      { source: 'handler', target: 'helper', label: 'calls' },
    ],
  };
  // The unchanged function is outside the route chain, which gets the budget.
  graph.nodes.find(({ id }) => id === 'lowPriority').type = 'class';
  const progress = [];
  await enrich(graph, undefined, { onProgress: (status) => progress.push(status) });
  assert.equal(peak, 2);
  assert.deepEqual(calls, ['core', 'helper', 'handler', 'route']);
  assert.deepEqual(completed, calls);
  assert.deepEqual(progress.at(-1), { completed: 4, failed: 0, cached: 0, total: 5, pending: 1 });
});

test('scopes symbolic enrichment to its dependencies and reserves room for the requested symbol', async (t) => {
  const calls = [];
  provider(t, async (_url, options) => {
    const { id } = evidence(options).symbol;
    calls.push(id);
    return response(id);
  });
  process.env.WEAVEX_AI_MAX_REQUESTS = '1';
  const graph = {
    nodes: [placement('unrelatedRoute', 'route'), { ...placement('owner'), name: 'namedOwner' }, placement('callee')],
    edges: [{ source: 'owner', target: 'callee', label: 'calls' }],
  };
  await enrich(graph, undefined, { symbol: 'namedOwner' });
  assert.deepEqual(calls, ['owner']);
  delete process.env.WEAVEX_AI_MAX_REQUESTS;
  await enrich(graph, graph, { symbol: 'owner' });
  assert.deepEqual(calls, ['owner', 'callee', 'owner']);
  await assert.rejects(enrich(graph, graph, { symbol: 'unknown' }), /No enrichable symbol/);
  graph.nodes.push({ ...placement('otherOwner'), name: 'namedOwner' });
  await assert.rejects(enrich(graph, graph, { symbol: 'namedOwner' }), /Multiple symbols/);
});

test('uses bounded and redacted indexed source only after source opt-in and validation', async (t) => {
  const calls = [];
  provider(t, async (_url, options) => {
    calls.push(evidence(options));
    return response('Does useful work.');
  });
  process.env.WEAVEX_AI_KEY = 'provider-secret-123';
  const root = mkdtempSync(path.join(tmpdir(), 'weavex-source-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = [
    'const outside = "not in this symbol";',
    'export function selected() {',
    '  const password: string = "private-value";',
    '  console.log("provider-secret-123");',
    '  return "selected implementation";',
    '}',
    '// outside the selected symbol',
  ].join('\n');
  writeFileSync(path.join(root, 'safe.js'), source);
  symlinkSync('safe.js', path.join(root, 'symlink.js'));
  mkdirSync(path.join(root, 'directory'));
  writeFileSync(path.join(root, 'directory', 'copy.js'), source);
  symlinkSync('directory', path.join(root, 'linked-directory'));
  writeFileSync(path.join(root, '.weavexignore'), 'ignored.js\n');
  for (const file of ['ignored.js', '.env.local.js', 'uncertain.js', 'bad-range.js']) writeFileSync(path.join(root, file), source);
  const files = ['safe.js', 'symlink.js', 'linked-directory/copy.js', 'ignored.js', '.env.local.js', 'uncertain.js', 'bad-range.js', '../safe.js'];
  const graph = () => ({
    nodes: files.map((file) => ({ ...placement(file), file, line: 2, endLine: file === 'bad-range.js' ? 20 : 6 })),
    files: Object.fromEntries(files.map((file) => [file, file === 'uncertain.js' ? hash('changed') : hash(source)])),
    edges: [],
  });
  const metadata = graph();
  await enrich(metadata, undefined, { root });
  assert.ok(calls.every((call) => !('source' in call)));
  calls.length = 0;
  process.env.WEAVEX_AI_MODE = 'source';
  const next = graph();
  await enrich(next, metadata, { root });
  assert.equal(calls.length, files.length, 'switching modes refreshes the summaries');
  const [verified] = calls.filter((call) => call.source);
  assert.equal(calls.filter((call) => call.source).length, 1);
  assert.equal(verified.symbol.file, 'safe.js');
  assert.match(verified.source.text, /selected implementation/);
  assert.match(verified.source.text, /\[REDACTED\]/);
  assert.doesNotMatch(verified.source.text, /private-value|provider-secret-123|outside/);

  const long = `function large() {\n${'x'.repeat(5_000)}\n${'const y = 2;\n'.repeat(100)}}`;
  writeFileSync(path.join(root, 'large.js'), long);
  await enrich({
    nodes: [{ ...placement('large'), file: 'large.js', line: 1, endLine: 103 }],
    files: { 'large.js': hash(long) },
    edges: [],
  }, undefined, { root });
  assert.equal(calls.at(-1).source.text.length, 3_500);
  assert.equal(calls.at(-1).source.endLine, 60);
  assert.equal(calls.at(-1).source.truncated, true);
});

test('keeps valid cached summaries across range shifts and refreshes the configured model', async (t) => {
  let calls = 0;
  provider(t, async () => response(`summary ${++calls}`));
  const graph = (fileHash, line) => ({
    nodes: [{ ...placement('work'), file: 'a.js', line, endLine: line + 4, symbolHash: 'symbol-hash' }],
    files: { 'a.js': fileHash },
    edges: [],
  });
  const base = graph('base-file', 1);
  await enrich(base);
  const changed = graph('changed-file', 2);
  const progress = [];
  await enrich(changed, base, { onProgress: (status) => progress.push(status) });
  assert.equal(calls, 1);
  assert.deepEqual(progress.at(-1), { completed: 0, failed: 0, cached: 1, total: 1, pending: 0 });
  process.env.WEAVEX_AI_MODEL = 'new-model';
  await enrich(changed, changed);
  assert.equal(calls, 2);
  assert.equal(changed.nodes[0].summary, 'summary 2');
});

test('settles active summaries when aborted and does not count canceled work as failed', async (t) => {
  const cancellation = new AbortController();
  const started = [];
  provider(t, async (_url, options) => {
    const { id } = evidence(options).symbol;
    started.push(id);
    if (started.length === 2) cancellation.abort();
    await waitTurn();
    return response(id);
  });
  process.env.WEAVEX_AI_CONCURRENCY = '2';
  const progress = [];
  const graph = { nodes: ['first', 'second', 'third'].map((id) => placement(id)), edges: [] };
  await enrich(graph, undefined, { onProgress: (status) => progress.push(status), signal: cancellation.signal });
  assert.deepEqual(started, ['first', 'second']);
  assert.deepEqual(progress.at(-1), { completed: 0, failed: 0, cached: 0, total: 3, pending: 3 });
  const count = progress.length;
  await waitTurn();
  assert.equal(progress.length, count);
  assert.ok(graph.nodes.every((node) => !node.summary));
});

test('does not cache a claim of no dependencies based on partial evidence', async (t) => {
  provider(t, async () => response('The orders-api application has no dependencies.'));
  const graph = { nodes: [placement('orders-api', 'application')], edges: [] };
  await enrich(graph, undefined, { symbol: 'orders-api' });
  assert.equal(graph.nodes[0].summary, undefined);
  assert.equal(graph.diagnostics[0].kind, 'enrichment');
});
