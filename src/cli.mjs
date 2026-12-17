#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { initStore, openStore, databasePath, recoverStore } from './store.mjs';
import { analyze } from './analyze.mjs';
import { detectRuntimeCapabilities, resolveAnalysisMode } from './analysis-mode.mjs';
import { history, sync, watch } from './sync.mjs';
import { createWorktreeAnalyzer } from './worktree.mjs';
import { createFormatter, formatCount, formatShortDate, formatTimestamp } from './term.mjs';

// New developer-workflow commands live as standalone modules under src/commands/
// and are dispatched here. Each exports `run(ctx)`; ctx carries the parsed args,
// formatter, and executeMcpTool so the CLI and MCP surfaces stay consistent.
const COMMAND_MODULES = {
  why: './commands/why.mjs',
  trace: './commands/trace.mjs',
  query: './commands/query.mjs',
  review: './commands/review.mjs',
  tests: './commands/tests.mjs',
  owners: './commands/owners.mjs',
};

const [command, ...rawArgs] = process.argv.slice(2);
// Normalize `--flag=value` into `--flag value` so every parser (flagValue,
// getPositionalArgs, args.includes) treats both forms identically. Previously the
// equals form was silently dropped, causing wrong defaults (e.g. --base=HEAD~1).
const args = [];
for (const token of rawArgs) {
  if (token.startsWith('--') && token.includes('=')) {
    const eq = token.indexOf('=');
    args.push(token.slice(0, eq), token.slice(eq + 1));
  } else {
    args.push(token);
  }
}

function flagValue(name) {
  const idx = args.indexOf(name);
  if (idx < 0) return undefined;
  return args[idx + 1];
}

function getPositionalArgs() {
  const result = [];
  const takesValue = new Set(['--revision', '--depth', '--edges', '--port', '--analysis', '--base', '--target', '--client', '--agent', '--agent-name', '--skills', '--scope',
    '--dir', '--space', '--project', '--wait', '--limit', '--budget', '--query', '--kind', '--text', '--refs', '--session', '--done', '--next', '--blocked', '--note', '--cue', '--file', '--intent', '--filter',
    '--error', '--command', '--transcript', '--messages', '--session-id', '--tool', '--branch', '--commits', '--title', '--id', '--state', '--why', '--instead']);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (takesValue.has(arg)) { i++; continue; }
    if (arg.startsWith('-')) {
      // A negative integer is a positional limit for `history`, not an unknown flag.
      if (command === 'history' && /^-\d+$/.test(arg)) result.push(arg);
      continue;
    }
    result.push(arg);
  }
  return result;
}

const positional = getPositionalArgs();
const historyFirst = command === 'history' ? positional[0] : undefined;
// `history <directory>` (non-numeric first positional) means directory, default limit.
const historyDirFirst = command === 'history' && historyFirst !== undefined && !/^-?\d+$/.test(historyFirst);
const historyLimit = historyDirFirst ? undefined : historyFirst;
const mcpActions = new Set(['install', 'list', 'remove', 'skills']);
const mcpSkillSub = positional[0] === 'skills' ? positional[1] : undefined;
const skillActions = new Set(['list', 'print', 'install', 'remove']);
const root = resolve(
  (command === 'history' || command === 'guard'
    ? (command === 'history' && historyDirFirst ? positional[0] : positional[1])
    : command === 'mcp'
      ? (positional[0] === 'skills'
          ? (skillActions.has(positional[1]) ? positional[2] : positional[1])
          : positional[0] === 'serve'
            ? positional[1]
            : (mcpActions.has(positional[0]) ? positional[1] : positional[0]))
        : command === 'diff'
          ? positional[2]
          : command === 'impact' || command === 'risk'
            ? undefined
            : COMMAND_MODULES[command]
              ? flagValue('--dir')
              : command === 'memory'
              ? flagValue('--dir')
              : positional[0]) ?? process.cwd(),
);
const hasAnalysisFlag = args.includes('--analysis');
const rawAnalysisFlag = flagValue('--analysis');

