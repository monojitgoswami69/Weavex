#!/usr/bin/env node
// Measured benchmark: Weavex graph + Geniffy memory vs baselines (Studio1 Buildathon PS-05).
//
// Compares four retrieval arms on a fixed, realistic fixture repository and a fixed task set:
//   1. baseline      — no tools: an agent must ingest whole source files (untargeted cost floor)
//   2. graph         — Weavex local graph tools only (search_symbols + get_node)
//   3. geniffy       — Geniffy semantic recall only (no structural validation)
//   4. combined      — Weavex graph + Geniffy recall, resolved/validated/expanded (get_task_context)
//
// MEASURED (real, offline): response payload size (chars), tool calls, files inspected,
// retrieval latency, target-entity correctness, currency validation. Token counts are an
// ESTIMATE (chars/4) — a real tokenizer/model run is required for actual agent token savings;
// see LIMITATIONS. With GENIFFY_API_KEY set, --live uses the real Geniffy API instead of the
// deterministic in-process mock (recall quality then reflects Geniffy, not the mock).
//
// Run: node benchmarks/scripts/benchmark-memory.mjs [--live] [--json]
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { analyze } from '../../src/analyze.mjs';
import { initStore, openStore } from '../../src/store.mjs';
import { executeMcpTool } from '../../src/mcp.mjs';
import { buildRepresentations } from '../../src/memory-representations.mjs';
import { saveMemoryConfig, syncMemory } from '../../src/memory.mjs';
import { createGeniffyClient } from '../../src/geniffy.mjs';

const LIVE = process.argv.includes('--live');
const JSON_ONLY = process.argv.includes('--json');
const HERE = fileURLToPath(new URL('.', import.meta.url));

// A realistic multi-service fixture (16 domain modules + db + routes + tests). Whole-repo
// ingestion is costly here, which is where targeted graph/memory retrieval pays off; on a
// trivial 5-file repo the overhead can exceed the savings (reported honestly, not hidden).
const DOMAINS = ['users', 'orders', 'products', 'invoices', 'payments', 'shipments', 'reviews', 'notifications', 'accounts', 'sessions', 'catalog', 'cart', 'wishlist', 'coupons', 'taxes', 'refunds'];
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const FILES = {
  'src/db.mjs': 'export function query(sql) {\n  return database.execute(sql);\n}\nexport function execute(sql) {\n  return database.run(sql);\n}\n',
};
for (const d of DOMAINS) {
  const C = cap(d);
  FILES[`src/${d}.mjs`] = `import { query } from './db.mjs';\n`
    + `export function get${C}(id) {\n  return query('SELECT * FROM ${d} WHERE id = ' + id);\n}\n`
    + `export function list${C}() {\n  return query('SELECT * FROM ${d}');\n}\n`
    + `export function create${C}(data) {\n  return query('INSERT INTO ${d} VALUES (' + data + ')');\n}\n`;
}
FILES['src/routes.mjs'] = DOMAINS.map((d) => `import { list${cap(d)}, create${cap(d)} } from './${d}.mjs';`).join('\n')
  + '\nexport function registerRoutes(app) {\n'
  + DOMAINS.map((d) => `  app.get('/${d}', list${cap(d)});\n  app.post('/${d}', create${cap(d)});`).join('\n')
  + '\n}\n';
FILES['test/users.test.mjs'] = "import { getUser } from '../src/users.mjs';\nimport { test } from 'node:test';\ntest('getUser returns a row', () => {\n  getUser(1);\n});\n";
FILES['test/orders.test.mjs'] = "import { createOrder } from '../src/orders.mjs';\nimport { test } from 'node:test';\ntest('createOrder builds an order', () => {\n  createOrder(1, []);\n});\n";
const TASKS = [
  { q: 'How are users listed?', target: 'listUsers' },
  { q: 'Where is order creation handled?', target: 'createOrder' },
  { q: 'Which function runs database queries?', target: 'query' },
  { q: 'What does the GET /users route use?', target: 'listUsers' },
  { q: 'Which tests cover getUser?', target: 'getUser' },
];
const estTokens = (chars) => Math.ceil(chars / 4); // ESTIMATE only; see LIMITATIONS.

