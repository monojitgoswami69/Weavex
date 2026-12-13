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
  const takesValue = new Set(['--revision', '--depth', '--edges', '--port', '--analysis', '--base', '--target', '--client', '--scope']);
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
const integrationActions = new Set(['list', 'setup', 'remove']);
const skillActions = new Set(['list', 'print', 'install', 'remove']);
const root = resolve(
  (command === 'history' || command === 'guard'
    ? positional[1]
    : command === 'integrations'
      ? (integrationActions.has(positional[0]) ? positional[1] : positional[0])
      : command === 'skills'
        ? (skillActions.has(positional[0]) ? positional[1] : positional[0])
        : command === 'diff'
          ? positional[2]
          : ['impact', 'ask'].includes(command)
            ? undefined
            : positional[0]) ?? process.cwd(),
);
const hasAnalysisFlag = args.includes('--analysis');
const rawAnalysisFlag = flagValue('--analysis');

function usage() {
  console.log(`Weavex — local-first architecture intelligence & graph explorer

Usage:
  weavex init [directory] [--analysis auto|structural|full]
  weavex status [directory]
  weavex doctor [directory]
  weavex sync [directory] [--analysis auto|structural|full]
  weavex watch [directory] [--analysis auto|structural|full]
  weavex history [limit] [directory]
  weavex impact <symbol> [--revision SHA] [--depth N] [--edges a,b] [--tests] [--scope all|production] [--json]
  weavex check [directory] [--staged] [--incoming] [--pre-push] [--explain] [--json] [--strict] [--base REV] [--target REV] [--analysis auto|structural|full]
  weavex guard <install|status|uninstall> [directory] [--strict] [--pre-push] [--json]
  weavex test [directory] [--affected] [--staged] [--json] [--base REV] [--target REV]
  weavex diff <revA> <revB> [directory] [--explain] [--json]
  weavex ask "What did I just change and what could break?"
  weavex chat [directory]
  weavex serve [directory] [--port N] [--no-open] [--analysis auto|structural|full]
  weavex mcp [directory]
  weavex integrations [list|setup|remove] [directory] [--client <name>] [--scope user|project|all] [--dry-run] [--yes] [--json]
  weavex skills [list|print|install|remove] [directory] [--client <name>] [--scope project|user|all] [--dry-run] [--yes] [--generic] [--json]`);
}

