import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { analyzeChangeReport } from '../src/change-intelligence.mjs';
import { executeMcpTool } from '../src/mcp.mjs';
import { startServer } from '../src/server.mjs';
import { initStore, openStore } from '../src/store.mjs';
import { history, sync } from '../src/sync.mjs';
import { selectAffectedTests } from '../src/test-selector.mjs';
import { runChat } from '../src/terminal-chat.mjs';
import { createWorktreeAnalyzer } from '../src/worktree.mjs';

const CLI_PATH = resolve('src/cli.mjs');

function makeRepo(prefix = 'weavex-parity-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  const write = (rel, data) => {
    const abs = join(dir, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, typeof data === 'string' ? data : JSON.stringify(data, null, 2));
  };
  const commit = (msg) => {
    git('add', '.');
    git('-c', 'user.name=Test', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '-qm', msg);
    return git('rev-parse', 'HEAD').trim();
  };
  git('init', '-q');
  return { dir, git, write, commit, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function writeThreeConsumerApp(repo, field = 'username') {
  repo.write('package.json', { name: 'parity-app', private: true, workspaces: ['apps/*'] });
  repo.write('apps/backend/package.json', { name: 'users-api', type: 'module', dependencies: { express: '4.19.0' } });
  repo.write('apps/frontend/package.json', { name: 'web-app', type: 'module', dependencies: { react: '19.0.0' } });
  repo.write('apps/backend/src/server.ts', `import express from 'express';
const app = express();
app.get('/api/users/:id', (req, res) => res.json({ id: req.params.id, ${field}: 'ada' }));
app.listen(3061);
`);
  repo.write('apps/frontend/src/ProfilePage.tsx', `import React from 'react';
export async function ProfilePage() { const r = await fetch('http://localhost:3061/api/users/1'); const d = await r.json(); return <h1>{d.username}</h1>; }
`);
  repo.write('apps/frontend/src/UserCard.tsx', `import React from 'react';
export async function UserCard() { const r = await fetch('http://localhost:3061/api/users/1'); const d = await r.json(); return <span>{d.username}</span>; }
`);
  repo.write('apps/frontend/src/AccountSettings.tsx', `import React from 'react';
export async function AccountSettings() { const r = await fetch('http://localhost:3061/api/users/1'); const { username } = await r.json(); return <label>{username}</label>; }
`);
}

function connectSse(url) {
  const ac = new AbortController();
  const events = [];
  let closed = false;
  const done = (async () => {
    const resp = await fetch(`${url}/api/events`, { signal: ac.signal });
    const reader = resp.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    while (!closed) {
      const { value, done: eof } = await reader.read();
      if (eof) break;
      buf += dec.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const chunk = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        let ev = 'message';
        let data = '';
        for (const line of chunk.split('\n')) {
          if (line.startsWith('event:')) ev = line.slice(6).trim();
          else if (line.startsWith('data:')) data += line.slice(5).trim();
        }
        if (data) {
          try { events.push({ event: ev, data: JSON.parse(data) }); } catch {}
        }
      }
    }
  })().catch(() => {});
  const waitFor = async (pred, timeoutMs = 8000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const hit = events.find(pred);
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 40));
    }
    throw new Error(`Timed out waiting for SSE event. Saw: ${events.map((e) => e.event).join(', ')}`);
  };
  return {
    events,
    waitFor,
    close() {
      closed = true;
      ac.abort();
      return done;
    },
  };
}

