import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { MCP_TOOLS, executeMcpTool } from '../src/mcp.mjs';
import { initStore, openStore } from '../src/store.mjs';
import { history, sync } from '../src/sync.mjs';
import { createWorktreeAnalyzer } from '../src/worktree.mjs';

const CLI_PATH = resolve('src/cli.mjs');

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'weavex-mcp-test-'));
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

test('MCP stdio server speaks clean JSON-RPC 2.0 across initialize, tools/list, and all read-only tools', async () => {
  const repo = makeRepo();
  try {
    repo.write('package.json', JSON.stringify({ name: 'mcp-app', private: true, workspaces: ['apps/*'] }));
    repo.write('apps/api/package.json', JSON.stringify({ name: 'mcp-api', type: 'module', dependencies: { express: '4.19.0' } }));
    repo.write('apps/web/package.json', JSON.stringify({ name: 'mcp-web', type: 'module', dependencies: { react: '19.0.0' } }));
    repo.write('apps/api/src/server.ts', `import express from 'express';
const app = express();
app.get('/api/health-data', (req, res) => res.json({ status: 'ok', username: 'alice' }));
app.listen(3041);
`);
    repo.write('apps/web/src/Dashboard.tsx', `import React from 'react';
export async function Dashboard() {
  const r = await fetch('http://localhost:3041/api/health-data');
  const d = await r.json();
  return <div>{d.username}</div>;
}
`);
    const rev1 = repo.commit('initial');

    initStore(repo.dir);
    const store = openStore(repo.dir);
    try {
      await history(repo.dir, store, createWorktreeAnalyzer({ store }), 5);
      await sync(repo.dir, store, createWorktreeAnalyzer({ store }));
    } finally {
      store.close();
    }

    // Breaking worktree edit
    repo.write('apps/api/src/server.ts', `import express from 'express';
const app = express();
app.get('/api/health-data', (req, res) => res.json({ status: 'ok', displayName: 'alice' }));
app.listen(3041);
`);

    const child = spawn(process.execPath, [CLI_PATH, 'mcp', repo.dir], { stdio: ['pipe', 'pipe', 'pipe'] });
    try {
      const waiters = new Map();
      let buf = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        buf += chunk;
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.id !== undefined) {
            waiters.get(msg.id)?.(msg);
            waiters.delete(msg.id);
          }
        }
      });

      const rpc = (id, method, params = {}) => new Promise((res, rej) => {
        const timer = setTimeout(() => rej(new Error(`Timeout waiting for ${method}`)), 10_000);
        waiters.set(id, (msg) => { clearTimeout(timer); res(msg); });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });

      const init = await rpc(1, 'initialize', { protocolVersion: '2024-11-05', clientInfo: { name: 'test', version: '1.0' } });
      assert.equal(init.result.serverInfo.name, 'weavex');

      const listed = await rpc(2, 'tools/list');
      assert.equal(listed.result.tools.length, MCP_TOOLS.length);
      for (const expected of [
        'get_weavex_status', 'initialize_weavex', 'analyze_repository',
        'search_symbols', 'get_node', 'get_dependencies', 'get_dependents',
        'get_blast_radius', 'get_worktree_changes', 'get_breaking_changes',
        'get_affected_tests', 'compare_revisions', 'get_service_map', 'trace_request',
      ]) {
        assert.ok(listed.result.tools.some((t) => t.name === expected), `missing MCP tool ${expected}`);
      }

      const searchCall = await rpc(3, 'tools/call', { name: 'search_symbols', arguments: { query: 'Dashboard' } });
      const searchData = JSON.parse(searchCall.result.content[0].text);
      assert.ok(searchData.results.some((n) => n.name === 'Dashboard'));

      const brkCall = await rpc(4, 'tools/call', { name: 'get_breaking_changes', arguments: {} });
      const brkData = JSON.parse(brkCall.result.content[0].text);
      assert.ok(brkData.breakingCount >= 1);

      const svcCall = await rpc(5, 'tools/call', { name: 'get_service_map', arguments: {} });
      const svcData = JSON.parse(svcCall.result.content[0].text);
      assert.ok(svcData.services.length >= 2);

      const traceCall = await rpc(6, 'tools/call', { name: 'trace_request', arguments: { routeOrSymbol: '/api/health-data' } });
      const traceData = JSON.parse(traceCall.result.content[0].text);
      assert.ok(traceData.traces.length >= 1);

      const cmpCall = await rpc(7, 'tools/call', { name: 'compare_revisions', arguments: { from: rev1, to: 'WORKTREE' } });
      const cmpData = JSON.parse(cmpCall.result.content[0].text);
      assert.ok(cmpData.summary.breakingChanges >= 1);

      child.stdin.end();
      await new Promise((res) => child.once('exit', res));
    } finally {
      try { child.kill(); } catch {}
    }
  } finally {
    repo.cleanup();
  }
});

