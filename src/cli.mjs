#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { initStore, openStore, databasePath } from './store.mjs';
import { analyze } from './analyze.mjs';
import { detectRuntimeCapabilities, resolveAnalysisMode } from './analysis-mode.mjs';
import { history, sync, watch } from './sync.mjs';
import { createWorktreeAnalyzer } from './worktree.mjs';

const [command, ...args] = process.argv.slice(2);

function flagValue(name) {
  const idx = args.indexOf(name);
  if (idx < 0) return undefined;
  return args[idx + 1];
}

function getPositionalArgs() {
  const result = [];
  const takesValue = new Set(['--revision', '--depth', '--edges', '--port', '--symbol', '--analysis']);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (takesValue.has(arg)) { i++; continue; }
    if (arg.startsWith('-')) continue;
    result.push(arg);
  }
  return result;
}

const positional = getPositionalArgs();
const historyLimit = command === 'history' ? positional[0] : undefined;
const root = resolve((command === 'history' ? positional[1] : ['impact', 'ask'].includes(command) ? undefined : positional[0]) ?? process.cwd());
const hasAnalysisFlag = args.includes('--analysis');
const rawAnalysisFlag = flagValue('--analysis');

function usage() {
  console.log(`Weavex — local-first architecture intelligence & graph explorer

Usage:
  weavex init [directory] [--analysis auto|structural|full] [--enrich]
  weavex status [directory]
  weavex doctor [directory]
  weavex sync [directory] [--analysis auto|structural|full] [--enrich]
  weavex watch [directory] [--analysis auto|structural|full] [--enrich]
  weavex history [limit] [directory]
  weavex impact <symbol> [--revision SHA] [--depth N] [--edges a,b] [--tests] [--scope all|production] [--json]
  weavex enrich [directory] [--symbol ID_OR_NAME]
  weavex ask "What did I just change and what could break?"
  weavex chat [directory]
  weavex serve [directory] [--port N] [--no-open] [--analysis auto|structural|full] [--enrich]`);
}

function analyzeWorkingTree() {
  let lastProgress;
  return createWorktreeAnalyzer({
    store,
    root,
    symbol: flagValue('--symbol'),
    analysisMode,
    enableEnrich: command === 'enrich' || args.includes('--enrich'),
    onProgress: progress => {
      const processed = progress.completed + progress.failed + progress.cached;
      if (progress.pending === 0 || (processed % 10 === 0 && processed !== lastProgress)) {
        lastProgress = processed;
        console.log(`AI: ${progress.completed} completed, ${progress.cached} cached, ${progress.failed} failed, ${progress.pending} pending`);
      }
    },
    onEnrichSummary: (count) => console.log(`AI summaries available for ${count} symbols`),
  });
}