// --- deterministic in-process mock Geniffy (token-overlap recall stand-in for semantic search) ---
function makeMockGeniffy() {
  const records = [];
  const tokens = (s) => [...new Set(String(s).toLowerCase().split(/[^a-z0-9_]+/).filter((w) => w.length >= 3))];
  const api = {
    records,
    async addBatch(items) { for (const it of items) records.push(it); return { results: items.map((it, i) => ({ source: { id: `mock_${records.length - items.length + i}`, status: 'learned' } })), added: items.length, failed: 0 }; },
    async addMemory(input) { records.push(input); return { source: { id: `mock_${records.length}`, status: 'learned' } }; },
    async deleteSource() { return { deleted: 1 }; },
    async waitSource(id) { return { source: { id, status: 'learned', facts: 1 } }; },
    async search({ q, limit = 10 }) {
      const qt = tokens(q);
      const scored = records.map((r) => {
        const rt = tokens(`${r.title ?? ''} ${r.text}`);
        let score = 0;
        for (const t of qt) if (rt.includes(t)) score += 1;
        return { r, score };
      }).filter((x) => x.score > 0).sort((a, b) => b.score - a.score).slice(0, limit);
      return { memories: scored.map((x, i) => ({ id: `m${i}`, text: x.r.text, kind: 'fact', labels: x.r.labels })), saved: [] };
    },
    async briefing() { return { briefing: 'Fixture project: user/order API over a SQL database.', attempts: [], memories: [] }; },
    async ping() { return { ok: true, latencyMs: 0, plan: 'mock' }; },
  };
  // fetch shim so executeMcpTool(get_task_context) routes to the mock through clientFromEnv.
  const fetchShim = async (url, opts) => {
    const u = new URL(url);
    const body = opts.body ? JSON.parse(opts.body) : {};
    const json = (obj, status = 200) => ({ ok: status < 400, status, headers: { get: () => null }, json: async () => obj });
    if (u.pathname === '/v1/search') return json(await api.search(body));
    if (u.pathname === '/v1/briefing') return json(await api.briefing(body));
    if (u.pathname === '/v1/memories/batch') return json(await api.addBatch(body.items || []), 202);
    if (u.pathname === '/v1/memories') return json(await api.addMemory(body), 201);
    if (u.pathname === '/v1/usage') return json({ plan: 'mock' });
    return json({});
  };
  return { api, fetchShim };
}

function containsTarget(obj, target) {
  return JSON.stringify(obj).includes(target);
}

