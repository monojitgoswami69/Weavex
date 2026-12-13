import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { analyze } from '../src/analyze.mjs';
import { analyzeChangeReport } from '../src/change-intelligence.mjs';
import { guardStatus } from '../src/git-guard.mjs';
import { executeMcpTool } from '../src/mcp.mjs';
import { answerQuestion, startServer } from '../src/server.mjs';
import { databasePath, initStore, openStore } from '../src/store.mjs';
import { createHeadReader, history, sync, watch } from '../src/sync.mjs';
import { createWorktreeAnalyzer } from '../src/worktree.mjs';

const CLI_PATH = resolve('src/cli.mjs');

function makeRepo(t) {
  const root = mkdtempSync(join(tmpdir(), 'weavex-ondemand-'));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  git('init', '-q');
  writeFileSync(join(root, 'orders.js'), "export function loadOrders() { return 'paid'; }\nexport function keep() { return 1; }\n");
  writeFileSync(join(root, 'routes.js'), "import { loadOrders } from './orders.js';\nexport function listOrders() { return loadOrders(); }\n");
  git('add', '.');
  git('-c', 'user.name=Weavex', '-c', 'user.email=weavex@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'baseline');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, git };
}

test('zero LLM inference across indexing, watch, server, node lookup, history, guards, and MCP even when AI env is set', async (t) => {
  const { root, git } = makeRepo(t);
  const headRev = git('rev-parse', 'HEAD').trim();
  const prevEnv = { ...process.env };
  const origFetch = globalThis.fetch;
  let aiRequests = 0;

  process.env.WEAVEX_AI_URL = 'http://127.0.0.1:9999/v1/chat/completions';
  process.env.WEAVEX_AI_MODEL = 'mock-chat-model';
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('chat/completions')) {
      aiRequests++;
      throw new Error('Unexpected automatic LLM request');
    }
    return origFetch(url, init);
  };
  t.after(() => {
    process.env = prevEnv;
    globalThis.fetch = origFetch;
  });

  initStore(root);
  const store = openStore(root);
  t.after(() => store.close());

  const analyzer = createWorktreeAnalyzer({ store });
  await analyze({ 'orders.js': "export function loadOrders() { return 'paid'; }\n" });
  const graph = await sync(root, store, analyzer);
  await history(root, store, analyze, 2);

  // Watch triggers sync on edit without AI calls
  const stopWatch = await watch(root, store, analyzer, () => {});
  writeFileSync(join(root, 'orders.js'), "export function loadOrders() { return 'shipped'; }\nexport function keep() { return 1; }\n");
  await new Promise((r) => setTimeout(r, 350));
  await stopWatch();

  // Change analysis & git guard status
  await analyzeChangeReport({ root, store, base: 'HEAD', target: 'WORKTREE' });
  guardStatus(root);

  // Explorer HTTP API & MCP tools
  const srv = await startServer({ root, store, port: 0, openBrowser: false, enableWatch: false });
  t.after(() => srv.close());
  const health = await (await fetch(`${srv.url}/api/health`)).json();
  assert.equal(health.ok, true);
  assert.equal(health.aiConfigured, true);
  assert.equal((await fetch(`${srv.url}/api/node?id=${encodeURIComponent('function:orders.js:loadOrders')}`)).status, 200);
  assert.equal((await fetch(`${srv.url}/api/changes`)).status, 200);
  assert.equal((await fetch(`${srv.url}/api/diff?from=${headRev}&to=WORKTREE`)).status, 200);
  assert.equal((await fetch(`${srv.url}/api/enrichment`)).status, 404);

  await executeMcpTool(root, 'search_symbols', { query: 'loadOrders' });
  await executeMcpTool(root, 'get_node', { id: 'function:orders.js:loadOrders' });
  await executeMcpTool(root, 'get_blast_radius', { symbol: 'loadOrders' });
  await executeMcpTool(root, 'get_worktree_changes', {});

  assert.equal(aiRequests, 0, 'non-chat operations must never initiate LLM inference');
  assert.ok(graph.nodes.every((n) => n.summary === undefined && n.aiSummary === undefined));
});