test('executeMcpTool handles missing tool and uninitialized directory cleanly', async () => {
  const repo = makeRepo();
  try {
    repo.write('index.js', 'export function a() { return 1; }\n');
    repo.commit('init');
    const uninit = await executeMcpTool(repo.dir, 'get_node', { id: 'missing-id' });
    assert.match(String(uninit.error), /initialize and analyze first/i);

    initStore(repo.dir);
    const store = openStore(repo.dir);
    try {
      await sync(repo.dir, store, createWorktreeAnalyzer({ store }));
    } finally {
      store.close();
    }

    const badTool = await executeMcpTool(repo.dir, 'nonexistent_tool', {});
    assert.match(String(badTool.error), /Unknown tool/i);
    const deps = await executeMcpTool(repo.dir, 'get_node', { id: 'missing-id' });
    assert.match(String(deps.error), /not found/i);
  } finally {
    repo.cleanup();
  }
});

test('MCP works before weavex init: connects without indexing/inference and supports initialize + analyze workflow', async () => {
  const { existsSync } = await import('node:fs');
  const http = await import('node:http');
  const repo = makeRepo();
  let networkHits = 0;
  const tripwire = http.createServer((_req, res) => { networkHits++; res.writeHead(200); res.end('{}'); });
  await new Promise((res) => tripwire.listen(0, '127.0.0.1', res));
  const aiUrl = `http://127.0.0.1:${tripwire.address().port}/v1/chat/completions`;
  try {
    repo.write('package.json', JSON.stringify({ name: 'fresh-app', type: 'module' }));
    repo.write('src/math.js', 'export function add(a, b) { return a + b; }\nexport function double(x) { return add(x, x); }\n');

    const child = spawn(process.execPath, [CLI_PATH, 'mcp', repo.dir], {
      env: { ...process.env, WEAVEX_AI_URL: aiUrl, WEAVEX_AI_MODEL: 'tripwire' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (d) => { stderr += d; });
    try {
      const waiters = new Map();
      let buf = '';
      child.stdout.setEncoding('utf8').on('data', (chunk) => {
        buf += chunk;
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.id !== undefined) {
            waiters.get(msg.id)?.(msg);
            waiters.delete(msg.id);
          }
        }
      });
      const rpc = (id, method, params = {}) => new Promise((res, rej) => {
        const timer = setTimeout(() => rej(new Error(`Timeout waiting for ${method}`)), 20_000);
        waiters.set(id, (msg) => { clearTimeout(timer); res(msg); });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });

      const init = await rpc(1, 'initialize', { protocolVersion: '2024-11-05', clientInfo: { name: 'pre-init', version: '1.0' } });
      assert.equal(init.result.serverInfo.name, 'weavex');

      const listed = await rpc(2, 'tools/list');
      assert.equal(listed.result.tools.length, MCP_TOOLS.length);

      // Connecting alone MUST NOT create .weavex or run indexing or inference
      assert.equal(existsSync(join(repo.dir, '.weavex')), false, '.weavex must not exist on plain MCP connect');

      // Status cleanly reports uninitialized
      const st1 = await rpc(3, 'tools/call', { name: 'get_weavex_status', arguments: {} });
      const st1Data = JSON.parse(st1.result.content[0].text);
      assert.equal(st1Data.initialized, false);
      assert.equal(st1Data.graphAvailable, false);
      assert.equal(existsSync(join(repo.dir, '.weavex')), false);

      // Graph-dependent query before init/analyze returns honest guidance without auto-analyzing
      const earlySearch = await rpc(4, 'tools/call', { name: 'search_symbols', arguments: { query: 'double' } });
      assert.equal(earlySearch.result.isError, true);
      const earlyData = JSON.parse(earlySearch.result.content[0].text);
      assert.match(earlyData.error, /Graph unavailable; initialize and analyze first/i);
      assert.equal(existsSync(join(repo.dir, '.weavex')), false);

      // Explicit initialize_weavex creates store without starting analysis
      const initTool = await rpc(5, 'tools/call', { name: 'initialize_weavex', arguments: {} });
      const initToolData = JSON.parse(initTool.result.content[0].text);
      assert.equal(initToolData.initialized, true);
      assert.equal(initToolData.graphAvailable, false);
      assert.equal(existsSync(join(repo.dir, '.weavex', 'project.weavex')), true);

      // Unexpected parameters rejected cleanly (no shell / arbitrary path traversal)
      const badArgs = await rpc(6, 'tools/call', { name: 'analyze_repository', arguments: { mode: 'auto', path: '/etc/passwd' } });
      assert.equal(badArgs.result.isError, true);

      // Explicit analyze_repository analyzes repo and unlocks graph queries
      const analyzeCall = await rpc(7, 'tools/call', { name: 'analyze_repository', arguments: { mode: 'structural' } });
      const analyzeData = JSON.parse(analyzeCall.result.content[0].text);
      assert.equal(analyzeData.graphAvailable, true);
      assert.equal(analyzeData.analysisState, 'completed');
      assert.ok(analyzeData.nodeCount >= 4);

      const st2 = await rpc(8, 'tools/call', { name: 'get_weavex_status', arguments: {} });
      const st2Data = JSON.parse(st2.result.content[0].text);
      assert.equal(st2Data.graphAvailable, true);
      assert.equal(st2Data.analysisState, 'completed');

      const searchAfter = await rpc(9, 'tools/call', { name: 'search_symbols', arguments: { query: 'double' } });
      const searchAfterData = JSON.parse(searchAfter.result.content[0].text);
      assert.ok(searchAfterData.results.some((r) => r.name === 'double'));

      assert.equal(networkHits, 0, 'MCP lifecycle and queries must perform zero AI/network calls');
      assert.equal(stderr.includes('Unhandled'), false);

      child.stdin.end();
      await new Promise((res) => child.once('exit', res));
    } finally {
      try { child.kill(); } catch {}
    }
  } finally {
    tripwire.close();
    repo.cleanup();
  }
});

test('MCP handles primitive JSON input without crashing and returns tool error for missing blast radius symbol', async () => {
  const repo = makeRepo();
  try {
    repo.write('index.js', 'export function knownFn() { return 1; }\n');
    repo.commit('init');
    initStore(repo.dir);
    const store = openStore(repo.dir);
    try {
      await sync(repo.dir, store, createWorktreeAnalyzer({ store }));
    } finally {
      store.close();
    }

    const blastMissing = await executeMcpTool(repo.dir, 'get_blast_radius', { symbol: 'doesNotExist' });
    assert.match(String(blastMissing.error), /was not found/i);

    const out = execFileSync(process.execPath, [CLI_PATH, 'mcp', repo.dir], {
      input: 'null\n123\n{"jsonrpc":"2.0","id":1,"method":"ping"}\n',
      encoding: 'utf8',
    });
    const msgs = out.trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(msgs[0].error.code, -32600);
    assert.equal(msgs[1].error.code, -32600);
    assert.deepEqual(msgs[2].result, {});
  } finally {
    repo.cleanup();
  }
});