test('Issue 1 race regression: competing WORKTREE analysis before watch debounce never suppresses SSE Live Change Radar', async () => {
  const repo = makeRepo('weavex-race-');
  let store;
  let server;
  let sse1;
  let sse2;
  try {
    writeThreeConsumerApp(repo, 'username');
    repo.commit('initial');
    initStore(repo.dir);
    store = openStore(repo.dir);
    await sync(repo.dir, store, createWorktreeAnalyzer({ store }));

    server = await startServer({ root: repo.dir, store, port: 0, openBrowser: false, enableWatch: true });
    sse1 = connectSse(server.url);
    sse2 = connectSse(server.url);
    await sse1.waitFor((e) => e.event === 'connected');
    await sse2.waitFor((e) => e.event === 'connected');

    // Modify backend contract -> immediately run competing foreground WORKTREE report BEFORE 80ms debounce!
    repo.write('apps/backend/src/server.ts', `import express from 'express';
const app = express();
app.get('/api/users/:id', (req, res) => res.json({ id: req.params.id, name: 'ada' }));
app.listen(3061);
`);
    const competing = await analyzeChangeReport({ root: repo.dir, store, base: 'HEAD', target: 'WORKTREE' });
    assert.equal(competing.summary.breakingChanges, 1);

    // Wait for BOTH SSE clients to receive the live breaking change-report
    const ev1 = await sse1.waitFor((e) => e.event === 'change-report' && (e.data.report?.summary?.breakingChanges ?? 0) === 1);
    const ev2 = await sse2.waitFor((e) => e.event === 'change-report' && (e.data.report?.summary?.breakingChanges ?? 0) === 1);
    assert.equal(ev1.data.reportVersion, ev2.data.reportVersion);

    const apiChanges = await fetch(`${server.url}/api/changes`).then((r) => r.json());
    assert.equal(apiChanges.summary.breakingChanges, 1);
    const brk = apiChanges.findings.find((f) => f.severity === 'CRITICAL');
    assert.ok(brk && brk.consumers.length === 3, 'expected all 3 consumers in /api/changes');

    // Now repair all consumers AND again race competing WORKTREE analysis
    repo.write('apps/frontend/src/ProfilePage.tsx', `import React from 'react';
export async function ProfilePage() { const r = await fetch('http://localhost:3061/api/users/1'); const d = await r.json(); return <h1>{d.name}</h1>; }
`);
    repo.write('apps/frontend/src/UserCard.tsx', `import React from 'react';
export async function UserCard() { const r = await fetch('http://localhost:3061/api/users/1'); const d = await r.json(); return <span>{d.name}</span>; }
`);
    repo.write('apps/frontend/src/AccountSettings.tsx', `import React from 'react';
export async function AccountSettings() { const r = await fetch('http://localhost:3061/api/users/1'); const { name } = await r.json(); return <label>{name}</label>; }
`);
    const competingRepair = await analyzeChangeReport({ root: repo.dir, store, base: 'HEAD', target: 'WORKTREE' });
    assert.equal(competingRepair.summary.breakingChanges, 0);

    await sse1.waitFor((e) => e.event === 'change-report' && (e.data.report?.summary?.breakingChanges ?? -1) === 0);
    const cleared = await fetch(`${server.url}/api/changes`).then((r) => r.json());
    assert.equal(cleared.summary.breakingChanges, 0);
  } finally {
    await sse1?.close();
    await sse2?.close();
    await server?.close();
    store?.close();
    repo.cleanup();
  }
});

