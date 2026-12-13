import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { initStore, openStore } from '../src/store.mjs';
import { analyze } from '../src/analyze.mjs';
import { sync, history } from '../src/sync.mjs';
import { startServer } from '../src/server.mjs';
import { createWorktreeAnalyzer } from '../src/worktree.mjs';
import { impact } from '../src/impact.mjs';
import { isEligibleFile } from '../src/intake.mjs';
import { executeMcpTool } from '../src/mcp.mjs';

function makeGitRepo(t) {
  const root = mkdtempSync(join(tmpdir(), 'weavex-p0-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: root });
  return root;
}

test('P0-1: zero automatic inference with configured AI endpoint & legacy enrichment stripping compatibility', async (t) => {
  const root = makeGitRepo(t);
  writeFileSync(join(root, 'foo.js'), 'function bar() { return 1; }\nfunction foo() { return bar(); }\n');
  writeFileSync(join(root, 'unrelated.js'), 'function baz() { return 2; }\n');
  writeFileSync(join(root, 'keepme.js'), 'function keep() { return 3; }\n');

  initStore(root);
  const store = openStore(root);
  t.after(() => store.close());

  const prevFetch = globalThis.fetch;
  const prevUrl = process.env.WEAVEX_AI_URL;
  const prevModel = process.env.WEAVEX_AI_MODEL;
  let aiCalls = 0;
  t.after(() => {
    globalThis.fetch = prevFetch;
    if (prevUrl === undefined) delete process.env.WEAVEX_AI_URL; else process.env.WEAVEX_AI_URL = prevUrl;
    if (prevModel === undefined) delete process.env.WEAVEX_AI_MODEL; else process.env.WEAVEX_AI_MODEL = prevModel;
  });

  process.env.WEAVEX_AI_MODEL = 'stub';
  process.env.WEAVEX_AI_URL = 'http://127.0.0.1:9999/v1/chat/completions';
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('chat/completions')) {
      aiCalls++;
      return Response.json({ choices: [{ message: { content: 'Unexpected AI call' } }] });
    }
    return prevFetch(url, init);
  };

  // 1. Sync & incremental edits make zero AI calls
  const analyzer = createWorktreeAnalyzer({ store });
  await sync(root, store, analyzer);
  assert.equal(aiCalls, 0);

  writeFileSync(join(root, 'unrelated.js'), 'function baz() { return 999; }\n');
  await sync(root, store, analyzer);
  assert.equal(aiCalls, 0);

  // 2. Serve with watch enabled, node inspect, MCP tools, and /api/enrichment removal
  const srv = await startServer({ root, store, port: 0, openBrowser: false, enableWatch: true });
  t.after(() => srv.close());
  assert.equal((await fetch(`${srv.url}/api/enrichment`)).status, 404);
  const nodeRes = await fetch(`${srv.url}/api/node?id=${encodeURIComponent('function:foo.js:foo')}`);
  assert.equal(nodeRes.status, 200);
  const nodeJson = await nodeRes.json();
  assert.equal(nodeJson.node.summary, undefined);
  assert.equal(aiCalls, 0);

  const mcpSearch = await executeMcpTool(root, 'search_symbols', { query: 'foo' });
  assert.ok(mcpSearch.results.some((n) => n.name === 'foo'));
  assert.equal(aiCalls, 0);

  // 3. Legacy snapshot with obsolete enrichment fields loads cleanly & strips them on re-save
  const current = store.load('WORKTREE');
  const legacySnapshot = {
    ...current,
    schemaVersion: 4,
    enrichment: { completed: 2 },
    nodes: current.nodes.map((n) => (n.name === 'foo'
      ? { ...n, summary: 'Old cached AI summary', summaryDigest: 'v1:legacy', aiPurpose: 'Legacy', enrichmentStatus: 'completed' }
      : n)),
  };
  store.save('WORKTREE', legacySnapshot);
  const reloaded = store.load('WORKTREE');
  const reloadedFoo = reloaded.nodes.find((n) => n.name === 'foo');
  assert.ok(reloadedFoo, 'structural node preserved');
  assert.equal(reloadedFoo.summary, undefined);
  assert.equal(reloadedFoo.summaryDigest, undefined);
  assert.equal(reloadedFoo.aiPurpose, undefined);
  assert.equal(reloadedFoo.enrichmentStatus, undefined);
  assert.equal(reloaded.enrichment, undefined);
  assert.equal(aiCalls, 0);
});

