import { contextOf } from './contexts.mjs';
import { impact } from './impact.mjs';
import { canonicalLabel } from './schema.mjs';

const clean = (p) => String(p ?? '').replace(/\\/g, '/').replace(/^\.\//, '');

function isTestFilePath(graph, file) {
  if (!file) return false;
  const ctx = contextOf(graph, file)?.category;
  if (ctx === 'test') return true;
  return /(?:^|\/)(?:__tests__|tests?)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|_test\.py$|^test_.*\.py$/i.test(file);
}

function detectRunnerForFile(file, files = {}) {
  const f = clean(file);
  const src = String(files[f] ?? '');
  if (f.endsWith('.py')) {
    if (/\bunittest\b/.test(src) && !/\bpytest\b/.test(src)) return 'unittest';
    return 'pytest';
  }
  if (/from\s+['"]vitest['"]|import\.meta\.vitest/.test(src)) return 'vitest';
  if (/@jest\/globals|\bjest\./.test(src)) return 'jest';

  let pkgRunner = null;
  let hasTsxDep = false;
  // Inspect nearest package.json scripts/deps if available
  const parts = f.split('/');
  for (let i = parts.length - 1; i >= 0; i--) {
    const pkgPath = i > 0 ? `${parts.slice(0, i).join('/')}/package.json` : 'package.json';
    const raw = files[pkgPath];
    if (!raw) continue;
    try {
      const pkg = JSON.parse(raw);
      const allDeps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
      const testScript = String(pkg.scripts?.test ?? '');
      if (allDeps.vitest || /\bvitest\b/.test(testScript)) { pkgRunner = 'vitest'; break; }
      if (allDeps.jest || /\bjest\b/.test(testScript)) { pkgRunner = 'jest'; break; }
      if (allDeps.tsx || /\btsx\b/.test(testScript)) hasTsxDep = true;
      if (/node\s+--test/.test(testScript)) { pkgRunner = 'node:test'; break; }
    } catch {}
  }
  if (pkgRunner && pkgRunner !== 'node:test') return pkgRunner;

  const isJs = /\.(?:js|mjs|cjs)$/i.test(f);
  const isJsxTsx = /\.(?:jsx|tsx)$/i.test(f);
  const importsJsxOrTs = /from\s+['"][^'"]+\.[jt]sx['"]/.test(src);

  if (hasTsxDep) return 'tsx';
  if (isJs && !importsJsxOrTs) return 'node:test';
  if (pkgRunner === 'node:test' && !isJsxTsx && !importsJsxOrTs) return 'node:test';
  // Raw `.ts`/`.tsx`/`.jsx` without vitest/jest/tsx cannot reliably execute via `node --test`; list without guessing an invalid CLI command.
  return 'unconfigured';
}

function commandForRunner(runner, fileList) {
  if (!fileList.length || runner === 'unconfigured') return null;
  const quoted = fileList.map((f) => (/[\s"'$`]/.test(f) ? JSON.stringify(f) : f)).join(' ');
  if (runner === 'vitest') return `npx vitest run ${quoted}`;
  if (runner === 'jest') return `npx jest ${quoted}`;
  if (runner === 'tsx') return `npx tsx --test ${quoted}`;
  if (runner === 'pytest') return `pytest ${quoted}`;
  if (runner === 'unittest') return `python3 -m unittest ${quoted}`;
  return `node --test ${quoted}`;
}

/**
 * Identify relevant tests and suggested commands from graph dependencies and changed nodes.
 * Never executes repository tests and never claims "no coverage" when none are linked.
 */
export function selectAffectedTests({
  beforeGraph = null,
  afterGraph = null,
  changedNodeIds = [],
  changedFiles = [],
  files = {},
} = {}) {
  const activeGraph = afterGraph ?? beforeGraph;
  if (!activeGraph) {
    return {
      totalFiles: 0,
      tests: [],
      commands: [],
      message: 'No statically linked tests identified.',
    };
  }

  const byFile = new Map(); // testFile -> { file, runner, nodeIds: Set, reasons: Set, via: Set }
  const ensureTestFile = (file, node = null, reason = null, viaName = null) => {
    const cleanFile = clean(file);
    if (!cleanFile || !isTestFilePath(activeGraph, cleanFile)) return;
    let entry = byFile.get(cleanFile);
    if (!entry) {
      entry = {
        file: cleanFile,
        runner: detectRunnerForFile(cleanFile, files),
        nodeIds: new Set(),
        names: new Set(),
        reasons: new Set(),
        via: new Set(),
      };
      byFile.set(cleanFile, entry);
    }
    if (node?.id) entry.nodeIds.add(node.id);
    if (node?.name && node.type !== 'file') entry.names.add(node.name);
    if (reason) entry.reasons.add(reason);
    if (viaName) entry.via.add(viaName);
  };

  const changedFileSet = new Set(changedFiles.map(clean));
  const afterFileNodes = new Set((afterGraph?.nodes ?? []).filter((n) => n.type === 'file').map((n) => n.file));

  const traceInGraph = (graph, nodeIds, isBefore = false) => {
    if (!graph) return;
    const gById = new Map((graph.nodes ?? []).map((n) => [n.id, n]));
    const affectedFileSet = new Set(changedFileSet);
    for (const id of nodeIds) {
      const n = gById.get(id);
      if (n?.file) affectedFileSet.add(clean(n.file));
    }

    // 1. Direct `tests` / `mocks` / `imports` from test files to changed/affected files or nodes
    for (const edge of graph.edges ?? []) {
      const lbl = canonicalLabel(edge.label);
      if (!['tests', 'mocks', 'imports', 'calls'].includes(lbl)) continue;
      const src = gById.get(edge.source);
      if (!src?.file || !isTestFilePath(graph, src.file)) continue;
      if (isBefore && afterGraph && !afterFileNodes.has(src.file)) continue;
      const hitNode = nodeIds.includes(edge.target);
      const tgt = gById.get(edge.target);
      const hitFile = tgt?.file && affectedFileSet.has(clean(tgt.file));
      if (hitNode || hitFile) {
        const tgtLabel = tgt?.name ?? edge.target;
        ensureTestFile(src.file, src, `${lbl} ${tgtLabel}`, tgtLabel);
      }
    }

    // 2. Transitive test-only blast radius traversal from changed symbols
    for (const id of nodeIds.slice(0, 24)) {
      const origin = gById.get(id);
      if (!origin) continue;
      // If a test file itself was changed, include it
      if (origin.file && isTestFilePath(graph, origin.file) && (!isBefore || !afterGraph || afterFileNodes.has(origin.file))) {
        ensureTestFile(origin.file, origin, 'modified test file', origin.name);
      }
      try {
        const hits = impact(graph, id, { maxDepth: 6, onlyTests: true, scope: 'all' });
        for (const h of hits) {
          if (!h.node?.file) continue;
          if (isBefore && afterGraph && !afterFileNodes.has(h.node.file)) continue;
          const relChain = h.relations.map((r) => r.label).join(' -> ');
          ensureTestFile(
            h.node.file,
            h.node,
            relChain ? `reaches ${origin.name ?? id} via ${relChain}` : `depends on ${origin.name ?? id}`,
            origin.name ?? id,
          );
        }
      } catch {
        // Ignore if symbol missing in one snapshot
      }
    }
  };

  const afterNodeIds = changedNodeIds.filter((id) => (afterGraph?.nodes ?? []).some((n) => n.id === id));
  const beforeOnlyIds = changedNodeIds.filter((id) => !(afterGraph?.nodes ?? []).some((n) => n.id === id));
  traceInGraph(afterGraph, afterNodeIds, false);
  traceInGraph(beforeGraph, [...beforeOnlyIds, ...afterNodeIds], true);

  // Include directly modified existing test files even if they had no symbol-level ID change
  for (const cf of changedFileSet) {
    if (isTestFilePath(activeGraph, cf) && (!afterGraph || afterFileNodes.has(cf))) {
      ensureTestFile(cf, { id: `file:${cf}`, type: 'file', file: cf }, 'modified test file', cf);
    }
  }

  const tests = [...byFile.values()]
    .sort((a, b) => a.file.localeCompare(b.file))
    .map((entry) => ({
      file: entry.file,
      runner: entry.runner,
      nodeIds: [...entry.nodeIds].sort(),
      cases: [...entry.names].sort().slice(0, 12),
      reasons: [...entry.reasons].slice(0, 5),
      via: [...entry.via].sort().slice(0, 6),
    }));

  const grouped = new Map();
  for (const t of tests) {
    let list = grouped.get(t.runner);
    if (!list) grouped.set(t.runner, (list = []));
    list.push(t.file);
  }
  const commands = [];
  for (const [runner, list] of grouped) {
    const cmd = commandForRunner(runner, list);
    if (cmd) commands.push({ runner, command: cmd, files: list });
  }

  return {
    totalFiles: tests.length,
    tests,
    commands,
    message: tests.length
      ? `${tests.length} relevant test file${tests.length === 1 ? '' : 's'} identified.`
      : 'No statically linked tests identified.',
  };
}