test('removed enrichment CLI commands and flags fail with clear unsupported error', (t) => {
  const { root } = makeRepo(t);
  for (const argv of [
    ['enrich', root],
    ['init', root, '--enrich'],
    ['sync', root, '--no-enrich'],
    ['serve', root, '--enrich'],
    ['sync', root, '--symbol', 'loadOrders'],
  ]) {
    const res = spawnSync(process.execPath, [CLI_PATH, ...argv], { cwd: root, encoding: 'utf8' });
    assert.notEqual(res.status, 0, `expected failure for ${argv.join(' ')}`);
    assert.match(res.stderr, /removed|Unknown/i);
  }
});

test('legacy snapshot with enrichment metadata loads cleanly, preserves history, and strips fields on save', async (t) => {
  const { root, git } = makeRepo(t);
  initStore(root);
  const store = openStore(root);
  const analyzer = createWorktreeAnalyzer({ store });
  await history(root, store, analyze, 1);
  await sync(root, store, analyzer);
  const head = git('rev-parse', 'HEAD').trim();
  const baseWorktree = store.load('WORKTREE');
  store.close();

  // Inject legacy enrichment properties directly into SQLite (predating SCHEMA_VERSION 5)
  const db = new DatabaseSync(databasePath(root));
  const polluted = {
    ...baseWorktree,
    schemaVersion: 4,
    enrichment: { completed: 2 },
    enrichmentStatus: 'completed',
    nodes: baseWorktree.nodes.map((n) => (n.name === 'loadOrders'
      ? {
          ...n,
          summary: 'Old summary',
          summaryDigest: 'old-digest',
          aiSummary: 'Legacy AI summary',
          aiPurpose: 'Loads paid orders',
          enrichmentStatus: 'completed',
          enrichedAt: '2026-01-01T00:00:00Z',
        }
      : n)),
  };
  db.prepare('UPDATE snapshots SET graph_json = ? WHERE revision = ?').run(JSON.stringify(polluted), 'WORKTREE');
  db.close();

  const store2 = openStore(root);
  t.after(() => store2.close());
  const loaded = store2.load('WORKTREE');
  const targetNode = loaded.nodes.find((n) => n.name === 'loadOrders');
  assert.ok(targetNode);
  assert.equal(targetNode.summary, undefined);
  assert.equal(targetNode.aiSummary, undefined);
  assert.equal(targetNode.aiPurpose, undefined);
  assert.equal(targetNode.enrichmentStatus, undefined);
  assert.equal(loaded.enrichment, undefined);

  // Sync without changes reuses persisted WORKTREE without forced reanalysis, and revision history survives
  const resynced = await sync(root, store2, createWorktreeAnalyzer({ store: store2 }));
  assert.equal(resynced.nodes.length, baseWorktree.nodes.length);
  assert.ok(store2.load(head));

  // Re-save writes stripped clean representation
  store2.save('WORKTREE', resynced);
  const dbRead = new DatabaseSync(databasePath(root));
  const rawSaved = dbRead.prepare('SELECT graph_json FROM snapshots WHERE revision = ?').get('WORKTREE').graph_json;
  dbRead.close();
  assert.equal(rawSaved.includes('aiPurpose'), false);
  assert.equal(rawSaved.includes('summaryDigest'), false);
});

