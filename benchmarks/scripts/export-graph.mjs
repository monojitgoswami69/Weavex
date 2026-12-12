#!/usr/bin/env node
// Analyze a repository read-only and export its graph plus summary statistics.
// Usage: node benchmarks/scripts/export-graph.mjs <repo> <out.json> [--quick]
//   --quick skips the warm (incremental) re-analysis and only reports the cold run.
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { analyze } from '../../src/analyze.mjs';
import { isEligibleFile, isSourceCodeFile, MAX_EXTRA_BYTES, readEligibleWorktreeFiles } from '../../src/intake.mjs';

const [repo, out, ...flags] = process.argv.slice(2);
if (!repo || !out) {
  console.error('usage: node benchmarks/scripts/export-graph.mjs <repo> <out.json> [--quick]');
  process.exit(2);
}

/** Read eligible files without writing anything to the analyzed repository. */
function readRepo(root) {
  try {
    return readEligibleWorktreeFiles(root);
  } catch {
    // Not a Git worktree (or Git is unavailable); fall back to a tracked-file listing.
  }
  const raw = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 });
  const files = Object.create(null);
  for (const rel of raw.toString('utf8').split('\0').filter(Boolean)) {
    if (!isEligibleFile(rel)) continue;
    const abs = path.resolve(root, rel);
    const st = lstatSync(abs);
    if (!st.isFile() || st.isSymbolicLink()) continue;
    if (!isSourceCodeFile(rel) && st.size > MAX_EXTRA_BYTES) continue;
    files[rel] = readFileSync(abs, 'utf8');
  }
  return files;
}

const files = readRepo(path.resolve(repo));
const t0 = performance.now();
const graph = await analyze(files);
const coldMs = Math.round(performance.now() - t0);
let warmMs = null;
if (!flags.includes('--quick')) {
  const t1 = performance.now();
  await analyze(files, graph);
  warmMs = Math.round(performance.now() - t1);
}
writeFileSync(out, JSON.stringify(graph));

const byType = graph.stats.nodesByType;
const byLabel = graph.stats.edgesByLabel;
const revision = execFileSync('git', ['-C', path.resolve(repo), 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const summary = {
  repo: path.basename(path.resolve(repo)),
  revision,
  indexedInputs: Object.keys(files).length,
  sourceFiles: Object.keys(files).filter(isSourceCodeFile).length,
  nodes: graph.nodes.length,
  edges: graph.edges.length,
  unresolved: graph.unresolved.length,
  diagnostics: graph.diagnostics.length,
  parserWarnings: graph.diagnostics.filter(d => d && d.kind && d.file).length,
  coldMs,
  warmMs,
  peakRssMB: Math.round(process.resourceUsage().maxRSS / 1024),
  applications: graph.nodes.filter(n => n.type === 'application').map(n => ({
    id: n.id, name: n.name, kind: n.metadata?.kind, framework: n.metadata?.framework,
    language: n.metadata?.language, root: n.metadata?.root, confidence: n.metadata?.confidence,
  })),
  nodeTypes: byType,
  edgeLabels: byLabel,
  edgesByProvenance: graph.stats.edgesByProvenance,
  detectors: graph.detectors,
};
writeFileSync(out.replace(/\.json$/i, '') + '.stats.json', JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary));
