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

  // Inspect packed manifest & tarball contents directly
  const tarEntries = execFileSync('tar', ['-tzf', tgzPath], { encoding: 'utf8' }).trim().split('\n');
  assert.ok(tarEntries.includes('package/bin/weavex.js'), 'tarball must contain package/bin/weavex.js');
  assert.ok(tarEntries.includes('package/explorer/dist/index.html'), 'tarball must contain bundled explorer/dist assets');
  for (const forbidden of ['package/landing-page/', 'package/.weavex/', 'package/test/', 'package/benchmarks/', 'package/explorer/src/']) {
    assert.ok(!tarEntries.some(e => e.startsWith(forbidden)), `tarball must exclude ${forbidden}`);
  }
  const packedPkg = JSON.parse(execFileSync('tar', ['-xOzf', tgzPath, 'package/package.json'], { encoding: 'utf8' }));
  assert.equal(packedPkg.bin?.weavex, 'bin/weavex.js', 'packed package.json must have normalized bin.weavex without leading ./');

  // 2. Install into isolated clean prefix directory (NO access to source repo's node_modules!)
  const installDir = path.join(tmp, 'clean-install');
  mkdirSync(installDir, { recursive: true });
  writeFileSync(path.join(installDir, 'package.json'), '{"name":"clean-consumer","private":true}\n');
  execFileSync('npm', ['install', '--no-audit', '--no-fund', tgzPath], { cwd: installDir, stdio: 'pipe' });

  const weavexBin = path.join(installDir, 'node_modules', '.bin', process.platform === 'win32' ? 'weavex.cmd' : 'weavex');
  assert.ok(existsSync(weavexBin), 'weavex CLI executable must be installed');

  // Verify global-style prefix install from tarball as well
  const globalPrefix = path.join(tmp, 'global-prefix');
  mkdirSync(globalPrefix, { recursive: true });
  execFileSync('npm', ['install', '--prefix', globalPrefix, '-g', '--no-audit', '--no-fund', tgzPath], { stdio: 'pipe' });
  const globalBin = process.platform === 'win32'
    ? path.join(globalPrefix, 'weavex.cmd')
    : path.join(globalPrefix, 'bin', 'weavex');
  assert.ok(existsSync(globalBin), 'global prefix install must create weavex executable');
  const globalHelpOut = execFileSync(globalBin, ['--help'], { cwd: tmp, encoding: 'utf8' });
  assert.match(globalHelpOut, /Weavex — local-first architecture intelligence/);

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

  // Verify basic CLI health commands before init
  const helpOut = runCli('--help');
  assert.match(helpOut, /Usage:\s+weavex init/);
  const doctorOut = runCli('doctor');
  assert.match(doctorOut, /Weavex diagnostics/);

  // Verify MCP setup & skill commands + pre-init MCP before running init
  const listOut = JSON.parse(runCli('mcp', 'list', '--json', projectDir));
  assert.ok(listOut.clients.some(c => c.id === 'codex') && listOut.clients.some(c => c.id === 'claude-code'));
  const dryInstall = runCli('mcp', 'install', projectDir, '--agent', 'cursor', '--scope', 'project', '--skills', 'yes', '--dry-run');
  assert.match(dryInstall, /Dry-run complete\. No files were modified/);
  const skillPrint = runCli('mcp', 'skills', 'print');
  assert.match(skillPrint, /get_weavex_status/);
  const preInitMcp = execFileSync(weavexBin, ['mcp', projectDir], {
    cwd: projectDir,
    input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n' +
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_weavex_status', arguments: {} } }) + '\n',
    encoding: 'utf8',
  });
  const mcpLines = preInitMcp.trim().split('\n').map(l => JSON.parse(l));
  assert.equal(mcpLines[0].result.serverInfo.name, 'weavex');
  assert.equal(JSON.parse(mcpLines[1].result.content[0].text).initialized, false);

  // Verify core CLI commands from isolated tarball install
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
  const headShort = execFileSync('git', ['rev-parse', '--short=7', 'HEAD'], { cwd: projectDir, encoding: 'utf8' }).trim();
  assert.match(histOut, /Weavex History/);
  assert.ok(histOut.includes(headShort), 'history output must include short commit SHA');
  assert.match(histOut, /\binit\b/);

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