let store;
let analysisMode = 'auto';
try {
  if (!['help', '--help', '-h', undefined].includes(command)) {
    if (hasAnalysisFlag && (!rawAnalysisFlag || rawAnalysisFlag.startsWith('-'))) {
      throw new Error('--analysis requires one of: auto, structural, full');
    }
    analysisMode = resolveAnalysisMode(rawAnalysisFlag);
  }
  if (args.includes('--symbol') && (command !== 'enrich' || !flagValue('--symbol') || flagValue('--symbol').startsWith('--'))) {
    throw new Error('usage: weavex enrich --symbol ID_OR_NAME');
  }
  if (command === 'enrich' || args.includes('--enrich')) {
    if (!['init', 'watch', 'sync', 'enrich', 'serve'].includes(command)) throw new Error('--enrich requires init, watch, sync or serve');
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
    await sync(root, store, analyzeWorkingTree());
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
          if (graph.analysis) {
            const eng = Object.entries(graph.analysis.engines ?? {})
              .map(([k, v]) => `${k}=${v}`)
              .join(', ');
            console.log(`Analysis mode: ${graph.analysis.mode}${eng ? ` (${eng})` : ''}`);
            for (const reason of graph.analysis.fallbackReasons ?? []) {
              console.log(`  note: ${reason}`);
            }
          }
          if (graph.stats?.nodesByType) {
            const types = Object.entries(graph.stats.nodesByType)
              .sort((a, b) => b[1] - a[1])
              .slice(0, 12)
              .map(([t, c]) => `${t}:${c}`)
              .join(', ');
            if (types) console.log(`Types: ${types}`);
          }
          for (const diagnostic of graph.diagnostics ?? []) {
            console.log(typeof diagnostic === 'string' ? diagnostic : JSON.stringify(diagnostic));
          }
        }
      } finally { store.close(); store = undefined; }
    }
  } else if (command === 'doctor') {
    const caps = detectRuntimeCapabilities({ bypassCache: true });
    console.log(`Weavex diagnostics for ${root}`);
    console.log(`Default analysis mode: ${analysisMode}`);
    console.log(`Engines:`);
    console.log(`  tree-sitter (WASM): available (primary structural analyzer)`);
    console.log(`  typescript (Compiler API): available (bundled)`);
    console.log(`  python (AST/symtable): ${caps.pythonAvailable ? `available (${caps.pythonVersion}, ${caps.pythonBin})` : `unavailable (${caps.pythonUnavailableReason}) — structural Python mode active`}`);
    console.log(`  pyright (semantic LSP): ${caps.pyrightDisabled ? 'disabled (WEAVEX_DISABLE_PYRIGHT=1)' : caps.pyrightAvailable ? 'available (bundled)' : 'unavailable (skipped cleanly)'}`);
    if (existsSync(databasePath(root))) {
      store = openStore(root);
      try {
        const graph = store.load();
        if (graph?.analysis) {
          console.log(`Last WORKTREE analysis: mode=${graph.analysis.mode}`);
        }
      } finally { store.close(); store = undefined; }
    }
  } else if (command === 'ask' || command === 'chat') {
    const { runChat } = await import('./terminal-chat.mjs');
    store = openStore(root);
    await runChat(root, store, command === 'ask' ? positional.join(' ') : undefined);
  } else if (command === 'sync' || command === 'enrich') {
    store = openStore(root);
    const graph = await sync(root, store, analyzeWorkingTree());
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
      const stop = await watch(root, store, analyzeWorkingTree(), graph => {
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
    const depthRaw = flagValue('--depth');
    const edgesRaw = flagValue('--edges');
    const testsFlag = args.includes('--tests');
    const scopeRaw = flagValue('--scope');
    const asJson = args.includes('--json');

    store = openStore(root);
    const graph = store.load(revision);
    if (!graph) throw new Error(`No graph is saved for ${revision}. Run "weavex sync" first.`);
    const { impact, normalizeImpactOptions } = await import('./impact.mjs');
    const { maxDepth, edgeTypes, onlyTests, scope } = normalizeImpactOptions({
      depth: depthRaw,
      edges: edgesRaw,
      tests: testsFlag,
      scope: scopeRaw,
    });
    const results = impact(graph, symbol, { maxDepth, edgeTypes, onlyTests, scope });
    if (asJson) {
      console.log(JSON.stringify({
        symbol,
        revision,
        scope,
        count: results.length,
        results: results.map(r => ({
          id: r.node.id,
          name: r.node.name,
          type: r.node.type,
          file: r.node.file ?? null,
          line: r.node.line ?? null,
          hops: r.hops,
          direct: r.direct,
          confidence: r.confidence,
          isTest: r.isTest,
          context: r.context,
          application: r.application,
          crossService: r.crossService,
          path: r.path,
          relations: r.relations,
          summary: r.node.summary ?? null,
        })),
      }, null, 2));
    } else {
      if (scope === 'production') {
        console.log('Scope: production (test, fixture, mock and script files are excluded)');
      }
      for (const result of results) {
        const node = result.node;
        const location = `${node.file ?? '<unknown>'}:${node.line ?? 1}`;
        const marker = result.crossService ? '  [cross-service]' : '';
        console.log(`${node.name} (${location})  ${result.path.join(' -> ')}${marker}`);
        if (node.summary) console.log(`  ${node.summary}`);
      }
    }
  } else if (command === 'serve') {
    if (!existsSync(databasePath(root))) {
      throw new Error(`Weavex is not initialized in ${root}. Run "weavex init" first.`);
    }
    const portRaw = flagValue('--port');
    const port = portRaw !== undefined ? Number(portRaw) : 0;
    if (portRaw !== undefined && (!Number.isInteger(port) || port < 0 || port > 65535)) {
      throw new Error('--port must be an integer between 0 and 65535');
    }
    const noOpen = args.includes('--no-open');
    const { startServer } = await import('./server.mjs');
    store = openStore(root);
    const server = await startServer({ root, store, port, enableEnrich: args.includes('--enrich'), openBrowser: !noOpen, analysisMode });
    let finish;
    const finished = new Promise(res => { finish = res; });
    process.once('SIGINT', finish);
    process.once('SIGTERM', finish);
    try {
      await finished;
      await server.close();
    } finally {
      process.off('SIGINT', finish);
      process.off('SIGTERM', finish);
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