function analyzeWorkingTree() {
  return createWorktreeAnalyzer({
    store,
    analysisMode,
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
  if (command === 'enrich') {
    throw new Error('Unknown command "enrich". Background AI enrichment was removed; use "weavex ask" or "weavex chat" for optional on-demand AI Q&A.');
  }
  const removedFlag = args.find(arg => ['--enrich', '--no-enrich', '--enrich-all', '--enrich-changed', '--symbol'].includes(arg));
  if (removedFlag) {
    throw new Error(`Unknown option "${removedFlag}". Background AI enrichment was removed; Weavex builds a deterministic local graph.`);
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
        const revisions = store.listMeta ? store.listMeta() : store.list().map(r => ({ revision: r }));
        console.log(`Weavex is initialized in ${root}`);
        console.log(`${revisions.length} saved revision${revisions.length === 1 ? '' : 's'}`);
        const { headRevision } = await import('./sync.mjs');
        const head = headRevision(root);
        if (head && head !== 'UNBORN') console.log(`Git HEAD: ${head.slice(0, 7)}`);
        const graph = store.load();
        if (graph) {
          console.log(`${graph.nodes.length} nodes, ${graph.edges.length} edges in WORKTREE`);
          console.log(`${graph.unresolved?.length ?? 0} unresolved references`);
          const apps = graph.nodes.filter(n => n.type === 'application');
          if (apps.length) {
            console.log(`Services (${apps.length}): ${apps.slice(0, 6).map(a => a.name).join(', ')}${apps.length > 6 ? '…' : ''}`);
          }
          const wtMeta = revisions.find(r => r.revision === 'WORKTREE');
          if (wtMeta?.updatedAt) console.log(`Last sync: ${wtMeta.updatedAt}`);
          try {
            const { readEligibleWorktreeFiles, fingerprintTree } = await import('./intake.mjs');
            const { guardStatus } = await import('./git-guard.mjs');
            const currentKey = fingerprintTree(head, readEligibleWorktreeFiles(root));
            console.log(`Graph freshness: ${graph.worktreeKey === currentKey ? 'up to date' : 'pending changes detected'}`);
            const guard = guardStatus(root);
            const installedHooks = (guard.hooks ?? []).filter(h => h.installed);
            console.log(`Git guard: ${installedHooks.length ? installedHooks.map(h => `${h.hook} (${h.strict ? 'strict' : 'advisory'})`).join(', ') : 'not installed'}`);
          } catch {}
          const aiUrl = process.env.WEAVEX_AI_URL;
          const aiModel = process.env.WEAVEX_AI_MODEL;
          const chatProvider = aiUrl && aiModel && URL.canParse(aiUrl)
            ? `configured (${aiModel})`
            : 'not configured (deterministic local search active)';
          console.log(`Chat provider: ${chatProvider}`);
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
    const chatConfigured = Boolean(process.env.WEAVEX_AI_URL && process.env.WEAVEX_AI_MODEL && URL.canParse(process.env.WEAVEX_AI_URL));
    console.log(`  on-demand AI chat: ${chatConfigured ? `configured (${process.env.WEAVEX_AI_MODEL})` : 'not configured (optional — local deterministic search & MCP active)'}`);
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
  } else if (command === 'sync') {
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
      }
    }
  } else if (command === 'check') {
    const staged = args.includes('--staged');
    const incoming = args.includes('--incoming');
    const prePush = args.includes('--pre-push');
    const explain = args.includes('--explain');
    const jsonOut = args.includes('--json');
    const strict = args.includes('--strict');
    const hasBase = args.includes('--base');
    const hasTarget = args.includes('--target');
    const baseRev = flagValue('--base');
    const targetRev = flagValue('--target');
    if (hasBase && (!baseRev || baseRev.startsWith('-'))) {
      throw new Error('--base requires a Git revision');
    }
    if (hasTarget && (!targetRev || targetRev.startsWith('-'))) {
      throw new Error('--target requires a Git revision');
    }
    if (staged && hasTarget && targetRev !== 'INDEX') {
      throw new Error('--staged cannot be combined with a different --target revision');
    }
    if ([staged, incoming, prePush].filter(Boolean).length > 1) {
      throw new Error('--staged, --incoming, and --pre-push are mutually exclusive');
    }
    const { analyzeChangeReport, formatChangeReportText } = await import('./change-intelligence.mjs');
    if (existsSync(databasePath(root))) store = openStore(root);

    if (prePush) {
      const { readFileSync } = await import('node:fs');
      const { parsePrePushRefs } = await import('./git-guard.mjs');
      const stdinText = readFileSync(0, 'utf8');
      const parsed = parsePrePushRefs(root, stdinText);
      const reports = [];
      let totalBreaking = 0;
      const pushDiags = [...parsed.diagnostics];
      for (const ref of parsed.refs) {
        if (ref.status === 'deleted-ref') continue;
        const rep = await analyzeChangeReport({
          root,
          store,
          base: ref.base ?? '',
          target: ref.target,
          analysisMode,
        });
        rep.ref = { localRef: ref.localRef, remoteRef: ref.remoteRef, status: ref.status };
        totalBreaking += rep.summary?.breakingChanges ?? 0;
        reports.push(rep);
      }
      const payload = { version: 1, mode: 'pre-push', breakingChanges: totalBreaking, refs: reports, diagnostics: pushDiags };
      if (jsonOut) {
        console.log(JSON.stringify(payload, null, 2));
      } else {
        for (const diag of pushDiags) console.error(`weavex pre-push note: ${diag.message}`);
        if (!reports.length) console.log('No committed branch updates to inspect for pre-push.');
        for (const r of reports) console.log(formatChangeReportText(r, { explain }));
      }
      if (strict && totalBreaking > 0) process.exitCode = 1;
    } else if (incoming) {
      const transition = store?.getMeta?.('last_head_transition') ?? null;
      if (!transition?.previousHead || !transition?.currentHead) {
        if (jsonOut) {
          console.log(JSON.stringify({ version: 1, hasTransition: false, transition: null }, null, 2));
        } else {
          console.log('No previous indexed HEAD transition recorded yet.');
        }
      } else {
        const report = await analyzeChangeReport({
          root,
          store,
          base: transition.previousHead,
          target: transition.currentHead,
          analysisMode,
        });
        report.transition = transition;
        if (jsonOut) {
          console.log(JSON.stringify(report, null, 2));
        } else {
          console.log(`HEAD transition ${transition.previousHead.slice(0, 7)} → ${transition.currentHead.slice(0, 7)} (recorded ${transition.timestamp})`);
          console.log(formatChangeReportText(report, { explain }));
        }
        if (strict && (report.summary?.breakingChanges ?? 0) > 0) process.exitCode = 1;
      }
    } else {
      const report = await analyzeChangeReport({
        root,
        store,
        base: baseRev ?? 'HEAD',
        target: staged ? 'INDEX' : (targetRev ?? 'WORKTREE'),
        analysisMode,
      });
      if (jsonOut) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(formatChangeReportText(report, { explain }));
      }
      if (strict && (report.summary?.breakingChanges ?? 0) > 0) {
        process.exitCode = 1;
      }
    }
  } else if (command === 'guard') {
    const action = positional[0];
    if (!['install', 'status', 'uninstall'].includes(action)) {
      throw new Error('usage: weavex guard <install|status|uninstall> [directory] [--strict] [--pre-push]');
    }
    const { installGuard, guardStatus, uninstallGuard } = await import('./git-guard.mjs');
    const jsonOut = args.includes('--json');
    if (action === 'install') {
      const result = installGuard(root, { strict: args.includes('--strict'), prePush: args.includes('--pre-push') });
      if (jsonOut) console.log(JSON.stringify(result, null, 2));
      else {
        console.log(`Weavex Guard installed (${result.strict ? 'strict' : 'advisory'} mode)`);
        console.log(`Hooks directory: ${result.hooksDir} (${result.source})`);
        console.log(`Installed hooks: ${result.hooks.map(h => `${h.hook}${h.preservedExisting ? ' (composed with existing)' : ''}`).join(', ')}`);
      }
    } else if (action === 'status') {
      const status = guardStatus(root);
      if (jsonOut) console.log(JSON.stringify(status, null, 2));
      else {
        console.log(`Hooks directory: ${status.hooksDir} (${status.source})`);
        for (const info of status.hooks) {
          console.log(`  ${info.hook}: ${info.installed ? `installed (${info.strict ? 'strict' : 'advisory'}${info.preservedOriginal ? ', composed' : ''})` : info.hasOtherContent ? 'user hook only' : 'not installed'}`);
        }
      }
    } else {
      const result = uninstallGuard(root);
      if (jsonOut) console.log(JSON.stringify(result, null, 2));
      else {
        console.log(result.removed.length ? `Updated hooks: ${result.removed.map(r => `${r.hook} (${r.action})`).join(', ')}` : 'No Weavex Guard hooks were installed.');
      }
    }
  } else if (command === 'test') {
    const staged = args.includes('--staged');
    const jsonOut = args.includes('--json');
    const hasBase = args.includes('--base');
    const hasTarget = args.includes('--target');
    const baseRev = flagValue('--base');
    const targetRev = flagValue('--target');
    if (hasBase && (!baseRev || baseRev.startsWith('-'))) throw new Error('--base requires a Git revision');
    if (hasTarget && (!targetRev || targetRev.startsWith('-'))) throw new Error('--target requires a Git revision');
    const { analyzeChangeReport } = await import('./change-intelligence.mjs');
    if (existsSync(databasePath(root))) store = openStore(root);
    const report = await analyzeChangeReport({
      root,
      store,
      base: baseRev ?? 'HEAD',
      target: staged ? 'INDEX' : (targetRev ?? 'WORKTREE'),
      analysisMode,
    });
    const sel = report.affectedTests;
    if (jsonOut) {
      console.log(JSON.stringify(sel, null, 2));
    } else if (!sel?.totalFiles) {
      console.log('No statically linked tests identified.');
    } else {
      console.log(`Affected test files (${sel.totalFiles}):`);
      for (const t of sel.tests) {
        console.log(`  - ${t.file} [${t.runner}] — ${t.reasons.join('; ')}`);
      }
      if (sel.commands?.length) {
        console.log('Recommended commands:');
        for (const cmd of sel.commands) console.log(`  ${typeof cmd === 'string' ? cmd : cmd.command}`);
      }
    }
  } else if (command === 'diff') {
    const revA = positional[0];
    const revB = positional[1];
    if (!revA || !revB) {
      throw new Error('usage: weavex diff <revA> <revB> [directory] [--explain] [--json]');
    }
    const { analyzeChangeReport, formatChangeReportText } = await import('./change-intelligence.mjs');
    if (existsSync(databasePath(root))) store = openStore(root);
    const report = await analyzeChangeReport({
      root,
      store,
      base: revA,
      target: revB,
      analysisMode,
    });
    if (args.includes('--json')) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatChangeReportText(report, { explain: args.includes('--explain') }));
    }
  } else if (command === 'integrations') {
    const { runIntegrationsCommand } = await import('./integrations-cli.mjs');
    const sub = integrationActions.has(positional[0]) ? positional[0] : 'list';
    await runIntegrationsCommand({ subcommand: sub, args, root });
  } else if (command === 'skills') {
    const { runSkillsCommand } = await import('./integrations-cli.mjs');
    const sub = skillActions.has(positional[0]) ? positional[0] : 'list';
    await runSkillsCommand({ subcommand: sub, args, root });
  } else if (command === 'mcp') {
    const { startMcpServer } = await import('./mcp.mjs');
    await startMcpServer(root);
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
    const server = await startServer({ root, store, port, openBrowser: !noOpen, analysisMode });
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
  process.exitCode = command === 'check' ? 2 : 1;
} finally {
  store?.close();
}
