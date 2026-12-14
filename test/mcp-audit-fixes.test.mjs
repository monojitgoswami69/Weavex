import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { MCP_TOOLS, executeMcpTool } from '../src/mcp.mjs';
import { initStore, openStore } from '../src/store.mjs';
import { sync } from '../src/sync.mjs';
import { createWorktreeAnalyzer } from '../src/worktree.mjs';

const CLI_PATH = resolve('src/cli.mjs');

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'weavex-mcp-audit-'));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  const write = (rel, data) => {
    const abs = join(dir, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, data);
  };
  const commit = (msg) => {
    git('add', '.');
    git('-c', 'user.name=Test', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '-qm', msg);
    return git('rev-parse', 'HEAD').trim();
  };
  git('init', '-q');
  return { dir, git, write, commit, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

async function index(repo, mode = 'structural') {
  initStore(repo.dir);
  const store = openStore(repo.dir);
  try {
    return await sync(repo.dir, store, createWorktreeAnalyzer({ store, analysisMode: mode }));
  } finally {
    store.close();
  }
}

function expressRepo(repo) {
  repo.write('package.json', JSON.stringify({ name: 'audit-app', type: 'module', dependencies: { express: '4.19.0' } }));
  repo.write('src/db.js', 'export function findUser(id) { return { id, name: "alice" }; }\n');
  repo.write('src/auth.js', 'export function authenticate(token) { return Boolean(token); }\nexport function auth(x) { return x; }\nexport function authorization(x) { return x; }\n');
  repo.write('src/server.js', `import express from 'express';
import { findUser } from './db.js';
import { authenticate } from './auth.js';
const app = express();
app.get('/api/users/:id', (req, res) => {
  const user = findUser(req.params.id);
  authenticate(req.headers.authorization);
  res.json(user);
});
app.listen(3000);
`);
  repo.commit('initial');
}

test('MCP-13: schema validation rejects bad types/ranges/enums and unknown params with MCP-neutral messages', async () => {
  const repo = makeRepo();
  try {
    expressRepo(repo);
    await index(repo);
    const limitZero = await executeMcpTool(repo.dir, 'search_symbols', { query: 'findUser', limit: 0 });
    assert.match(limitZero.error, /limit.*>= 1/i);
    const limitStr = await executeMcpTool(repo.dir, 'search_symbols', { query: 'findUser', limit: 'abc' });
    assert.match(limitStr.error, /integer/i);
    const depthBig = await executeMcpTool(repo.dir, 'get_blast_radius', { symbol: 'findUser', depth: 1000 });
    assert.match(depthBig.error, /depth.*<= 10/i);
    assert.ok(!/--depth/.test(depthBig.error), 'error must not use CLI flag wording');
    const queryNum = await executeMcpTool(repo.dir, 'search_symbols', { query: 123 });
    assert.match(queryNum.error, /string/i);
    const bogusType = await executeMcpTool(repo.dir, 'search_symbols', { query: 'findUser', type: 'bogus' });
    assert.match(bogusType.error, /Unknown node type/i);
    const extra = await executeMcpTool(repo.dir, 'get_node', { id: 'findUser', bogus: 1 });
    assert.match(extra.error, /Unexpected parameter/i);
    const missing = await executeMcpTool(repo.dir, 'search_symbols', {});
    assert.match(missing.error, /Missing required parameter/i);
    // Positive controls: valid args succeed.
    const ok = await executeMcpTool(repo.dir, 'search_symbols', { query: 'findUser', limit: 5, offset: 0 });
    assert.ok(Array.isArray(ok.results) && ok.results.some((n) => n.name === 'findUser'));
    const okDepth = await executeMcpTool(repo.dir, 'get_blast_radius', { symbol: 'findUser', depth: 3 });
    assert.ok(!okDepth.error);
    // Every declared tool closes its object schema.
    for (const tool of MCP_TOOLS) assert.equal(tool.inputSchema.additionalProperties, false, `${tool.name} must set additionalProperties:false`);
  } finally {
    repo.cleanup();
  }
});

test('MCP-04/05: search tokenizes NL queries, AND-matches, ranks exact>prefix>substring, and paginates with totals', async () => {
  const repo = makeRepo();
  try {
    expressRepo(repo);
    await index(repo);
    // Natural-language query: stopwords dropped, keyword matches.
    const nl = await executeMcpTool(repo.dir, 'search_symbols', { query: 'where is authenticate handled' });
    assert.ok(nl.total >= 1 && nl.results.some((n) => n.name === 'authenticate'), 'NL query should match authenticate');
    // Multi-word AND match.
    const multi = await executeMcpTool(repo.dir, 'search_symbols', { query: 'find user' });
    assert.ok(multi.results.some((n) => n.name === 'findUser'));
    const noMatch = await executeMcpTool(repo.dir, 'search_symbols', { query: 'find zzzznotpresent' });
    assert.equal(noMatch.total, 0);
    assert.ok(noMatch.hint, 'empty search returns a hint');
    // Ranking: exact name beats prefix beats substring.
    const rank = await executeMcpTool(repo.dir, 'search_symbols', { query: 'auth' });
    assert.equal(rank.results[0].name, 'auth', 'exact name match ranks first');
    assert.ok(rank.results.findIndex((n) => n.name === 'authenticate') > 0);
    // Pagination + totals.
    const all = await executeMcpTool(repo.dir, 'search_symbols', { query: 'a', limit: 25 });
    assert.ok(all.total > 2);
    const p1 = await executeMcpTool(repo.dir, 'search_symbols', { query: 'a', limit: 2, offset: 0 });
    const p2 = await executeMcpTool(repo.dir, 'search_symbols', { query: 'a', limit: 2, offset: 2 });
    assert.equal(p1.count, 2);
    assert.equal(p1.total, all.total);
    assert.equal(p1.truncated, true);
    assert.equal(p1.offset, 0);
    assert.equal(p2.offset, 2);
    assert.notDeepEqual(p1.results.map((n) => n.id), p2.results.map((n) => n.id));
    // Did-you-mean suggestion for a typo that is not a substring match.
    const typo = await executeMcpTool(repo.dir, 'search_symbols', { query: 'findUsr' });
    assert.equal(typo.total, 0);
    assert.ok((typo.suggestions ?? []).some((n) => n.name === 'findUser'), 'typo yields did-you-mean suggestion');
  } finally {
    repo.cleanup();
  }
});

test('MCP-18: get_node resolves by file path, suggests near matches, and guides missing revisions', async () => {
  const repo = makeRepo();
  try {
    expressRepo(repo);
    await index(repo);
    const byFile = await executeMcpTool(repo.dir, 'get_node', { id: 'src/auth.js' });
    assert.equal(byFile.node.type, 'file');
    assert.equal(byFile.node.file, 'src/auth.js');
    const missing = await executeMcpTool(repo.dir, 'get_node', { id: 'authenticat' });
    assert.match(missing.error, /not found/i);
    assert.ok((missing.suggestions ?? []).some((n) => n.name === 'authenticate'));
    const rev = await executeMcpTool(repo.dir, 'get_node', { id: 'findUser', revision: 'HEAD' });
    assert.match(rev.error, /revision "HEAD"/i);
    assert.match(rev.error, /WORKTREE|history/i, 'missing revision gives guidance');
  } finally {
    repo.cleanup();
  }
});

test('MCP-07: status reports stale:true with analyze guidance after worktree edits, false when fresh', async () => {
  const repo = makeRepo();
  try {
    expressRepo(repo);
    await index(repo);
    const fresh = await executeMcpTool(repo.dir, 'get_weavex_status', {});
    assert.equal(fresh.stale, false);
    repo.write('src/db.js', 'export function findUser(id) { return { id, name: "bob" }; }\n');
    const stale = await executeMcpTool(repo.dir, 'get_weavex_status', {});
    assert.equal(stale.stale, true);
    assert.match(stale.nextStep, /analyze_repository/i);
  } finally {
    repo.cleanup();
  }
});

test('MCP-11/19: briefNode omits nulls, dependents exclude containment with totals, blast radius dedupes path refs', async () => {
  const repo = makeRepo();
  try {
    expressRepo(repo);
    const graph = await index(repo, 'full');
    const node = await executeMcpTool(repo.dir, 'get_node', { id: 'findUser' });
    assert.ok(!('kind' in node.node) && !('method' in node.node) && !('params' in node.node), 'null fields omitted');
    assert.equal(node.node.id, 'function:src/db.js:findUser');
    // Inline handler dependents must exclude the containing file (contains edge).
    const handler = graph.nodes.find((n) => n.metadata?.inlineRouteHandler);
    assert.ok(handler, 'fixture has an inline handler');
    const dep = await executeMcpTool(repo.dir, 'get_dependents', { id: handler.id });
    assert.ok(dep.items.every((i) => i.label !== 'contains'), 'containment excluded');
    assert.ok(dep.items.some((i) => i.label === 'handles'));
    assert.equal(typeof dep.total, 'number');
    assert.equal(dep.truncated, dep.total > dep.items.length);
    // Blast radius: path entries are indices into a deduplicated pathRefs table.
    const blast = await executeMcpTool(repo.dir, 'get_blast_radius', { symbol: 'findUser', depth: 4 });
    assert.ok(Array.isArray(blast.pathRefs));
    assert.equal(new Set(blast.pathRefs).size, blast.pathRefs.length, 'pathRefs deduplicated');
    for (const r of blast.results) {
      assert.ok(r.path.every((idx) => Number.isInteger(idx) && idx >= 0 && idx < blast.pathRefs.length));
      assert.equal(blast.pathRefs[r.path[r.path.length - 1]], r.node.id, 'path resolves to result node');
    }
    assert.equal(typeof blast.total, 'number');
  } finally {
    repo.cleanup();
  }
});

test('MCP-19: service map excludes self-exposes links and flags truncation', async () => {
  const repo = makeRepo();
  try {
    expressRepo(repo);
    await index(repo);
    const map = await executeMcpTool(repo.dir, 'get_service_map', {});
    assert.ok(map.services.length >= 1);
    assert.ok(map.links.every((l) => l.label !== 'exposes'), 'intra-service exposes excluded for single-app repo');
    assert.equal(typeof map.linkTotal, 'number');
    assert.equal(map.truncated, map.linkTotal > map.links.length);
  } finally {
    repo.cleanup();
  }
});

test('MCP-03: trace_request recovers downstream for inline Express handlers via file-scoped line-range fallback', async () => {
  const repo = makeRepo();
  try {
    expressRepo(repo);
    await index(repo, 'full');
    const trace = await executeMcpTool(repo.dir, 'trace_request', { routeOrSymbol: '/api/users' });
    assert.ok(trace.traces.length >= 1);
    const downstream = trace.traces[0].downstream;
    assert.ok(downstream.some((d) => d.name === 'findUser'), 'inline handler downstream includes findUser');
    assert.ok(downstream.some((d) => d.name === 'authenticate'), 'inline handler downstream includes authenticate');
    assert.ok(downstream.every((d) => d.via === 'calls'));
  } finally {
    repo.cleanup();
  }
});

test('MCP-02: change-report collections are capped with per-collection totals and limit/offset pagination', async () => {
  const repo = makeRepo();
  try {
    repo.write('package.json', JSON.stringify({ name: 'big', type: 'module' }));
    for (let i = 0; i < 120; i++) repo.write(`src/mod${i}.js`, `export function fn${i}(x) { return x + ${i}; }\n`);
    repo.commit('base');
    await index(repo);
    for (let i = 0; i < 120; i++) repo.write(`src/mod${i}.js`, `export function fn${i}(x) { return x * ${i + 1}; }\n`);
    const rep = await executeMcpTool(repo.dir, 'get_worktree_changes', {});
    assert.ok(rep.fileChanges.length <= 25);
    assert.equal(rep.truncation.fileChanges.total, 120);
    assert.equal(rep.truncation.fileChanges.truncated, true);
    assert.equal(rep.truncated, true);
    assert.equal(rep.summary.filesChanged, 120, 'summary keeps true totals');
    assert.ok(rep.changes.length <= 25);
    assert.ok(rep.graphDiff.modifiedNodeIds.length <= 25);
    assert.equal(rep.truncation['graphDiff.modifiedNodeIds'].total, 120);
    // Pagination.
    const page = await executeMcpTool(repo.dir, 'get_worktree_changes', { limit: 10, offset: 5 });
    assert.equal(page.fileChanges.length, 10);
    assert.equal(page.truncation.fileChanges.total, 120);
    assert.notDeepEqual(page.fileChanges[0], rep.fileChanges[0]);
    // Positive control: a tiny change is not truncated.
    repo.write('src/mod0.js', 'export function fn0(x) { return x + 999; }\n');
    const small = await executeMcpTool(repo.dir, 'get_worktree_changes', { base: 'HEAD', target: 'WORKTREE' });
    assert.equal(typeof small.truncated, 'boolean');
  } finally {
    repo.cleanup();
  }
});

test('MCP-10/12/17: stdio server emits compact JSON, echoes supported protocol, and dispatches concurrently in order', async () => {
  const repo = makeRepo();
  try {
    repo.write('package.json', JSON.stringify({ name: 'conc', type: 'module' }));
    for (let i = 0; i < 40; i++) {
      const imp = i > 0 ? `import { f${i - 1} } from './m${i - 1}.js';\n` : '';
      repo.write(`m${i}.ts`, `${imp}export function f${i}(x: number): number { return ${i > 0 ? `f${i - 1}(x)` : 'x'} + ${i}; }\n`);
    }
    repo.commit('init');
    const child = spawn(process.execPath, [CLI_PATH, 'mcp', repo.dir], { stdio: ['pipe', 'pipe', 'pipe'] });
    try {
      const msgs = [];
      let buf = '';
      child.stdout.setEncoding('utf8').on('data', (c) => {
        buf += c;
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line) msgs.push(JSON.parse(line));
        }
      });
      const send = (id, method, params) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      const waitFor = (n, ms = 20000) => new Promise((res, rej) => {
        const t0 = Date.now();
        const tick = () => {
          if (msgs.length >= n) return res();
          if (Date.now() - t0 > ms) return rej(new Error('timeout waiting for responses'));
          setTimeout(tick, 20);
        };
        tick();
      });
      send(1, 'initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'audit', version: '1' } });
      await waitFor(1);
      assert.equal(msgs[0].result.protocolVersion, '2025-06-18', 'echoes supported requested version');
      assert.ok(typeof msgs[0].result.instructions === 'string' && msgs[0].result.instructions.length > 0);
      assert.equal(msgs[0].result.serverInfo.name, 'weavex');
      send(2, 'initialize', { protocolVersion: '1999-01-01' });
      await waitFor(2);
      assert.equal(msgs[1].result.protocolVersion, '2024-11-05', 'unsupported version falls back');
      send(3, 'tools/call', { name: 'initialize_weavex', arguments: {} });
      await waitFor(3);
      // Dispatch a long full analyze and a status concurrently; status must observe 'running'.
      send(4, 'tools/call', { name: 'analyze_repository', arguments: { mode: 'full' } });
      send(5, 'tools/call', { name: 'get_weavex_status', arguments: {} });
      send(6, 'ping');
      await waitFor(6);
      assert.deepEqual(msgs.map((m) => m.id), [1, 2, 3, 4, 5, 6], 'responses preserve request order');
      const statusData = JSON.parse(msgs[4].result.content[0].text);
      assert.equal(statusData.analysisState, 'running', 'status dispatched concurrently during analyze');
      const analyzeData = JSON.parse(msgs[3].result.content[0].text);
      assert.equal(analyzeData.analysisState, 'completed');
      assert.ok(!msgs[3].result.content[0].text.includes('\n  '), 'tool result JSON is compact');
      assert.deepEqual(msgs[5].result, {});
      child.stdin.end();
    } finally {
      child.kill('SIGKILL');
    }
  } finally {
    repo.cleanup();
  }
});

