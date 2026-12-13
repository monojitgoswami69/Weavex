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
    assert.match(String(uninit.error), /not initialized/i);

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