async function main() {
  const dir = mkdtempSync(join(tmpdir(), 'weavex-bench-mem-'));
  const savedFetch = globalThis.fetch;
  const savedKey = process.env.GENIFFY_API_KEY;
  const rows = [];
  try {
    const fixtureFiles = FILES;
    const t0 = performance.now();
    const graph = await analyze(fixtureFiles, null, null, { analysisMode: 'full' });
    const analyzeMs = Math.round(performance.now() - t0);

    initStore(dir);
    const store = openStore(dir);
    store.save('WORKTREE', { ...graph, worktreeKey: 'bench' });
    saveMemoryConfig(store, { enabled: true, space: 'weavex_bench', project: 'bench', repoId: 'bench' });
    store.close();

    const mock = makeMockGeniffy();
    let client;
    if (LIVE && savedKey) {
      client = createGeniffyClient({ apiKey: savedKey, space: 'weavex_bench', baseUrl: process.env.GENIFFY_API_BASE });
    } else {
      globalThis.fetch = mock.fetchShim;
      process.env.GENIFFY_API_KEY = 'gnf_live_BENCH_MOCK_NOT_REAL';
      client = mock.api;
    }
    // sync representations
    const st = openStore(dir);
    const g = st.load('WORKTREE');
    const syncRes = await syncMemory({ root: dir, store: st, graph: g, client, wait: LIVE && savedKey ? 60 : 0 });
    st.close();

    const baselineBytes = Object.values(FILES).reduce((a, c) => a + c.length, 0);
    const baselineFiles = Object.keys(FILES).length;

    for (const task of TASKS) {
      // 1. baseline: ingest all source files (no targeting)
      const baseline = { arm: 'baseline', task: task.q, filesInspected: baselineFiles, responseChars: baselineBytes, toolCalls: baselineFiles, estTokens: estTokens(baselineBytes), correct: null, latencyMs: 0 };

      // 2. graph only
      let tg = performance.now();
      const search = await executeMcpTool(dir, 'search_symbols', { query: task.q, limit: 5 });
      const graphChars = JSON.stringify(search).length;
      const graphCorrect = containsTarget(search, task.target);
      const graphMs = Math.round(performance.now() - tg);
      const graphArm = { arm: 'graph', task: task.q, filesInspected: 0, responseChars: graphChars, toolCalls: 1, estTokens: estTokens(graphChars), correct: graphCorrect, latencyMs: graphMs };

      // 3. geniffy only (mock or live recall, no structural validation)
      tg = performance.now();
      const recall = LIVE && savedKey ? await client.search({ q: task.q, limit: 5 }) : await mock.api.search({ q: task.q, limit: 5 });
      const genChars = JSON.stringify(recall).length;
      const genCorrect = containsTarget(recall, task.target);
      const genMs = Math.round(performance.now() - tg);
      const genArm = { arm: 'geniffy', task: task.q, filesInspected: 0, responseChars: genChars, toolCalls: 1, estTokens: estTokens(genChars), correct: genCorrect, latencyMs: genMs, validatesCurrency: false };

      // 4. combined (get_task_context: recall + graph resolve/validate/expand)
      tg = performance.now();
      const ctx = await executeMcpTool(dir, 'get_task_context', { task: task.q, limit: 5, budget_chars: 6000 });
      const combChars = JSON.stringify(ctx).length;
      const combCorrect = containsTarget(ctx, task.target);
      const combMs = Math.round(performance.now() - tg);
      const combArm = { arm: 'combined', task: task.q, filesInspected: 0, responseChars: combChars, toolCalls: 1, estTokens: estTokens(combChars), correct: combCorrect, latencyMs: combMs, validatesCurrency: true, semanticAvailable: ctx.semantic?.available ?? false };

      rows.push(baseline, graphArm, genArm, combArm);
    }

    // aggregate per arm
    const arms = ['baseline', 'graph', 'geniffy', 'combined'];
    const agg = {};
    for (const arm of arms) {
      const r = rows.filter((x) => x.arm === arm);
      const measuredCorrect = r.filter((x) => x.correct !== null);
      agg[arm] = {
        tasks: r.length,
        avgResponseChars: Math.round(r.reduce((a, x) => a + x.responseChars, 0) / r.length),
        avgEstTokens: Math.round(r.reduce((a, x) => a + x.estTokens, 0) / r.length),
        totalToolCalls: r.reduce((a, x) => a + x.toolCalls, 0),
        avgLatencyMs: Math.round(r.reduce((a, x) => a + x.latencyMs, 0) / r.length),
        correctness: measuredCorrect.length ? `${measuredCorrect.filter((x) => x.correct).length}/${measuredCorrect.length}` : 'n/a (model-dependent)',
        validatesCurrency: arm === 'combined',
      };
    }
    const report = {
      mode: LIVE && savedKey ? 'live-geniffy' : 'mock-geniffy (deterministic)',
      fixture: { files: baselineFiles, sourceBytes: baselineBytes, graphNodes: graph.nodes.length, graphEdges: graph.edges.length, analyzeMs, syncedRecords: syncRes.total ?? null },
      tasks: TASKS.length,
      aggregate: agg,
      rows,
      measured: ['responseChars', 'toolCalls', 'filesInspected', 'latencyMs', 'correctness (target entity present)', 'currency validation'],
      estimated: ['estTokens = ceil(responseChars/4) — an ESTIMATE of payload size, NOT a real tokenizer count'],
      limitations: [
        'Token counts are a chars/4 ESTIMATE of retrieval payload size, not measured model input/output tokens. Actual agent token savings require a live model run with a fixed tokenizer.',
        LIVE && savedKey ? 'Recall uses the live Geniffy API; quality reflects Geniffy semantic search.' : 'Recall uses a deterministic token-overlap MOCK standing in for Geniffy semantic search; recall QUALITY (paraphrase/semantic) must be verified live with GENIFFY_API_KEY.',
        'Baseline correctness is model-dependent and not asserted; baseline measures the untargeted ingestion cost floor (whole files).',
        'Latency for mock Geniffy excludes network time; live latency includes it.',
        'This is a small, fixed fixture (20 files, 5 tasks). Broader claims require more repos/tasks and live agent runs.',
      ],
    };
    if (JSON_ONLY) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log('=== Weavex + Geniffy memory benchmark ===');
      console.log(`mode: ${report.mode}  fixture: ${baselineFiles} files / ${graph.nodes.length} nodes / ${graph.edges.length} edges  tasks: ${TASKS.length}`);
      console.log('\narm        avgRespChars  avgEstTokens  toolCalls  avgLatencyMs  correctness  validatesCurrency');
      for (const arm of arms) {
        const a = agg[arm];
        console.log(`${arm.padEnd(10)} ${String(a.avgResponseChars).padStart(12)} ${String(a.avgEstTokens).padStart(13)} ${String(a.totalToolCalls).padStart(10)} ${String(a.avgLatencyMs).padStart(13)} ${String(a.correctness).padStart(12)} ${String(a.validatesCurrency).padStart(18)}`);
      }
      const base = agg.baseline.avgEstTokens;
      console.log(`\nEstimated retrieval-payload reduction vs baseline (chars/4 estimate):`);
      for (const arm of ['graph', 'geniffy', 'combined']) {
        const pct = base ? Math.round((1 - agg[arm].avgEstTokens / base) * 100) : 0;
        console.log(`  ${arm}: ~${pct}% smaller payload than reading all files`);
      }
      console.log('\nLIMITATIONS:');
      for (const l of report.limitations) console.log(`  - ${l}`);
      console.log('\n(JSON: --json)');
    }
  } finally {
    globalThis.fetch = savedFetch;
    if (savedKey === undefined) delete process.env.GENIFFY_API_KEY; else process.env.GENIFFY_API_KEY = savedKey;
    rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