test('on-demand chat works deterministically offline and handles mocked AI, errors, timeouts, history, and live edits', async (t) => {
  const { root } = makeRepo(t);
  initStore(root);
  const store = openStore(root);
  t.after(() => store.close());

  const analyzer = createWorktreeAnalyzer({ store });
  const readHead = createHeadReader(root, store);
  let worktree = await sync(root, store, analyzer);
  const head = await readHead();
  assert.ok(head);

  const prevEnv = { ...process.env };
  const origFetch = globalThis.fetch;
  delete process.env.WEAVEX_AI_URL;
  delete process.env.WEAVEX_AI_MODEL;
  t.after(() => {
    process.env = prevEnv;
    globalThis.fetch = origFetch;
  });

  // 1. No API key -> deterministic local search works cleanly without enrichment metadata
  const localRes = await answerQuestion(
    { question: 'What calls this?', selectedId: 'function:orders.js:loadOrders', revision: 'WORKTREE' },
    { loadRevision: (r) => (r === 'HEAD' ? head : worktree), listRevisions: () => ['WORKTREE'] },
  );
  assert.equal(localRes.mode, 'local-search');
  assert.equal(localRes.configured, false);
  assert.ok(localRes.nodes.some((n) => n.name === 'listOrders'));

  // 2. Explicit mocked AI provider receives retrieved node/tool evidence and supports conversation history
  process.env.WEAVEX_AI_URL = 'https://mock-ai.example/v1/chat/completions';
  process.env.WEAVEX_AI_MODEL = 'mock-model';
  const requests = [];
  let turn = 0;
  globalThis.fetch = async (_url, init) => {
    requests.push(JSON.parse(init.body));
    turn++;
    if (turn === 1) {
      return Response.json({
        choices: [{
          message: {
            content: null,
            tool_calls: [{ id: 'tc_dep', type: 'function', function: { name: 'get_dependents', arguments: '{"id":"function:orders.js:loadOrders"}' } }],
          },
        }],
      });
    }
    return Response.json({ choices: [{ message: { content: 'listOrders in routes.js:2 calls loadOrders.' } }] });
  };

  const aiRes = await answerQuestion(
    {
      question: 'Who calls this function?',
      selectedId: 'function:orders.js:loadOrders',
      history: [{ role: 'user', content: 'Inspect loadOrders' }, { role: 'assistant', content: 'loadOrders is in orders.js.' }],
      revision: 'WORKTREE',
    },
    { loadRevision: () => worktree, listRevisions: () => ['WORKTREE'] },
  );
  assert.equal(aiRes.mode, 'ai');
  assert.match(aiRes.answer, /listOrders/);
  assert.ok(requests[0].messages.some((m) => m.role === 'user' && m.content.includes('Inspect loadOrders')));
  assert.ok(JSON.stringify(requests[1].messages).includes('function:orders.js:loadOrders'));

  // 3. Provider HTTP error falls back to local deterministic search with honest error notice
  globalThis.fetch = async () => new Response('upstream error', { status: 503 });
  const errRes = await answerQuestion(
    { question: 'Where is listOrders?', revision: 'WORKTREE' },
    { loadRevision: () => worktree, listRevisions: () => ['WORKTREE'] },
  );
  assert.equal(errRes.mode, 'local-search');
  assert.match(errRes.providerError, /503/);
  assert.match(errRes.answer, /listOrders/);

  // 4. Provider timeout falls back gracefully with honest timeout message
  process.env.WEAVEX_AI_TIMEOUT_MS = '100';
  globalThis.fetch = async () => {
    const e = new Error('The operation timed out.');
    e.name = 'TimeoutError';
    throw e;
  };
  const timeoutRes = await answerQuestion(
    { question: 'Where is loadOrders?', revision: 'WORKTREE' },
    { loadRevision: () => worktree, listRevisions: () => ['WORKTREE'] },
  );
  assert.equal(timeoutRes.mode, 'local-search');
  assert.match(timeoutRes.providerError, /timed out/i);
  assert.match(timeoutRes.answer, /loadOrders/);

  // 5. Subsequent source edits reflect cleanly in follow-up answers
  delete process.env.WEAVEX_AI_URL;
  writeFileSync(join(root, 'orders.js'), "export function loadOrders() { return 'paid'; }\nexport function archiveOrders() { return []; }\n");
  worktree = await sync(root, store, analyzer);
  const editedRes = await answerQuestion(
    { question: 'archiveOrders', revision: 'WORKTREE' },
    { loadRevision: () => worktree, listRevisions: () => ['WORKTREE'] },
  );
  assert.ok(editedRes.nodes.some((n) => n.name === 'archiveOrders'));
});