test('Issue 1 rapid edit stress: 30 alternating edits settle cleanly on final state with no duplicate nodes or stale warnings', async () => {
  const repo = makeRepo('weavex-stress-');
  let store;
  let server;
  let sse;
  try {
    writeThreeConsumerApp(repo, 'username');
    repo.commit('initial');
    initStore(repo.dir);
    store = openStore(repo.dir);
    await sync(repo.dir, store, createWorktreeAnalyzer({ store }));
    server = await startServer({ root: repo.dir, store, port: 0, openBrowser: false, enableWatch: true });
    sse = connectSse(server.url);
    await sse.waitFor((e) => e.event === 'connected');

    for (let i = 0; i < 30; i++) {
      const broken = i % 2 === 0;
      repo.write('apps/backend/src/server.ts', `import express from 'express';
const app = express();
app.get('/api/users/:id', (req, res) => res.json({ id: req.params.id, ${broken ? 'name' : 'username'}: 'ada' }));
app.listen(3061);
`);
      await new Promise((r) => setTimeout(r, 25));
    }
    // Now test rapid alternating edits ending on `broken` (breakingChanges: 1), then revert cleanly (breakingChanges: 0)
    await new Promise((r) => setTimeout(r, 200));
    const midClean = await fetch(`${server.url}/api/changes`).then((r) => r.json());
    assert.equal(midClean.summary.breakingChanges, 0);

    for (let i = 0; i < 6; i++) {
      repo.write('apps/backend/src/server.ts', `import express from 'express';
const app = express();
app.get('/api/users/:id', (req, res) => res.json({ id: req.params.id, ${i % 2 === 0 ? 'username' : 'name'}: 'ada' }));
app.listen(3061);
`);
      await new Promise((r) => setTimeout(r, 20));
    }
    // Wait for `name` (i = 5 -> breaking) to arrive via SSE
    await sse.waitFor((e) => e.event === 'change-report' && e.data.report?.summary?.breakingChanges === 1);
    // Revert cleanly back to `username` and wait for SSE to clear warnings
    repo.write('apps/backend/src/server.ts', `import express from 'express';
const app = express();
app.get('/api/users/:id', (req, res) => res.json({ id: req.params.id, username: 'ada' }));
app.listen(3061);
`);
    await sse.waitFor((e) =>
      e.event === 'change-report' &&
      e.data.report?.summary?.breakingChanges === 0 &&
      e.data.report?.summary?.filesChanged === 0,
    );
    const settledClean = await fetch(`${server.url}/api/changes`).then((r) => r.json());
    assert.equal(settledClean.summary.breakingChanges, 0);

    const g = await fetch(`${server.url}/api/graph`).then((r) => r.json());
    const ids = new Set(g.nodes.map((n) => n.id));
    assert.equal(ids.size, g.nodes.length, 'must have zero duplicate node IDs');
  } finally {
    await sse?.close();
    await server?.close();
    store?.close();
    repo.cleanup();
  }
});

test('Issue 2 parity: check --json, ask, interactive chat, browser /api/assistant, and MCP agree before and after repair', async () => {
  const repo = makeRepo('weavex-parity-all-');
  let store;
  let server;
  try {
    writeThreeConsumerApp(repo, 'username');
    repo.commit('init');
    initStore(repo.dir);
    store = openStore(repo.dir);
    await sync(repo.dir, store, createWorktreeAnalyzer({ store }));

    // Break backend field
    repo.write('apps/backend/src/server.ts', `import express from 'express';
const app = express();
app.get('/api/users/:id', (req, res) => res.json({ id: req.params.id, name: 'ada' }));
app.listen(3061);
`);
    await sync(repo.dir, store, createWorktreeAnalyzer({ store }));

    const runCli = (...a) => execFileSync(process.execPath, [CLI_PATH, ...a], { cwd: repo.dir, encoding: 'utf8' });
    const checkJson = JSON.parse(runCli('check', '--json', repo.dir));
    assert.equal(checkJson.summary.breakingChanges, 1);

    const askOut = runCli('ask', 'What did I just break?');
    assert.match(askOut, /username/);
    assert.match(askOut, /\/api\/users\/:id/);
    assert.match(askOut, /ProfilePage\.tsx/);
    assert.match(askOut, /UserCard\.tsx/);
    assert.match(askOut, /AccountSettings\.tsx/);

    // Interactive chat multi-turn across an actual repair between turns!
    const mcpBrk = await executeMcpTool(repo.dir, 'get_breaking_changes', {});
    assert.equal(mcpBrk.breakingCount, 1);

    server = await startServer({ root: repo.dir, store, port: 0, openBrowser: false, enableWatch: false });
    const browserAns = await fetch(`${server.url}/api/assistant`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question: 'What did I just break?', revision: 'WORKTREE' }),
    }).then((r) => r.json());
    assert.match(browserAns.answer, /username/);
    assert.match(browserAns.answer, /ProfilePage\.tsx/);
    assert.match(browserAns.answer, /UserCard\.tsx/);
    assert.match(browserAns.answer, /AccountSettings\.tsx/);
    await server.close();
    server = null;

    // Interactive weavex chat across two turns: breaking -> repair -> resolved
    const chatChild = spawn(process.execPath, [CLI_PATH, 'chat', repo.dir], {
      cwd: repo.dir,
      env: { ...process.env, WEAVEX_AI_URL: '', WEAVEX_AI_MODEL: '', WEAVEX_AI_KEY: '' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let chatOut = '';
    chatChild.stdout.setEncoding('utf8');
    chatChild.stdout.on('data', (c) => { chatOut += c; });
    const waitChat = async (substr) => {
      const start = Date.now();
      while (Date.now() - start < 8000) {
        if (chatOut.includes(substr)) return;
        await new Promise((r) => setTimeout(r, 40));
      }
      throw new Error(`Timeout waiting for chat output "${substr}":\n${chatOut}`);
    };
    try {
      await waitChat('Ask about');
      chatChild.stdin.write('What did I just break?\n');
      await waitChat('ProfilePage.tsx');

      // Repair all 3 consumers WHILE interactive chat session stays open!
      repo.write('apps/frontend/src/ProfilePage.tsx', `import React from 'react';
export async function ProfilePage() { const r = await fetch('http://localhost:3061/api/users/1'); const d = await r.json(); return <h1>{d.name}</h1>; }
`);
      repo.write('apps/frontend/src/UserCard.tsx', `import React from 'react';
export async function UserCard() { const r = await fetch('http://localhost:3061/api/users/1'); const d = await r.json(); return <span>{d.name}</span>; }
`);
      repo.write('apps/frontend/src/AccountSettings.tsx', `import React from 'react';
export async function AccountSettings() { const r = await fetch('http://localhost:3061/api/users/1'); const { name } = await r.json(); return <label>{name}</label>; }
`);

      chatChild.stdin.write('Is the username incompatibility resolved?\n');
      await waitChat('Detected 0 breaking change(s)');
      chatChild.stdin.write('/exit\n');
    } finally {
      try { chatChild.kill(); } catch {}
    }
  } finally {
    await server?.close();
    store?.close();
    repo.cleanup();
  }
});

