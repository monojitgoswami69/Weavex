#!/usr/bin/env node
// Serve an exported Weavex graph (see export-graph.mjs) in the Explorer using a
// throwaway store, so no analyzed repository is written to or watched.
// Usage: node benchmarks/scripts/serve-graph.mjs <graph.json> [port] [--dist <dir>]
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { initStore, openStore } from '../../src/store.mjs';
import { startServer } from '../../src/server.mjs';

const [graphFile, portArg, ...rest] = process.argv.slice(2);
if (!graphFile) {
  console.error('usage: node benchmarks/scripts/serve-graph.mjs <graph.json> [port] [--dist <dir>]');
  process.exit(2);
}
const distFlag = rest.indexOf('--dist');
const graph = JSON.parse(readFileSync(path.resolve(graphFile), 'utf8'));
const tmp = mkdtempSync(path.join(tmpdir(), 'weavex-serve-graph-'));
initStore(tmp);
const store = openStore(tmp);
store.save('WORKTREE', graph);
const options = {
  root: tmp, store, port: Number(portArg) || 0, openBrowser: false, enableWatch: false,
};
if (distFlag >= 0 && rest[distFlag + 1]) options.staticDir = path.resolve(rest[distFlag + 1]);
const server = await startServer(options);
console.log(server.url);
let finish;
const finished = new Promise(resolve => { finish = resolve; });
process.once('SIGINT', finish);
process.once('SIGTERM', finish);
await finished;
await server.close();
store.close();
rmSync(tmp, { recursive: true, force: true });