function formatElapsed(ms) {
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)}s`;
  return `${Math.max(1, Math.round(ms))}ms`;
}

function formatDiagnosticLine(diag, fmt) {
  if (typeof diag === 'string') return diag;
  if (!diag || typeof diag !== 'object') return String(diag);
  const loc = diag.file ? `${diag.file}${diag.line ? `:${diag.line}` : ''}` : '';
  const msg = diag.message ?? diag.kind ?? 'Diagnostic';
  if (diag.kind === 'recovered') {
    const recoveredParts = [];
    if (Number.isFinite(diag.grammarErrors)) recoveredParts.push(`${formatCount(diag.grammarErrors)} grammar error${diag.grammarErrors === 1 ? '' : 's'}`);
    if (Number.isFinite(diag.recoveredDefinitions)) recoveredParts.push(`${formatCount(diag.recoveredDefinitions)} def${diag.recoveredDefinitions === 1 ? '' : 's'}`);
    if (Number.isFinite(diag.recoveredImports)) recoveredParts.push(`${formatCount(diag.recoveredImports)} import${diag.recoveredImports === 1 ? '' : 's'}`);
    const engine = diag.engine === 'typescript-fallback' ? 'TypeScript fallback' : (diag.engine ?? 'fallback');
    const detail = recoveredParts.length ? ` (${recoveredParts.join(', ')})` : '';
    return `${loc ? `${loc}  ` : ''}${engine}${fmt.dim(detail)}`;
  }
  return `${loc ? `${loc}  ` : ''}${msg}`;
}

function partitionDiagnostics(diagnostics = []) {
  const recoveredGroups = new Map();
  const recoveredItems = [];
  const infoNotes = [];
  const warnings = [];

  for (const diag of diagnostics) {
    if (diag && typeof diag === 'object' && diag.kind === 'recovered' && (diag.severity === 'info' || !diag.severity)) {
      const label = diag.engine === 'typescript-fallback'
        ? 'TypeScript parser recovery'
        : `${diag.engine ?? 'fallback'} parser recovery`;
      let set = recoveredGroups.get(label);
      if (!set) {
        set = new Set();
        recoveredGroups.set(label, set);
      }
      set.add(diag.file ?? `entry-${recoveredItems.length}`);
      recoveredItems.push(diag);
    } else if (
      diag &&
      typeof diag === 'object' &&
      (diag.kind === 'engine-fallback' || diag.severity === 'info') &&
      diag.level !== 'warning' &&
      diag.severity !== 'warning' &&
      diag.severity !== 'error'
    ) {
      infoNotes.push(diag);
    } else {
      warnings.push(diag);
    }
  }

  return { recoveredGroups, recoveredItems, infoNotes, warnings };
}

function formatNodeTypeColumns(nodesByType, fmt) {
  const entries = Object.entries(nodesByType ?? {}).sort((a, b) => b[1] - a[1]);
  if (!entries.length) return [];
  const nameWidth = entries.reduce((m, [name]) => Math.max(m, name.length), 10);
  const countWidth = entries.reduce((m, [, count]) => Math.max(m, formatCount(count).length), 3);
  const cellWidth = nameWidth + countWidth + 3;
  const cols = entries.length > 6 ? 2 : 1;
  const lines = [];
  if (cols === 1) {
    for (const [name, count] of entries) {
      lines.push(`  ${name.padEnd(nameWidth + 2)}${fmt.bold(formatCount(count).padStart(countWidth))}`);
    }
    return lines;
  }
  const half = Math.ceil(entries.length / 2);
  for (let i = 0; i < half; i++) {
    const left = entries[i];
    const right = entries[i + half];
    const leftText = `${left[0].padEnd(nameWidth + 2)}${formatCount(left[1]).padStart(countWidth)}`;
    if (right) {
      const rightText = `${right[0].padEnd(nameWidth + 2)}${formatCount(right[1]).padStart(countWidth)}`;
      lines.push(`  ${leftText.padEnd(cellWidth + 4)}${rightText}`);
    } else {
      lines.push(`  ${leftText}`);
    }
  }
  return lines;
}

const fmt = createFormatter();
const fmtErr = createFormatter({ stream: process.stderr });

function usage() {
  const c = (cmdStr) => fmt.cmd(cmdStr);
  const h = (title) => fmt.heading(title);
  fmt.print(`${h(`${fmt.sym.diamond} Weavex`)} ${fmt.dim('— local-first architecture intelligence & graph explorer')}

${fmt.bold('Usage:')}
  ${c('weavex init [directory] [--analysis auto|structural|full]')}
  ${c('weavex status [directory] [--verbose]')}
  ${c('weavex doctor [directory]')}
  ${c('weavex sync [directory] [--analysis auto|structural|full]')}
  ${c('weavex watch [directory] [--analysis auto|structural|full]')}
  ${c('weavex history [limit] [directory] [--json]')}

${fmt.bold('Inspect & Verify')}
  ${c('weavex impact <symbol>')} [--revision SHA] [--depth N] [--edges a,b] [--tests] [--scope all|production] [--json]
  ${c('weavex risk <symbol>')} [--revision SHA] [--depth N] [--scope all|production] [--json]  ${fmt.dim('# quantified change-risk score + verdict + proof paths')}
  ${c('weavex why <symbol>')} [--depth N] [--json]  ${fmt.dim('# dossier: callers, callees, tests, metrics, risk-to-change')}
  ${c('weavex trace <route-or-symbol>')} [--json]  ${fmt.dim('# frontend -> handler -> service -> table request trace')}
  ${c('weavex query <expression>')} [--limit N] [--json]  ${fmt.dim('# filter the graph, e.g. "type:function fanIn>50 untested"')}
  ${c('weavex review')} [--base REV] [--target REV] [--staged] [--run] [--json]  ${fmt.dim('# diff risk + breaking changes + affected tests + owners')}
  ${c('weavex tests')} [--staged] [--run] [--json]  ${fmt.dim('# exact affected tests for the current diff; --run executes them')}
  ${c('weavex owners <symbol>')} [--file PATH] [--json]  ${fmt.dim('# git ownership + churn for a symbol or file')}
  ${c('weavex check [directory]')} [--staged] [--incoming] [--pre-push] [--explain] [--json] [--strict] [--base REV] [--target REV] [--analysis auto|structural|full]
  ${c('weavex guard <install|status|uninstall> [directory]')} [--strict] [--pre-push] [--json]
  ${c('weavex test [directory]')} [--staged] [--json] [--base REV] [--target REV]
  ${c('weavex diff <revA> <revB> [directory]')} [--explain] [--json]

${fmt.bold('Explorer & MCP')}
  ${c('weavex serve [directory]')} [--port N] [--no-open] [--analysis auto|structural|full]
  ${c('weavex mcp [serve] [directory]')}
  ${c('weavex mcp list [directory]')} [--json]
  ${c('weavex mcp install [directory]')} [--agent <name>] [--scope global|project] [--skills yes|no] [--dry-run] [--yes] [--json]
  ${c('weavex mcp remove [directory]')} [--agent <name>] [--scope global|project|all] [--dry-run] [--yes] [--json]
  ${c('weavex mcp skills [list|install|remove|print] [directory]')} [--agent <name>] [--scope global|project|all] [--dry-run] [--yes] [--generic] [--json]