test('Issue 5 test-selector honesty: does not emit node --test for .tsx or unconfigured .ts files importing .tsx', () => {
  const files = {
    'apps/web/src/Comp.tsx': 'export function Comp() { return null; }\n',
    'tests/comp.test.tsx': "import { Comp } from '../apps/web/src/Comp.tsx';\n",
    'tests/comp-ts.test.ts': "import { Comp } from '../apps/web/src/Comp.tsx';\n",
    'tests/plain.test.mjs': "import test from 'node:test';\n",
  };
  const graph = {
    nodes: [
      { id: 'file:apps/web/src/Comp.tsx', type: 'file', file: 'apps/web/src/Comp.tsx', name: 'Comp.tsx' },
      { id: 'file:tests/comp.test.tsx', type: 'file', file: 'tests/comp.test.tsx', name: 'comp.test.tsx' },
      { id: 'file:tests/comp-ts.test.ts', type: 'file', file: 'tests/comp-ts.test.ts', name: 'comp-ts.test.ts' },
      { id: 'file:tests/plain.test.mjs', type: 'file', file: 'tests/plain.test.mjs', name: 'plain.test.mjs' },
    ],
    edges: [
      { source: 'file:tests/comp.test.tsx', target: 'file:apps/web/src/Comp.tsx', label: 'imports' },
      { source: 'file:tests/comp-ts.test.ts', target: 'file:apps/web/src/Comp.tsx', label: 'imports' },
      { source: 'file:tests/plain.test.mjs', target: 'file:apps/web/src/Comp.tsx', label: 'imports' },
    ],
    files: Object.fromEntries(Object.keys(files).map((k) => [k, k])),
  };
  const sel = selectAffectedTests({
    afterGraph: graph,
    changedNodeIds: ['file:apps/web/src/Comp.tsx'],
    changedFiles: ['apps/web/src/Comp.tsx'],
    files,
  });
  assert.equal(sel.totalFiles, 3);
  assert.equal(sel.tests.find((t) => t.file === 'tests/comp.test.tsx')?.runner, 'unconfigured');
  assert.equal(sel.tests.find((t) => t.file === 'tests/comp-ts.test.ts')?.runner, 'unconfigured');
  assert.equal(sel.commands.length, 1);
  assert.equal(sel.commands[0].command, 'node --test tests/plain.test.mjs');
});