test('P0-2: sensitive URL tokens and secret files are never persisted or exposed', async (t) => {
  const root = makeGitRepo(t);
  writeFileSync(join(root, 'client.ts'), `
export async function callExternal() {
  return fetch("https://user:secretpass@example.org/test?token=FAKE_MARKER_ONLY&page=2#frag");
}
`);
  writeFileSync(join(root, '.env'), 'API_SECRET=FAKE_ENV_SECRET_DO_NOT_READ\n');
  writeFileSync(join(root, '.envrc.ts'), 'export const leak = "FAKE_ENVRC_TS_SECRET";\n');
  writeFileSync(join(root, 'credentials.ts'), 'export function loadCredHelper() { return "safe-logic"; }\n');

  assert.equal(isEligibleFile('.env'), false);
  assert.equal(isEligibleFile('.envrc.ts'), false);
  assert.equal(isEligibleFile('.env.example'), true);
  assert.equal(isEligibleFile('credentials.ts'), true);

  initStore(root);
  const store = openStore(root);
  t.after(() => store.close());

  const analyzer = createWorktreeAnalyzer({ store });
  const graph = await sync(root, store, analyzer);

  const persistedRaw = JSON.stringify(store.load('WORKTREE'));
  assert.ok(!persistedRaw.includes('FAKE_MARKER_ONLY'), 'query token value must not be persisted');
  assert.ok(!persistedRaw.includes('secretpass'), 'URL password must not be persisted');
  assert.ok(!persistedRaw.includes('FAKE_ENV_SECRET_DO_NOT_READ'), '.env secret must not be persisted');
  assert.ok(!persistedRaw.includes('FAKE_ENVRC_TS_SECRET'), '.envrc.ts must not be ingested');
  assert.ok(graph.nodes.some(n => n.file === 'credentials.ts'), 'ordinary application source file credentials.ts should be analyzed');

  // Also check historical snapshots and HTTP API output
  execFileSync('git', ['add', 'client.ts', 'credentials.ts'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'init'], { cwd: root });
  const revs = await history(root, store, analyze, 1);
  assert.ok(!JSON.stringify(store.load(revs[0])).includes('FAKE_MARKER_ONLY'));

  const srv = await startServer({ root, store, port: 0, openBrowser: false, enableWatch: false });
  t.after(() => srv.close());
  const apiGraph = await (await fetch(`${srv.url}/api/graph`)).text();
  assert.ok(!apiGraph.includes('FAKE_MARKER_ONLY'));
  assert.ok(!apiGraph.includes('secretpass'));
});

test('P0-3: HANDLES and column->table->handler->route->client->test impact propagation works bidirectionally where semantically right', () => {
  const graph = {
    nodes: [
      { id: 'table:certificates', name: 'certificates', type: 'table' },
      { id: 'column:certificates:status', name: 'status', type: 'column' },
      { id: 'function:mail.ts:getMailTarget', name: 'getMailTarget', type: 'function', file: 'mail.ts', line: 10 },
      { id: 'function:route.ts:POST', name: 'POST', type: 'function', file: 'route.ts', line: 5 },
      { id: 'route:route.ts:POST:%2Fapi%2Fsend-email-v2', name: 'POST /api/send-email-v2', type: 'route', file: 'route.ts', line: 5, path: '/api/send-email-v2', method: 'POST' },
      { id: 'function:client.ts:sendEmailV2', name: 'sendEmailV2', type: 'function', file: 'client.ts', line: 20 },
      { id: 'test_suite:email.test.ts', name: 'email.test.ts', type: 'test_suite', file: 'email.test.ts', line: 1 },
      { id: 'function:other.ts:unrelatedFn', name: 'unrelatedFn', type: 'function', file: 'other.ts', line: 1 },
      { id: 'file:mail.ts', name: 'mail.ts', type: 'file', file: 'mail.ts', line: 1 },
    ],
    edges: [
      { source: 'table:certificates', target: 'column:certificates:status', label: 'contains', provenance: 'EXTRACTED' },
      { source: 'file:mail.ts', target: 'function:mail.ts:getMailTarget', label: 'contains', provenance: 'EXTRACTED' },
      { source: 'file:mail.ts', target: 'function:other.ts:unrelatedFn', label: 'contains', provenance: 'EXTRACTED' },
      { source: 'function:mail.ts:getMailTarget', target: 'table:certificates', label: 'reads_from', provenance: 'RESOLVED' },
      { source: 'function:route.ts:POST', target: 'function:mail.ts:getMailTarget', label: 'calls', provenance: 'RESOLVED' },
      { source: 'route:route.ts:POST:%2Fapi%2Fsend-email-v2', target: 'function:route.ts:POST', label: 'handles', provenance: 'RESOLVED' },
      { source: 'function:client.ts:sendEmailV2', target: 'route:route.ts:POST:%2Fapi%2Fsend-email-v2', label: 'submits_to', provenance: 'RESOLVED' },
      { source: 'test_suite:email.test.ts', target: 'function:client.ts:sendEmailV2', label: 'tests', provenance: 'RESOLVED' },
    ],
    files: {},
  };

  // Handler change must reach the Route and Frontend Client!
  const fromHandler = impact(graph, 'function:route.ts:POST').map(r => r.node.id);
  assert.ok(fromHandler.includes('route:route.ts:POST:%2Fapi%2Fsend-email-v2'), 'handler change reaches route');
  assert.ok(fromHandler.includes('function:client.ts:sendEmailV2'), 'handler change reaches client');
  assert.ok(fromHandler.includes('test_suite:email.test.ts'), 'handler change reaches tests');
  assert.ok(!fromHandler.includes('function:other.ts:unrelatedFn'), 'must exclude unrelated functions');

  // Column change must propagate through table -> getMailTarget -> POST -> route -> client -> test
  const fromCol = impact(graph, 'column:certificates:status').map(r => r.node.id);
  assert.ok(fromCol.includes('table:certificates'));
  assert.ok(fromCol.includes('function:mail.ts:getMailTarget'));
  assert.ok(fromCol.includes('function:route.ts:POST'));
  assert.ok(fromCol.includes('route:route.ts:POST:%2Fapi%2Fsend-email-v2'));
  assert.ok(fromCol.includes('function:client.ts:sendEmailV2'));
  assert.ok(fromCol.includes('test_suite:email.test.ts'));
  assert.ok(!fromCol.includes('function:other.ts:unrelatedFn'));
});
