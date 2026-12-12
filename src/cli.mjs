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
  weavex init [directory] [--enrich]
  weavex status [directory]
  weavex sync [directory] [--enrich]
  weavex watch [directory] [--enrich]
  weavex history [limit] [directory]
  weavex impact <symbol> [--revision SHA]`);
}

async function analyzeWorkingTree(files, previous, onStructure) {
  const graph = await analyze(files, previous, onStructure);
  if (args.includes('--enrich')) {
    store.save('WORKTREE', graph);
    const { enrich } = await import('./enrich.mjs');
    await enrich(graph, previous);
    const count = graph.nodes.filter(node => node.summary).length;
    console.log(`AI summaries available for ${count} symbols`);
  } else if (previous?.nodes.some(node => node.summary)) {
    const { retainSummaries } = await import('./enrich.mjs');
    retainSummaries(graph, previous);
  }
  return graph;
}

let store;
try {
  if (args.includes('--enrich')) {
    if (!['init', 'watch', 'sync'].includes(command)) throw new Error('--enrich requires init, watch or sync');
    const url = process.env.WEAVEX_AI_URL;
    if (!url || !process.env.WEAVEX_AI_MODEL || !URL.canParse(url) ||
        !['http:', 'https:'].includes(new URL(url).protocol) || !new URL(url).pathname.includes('/chat/completions')) {
      throw new Error('Set WEAVEX_AI_URL to a chat/completions endpoint and WEAVEX_AI_MODEL to a model name');
    }
  }
  if (!command || command === '--help' || command === '-h' || command === 'help') {
    usage();
  } else if (command === 'init') {
    initStore(root);
    store = openStore(root);
    await sync(root, store, analyzeWorkingTree);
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
        if (graph) {
          console.log(`${graph.nodes.length} nodes, ${graph.edges.length} edges in WORKTREE`);
          console.log(`${graph.unresolved?.length ?? 0} unresolved references`);
          console.log(`${graph.nodes.filter(node => node.summary).length} AI summaries`);
          for (const diagnostic of graph.diagnostics ?? []) {
            console.log(typeof diagnostic === 'string' ? diagnostic : JSON.stringify(diagnostic));
          }
        }
      } finally { store.close(); store = undefined; }
    }
  } else if (command === 'sync') {
    store = openStore(root);
    const graph = await sync(root, store, analyzeWorkingTree);
    console.log(`Indexed ${graph.nodes.length} nodes and ${graph.edges.length} edges in ${root}`);
  } else if (command === 'history') {
    const limit = historyLimit === undefined ? 20 : Number(historyLimit);
    if (!Number.isInteger(limit) || limit < 0) throw new Error('history limit must be a non-negative integer');
    store = openStore(root);
    const revisions = await history(root, store, analyze, limit);
    for (const revision of revisions) console.log(revision);
  } else if (command === 'watch') {
    store = openStore(root);
    let finish;
    const finished = new Promise(resolve => { finish = resolve; });
    process.once('SIGINT', finish);
    process.once('SIGTERM', finish);
    try {
      const stop = await watch(root, store, analyzeWorkingTree, graph => {
        const stage = graph.phase === 'structural' ? 'Parsed' : 'Indexed';
        console.log(`${stage} ${graph.nodes.length} nodes and ${graph.edges.length} edges`);
      });
      await finished;
      await stop();
    } finally {
      process.off('SIGINT', finish);
      process.off('SIGTERM', finish);
    }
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
      if (node.summary) console.log(`  ${node.summary}`);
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