test('Issue 7 incoming HEAD transition: preserves previousHead -> currentHead across git pull and subsequent worktree edits', async () => {
  const bareDir = mkdtempSync(join(tmpdir(), 'weavex-bare-'));
  const cloneA = mkdtempSync(join(tmpdir(), 'weavex-cloneA-'));
  const cloneB = mkdtempSync(join(tmpdir(), 'weavex-cloneB-'));
  const run = (cwd, bin, ...args) => execFileSync(bin, args, { cwd, encoding: 'utf8' });
  let storeA;
  let serverA;
  try {
    run(bareDir, 'git', 'init', '--bare', '-q');
    run(tmpdir(), 'git', 'clone', '-q', bareDir, cloneA);
    const writeA = (rel, d) => {
      const abs = join(cloneA, rel);
      mkdirSync(join(abs, '..'), { recursive: true });
      writeFileSync(abs, typeof d === 'string' ? d : JSON.stringify(d, null, 2));
    };
    writeA('package.json', { name: 'inc-demo', private: true, workspaces: ['apps/*'] });
    writeA('apps/api/package.json', { name: 'api', type: 'module', dependencies: { express: '4.19.0' } });
    writeA('apps/web/package.json', { name: 'web', type: 'module', dependencies: { react: '19.0.0' } });
    writeA('apps/api/src/server.ts', `import express from 'express';
const app = express();
app.get('/api/users/:id', (req, res) => res.json({ id: '1', username: 'ada' }));
app.listen(3071);
`);
    writeA('apps/web/src/View.tsx', `import React from 'react';
export async function View() { const r = await fetch('http://localhost:3071/api/users/1'); const d = await r.json(); return <b>{d.username}</b>; }
`);
    run(cloneA, 'git', 'add', '.');
    run(cloneA, 'git', '-c', 'user.name=A', '-c', 'user.email=a@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'base');
    run(cloneA, 'git', 'push', '-q', '-u', 'origin', 'HEAD');

    initStore(cloneA);
    storeA = openStore(cloneA);
    await sync(cloneA, storeA, createWorktreeAnalyzer({ store: storeA }));
    serverA = await startServer({ root: cloneA, store: storeA, port: 0, openBrowser: false, enableWatch: true });

    // Clone B commits & pushes breaking API change
    run(tmpdir(), 'git', 'clone', '-q', bareDir, cloneB);
    writeFileSync(join(cloneB, 'apps/api/src/server.ts'), `import express from 'express';
const app = express();
app.get('/api/users/:id', (req, res) => res.json({ id: '1', fullName: 'ada' }));
app.listen(3071);
`);
    run(cloneB, 'git', 'add', '.');
    run(cloneB, 'git', '-c', 'user.name=B', '-c', 'user.email=b@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'breaking backend push');
    run(cloneB, 'git', 'push', '-q', 'origin', 'HEAD');

    // Clone A pulls incoming commit
    run(cloneA, 'git', 'pull', '-q');
    // Trigger/wait sync update
    await sync(cloneA, storeA, createWorktreeAnalyzer({ store: storeA }));

    // Unrelated local worktree edit afterward must NOT overwrite incoming transition
    writeFileSync(join(cloneA, 'apps/web/src/View.tsx'), `// minor comment\nimport React from 'react';\nexport async function View() { const r = await fetch('http://localhost:3071/api/users/1'); const d = await r.json(); return <b>{d.username}</b>; }\n`);

    const incJson = JSON.parse(execFileSync(process.execPath, [CLI_PATH, 'check', '--incoming', '--json', cloneA], { cwd: cloneA, encoding: 'utf8' }));
    assert.ok(incJson.transition?.previousHead && incJson.transition?.currentHead);
    assert.equal(incJson.summary.breakingChanges, 1);

    const apiInc = await fetch(`${serverA.url}/api/changes?incoming=1`).then((r) => r.json());
    assert.equal(apiInc.summary.breakingChanges, 1);

    const askInc = execFileSync(process.execPath, [CLI_PATH, 'ask', 'What changed after my last Git pull?'], { cwd: cloneA, encoding: 'utf8' });
    assert.match(askInc, /HEAD transition/);
    assert.match(askInc, /username/);
  } finally {
    await serverA?.close();
    storeA?.close();
    rmSync(bareDir, { recursive: true, force: true });
    rmSync(cloneA, { recursive: true, force: true });
    rmSync(cloneB, { recursive: true, force: true });
  }
});