${fmt.bold('Memory (Geniffy, opt-in)')}
  ${c('weavex memory setup')} [--space NAME] [--project NAME] [--yes] [--dry-run] [--dir DIR]
  ${c('weavex memory status')} [--probe] [--dir DIR] [--json]
  ${c('weavex memory sync')} [--dry-run] [--wait N] [--dir DIR] [--json]
  ${c('weavex memory search "<query>"')} [--limit N] [--budget N] [--dir DIR] [--json]
  ${c('weavex memory briefing')} [--cue "task"] [--dir DIR] [--json]
  ${c('weavex memory record')} --kind <decision|failed_approach|fix|risk> --text "..." [--refs id1,id2] [--verified] [--why "..."] [--instead "..."] [--session S] [--dir DIR] [--json]
  ${c('weavex memory handover')} [--done "a|b"] [--next "a|b"] [--blocked "a|b"] [--session S] [--note "..."] [--dir DIR] [--json]
  ${c('weavex memory forget')} [--space] [--yes] [--dir DIR] [--json]
  ${c('weavex memory match "<error>"')} [--command CMD] [--project NAME] [--dir DIR] [--json]
  ${c('weavex memory session')} --transcript <file.json> [--session-id S] [--tool T] [--branch B] [--commits C] [--title T] [--json]
  ${c('weavex memory skills')} [--check] [--state active|retired] [--project NAME] [--dir DIR] [--json]
  ${c('weavex memory outcome')} --id <skill id> (--helped|--failed) [--json]
  ${c('weavex memory correct')} --id <memory id> --text "what is true" [--json]
  ${c('weavex memory blocks')} [--limit N] [--dir DIR] [--json]  ${fmt.dim('# Git Guard blocks remembered locally (auto-recorded on strict blocks)')}`);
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
  if (command === 'integrations' || command === 'skills') {
    throw new Error(`Unknown command "${command}". Manage MCP connections and skills under "weavex mcp" (e.g. "weavex mcp install", "weavex mcp list", "weavex mcp skills list").`);
  }
  if (command === 'enrich') {
    throw new Error('Unknown command "enrich". Background AI enrichment was removed; connect your coding agent to "weavex mcp" to query the graph.');
  }
  const removedFlag = args.find(arg => ['--enrich', '--no-enrich', '--enrich-all', '--enrich-changed', '--symbol'].includes(arg));
  if (removedFlag) {
    throw new Error(`Unknown option "${removedFlag}". Background AI enrichment was removed; Weavex builds a deterministic local graph.`);
  }
  // CW-03: reject unknown options instead of silently ignoring them. A typo such
  // as --verbos or --jsn would otherwise change behavior with no warning. The
  // documented no-op --affected (CW-07) is intentionally absent: `weavex test`
  // already lists affected tests, so the flag is dropped rather than ignored.
  const KNOWN_FLAGS = new Set([
    '--analysis', '--base', '--depth', '--edges', '--explain', '--help', '--incoming',
    '--json', '--no-open', '--port', '--pre-push', '--scope', '--staged', '--strict',
    '--target', '--tests', '--verbose', '--revision', '--agent', '--agent-name',
    '--client', '--dry-run', '--generic', '--no-skills', '--skills', '--yes',
    '--dir', '--space', '--project', '--wait', '--limit', '--budget', '--query',
    '--kind', '--text', '--refs', '--session', '--done', '--next', '--blocked',
    '--note', '--cue', '--probe', '--verified',
    '--error', '--command', '--transcript', '--messages', '--session-id', '--tool', '--branch', '--commits', '--title', '--id', '--state', '--why', '--instead',
    '--check', '--helped', '--failed',
    '--run', '--file', '--intent', '--filter',
  ]);
  const KNOWN_SHORT = new Set(['-h', '-v', '-y']);
  for (const token of args) {
    if (token.startsWith('--')) {
      const name = token.split('=')[0];
      if (!KNOWN_FLAGS.has(name)) throw new Error(`Unknown option "${name}". Run "weavex help" for usage.`);
    } else if (/^-[a-zA-Z]$/.test(token) && !KNOWN_SHORT.has(token)) {
      throw new Error(`Unknown option "${token}". Run "weavex help" for usage.`);
    }
  }
  if (!command || command === '--help' || command === '-h' || command === 'help') {
    usage();
  } else if (command === '--version' || command === '-V') {
    const { readFileSync } = await import('node:fs');
    console.log(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
  } else if (command === 'init') {
    const startedAt = performance.now();
    initStore(root);
    store = openStore(root);
    const graph = await sync(root, store, analyzeWorkingTree());
    const elapsed = formatElapsed(performance.now() - startedAt);
    const fileCount = Object.keys(graph?.files ?? {}).length;
    const apps = (graph?.nodes ?? []).filter(n => n.type === 'application');
    const lines = [`${fmt.okBold(`${fmt.sym.ok} Initialized Weavex`)} in ${root}`];
    if (graph) {
      lines.push(`  Indexed ${formatCount(fileCount)} file${fileCount === 1 ? '' : 's'} ${fmt.sym.dot} ${formatCount(graph.nodes.length)} node${graph.nodes.length === 1 ? '' : 's'} ${fmt.sym.dot} ${formatCount(graph.edges.length)} edge${graph.edges.length === 1 ? '' : 's'} in ${elapsed}`);
      if (apps.length) {
        const names = apps.slice(0, 6).map(a => a.name).join(', ');
        lines.push(`  Services: ${formatCount(apps.length)} (${names}${apps.length > 6 ? ', ...' : ''})`);
      }
      const { recoveredGroups } = partitionDiagnostics(graph.diagnostics ?? []);
      if (recoveredGroups.size) {
        const summaries = [...recoveredGroups.entries()].map(([label, set]) => `${formatCount(set.size)} file${set.size === 1 ? '' : 's'} used ${label}`);
        lines.push(`  ${fmt.dim(`${fmt.sym.info} ${summaries.join('; ')} (run ${fmt.cmd('weavex status --verbose')} for details)`)}`);
      }
    }
    fmt.print(lines);
  } else if (command === 'status') {
    const verbose = args.includes('--verbose') || args.includes('-v');
    if (!existsSync(databasePath(root))) {
      if (args.includes('--json')) {
        console.log(JSON.stringify({ initialized: false, repository: root, graphAvailable: false }, null, 2));
      } else {
        fmt.print([
          `${fmt.warn(`${fmt.sym.warn} Weavex is not initialized in ${root}`)}`,
          `  ${fmt.dim('Run')} ${fmt.cmd('weavex init')} ${fmt.dim('to build the local graph.')}`,
        ]);
      }
      process.exitCode = 1;
    } else {
      store = openStore(root);
      try {
        const revisions = store.listMeta ? store.listMeta() : store.list().map(r => ({ revision: r }));
        const { headRevision } = await import('./sync.mjs');
        const head = headRevision(root);
        const graph = store.load();
        const jsonMode = args.includes('--json');
        if (jsonMode) {
          const apps = graph ? graph.nodes.filter((n) => n.type === 'application') : [];
          let freshness = 'unknown';
          let guardHooks = [];
          try {
            const { readEligibleWorktreeFiles, fingerprintTree } = await import('./intake.mjs');
            const { guardStatus } = await import('./git-guard.mjs');
            const currentKey = fingerprintTree(head, readEligibleWorktreeFiles(root));
            freshness = graph && graph.worktreeKey === currentKey ? 'up-to-date' : 'pending';
            guardHooks = (guardStatus(root).hooks ?? []).filter((h) => h.installed).map((h) => ({ hook: h.hook, strict: !!h.strict }));
          } catch {}
          console.log(JSON.stringify({
            initialized: true,
            repository: root,
            head: head ?? null,
            revisionCount: revisions.length,
            graphAvailable: !!graph,
            nodeCount: graph?.nodes?.length ?? 0,
            edgeCount: graph?.edges?.length ?? 0,
            fileCount: graph ? Object.keys(graph.files ?? {}).length : 0,
            unresolvedCount: graph?.unresolved?.length ?? 0,
            services: apps.map((a) => ({ id: a.id, name: a.name })),
            analysisMode: graph?.analysis?.mode ?? null,
            engines: graph?.analysis?.engines ?? {},
            freshness,
            guard: guardHooks,
          }, null, 2));
        }
        const lines = jsonMode ? [] : [`${fmt.heading(`${fmt.sym.diamond} Weavex is initialized`)}`];
        if (graph && !jsonMode) {
          lines.push('');
          const apps = graph.nodes.filter(n => n.type === 'application');
          const fileCount = Object.keys(graph.files ?? {}).length;
          const unresolvedCount = graph.unresolved?.length ?? 0;
          const wtMeta = revisions.find(r => r.revision === 'WORKTREE');
          const gitLabel = head && head !== 'UNBORN'
            ? `${head.slice(0, 7)} ${fmt.sym.dot} ${formatCount(revisions.length)} saved revision${revisions.length === 1 ? '' : 's'}`
            : `unborn HEAD ${fmt.sym.dot} ${formatCount(revisions.length)} saved revision${revisions.length === 1 ? '' : 's'}`;

          let freshnessValue = fmt.dim('unknown');
          let guardValue = fmt.dim('unknown');
          try {
            const { readEligibleWorktreeFiles, fingerprintTree } = await import('./intake.mjs');
            const { guardStatus } = await import('./git-guard.mjs');
            const currentKey = fingerprintTree(head, readEligibleWorktreeFiles(root));
            const syncLabel = wtMeta?.updatedAt ? fmt.dim(` (synced ${formatTimestamp(wtMeta.updatedAt)})`) : '';
            freshnessValue = graph.worktreeKey === currentKey
              ? `${fmt.ok(`${fmt.sym.ok} up to date`)}${syncLabel}`
              : `${fmt.warn(`${fmt.sym.warn} pending changes detected`)}${syncLabel}`;
            const guard = guardStatus(root);
            const installedHooks = (guard.hooks ?? []).filter(h => h.installed);
            guardValue = installedHooks.length
              ? `${fmt.ok(fmt.sym.ok)} ${installedHooks.map(h => `${h.hook} (${h.strict ? 'strict' : 'advisory'})`).join(', ')}`
              : fmt.dim(`${fmt.sym.inactive} not installed`);
          } catch {}

          const servicesValue = apps.length
            ? `${formatCount(apps.length)} (${apps.slice(0, 6).map(a => a.name).join(', ')}${apps.length > 6 ? ', ...' : ''})`
            : fmt.dim('none detected');

          const analysisValue = graph.analysis
            ? `${graph.analysis.mode}${Object.keys(graph.analysis.engines ?? {}).length ? ` (${Object.entries(graph.analysis.engines).map(([k, v]) => `${k}=${v}`).join(', ')})` : ''}`
            : fmt.dim('not recorded');

          const rows = [
            ['Project', root],
            ['Git HEAD', gitLabel],
            ['Graph', `${formatCount(graph.nodes.length)} node${graph.nodes.length === 1 ? '' : 's'}, ${formatCount(graph.edges.length)} edge${graph.edges.length === 1 ? '' : 's'} in WORKTREE`],
            ['Files', `${formatCount(fileCount)} indexed`],
            ['Services', servicesValue],
            ['Unresolved', `${formatCount(unresolvedCount)} reference${unresolvedCount === 1 ? '' : 's'}`],
            ['Freshness', freshnessValue],
            ['Git guard', guardValue],
            ['Analysis mode', analysisValue],
          ];
          lines.push(...fmt.kv(rows, { indent: 2, minWidth: 14 }));

          const { recoveredGroups, recoveredItems, infoNotes, warnings } = partitionDiagnostics(graph.diagnostics ?? []);
          const fallbackReasons = graph.analysis?.fallbackReasons ?? [];
          const hasInfoNotes = recoveredGroups.size > 0 || infoNotes.length > 0 || fallbackReasons.length > 0;

          if (!verbose) {
            if (hasInfoNotes || warnings.length > 0) lines.push('');
            for (const [label, filesSet] of recoveredGroups.entries()) {
              lines.push(`  ${fmt.cmd(fmt.sym.info)} ${formatCount(filesSet.size)} file${filesSet.size === 1 ? '' : 's'} used ${label}.`);
            }
            for (const reason of fallbackReasons) {
              lines.push(`  ${fmt.cmd(fmt.sym.info)} ${reason}`);
            }
            for (const note of infoNotes) {
              lines.push(`  ${fmt.cmd(fmt.sym.info)} ${formatDiagnosticLine(note, fmt)}`);
            }
            if (warnings.length) {
              lines.push('');
              lines.push(`  ${fmt.warnBold(`${fmt.sym.warn} Warnings (${formatCount(warnings.length)})`)}`);
              for (const w of warnings) {
                lines.push(`    ${fmt.warn(fmt.sym.warn)} ${formatDiagnosticLine(w, fmt)}`);
              }
            }
            if (recoveredItems.length || Object.keys(graph.stats?.nodesByType ?? {}).length) {
              lines.push('');
              lines.push(`  ${fmt.dim('Tip: Run')} ${fmt.cmd('weavex status --verbose')} ${fmt.dim('for node types and parser diagnostics.')}`);
            }
          } else {
            const typeLines = formatNodeTypeColumns(graph.stats?.nodesByType, fmt);
            if (typeLines.length) {
              lines.push('');
              lines.push(`  ${fmt.bold('Node types')}`);
              for (const line of typeLines) lines.push(`  ${line}`);
            }
            if (fallbackReasons.length || infoNotes.length) {
              lines.push('');
              lines.push(`  ${fmt.bold('Analysis notes')}`);
              for (const reason of fallbackReasons) lines.push(`    ${fmt.cmd(fmt.sym.info)} ${reason}`);
              for (const note of infoNotes) lines.push(`    ${fmt.cmd(fmt.sym.info)} ${formatDiagnosticLine(note, fmt)}`);
            }
            if (recoveredItems.length) {
              lines.push('');
              lines.push(`  ${fmt.bold(`Parser recovery (${formatCount(recoveredItems.length)} file${recoveredItems.length === 1 ? '' : 's'})`)}`);
              for (const item of recoveredItems) {
                lines.push(`    ${fmt.cmd(fmt.sym.info)} ${formatDiagnosticLine(item, fmt)}`);
              }
            }
            if (warnings.length) {
              lines.push('');
              lines.push(`  ${fmt.warnBold(`${fmt.sym.warn} Warnings (${formatCount(warnings.length)})`)}`);
              for (const w of warnings) {
                lines.push(`    ${fmt.warn(fmt.sym.warn)} ${formatDiagnosticLine(w, fmt)}`);
              }
            }
          }
        }
        if (!jsonMode) fmt.print(lines);
      } finally { store.close(); store = undefined; }
    }
  } else if (command === 'doctor') {
    const caps = detectRuntimeCapabilities({ bypassCache: true });
    let lastMode = null;
    if (existsSync(databasePath(root))) {
      store = openStore(root);
      try {
        const graph = store.load();
        if (graph?.analysis) lastMode = graph.analysis.mode;
      } finally { store.close(); store = undefined; }
    }

    const headerRows = [
      ['Workspace', root],
      ['Default mode', analysisMode],
    ];
    const lines = [
      `${fmt.heading(`${fmt.sym.diamond} Weavex diagnostics`)}`,
      '',
      ...fmt.kv(headerRows, { indent: 2, minWidth: 14 }),
      ...(lastMode ? [`  ${fmt.dim('Last WORKTREE analysis:')} mode=${lastMode}`] : []),
      '',
      `  ${fmt.bold('Analyzers & Engines')}`,
      `    ${fmt.ok(fmt.sym.ok)} tree-sitter (WASM): available ${fmt.dim('(primary structural analyzer)')}`,
      `    ${fmt.ok(fmt.sym.ok)} typescript (Compiler API): available ${fmt.dim('(bundled)')}`,
      caps.pythonAvailable
        ? `    ${fmt.ok(fmt.sym.ok)} python (AST/symtable): available ${fmt.dim(`(${caps.pythonVersion}, ${caps.pythonBin})`)}`
        : `    ${fmt.warn(fmt.sym.warn)} python (AST/symtable): unavailable (${caps.pythonUnavailableReason}) ${fmt.dim('— structural Python mode active')}`,
      caps.pyrightDisabled
        ? `    ${fmt.dim(fmt.sym.inactive)} pyright (semantic LSP): disabled ${fmt.dim('(WEAVEX_DISABLE_PYRIGHT=1)')}`
        : caps.pyrightAvailable
          ? `    ${fmt.ok(fmt.sym.ok)} pyright (semantic LSP): available ${fmt.dim('(bundled)')}`
          : `    ${fmt.warn(fmt.sym.warn)} pyright (semantic LSP): unavailable ${fmt.dim('(skipped cleanly)')}`,
      '',
      `  ${fmt.bold('MCP & Agent Integrations')}`,
      `    ${fmt.ok(fmt.sym.ok)} weavex mcp: ready ${fmt.dim('(connect coding agents via weavex mcp install)')}`,
    ];
    fmt.print(lines);
  } else if (command === 'sync') {
    const startedAt = performance.now();
    store = openStore(root);
    const graph = await sync(root, store, analyzeWorkingTree());
    const elapsed = formatElapsed(performance.now() - startedAt);
    if (!graph) {
      fmt.print(`${fmt.warn(`${fmt.sym.warn} Sync did not commit a snapshot`)} ${fmt.dim(`— concurrent edits kept the worktree unsettled and no prior snapshot exists (${elapsed}). Re-run ${fmt.cmd('weavex sync')} once edits settle.`)}`);
      process.exitCode = 1;
    } else {
      const fileCount = Object.keys(graph.files ?? {}).length;
      fmt.print(`${fmt.ok(fmt.sym.ok)} Indexed ${formatCount(graph.nodes.length)} nodes and ${formatCount(graph.edges.length)} edges in ${root} ${fmt.dim(`(${formatCount(fileCount)} file${fileCount === 1 ? '' : 's'} ${fmt.sym.dot} ${elapsed})`)}`);
    }
  } else if (command === 'history') {
    const limit = historyLimit === undefined ? 20 : Number(historyLimit);
    if (!Number.isInteger(limit) || limit < 0) throw new Error('history limit must be a non-negative integer');
    store = openStore(root);
    const revisions = await history(root, store, analyze, limit);
    const { headRevision } = await import('./sync.mjs');
    const { readCommitMetadata } = await import('./git-guard.mjs');
    const head = headRevision(root);
    const metaBySha = readCommitMetadata(root, revisions);
    const storeMeta = new Map((store.listMeta?.() ?? []).map(m => [m.revision, m]));
    if (args.includes('--json')) {
      console.log(JSON.stringify({
        count: revisions.length,
        head,
        revisions: revisions.map((rev) => {
          const commit = metaBySha[rev];
          const snap = storeMeta.get(rev);
          return {
            revision: rev,
            shortSha: commit?.shortSha ?? rev.slice(0, 7),
            date: commit?.timestamp ?? null,
            author: commit?.author ?? null,
            subject: commit?.message ?? null,
            nodeCount: snap?.nodeCount ?? null,
            edgeCount: snap?.edgeCount ?? null,
          };
        }),
      }, null, 2));
    } else if (!revisions.length) {
      fmt.print([
        `${fmt.heading(`${fmt.sym.diamond} Weavex History`)}`,
        `  ${fmt.dim(limit === 0 ? 'History limit is 0 — no commits requested.' : 'No Git commits indexed yet.')}`,
      ]);
    } else {
      const lines = [
        `${fmt.heading(`${fmt.sym.diamond} Weavex History`)} ${fmt.dim(`(${formatCount(revisions.length)} commit${revisions.length === 1 ? '' : 's'})`)}`,
        '',
      ];
      revisions.forEach((rev, idx) => {
        const commit = metaBySha[rev];
        const snap = storeMeta.get(rev);
        const shortSha = commit?.shortSha ?? rev.slice(0, 7);
        const dateStr = commit?.timestamp ? formatShortDate(commit.timestamp) : '          ';
        const subject = commit?.message || '(no commit message)';
        const tags = [];
        if (rev === head) tags.push('HEAD');
        if (Number.isFinite(snap?.nodeCount)) tags.push(`${formatCount(snap.nodeCount)} nodes`);
        const suffix = tags.length ? `  ${fmt.dim(`[${tags.join(` ${fmt.sym.dot} `)}]`)}` : '';
        const idxStr = String(idx + 1).padStart(String(revisions.length).length);
        lines.push(`  ${fmt.dim(`${idxStr}.`)} ${fmt.cmd(shortSha)}  ${fmt.dim(dateStr)}  ${subject}${suffix}`);
      });
      fmt.print(lines);
    }
  } else if (command === 'watch') {
    store = openStore(root);
    let finish;
    const finished = new Promise(resolve => { finish = resolve; });
    process.once('SIGINT', finish);
    process.once('SIGTERM', finish);
    try {
      const stop = await watch(root, store, analyzeWorkingTree(), graph => {
        const stage = graph.phase === 'structural' ? 'Parsed' : 'Indexed';
        fmt.print(`${stage} ${formatCount(graph.nodes.length)} nodes and ${formatCount(graph.edges.length)} edges`);
        if (graph.phase !== 'structural') {
          const hot = graph.stats?.metrics?.topCentral ?? [];
          if (hot.length) {
            const byId = new Map(graph.nodes.map(n => [n.id, n]));
            const names = hot.slice(0, 3).map(h => {
              const n = byId.get(h.id);
              return n ? `${n.name} (degree ${h.degree})` : h.id;
            });
            fmt.print(fmt.dim(`  hotspots: ${names.join(', ')}`));
          }
        }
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
      const lines = [];
      if (scope === 'production') {
        lines.push('Scope: production (test, fixture, mock and script files are excluded)');
      }
      if (!results.length) {
        lines.push(`${fmt.dim(fmt.sym.info)} No impacted symbols found for "${symbol}".`);
      } else {
        for (const result of results) {
          const node = result.node;
          const location = `${node.file ?? '<unknown>'}:${node.line ?? 1}`;
          const marker = result.crossService ? '  [cross-service]' : '';
          lines.push(`${node.name} (${location})  ${result.path.join(' -> ')}${marker}`);
        }
      }
      fmt.print(lines);
    }
  } else if (command === 'risk') {
    const symbol = positional[0];
    if (!symbol) throw new Error('usage: weavex risk <symbol> [--depth N] [--scope all|production] [--json]');
    const revisionFlag = args.indexOf('--revision');
    const revision = revisionFlag >= 0 ? args[revisionFlag + 1] : 'WORKTREE';
    if (!revision) throw new Error('--revision requires a revision ID');
    const asJson = args.includes('--json');
    store = openStore(root);
    const graph = store.load(revision);
    if (!graph) throw new Error(`No graph is saved for ${revision}. Run "weavex sync" first.`);
    const { assessChange } = await import('./risk.mjs');
    const a = assessChange(graph, symbol, { depth: flagValue('--depth'), scope: flagValue('--scope') });
    if (asJson) {
      console.log(JSON.stringify(a, null, 2));
    } else {
      const lines = [];
      lines.push(`${fmt.heading(`Change risk: ${a.name}`)}  score ${a.riskScore}/100  verdict ${a.verdict.toUpperCase()}${a.reviewRequired ? '  (review required)' : ''}`);
      lines.push(`Blast ${a.blastTotal} ${fmt.sym.dot} cross-service ${a.crossService} ${fmt.sym.dot} untested ${a.untestedAffected} ${fmt.sym.dot} possible ${a.possiblePaths}`);
      lines.push('Factors: ' + Object.entries(a.factors).map(([k, v]) => `${k}=${v.toFixed(2)}`).join('  '));
      for (const r of a.recommendations) lines.push(`  ${fmt.sym.dot} ${r}`);
      if (a.proofPaths.length) {
        lines.push('Proof paths:');
        for (const p of a.proofPaths) lines.push(`  ${p.consumer} (${p.file ?? '?'}:${p.line ?? '?'}) hops=${p.hops} ${p.confidence}${p.crossService ? ' [cross-service]' : ''}`);
      }
      fmt.print(lines);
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

    // Best-effort shared memory (PS-05): when strict mode BLOCKS, remember WHY so the next agent's
    // MCP briefing warns about this kind of change. Opt-in (memory enabled + key), bounded (short
    // timeout, no retries), and never changes the block exit code or hangs the hook.
    const rememberBlock = async (findings, mode, { breakingCount = 0, incomplete = false } = {}) => {
      try {
        if (!store) return;
        const memory = await import('./memory.mjs');
        const config = memory.loadMemoryConfig(store);
        if (!config.enabled || config.recordGuardBlocks === false) return;
        const { clientFromEnv } = await import('./geniffy.mjs');
        const client = clientFromEnv(config, { timeoutMs: 4000, maxRetries: 0 });
        if (!client) return;
        const res = await memory.recordGuardBlock({ root, store, client, findings, mode, breakingCount, incomplete });
        if (res?.recorded && !jsonOut) fmtErr.print("weavex: block reason saved to memory — the next agent's briefing will warn about this kind of change.");
      } catch { /* best-effort: the deterministic block stands regardless of Geniffy */ }
    };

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
      const payload = { version: 1, mode: 'pre-push', breakingChanges: totalBreaking, incomplete: !!parsed.incomplete, refs: reports, diagnostics: pushDiags };
      if (jsonOut) {
        console.log(JSON.stringify(payload, null, 2));
      } else {
        for (const diag of pushDiags) fmtErr.print(`weavex pre-push note: ${diag.message}`);
        if (!reports.length) fmt.print('No committed branch updates to inspect for pre-push.');
        for (const r of reports) {
          fmt.blank();
          fmt.print(formatChangeReportText(r, { explain, strict, color: fmt.useColor, unicode: fmt.useUnicode }));
        }
        if (parsed.incomplete) {
          fmt.print(`${fmt.warn(`${fmt.sym.warn} Pre-push analysis incomplete`)} ${fmt.dim('— some outgoing refs could not be baselined against the remote; strict mode holds the push.')}`);
        }
      }
      if (strict && (totalBreaking > 0 || parsed.incomplete)) {
        process.exitCode = 1;
        await rememberBlock(reports.flatMap((r) => r.findings ?? []), 'pre-push', { breakingCount: totalBreaking, incomplete: !!parsed.incomplete });
      }
    } else if (incoming) {
      const transition = store?.getMeta?.('last_head_transition') ?? null;
      if (!transition?.previousHead || !transition?.currentHead) {
        if (jsonOut) {
          console.log(JSON.stringify({ version: 1, hasTransition: false, transition: null }, null, 2));
        } else {
          fmt.print('No previous indexed HEAD transition recorded yet.');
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
          fmt.print(`${fmt.dim('HEAD transition')} ${fmt.cmd(transition.previousHead.slice(0, 7))} ${fmt.sym.arrow} ${fmt.cmd(transition.currentHead.slice(0, 7))} ${fmt.dim(`(recorded ${formatTimestamp(transition.timestamp)})`)}`);
          fmt.blank();
          fmt.print(formatChangeReportText(report, { explain, strict, color: fmt.useColor, unicode: fmt.useUnicode }));
        }
        if (strict && (report.summary?.breakingChanges ?? 0) > 0) {
          process.exitCode = 1;
          await rememberBlock(report.findings ?? [], 'incoming', { breakingCount: report.summary?.breakingChanges ?? 0 });
        }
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
        fmt.print(formatChangeReportText(report, { explain, strict, color: fmt.useColor, unicode: fmt.useUnicode }));
      }
      if (strict && (report.summary?.breakingChanges ?? 0) > 0) {
        process.exitCode = 1;
        await rememberBlock(report.findings ?? [], staged ? 'pre-commit' : 'check', { breakingCount: report.summary?.breakingChanges ?? 0 });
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
        const rows = [
          ['Hooks directory', `${result.hooksDir} (${result.source})`],
          ['Installed hooks', result.hooks.map(h => `${h.hook}${h.preservedExisting ? ' (composed with existing)' : ''}`).join(', ')],
        ];
        fmt.print([
          `${fmt.okBold(`${fmt.sym.ok} Weavex Guard installed`)} (${result.strict ? 'strict' : 'advisory'} mode)`,
          ...fmt.kv(rows, { indent: 2, minWidth: 16 }),
        ]);
      }
    } else if (action === 'status') {
      const status = guardStatus(root);
      if (jsonOut) console.log(JSON.stringify(status, null, 2));
      else {
        const rows = [
          ['Hooks directory', `${status.hooksDir} (${status.source})`],
          ...status.hooks.map((info) => {
            const state = info.installed
              ? `${fmt.ok(fmt.sym.ok)} installed (${info.strict ? 'strict' : 'advisory'}${info.preservedOriginal ? ', composed' : ''})`
              : info.hasOtherContent
                ? `${fmt.warn(fmt.sym.warn)} user hook only`
                : fmt.dim(`${fmt.sym.inactive} not installed`);
            return [info.hook, state];
          }),
        ];
        fmt.print([
          `${fmt.heading(`${fmt.sym.diamond} Weavex Guard Status`)}`,
          '',
          ...fmt.kv(rows, { indent: 2, minWidth: 16 }),
        ]);
        if (status.legacyRelio) {
          fmt.print(`${fmt.warn(`${fmt.sym.warn} Legacy Relio hook markers detected`)} ${fmt.dim('— existing hooks reference the former Relio name; Weavex composes with them and never rewrites them automatically.')}`);
        }
      }
    } else {
      const result = uninstallGuard(root);
      if (jsonOut) console.log(JSON.stringify(result, null, 2));
      else {
        fmt.print(result.removed.length
          ? `${fmt.ok(fmt.sym.ok)} Updated hooks: ${result.removed.map(r => `${r.hook} (${r.action})`).join(', ')}`
          : `${fmt.dim(fmt.sym.info)} No Weavex Guard hooks were installed.`);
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
      fmt.print(`${fmt.dim(fmt.sym.info)} No statically linked tests identified.`);
    } else {
      const lines = [`${fmt.bold(`Affected test files (${formatCount(sel.totalFiles)}):`)}`];
      for (const t of sel.tests) {
        lines.push(`  ${fmt.ok(fmt.sym.check)} ${t.file} ${fmt.dim(`[${t.runner}]`)} ${fmt.dim(fmt.sym.dot)} ${t.reasons.join('; ')}`);
      }
      if (sel.commands?.length) {
        lines.push(`${fmt.dim('Recommended commands:')}`);
        for (const cmd of sel.commands) lines.push(`  ${fmt.cmd(typeof cmd === 'string' ? cmd : cmd.command)}`);
      }
      fmt.print(lines);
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
      fmt.print(formatChangeReportText(report, {
        explain: args.includes('--explain'),
        color: fmt.useColor,
        unicode: fmt.useUnicode,
      }));
    }
  } else if (command === 'mcp') {
    if (args.includes('--help') || args.includes('-h')) {
      usage();
    } else if (positional[0] === 'serve') {
      const { startMcpServer } = await import('./mcp.mjs');
      await startMcpServer(root);
    } else if (mcpActions.has(positional[0])) {
      const { runMcpCommand } = await import('./integrations-cli.mjs');
      await runMcpCommand({ subcommand: positional[0], skillSubcommand: mcpSkillSub, args, root, fmt });
    } else {
      const { startMcpServer } = await import('./mcp.mjs');
      await startMcpServer(root);
    }
  } else if (command === 'serve') {
    if (!existsSync(databasePath(root))) {
      throw new Error(`Weavex is not initialized in ${root}. Run "weavex init" first.`);
    }
    const portRaw = flagValue('--port');
    if (args.includes('--port') && portRaw === undefined) {
      throw new Error('--port requires a value');
    }
    const port = portRaw !== undefined ? Number(portRaw) : 0;
    if (portRaw !== undefined && (!Number.isInteger(port) || port < 0 || port > 65535)) {
      throw new Error('--port must be an integer between 0 and 65535');
    }
    const noOpen = args.includes('--no-open');
    const { startServer } = await import('./server.mjs');
    store = openStore(root);
    const server = await startServer({ root, store, port, openBrowser: !noOpen, analysisMode, fmt });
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
  } else if (command === 'memory') {
    const { runMemoryCommand } = await import('./memory-cli.mjs');
    await runMemoryCommand({ subcommand: positional[0], args, root, fmt, flagValue, positional });
  } else if (COMMAND_MODULES[command]) {
    const mod = await import(COMMAND_MODULES[command]);
    const { executeMcpTool } = await import('./mcp.mjs');
    await mod.run({ root, args, positional, flagValue, fmt, asJson: args.includes('--json'), executeMcpTool, openStore, resolve });
  } else {
    usage();
    if (command) process.exitCode = 1;
  }
} catch (error) {
  if (error?.code === 'WEAVEX_STORE_CORRUPT') {
    let recovery = null;
    try { recovery = recoverStore(root); } catch { /* quarantine is best-effort */ }
    const where = recovery?.backupPath ? ` quarantined to ${recovery.backupPath}` : '';
    fmtErr.print(`${fmtErr.failBold(`${fmtErr.sym.fail} weavex:`)} local store was corrupt${where}; re-initialized empty. Run ${fmtErr.cmd('weavex init')} to rebuild the graph.`);
    process.exitCode = 1;
  } else {
    fmtErr.print(`${fmtErr.failBold(`${fmtErr.sym.fail} weavex:`)} ${error.message}`);
    process.exitCode = command === 'check' ? 2 : 1;
  }
} finally {
  store?.close();
}
