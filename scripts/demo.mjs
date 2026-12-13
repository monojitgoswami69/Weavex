import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { startServer } from '../src/server.mjs';
import { initStore, openStore } from '../src/store.mjs';
import { sync } from '../src/sync.mjs';
import { createWorktreeAnalyzer } from '../src/worktree.mjs';

const flags = process.argv.slice(2);
if (!flags.includes('--local') && !flags.includes('--enrich')) {
  // A plain demo must be offline even when the user's shell has a cloud key.
  delete process.env.WEAVEX_AI_URL;
}
if (flags.includes('--local')) {
  Object.assign(process.env, {
    WEAVEX_AI_URL: 'http://127.0.0.1:11434/v1/chat/completions',
    WEAVEX_AI_MODEL: process.env.WEAVEX_DEMO_MODEL || 'qwen3.5:9b',
    WEAVEX_AI_MODE: 'source', WEAVEX_AI_REASONING_EFFORT: 'none',
    WEAVEX_AI_CONCURRENCY: '1', WEAVEX_AI_REQUEST_TIMEOUT_MS: '45000',
    WEAVEX_AI_TOTAL_TIMEOUT_MS: '180000', WEAVEX_AI_TIMEOUT_MS: '45000',
  });
  delete process.env.WEAVEX_AI_KEY;
}
const useAI = flags.includes('--enrich') || flags.includes('--local');
if (useAI && (!process.env.WEAVEX_AI_MODEL || !process.env.WEAVEX_AI_URL)) {
  throw new Error('Set WEAVEX_AI_URL and WEAVEX_AI_MODEL or run npm run demo -- --local with Ollama.');
}
// Keep the walkthrough focused on the four nodes in the request chain.
if (useAI) process.env.WEAVEX_AI_MAX_REQUESTS ??= '4';
const root = mkdtempSync(join(tmpdir(), 'weavex-orders-'));
const git = (...args) => execFileSync('git', args, { cwd: root });
const write = (file, data) => writeFileSync(join(root, file), typeof data === 'string' ? data : JSON.stringify(data));
const edit = changed => write('apps/api/src/orders.js', `export function loadOrders(orders) {
  return orders.filter(order => order.status === '${changed ? 'shipped' : 'paid'}');
}
`);
git('init', '-q');
for (const app of ['api', 'web']) mkdirSync(join(root, 'apps', app, 'src'), { recursive: true });
write('package.json', { name: 'orders', private: true, workspaces: ['apps/*'] });
write('apps/api/package.json', { name: 'orders-api', type: 'module', scripts: { start: 'node src/server.js' }, dependencies: { express: '4.19.0' } });
edit(false);
write('apps/api/src/server.js', `import express from 'express';
import { loadOrders } from './orders.js';
const app = express();
const orders = [{ id: 1, status: 'paid' }, { id: 2, status: 'shipped' }];
function listOrders(req, res) {
  return res.json(loadOrders(orders));
}
app.get('/api/orders', listOrders);
app.listen(3002);
`);
write('apps/web/package.json', { name: 'storefront', scripts: { dev: 'vite' }, dependencies: { vite: '6.0.0', react: '19.0.0' } });
write('apps/web/src/OrdersPage.tsx', `import React from 'react';
export async function OrdersPage() {
  const orders = await fetch('http://localhost:3002/api/orders').then(res => res.json());
  return <ul>{orders.map(order => <li key={order.id}>{order.status}</li>)}</ul>;
}
`);
git('add', 'apps', 'package.json');
git('-c', 'user.name=Weavex Demo', '-c', 'user.email=demo@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'Show paid orders');
initStore(root);
const store = openStore(root);
await sync(root, store, createWorktreeAnalyzer({ store }));
const server = await startServer({ root, store, enableEnrich: useAI, openBrowser: !flags.includes('--no-open') });
console.log('Search for loadOrders. Press Enter here to switch the filter from paid to shipped.');
console.log('Then ask the Graph Assistant “What did I just change and what could break?”');
console.log('Press Enter again to restore the original filter. Type q to quit.');
const input = createInterface({ input: process.stdin, output: process.stdout });
let changed = false;
const close = () => input.close();
process.once('SIGINT', close);
process.once('SIGTERM', close);
try {
  for await (const line of input) {
    if (line.trim() === 'q') break;
    changed = !changed;
    edit(changed);
    console.log(changed ? 'Edited loadOrders → shipped. Ask about the change.' : 'Restored paid orders. The worktree matches HEAD.');
  }
} finally {
  input.close();
  await server.close();
  store.close();
}
