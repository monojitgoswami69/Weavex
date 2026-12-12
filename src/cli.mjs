#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { initStore, openStore, databasePath } from './store.mjs';
import { analyze } from './analyze.mjs';
import { history, sync, watch } from './sync.mjs';

const [command, ...args] = process.argv.slice(2);
const positional = args.filter((arg) => !arg.startsWith('-'));
const historyLimit = command === 'history' ? positional[0] : undefined;
const root = resolve((command === 'history' ? positional[1] : command === 'impact' ? undefined : positional[0]) ?? process.cwd());

function usage() {
  console.log(`Weavex — local code graph snapshots

Usage:
  weavex init [directory]
  weavex status [directory]
  weavex sync [directory]
  weavex watch [directory]
  weavex history [limit] [directory]
  weavex impact <symbol> [--revision SHA]`);
}

let store;
try {
  if (!command || command === '--help' || command === '-h' || command === 'help') {
    usage();
  } else if (command === 'init') {
    initStore(root);
    store = openStore(root);
    sync(root, store, analyze);
    console.log(`Initialized Weavex in ${root}`);
  } else if (command === 'status') {
    if (!existsSync(databasePath(root))) {
      console.log(`Weavex is not initialized in ${root}`);
      process.exitCode = 1;
    } else {
      store = openStore(root);
      try {
        const revisions = store.list();
        console.log(`Weavex is initialized in ${root}`);
        console.log(`${revisions.length} saved revision${revisions.length === 1 ? '' : 's'}`);
        const graph = store.load();
        if (graph) console.log(`${graph.nodes.length} nodes, ${graph.edges.length} edges in WORKTREE`);
      } finally { store.close(); store = undefined; }
    }
  } else if (command === 'sync') {
    store = openStore(root);
    const graph = sync(root, store, analyze);
    console.log(`Indexed ${graph.nodes.length} nodes and ${graph.edges.length} edges in ${root}`);
  } else if (command === 'history') {
    const limit = historyLimit === undefined ? 20 : Number(historyLimit);
    if (!Number.isInteger(limit) || limit < 0) throw new Error('history limit must be a non-negative integer');
    store = openStore(root);
    const revisions = history(root, store, analyze, limit);
    for (const revision of revisions) console.log(revision);
  } else if (command === 'watch') {
    store = openStore(root);
    let stop = () => {};
    let finish;
    const finished = new Promise((resolveShutdown) => { finish = resolveShutdown; });
    const shutdown = () => {
      process.off('SIGINT', handleSigint);
      process.off('SIGTERM', handleSigterm);
      stop();
      store.close();
      store = undefined;
      process.exitCode = 0;
      finish();
    };
    const handleSigint = () => shutdown();
    const handleSigterm = () => shutdown();
    process.once('SIGINT', handleSigint);
    process.once('SIGTERM', handleSigterm);
    stop = watch(root, store, analyze, (graph) => {
      console.log(`Indexed ${graph.nodes.length} nodes and ${graph.edges.length} edges`);
    });
    await finished;
  } else if (command === 'impact') {
    const symbol = positional[0];
    if (!symbol) throw new Error('usage: weavex impact <symbol>');
    const revisionFlag = args.indexOf('--revision');
    const revision = revisionFlag >= 0 ? args[revisionFlag + 1] : 'WORKTREE';
    if (!revision) throw new Error('--revision requires a revision ID');
    store = openStore(root);
    const graph = store.load(revision);
    if (!graph) throw new Error(`No graph is saved for ${revision}. Run "weavex sync" first.`);
    const { impact } = await import('./impact.mjs');
    for (const result of impact(graph, symbol)) {
      const node = result.node;
      const location = `${node.file ?? '<unknown>'}:${node.line ?? 1}`;
      console.log(`${node.name} (${location})  ${result.path.join(' -> ')}`);
    }
  } else {
    usage();
    if (command) process.exitCode = 1;
  }
} catch (error) {
  console.error(`weavex: ${error.message}`);
  process.exitCode = 1;
} finally {
  store?.close();
}
