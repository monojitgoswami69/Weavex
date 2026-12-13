import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initStore, openStore } from '../src/store.mjs';
import { sync } from '../src/sync.mjs';
import { createWorktreeAnalyzer } from '../src/worktree.mjs';
import { createLiveEnrichment, createHeadReader } from '../src/live-ai.mjs';
import { getChangeImpact } from '../src/change-impact.mjs';
import { enrich } from '../src/enrich.mjs';

function setupAI(t, fetchMock) {
  const previous = process.env;
  const original = globalThis.fetch;
  process.env = { ...previous, WEAVEX_AI_MODEL: 'test', WEAVEX_AI_URL: 'http://localhost/v1/chat/completions',
    WEAVEX_AI_MODE: 'source', WEAVEX_AI_MAX_REQUESTS: '4', WEAVEX_AI_CONCURRENCY: '1' };
  globalThis.fetch = fetchMock;
  t.after(() => { process.env = previous; globalThis.fetch = original; });
}
const completion = content => Response.json({ choices: [{ message: { content } }] });

test('budget covers complete handlers despite hundreds of structural leaves', async t => {
  const calls = [];
  setupAI(t, async (_, init) => {
    calls.push(JSON.parse(JSON.parse(init.body).messages[1].content).symbol.id);
    return completion('summary');
  });
  const columns = Array.from({ length: 200 }, (_, i) => ({ id: 'column' + i, type: 'column' }));
  const graph = {
    files: {},
    nodes: [...columns, { id: 'handler', type: 'function' }, { id: 'route', type: 'route' }],
    edges: [{ source: 'route', target: 'handler', label: 'handles' },
      ...columns.map(({ id }) => ({ source: 'handler', target: id, label: 'reads_from' }))],
  };
  await enrich(graph);
  assert.deepEqual(calls, ['handler', 'route']);
});

test('a newer worktree supersedes pending analysis and HEAD evidence never leaks into history', async t => {
  const root = mkdtempSync(join(tmpdir(), 'weavex-ai-test-'));
  const git = (...args) => execFileSync('git', args, { cwd: root });
  git('init', '-q');
  const edit = status => writeFileSync(join(root, 'orders.js'),
    "export function loadOrders() { return '" + status + "'; }\nexport function keep() { return 1; }\n");
  edit('paid');
  git('add', 'orders.js');
  git('-c', 'user.name=Demo', '-c', 'user.email=demo@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'baseline');
  initStore(root);
  const store = openStore(root);
  const reader = createHeadReader(root, store);
  const analyzer = createWorktreeAnalyzer({ store });
  const refresh = () => sync(root, store, analyzer);
  const published = [];
  let done, release;
  const delayed = Promise.withResolvers();
  setupAI(t, async (_, init) => {
    const { source } = JSON.parse(JSON.parse(init.body).messages[1].content);
    if (source.text.includes('draft')) {
      delayed.resolve();
      await new Promise(resolve => { release = resolve; });
    }
    return completion(source.text.includes('paid') ? 'Paid orders' : source.text.includes('shipped') ? 'Shipped orders' : 'Other');
  });
  const live = createLiveEnrichment({ root, store, enabled: true, notify: s => {
    if (s.status === 'completed' || s.status === 'failed') done?.(s);
  }, publish: graph => { reader.remember(graph); published.push(graph); } });
  t.after(() => { live.close(); store.close(); rmSync(root, { recursive: true, force: true }); });
  const run = async () => {
    const graph = await refresh();
    const completed = new Promise(resolve => { done = resolve; });
    live.refresh(graph);
    return completed;
  };
  assert.equal((await run()).completed, 2);
  edit('draft');
  live.refresh(await refresh());
  await delayed.promise;
  edit('shipped');
  const status = await run();
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(status.cached, 1);
  assert.equal(status.completed, 1);
  assert.equal(published.length, 2);
  const report = getChangeImpact(await reader(), store.load());
  assert.equal(report.count, 1);
  assert.equal(report.changes[0].previousSummary, 'Paid orders');
  assert.equal(report.changes[0].node.summary, 'Shipped orders');
  assert.deepEqual(store.list(), ['WORKTREE']);
});