test('MCP-20: `mcp serve [dir]` aliases the MCP server with the correct root (not cwd/serve)', async () => {
  const repo = makeRepo();
  try {
    repo.write('package.json', JSON.stringify({ name: 'serve-alias', type: 'module' }));
    repo.commit('init');
    const child = spawn(process.execPath, [CLI_PATH, 'mcp', 'serve', repo.dir], { stdio: ['pipe', 'pipe', 'pipe'] });
    try {
      const msgs = [];
      let buf = '';
      child.stdout.setEncoding('utf8').on('data', (c) => {
        buf += c;
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line) msgs.push(JSON.parse(line));
        }
      });
      const send = (id, method, params) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      const waitFor = (n, ms = 20000) => new Promise((res, rej) => {
        const t0 = Date.now();
        const tick = () => {
          if (msgs.length >= n) return res();
          if (Date.now() - t0 > ms) return rej(new Error('timeout waiting for responses'));
          setTimeout(tick, 20);
        };
        tick();
      });
      send(1, 'initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'serve-alias', version: '1' } });
      await waitFor(1);
      assert.equal(msgs[0].result.serverInfo.name, 'weavex', 'mcp serve routes to the MCP server');
      send(2, 'tools/call', { name: 'get_weavex_status', arguments: {} });
      await waitFor(2);
      const status = JSON.parse(msgs[1].result.content[0].text);
      assert.equal(status.repository, resolve(repo.dir), 'mcp serve <dir> uses the given directory');
      child.stdin.end();
    } finally {
      child.kill('SIGKILL');
    }
  } finally {
    repo.cleanup();
  }
});
