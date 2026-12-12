import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { analyze } from '../src/analyze.mjs';
import { diffGraphs } from '../src/diff.mjs';
import { initStore, openStore } from '../src/store.mjs';
import { sync } from '../src/sync.mjs';
import { startServer } from '../src/server.mjs';

function stripEphemeral(graph) {
  return {
    nodes: [...graph.nodes].sort((a, b) => a.id.localeCompare(b.id)),
    edges: [...graph.edges].sort((a, b) =>
      a.source.localeCompare(b.source) || a.target.localeCompare(b.target) || a.label.localeCompare(b.label)),
    unresolved: [...graph.unresolved].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
  };
}

test('incremental analyze matches clean rebuild across TS edits, deletions, and Python-only edits', async () => {
  const base = {
    'src/math.ts': 'export function add(a: number, b: number) { return a + b; }\n',
    'src/app.ts': 'import { add } from "./math";\nexport function run() { return add(1, 2); }\n',
    'py/worker.py': 'def process():\n    return 1\n',
  };

  const g1 = await analyze(base);

  // 1. Python-only edit reuses JS snapshot & still produces clean-rebuild parity
  const step1 = { ...base, 'py/worker.py': 'def helper():\n    return 2\ndef process():\n    return helper()\n' };
  const inc1 = await analyze(step1, g1);
  const clean1 = await analyze(step1);
  assert.deepEqual(stripEphemeral(inc1), stripEphemeral(clean1));

  // 2. TS edit + new file + deleted file
  const step2 = {
    'src/math.ts': 'export function add(a: number, b: number) { return a + b; }\nexport function mul(a: number, b: number) { return a * b; }\n',
    'src/app.ts': 'import { mul } from "./math";\nexport function run() { return mul(2, 3); }\n',
    'src/extra.ts': 'export const FLAG = true;\n',
  };
  const inc2 = await analyze(step2, inc1);
  const clean2 = await analyze(step2);
  assert.deepEqual(stripEphemeral(inc2), stripEphemeral(clean2));
});

test('diffGraphs tracks symbol-level fingerprints without false-positive edits and detects renames', async () => {
  const before = await analyze({
    'app.ts': `
export function untouchedHelper() { return 1; }
export function oldCalc(x: number) { return x + untouchedHelper(); }
`,
    'caller.ts': `
import { oldCalc } from './app';
export function main() { return oldCalc(5); }
`,
  });

  const after = await analyze({
    'app.ts': `
// added header comment shifting line numbers
export function untouchedHelper() { return 1; }
export function newCalc(x: number) { return x + untouchedHelper(); }
`,
    'caller.ts': `
import { newCalc } from './app';
export function main() { return newCalc(5); }
`,
  });

  const diff = diffGraphs(before, after);
  assert.ok(!diff.changedNodes.some(c => c.node.name === 'untouchedHelper'),
    'shifted line numbers alone must not mark untouchedHelper as changed');
  assert.ok(diff.renamedNodes.some(r => r.fromName === 'oldCalc' && r.toName === 'newCalc'),
    'should detect oldCalc -> newCalc rename');
  assert.equal(diff.summary.truncated, false);
});

test('server emits versioned SSE graph-delta updates, supports sinceVersion recovery, and runs graph-grounded assistant tools', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'weavex-delta-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: root });
  writeFileSync(join(root, 'routes.ts'), `
import express from 'express';
const app = express();
export function listItems(req: any, res: any) { return res.json([]); }
app.get('/api/items', listItems);
`);

  initStore(root);
  const store = openStore(root);
  t.after(() => store.close());
  await sync(root, store, analyze);

  const srv = await startServer({ root, store, port: 0, openBrowser: false, enableWatch: true });
  t.after(() => srv.close());

  const g0 = await (await fetch(`${srv.url}/api/graph`)).json();
  assert.equal(g0.version, 1);

  // Listen to SSE stream for graph-delta
  const controller = new AbortController();
  t.after(() => controller.abort());
  const sseResp = await fetch(`${srv.url}/api/events`, { signal: controller.signal });
  const reader = sseResp.body.getReader();
  const decoder = new TextDecoder();

  let buffer = '';
  const waitForDelta = async () => {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      if (buffer.includes('event: graph-delta')) {
        const idx = buffer.indexOf('event: graph-delta');
        const chunk = buffer.slice(idx);
        const dataLine = chunk.split('\n').find(l => l.startsWith('data: '));
        if (dataLine) return JSON.parse(dataLine.slice(6));
      }
    }
    throw new Error('Timed out waiting for SSE graph-delta');
  };

  // Trigger a live file addition
  writeFileSync(join(root, 'extra.ts'), 'export function addedLiveSymbol() { return 42; }\n');
  const delta = await waitForDelta();
  assert.equal(delta.baseVersion, 1);
  assert.equal(delta.version, 2);
  assert.ok(delta.addedNodes.some(n => n.name === 'addedLiveSymbol'));

  // Verify sinceVersion=1 recovery returns delta mode
  const catchup = await (await fetch(`${srv.url}/api/graph?sinceVersion=1`)).json();
  assert.equal(catchup.mode, 'delta');
  assert.equal(catchup.version, 2);

  // Verify graph-grounded assistant tools offline
  const routeQ = await (await fetch(`${srv.url}/api/assistant`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ question: 'what routes exist?' }),
  })).json();
  assert.equal(routeQ.mode, 'local-search');
  assert.ok(routeQ.toolCalls.some(tc => (tc.name ?? tc.tool) === 'find_routes'));
  assert.ok(routeQ.highlightIds.some(id => id.includes('%2Fapi%2Fitems') || id.includes('/api/items')));
  assert.ok(routeQ.nodes.some(n => n.name === 'GET /api/items'));
});
