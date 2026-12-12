import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { initStore, openStore } from '../src/store.mjs';
import { analyze } from '../src/analyze.mjs';
import { enrich, retainSummaries } from '../src/enrich.mjs';
import { sync, history } from '../src/sync.mjs';
import { startServer } from '../src/server.mjs';
import { createWorktreeAnalyzer } from '../src/worktree.mjs';
import { impact } from '../src/impact.mjs';
import { isEligibleFile } from '../src/intake.mjs';

function makeGitRepo(t) {
  const root = mkdtempSync(join(tmpdir(), 'weavex-p0-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: root });
  return root;
}

test('P0-1: valid AI enrichment survives serve, sync, unrelated edits, and failed AI requests', async (t) => {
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
  t.after(() => {
    globalThis.fetch = prevFetch;
    if (prevUrl === undefined) delete process.env.WEAVEX_AI_URL; else process.env.WEAVEX_AI_URL = prevUrl;
    if (prevModel === undefined) delete process.env.WEAVEX_AI_MODEL; else process.env.WEAVEX_AI_MODEL = prevModel;
  });

  process.env.WEAVEX_AI_MODEL = 'stub';
  process.env.WEAVEX_AI_URL = 'http://127.0.0.1:9999/v1/chat/completions';
  globalThis.fetch = async (url, init) => {
    // Allow local server HTTP checks through if needed; mock only AI endpoint
    if (String(url).includes('chat/completions')) {
      return Response.json({ choices: [{ message: { content: 'Mock summary for symbol' } }] });
    }
    return prevFetch(url, init);
  };

  // Enrich initial snapshot via worktree analyzer
  const enrichAnalyzer = createWorktreeAnalyzer({ store, enableEnrich: true });
  await sync(root, store, enrichAnalyzer);
  const countBefore = store.load('WORKTREE').nodes.filter(n => n.summary).length;
  assert.ok(countBefore >= 2, `expected >= 2 enriched summaries, got ${countBefore}`);

  // 1. Start weavex serve with watch enabled (must NOT wipe summaries!)
  const srv = await startServer({ root, store, port: 0, openBrowser: false, enableWatch: true });
  const countDuringServe = store.load('WORKTREE').nodes.filter(n => n.summary).length;
  assert.equal(countDuringServe, countBefore, 'serve must preserve all valid summaries');
  await srv.close();

  // 2. Sync without changes in fresh analyzer (no AI flag)
  const plainAnalyzer = createWorktreeAnalyzer({ store, enableEnrich: false });
  await sync(root, store, plainAnalyzer);
  assert.equal(store.load('WORKTREE').nodes.filter(n => n.summary).length, countBefore);

  // 3. Unrelated file modification preserves foo/bar summaries
  writeFileSync(join(root, 'unrelated.js'), 'function baz() { return 999; }\n');
  await sync(root, store, plainAnalyzer);
  const afterUnrelated = store.load('WORKTREE');
  assert.ok(afterUnrelated.nodes.find(n => n.name === 'foo')?.summary, 'foo summary preserved after unrelated edit');
  assert.ok(afterUnrelated.nodes.find(n => n.name === 'bar')?.summary, 'bar summary preserved after unrelated edit');

  // 4. Dependency modification invalidates caller summary (foo) while keeping untouched keep()
  writeFileSync(join(root, 'foo.js'), 'function bar() { return 42; }\nfunction foo() { return bar(); }\n');
  await sync(root, store, plainAnalyzer);
  const afterDepEdit = store.load('WORKTREE');
  assert.equal(afterDepEdit.nodes.find(n => n.name === 'foo')?.summary, undefined, 'foo summary invalidated when bar changed');
  assert.ok(afterDepEdit.nodes.find(n => n.name === 'keep')?.summary, 'untouched keep summary stays valid');

  // 5. Failed AI endpoint must NOT destroy existing valid summaries
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('chat/completions')) throw new Error('Network down');
    return prevFetch(url, init);
  };
  await sync(root, store, createWorktreeAnalyzer({ store, enableEnrich: true }));
  assert.ok(store.load('WORKTREE').nodes.find(n => n.name === 'keep')?.summary, 'keep summary survives AI endpoint failure');

  // 6. Structural preview cannot overwrite a complete enriched snapshot
  const preview = { ...store.load('WORKTREE'), phase: 'structural', nodes: store.load('WORKTREE').nodes.map(({ summary, summaryDigest, ...rest }) => rest) };
  store.save('WORKTREE', preview);
  assert.ok(store.load('WORKTREE').nodes.some(n => n.summary), 'structural preview must not clobber complete enriched WORKTREE');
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

  const analyzer = createWorktreeAnalyzer({ store, enableEnrich: false });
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
