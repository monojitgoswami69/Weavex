#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const HERE = path.dirname(new URL(import.meta.url).pathname);
const REPO_ROOT = path.resolve(HERE, '../..');

const tmp = mkdtempSync(path.join(tmpdir(), 'weavex-pkg-verify-'));
try {
  // 1. Pack tarball from source repo
  const tgzName = execFileSync('npm', ['pack', '--pack-destination', tmp], { cwd: REPO_ROOT, encoding: 'utf8' }).trim().split('\n').pop();
  const tgzPath = path.join(tmp, tgzName);
  assert.ok(existsSync(tgzPath), 'tarball must exist');

  // 2. Install into isolated clean prefix directory (NO access to source repo's node_modules!)
  const installDir = path.join(tmp, 'clean-install');
  mkdirSync(installDir, { recursive: true });
  writeFileSync(path.join(installDir, 'package.json'), '{"name":"clean-consumer","private":true}\n');
  execFileSync('npm', ['install', '--no-audit', '--no-fund', tgzPath], { cwd: installDir, stdio: 'pipe' });

  const weavexBin = path.join(installDir, 'node_modules', '.bin', 'weavex');
  assert.ok(existsSync(weavexBin), 'weavex CLI executable must be installed');

  // 3. Create clean user project git repository
  const projectDir = path.join(tmp, 'user-project');
  mkdirSync(projectDir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: projectDir });
  writeFileSync(path.join(projectDir, 'server.js'), `
const express = require('express');
const app = express();
function listUsers(req, res) { return res.json([]); }
app.get('/api/users', listUsers);
`);
  writeFileSync(path.join(projectDir, 'worker.py'), `
def fetch_data():
    return 1
class Job:
    def run(self):
        return self.step()
    def step(self):
        return fetch_data()
`);

  const runCli = (...args) => execFileSync(weavexBin, args, { cwd: projectDir, encoding: 'utf8' });

  // Verify all CLI commands from isolated tarball install
  const initOut = runCli('init');
  assert.match(initOut, /Initialized Weavex/);

  const statusOut = runCli('status');
  assert.match(statusOut, /Weavex is initialized/);

  const syncOut = runCli('sync');
  assert.match(syncOut, /Indexed \d+ nodes/);

  const impactOut = runCli('impact', 'listUsers', '--json');
  const impactParsed = JSON.parse(impactOut);
  assert.ok(impactParsed.results.some(r => r.name.includes('/api/users') || r.path.some(p => p.includes('%2Fapi%2Fusers'))));

  execFileSync('git', ['add', 'server.js', 'worker.py'], { cwd: projectDir });
  execFileSync('git', ['-c', 'user.name=Verify', '-c', 'user.email=verify@example.test', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'init'], { cwd: projectDir });
  const histOut = runCli('history', '1');
  assert.equal(histOut.trim().length, 40);

  // 4. Verify weavex serve starts cleanly with bundled explorer/dist assets
  const { spawn } = await import('node:child_process');
  const srvProc = spawn(weavexBin, ['serve', '--port', '0', '--no-open'], { cwd: projectDir, stdio: ['ignore', 'pipe', 'pipe'] });
  const url = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('weavex serve startup timed out')), 8000);
    let buf = '';
    srvProc.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const m = buf.match(/http:\/\/127\.0\.0\.1:\d+/);
      if (m) { clearTimeout(timer); resolve(m[0]); }
    });
    srvProc.on('exit', (code) => { clearTimeout(timer); reject(new Error(`weavex serve exited early (${code}): ${buf}`)); });
  });

  const health = await (await fetch(`${url}/api/health`)).json();
  assert.equal(health.ok, true);
  const html = await (await fetch(`${url}/`)).text();
  assert.match(html, /Weavex/i);
  assert.ok(!html.includes('run build:explorer'), 'must serve prebuilt explorer/dist assets');

  srvProc.kill('SIGINT');
  await new Promise(res => srvProc.once('exit', res));

  console.log(JSON.stringify({ ok: true, tarball: tgzName, serveUrl: url, impactResults: impactParsed.count }));
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
