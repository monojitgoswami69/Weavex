#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyze } from '../../src/analyze.mjs';
import { isEligibleFile, isSourceCodeFile, MAX_EXTRA_BYTES } from '../../src/intake.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(readFileSync(path.join(HERE, '../fixtures/fullstack-precision.json'), 'utf8'));
const expected = JSON.parse(readFileSync(path.join(HERE, '../expected/fullstack-precision.json'), 'utf8'));

// 1. Precision / Recall on synthetic ground-truth fixture
const t0 = performance.now();
const g = await analyze(fixture.files);
const coldMs = Math.round(performance.now() - t0);
const tWarm = performance.now();
await analyze(fixture.files, g);
const warmMs = Math.round(performance.now() - tWarm);

const edgeSet = new Set(g.edges.map(e => `${e.source}\0${e.label}\0${e.target}`));
let tp = 0;
let fn = 0;
const missed = [];
for (const [s, l, t] of expected.expectedEdges) {
  if (edgeSet.has(`${s}\0${l}\0${t}`)) tp++;
  else { fn++; missed.push([s, l, t]); }
}
let fp = 0;
const falsePos = [];
for (const [s, l, t] of expected.forbiddenEdges) {
  if (edgeSet.has(`${s}\0${l}\0${t}`)) { fp++; falsePos.push([s, l, t]); }
}
// Unlisted predictions have no ground-truth label and cannot establish precision.
const recall = tp + fn > 0 ? tp / (tp + fn) : 1;

console.log('=== Synthetic expected and forbidden edge checks ===');
console.log(JSON.stringify({
  forbiddenChecks: expected.forbiddenEdges.length,
  expectedEdgeRecall: Number(recall.toFixed(4)),
  truePositives: tp,
  forbiddenHits: fp,
  falseNegatives: fn,
  missed,
  falsePos,
  coldMs,
  warmMs,
  nodes: g.nodes.length,
  edges: g.edges.length,
  dupes: g.nodes.length - new Set(g.nodes.map(n => n.id)).size,
}));

if (fp > 0 || fn > 0) {
  process.exitCode = 1;
}

// 2. Optional configurable repository benchmark: `--repo /path/to/repo` or `WEAVEX_BENCH_REPOS=/path/a,/path/b`
const argRepos = [];
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--repo' && args[i + 1]) argRepos.push(args[++i]);
}
const envRepos = (process.env.WEAVEX_BENCH_REPOS ?? '').split(',').map(s => s.trim()).filter(Boolean);
const repos = [...new Set([...argRepos, ...envRepos])];

if (repos.length) {
  console.log('\n=== Real-Repository Benchmark ===');
  for (const repo of repos) {
    if (!existsSync(repo)) continue;
    const raw = execFileSync('git', ['ls-files', '-z'], { cwd: repo, encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 });
    const files = Object.create(null);
    for (const rel of raw.toString('utf8').split('\0').filter(Boolean)) {
      if (!isEligibleFile(rel)) continue;
      const abs = path.resolve(repo, rel);
      try {
        const st = lstatSync(abs);
        if (!st.isFile() || st.isSymbolicLink()) continue;
        if (!isSourceCodeFile(rel) && st.size > MAX_EXTRA_BYTES) continue;
        files[rel] = readFileSync(abs, 'utf8');
      } catch {}
    }
    const startCold = performance.now();
    const first = await analyze(files);
    const repoColdMs = Math.round(performance.now() - startCold);

    const startWarm = performance.now();
    await analyze(files, first);
    const repoWarmMs = Math.round(performance.now() - startWarm);

    const routes = first.nodes.filter(n => n.type === 'route');
    const handled = new Set(first.edges.filter(e => e.label === 'handles').map(e => e.source));
    const ids = new Set(first.nodes.map(n => n.id));
    console.log(JSON.stringify({
      repo: path.basename(repo),
      files: Object.keys(files).length,
      nodes: first.nodes.length,
      edges: first.edges.length,
      unresolved: first.unresolved.length,
      routes: routes.length,
      linkedHandlers: routes.filter(r => handled.has(r.id)).length,
      duplicates: first.nodes.length - ids.size,
      dangling: first.edges.filter(e => !ids.has(e.source) || !ids.has(e.target)).length,
      coldMs: repoColdMs,
      warmMs: repoWarmMs,
      peakRssMB: Math.round(process.resourceUsage().maxRSS / 1024),
    }));
  }
}
