import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { initStore, openStore } from '../src/store.mjs';
import { formatChangeReportText } from '../src/change-intelligence.mjs';
import { createFormatter, formatCount } from '../src/term.mjs';

const cli = new URL('../src/cli.mjs', import.meta.url).pathname;
const run = (root, ...args) => execFileSync(process.execPath, [cli, ...args], {
  cwd: root,
  encoding: 'utf8',
  env: { ...process.env, TERM: 'xterm-256color' },
  stdio: ['ignore', 'pipe', 'pipe'],
});

const ANSI_RE = /\x1b\[[0-9;]*m/;

test('CLI initializes, reports status, syncs, queries impact and saves history without ANSI when non-TTY', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'weavex-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: root });
  writeFileSync(join(root, 'app.js'), 'function target() {}\nfunction caller() { target(); }\n');

  const initOut = run(root, 'init', root);
  assert.match(initOut, /Initialized Weavex/);
  assert.match(initOut, /Indexed 1 file · 4 nodes · 4 edges in \d+(?:ms|\.\d{2}s)/);
  assert.equal(ANSI_RE.test(initOut), false);

  const statusOut = run(root, 'status', root);
  assert.match(statusOut, /Weavex is initialized/);
  assert.match(statusOut, /Project:\s+/);
  assert.match(statusOut, /4 nodes, 4 edges in WORKTREE/);
  assert.match(statusOut, /Files:\s+1 indexed/);
  assert.equal(ANSI_RE.test(statusOut), false);

  const syncOut = run(root, 'sync', root);
  assert.match(syncOut, /Indexed 4 nodes and 4 edges/);
  assert.equal(ANSI_RE.test(syncOut), false);

  assert.match(run(root, 'impact', 'target'), /caller \(app\.js:2\)/);

  execFileSync('git', ['add', 'app.js'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=Weavex Test', '-c', 'user.email=weavex@example.test', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'initial'], { cwd: root });
  const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  const shortRev = revision.slice(0, 7);

  const histOut = run(root, 'history', '1', root);
  assert.match(histOut, /Weavex History \(1 commit\)/);
  assert.ok(histOut.includes(shortRev), 'history must display short commit ID');
  assert.ok(!histOut.includes(revision), 'history must not dump unlabeled full 40-char hash');
  assert.match(histOut, /initial/);
  assert.match(histOut, /\[HEAD/);
  assert.equal(ANSI_RE.test(histOut), false);

  const histJson = JSON.parse(run(root, 'history', '1', root, '--json'));
  assert.equal(histJson.revisions[0].revision, revision);

  assert.match(run(root, 'impact', 'target', '--revision', revision), /caller \(app\.js:2\)/);
});

test('status summarizes info parser recovery by default, shows readable details with --verbose, and preserves warnings', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'weavex-status-diag-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: root });
  writeFileSync(join(root, 'index.js'), 'export const ok = 1;\n');
  initStore(root);
  const store = openStore(root);
  const recovered = Array.from({ length: 12 }, (_, i) => ({
    file: `src/page-${i + 1}.tsx`,
    line: 10 + i,
    column: 4,
    kind: 'recovered',
    severity: 'info',
    engine: 'typescript-fallback',
    grammarErrors: 2,
    recoveredDefinitions: 3,
    recoveredImports: 1,
    message: 'Tree-sitter grammar failed; syntax verified and AST recovered via TypeScript parser',
  }));
  store.save('WORKTREE', {
    schemaVersion: 1,
    nodes: Array.from({ length: 1234 }, (_, i) => ({
      id: `function:src/f.ts:fn${i}`,
      name: `fn${i}`,
      type: i < 2 ? 'application' : 'function',
      file: 'src/f.ts',
      line: i + 1,
    })),
    edges: Array.from({ length: 2500 }, (_, i) => ({
      source: 'function:src/f.ts:fn0',
      target: `function:src/f.ts:fn${(i % 100) + 1}`,
      label: 'calls',
    })),
    files: { 'index.js': 'hash' },
    unresolved: [],
    diagnostics: [
      ...recovered,
      { file: 'src/broken.py', line: 9, severity: 'warning', message: 'Syntax error in helper module' },
    ],
    stats: { nodesByType: { function: 1232, application: 2 } },
    analysis: { mode: 'auto', engines: { structural: 'tree-sitter', typescript: 'active' } },
  });
  store.close();

  const defaultOut = run(root, 'status', root);
  assert.match(defaultOut, /1,234 nodes, 2,500 edges in WORKTREE/);
  assert.match(defaultOut, /12 files used TypeScript parser recovery/);
  assert.match(defaultOut, /Warnings \(1\)/);
  assert.match(defaultOut, /src\/broken\.py:9\s+Syntax error in helper module/);
  assert.ok(!defaultOut.includes('"kind":"recovered"'), 'default status must not dump raw diagnostic JSON');
  assert.ok(!defaultOut.includes('Node types'), 'default status must hide node-type breakdown');

  const verboseOut = run(root, 'status', root, '--verbose');
  assert.match(verboseOut, /Node types/);
  assert.match(verboseOut, /function\s+1,232/);
  assert.match(verboseOut, /Parser recovery \(12 files\)/);
  assert.match(verboseOut, /src\/page-1\.tsx:10\s+TypeScript fallback/);
  assert.match(verboseOut, /Warnings \(1\)/);
  assert.ok(!verboseOut.includes('"kind":"recovered"'), 'verbose status must format diagnostics cleanly without raw JSON');
});

test('formatChangeReportText highlights BLOCKED vs PASSED, summarizes large consumer lists, and preserves --explain detail', () => {
  const consumers = Array.from({ length: 12 }, (_, i) => ({
    file: `src/routes/r${i}.ts`,
    name: `handler${i}`,
    line: i + 2,
    field: 'email',
  }));
  const blockingReport = {
    version: 1,
    base: 'HEAD',
    target: 'INDEX',
    summary: { filesChanged: 1, symbolsChanged: 1, affectedServices: 2, breakingChanges: 1 },
    findings: [{
      severity: 'HIGH',
      title: 'Removed export "getAuthUser" from src/auth.ts with surviving import(s)',
      explanation: '12 consumers still import getAuthUser from src/auth.ts.',
      remediation: 'Restore getAuthUser or migrate callers.',
      consumers,
    }],
    affectedTests: { totalFiles: 0, tests: [], commands: [] },
  };

  const compact = formatChangeReportText(blockingReport, { explain: false, strict: true, color: false });
  assert.match(compact, /BLOCKED \(1 breaking finding\)/);
  assert.match(compact, /HIGH RISK/);
  assert.match(compact, /Affected consumers \(12\)/);
  assert.match(compact, /\+9 more affected references \(--explain for full list\)/);
  assert.ok(!compact.includes('src/routes/r11.ts'), 'default check output should not dump all 12 consumers');

  const explained = formatChangeReportText(blockingReport, { explain: true, strict: true, color: false });
  assert.match(explained, /12 consumers still import getAuthUser/);
  assert.match(explained, /src\/routes\/r11\.ts:13/);
  assert.match(explained, /Remediation:\s+Restore getAuthUser/);

  const passReport = {
    version: 1,
    base: 'HEAD',
    target: 'INDEX',
    summary: { filesChanged: 1, symbolsChanged: 1, affectedServices: 0, breakingChanges: 0 },
    findings: [],
    affectedTests: { totalFiles: 0, tests: [], commands: [] },
  };
  const passed = formatChangeReportText(passReport, { strict: true, color: false });
  assert.match(passed, /PASSED/);
  assert.match(passed, /No breaking changes detected/);
});

test('terminal formatter enables color only on interactive TTY without NO_COLOR and supports ASCII fallback', (t) => {
  const fakeTty = { isTTY: true };
  const fakePipe = { isTTY: false };

  const colored = createFormatter({ stream: fakeTty, env: {} });
  assert.equal(colored.useColor, true);
  assert.equal(ANSI_RE.test(colored.ok('ok')), true);

  const noColor = createFormatter({ stream: fakeTty, env: { NO_COLOR: '1' } });
  assert.equal(noColor.useColor, false);
  assert.equal(ANSI_RE.test(noColor.ok('ok')), false);

  const piped = createFormatter({ stream: fakePipe, env: {} });
  assert.equal(piped.useColor, false);
  assert.equal(ANSI_RE.test(piped.heading('Weavex')), false);

  const plain = createFormatter({ stream: fakePipe, env: { WEAVEX_PLAIN: '1' } });
  assert.equal(plain.useUnicode, false);
  assert.equal(plain.sym.ok, '[OK]');
  assert.equal(formatCount(11097), '11,097');

  // Verify actual child process NO_COLOR behavior on `doctor`
  const doctorPlain = execFileSync(process.execPath, [cli, 'doctor'], {
    cwd: tmpdir(),
    env: { ...process.env, NO_COLOR: '1', WEAVEX_PLAIN: '1' },
    encoding: 'utf8',
  });
  assert.equal(ANSI_RE.test(doctorPlain), false);
  assert.match(doctorPlain, /\[OK\] tree-sitter \(WASM\): available/);

  // Verify real PTY child process emits ANSI escapes unless NO_COLOR=1 is set
  const pythonCheck = spawnSync('python3', ['-c', `
import os, pty, select, subprocess, sys
def run_pty(extra_env):
    master, slave = pty.openpty()
    # Strip inherited NO_COLOR/WEAVEX_PLAIN so the "color" case is not suppressed by the
    # ambient environment (CI sets NO_COLOR=1 globally for the test step).
    env = {k: v for k, v in os.environ.items() if k not in ("NO_COLOR", "WEAVEX_PLAIN")}
    env.update(extra_env)
    proc = subprocess.Popen([sys.argv[1], sys.argv[2], "doctor"], stdin=slave, stdout=slave, stderr=slave, env=env)
    os.close(slave)
    chunks = []
    while True:
        r, _, _ = select.select([master], [], [], 2.0)
        if not r:
            break
        try:
            data = os.read(master, 4096)
        except OSError:
            break
        if not data:
            break
        chunks.append(data)
    os.close(master)
    proc.wait(timeout=5)
    return b"".join(chunks).decode("utf-8", "replace")

out_color = run_pty({"TERM": "xterm-256color"})
out_nocolor = run_pty({"TERM": "xterm-256color", "NO_COLOR": "1"})
assert "\\x1b[" in out_color, "Expected ANSI escape codes on TTY"
assert "\\x1b[" not in out_nocolor, "Expected NO_COLOR=1 to suppress ANSI on TTY"
`, process.execPath, cli], { encoding: 'utf8' });
  if (pythonCheck.error && pythonCheck.error.code === 'ENOENT') return;
  assert.equal(pythonCheck.status, 0, pythonCheck.stderr || 'PTY check failed');
});

test('centralized formatter starts human output with one blank line and eliminates duplicate blank lines', () => {
  const chunks = [];
  const f = createFormatter({ color: false, unicode: true, write: (s) => chunks.push(s) });
  f.blank();
  f.print('\n\nFirst heading\n\n\nBody A\n\n');
  f.blank();
  f.blank();
  f.print(['', 'Second section', '', '', 'Body B', '']);
  f.blank();

  const combined = chunks.join('');
  assert.equal(combined, '\nFirst heading\n\nBody A\n\nSecond section\n\nBody B\n');
  assert.ok(combined.startsWith('\n') && !combined.startsWith('\n\n'));
  assert.ok(combined.endsWith('\n') && !combined.endsWith('\n\n'));
  assert.equal(/\n{3,}/.test(combined), false);
});

test('consecutive human CLI commands frame cleanly and JSON/machine-readable output stays unmodified', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'weavex-framing-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: root });
  writeFileSync(join(root, 'app.js'), 'export function ping() { return 1; }\nexport function caller() { return ping(); }\n');
  execFileSync('git', ['add', 'app.js'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@e.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'init'], { cwd: root });

  const humanOutputs = [
    run(root, '--help'),
    run(root, 'doctor', root),
    run(root, 'init', root),
    run(root, 'status', root),
    run(root, 'history', '1', root),
    run(root, 'guard', 'status', root),
    run(root, 'check', root, '--staged', '--strict'),
    run(root, 'mcp', 'list', root),
    run(root, 'mcp', 'skills', 'list', root),
  ];

  for (const out of humanOutputs) {
    assert.ok(out.startsWith('\n'), `expected leading blank line in: ${JSON.stringify(out.slice(0, 30))}`);
    assert.ok(!out.startsWith('\n\n'), `expected no duplicate leading blank lines in: ${JSON.stringify(out.slice(0, 30))}`);
    assert.ok(out.endsWith('\n'), `expected trailing newline in: ${JSON.stringify(out.slice(-30))}`);
    assert.ok(!out.endsWith('\n\n'), `expected no duplicate trailing blank lines in: ${JSON.stringify(out.slice(-30))}`);
    assert.equal(/\n{3,}/.test(out), false, `expected no triple-newline gaps in: ${JSON.stringify(out)}`);
  }

  // Help, doctor, and status omit removed built-in AI/chat and legacy integration commands
  assert.doesNotMatch(humanOutputs[0], /\bweavex\s+(?:ask|chat|integrations|skills)\b/);
  assert.match(humanOutputs[0], /\bweavex\s+mcp\b/);
  assert.match(humanOutputs[0], /\bweavex\s+mcp\s+install\b/);
  assert.doesNotMatch(humanOutputs[1], /on-demand AI chat|WEAVEX_AI|integrations setup/i);
  assert.doesNotMatch(humanOutputs[3], /Chat provider/i);

  // Simulated consecutive terminal transcript: prompt line + command output for each step
  const transcript = [
    `$ weavex doctor\n${humanOutputs[1]}`,
    `$ weavex status\n${humanOutputs[3]}`,
    `$ weavex history 1\n${humanOutputs[4]}`,
  ].join('');
  assert.match(transcript, /\$ weavex doctor\n\n◆ Weavex diagnostics/);
  assert.match(transcript, /\n\$ weavex status\n\n◆ Weavex is initialized/);
  assert.match(transcript, /\n\$ weavex history 1\n\n◆ Weavex History/);
  assert.equal(/\n{3,}/.test(transcript), false);

  // Machine-readable JSON & raw outputs must NOT gain a leading blank line
  const jsonOutputs = [
    run(root, 'history', '1', root, '--json'),
    run(root, 'impact', 'ping', '--json'),
    run(root, 'check', root, '--staged', '--json'),
    run(root, 'guard', 'status', root, '--json'),
    run(root, 'test', root, '--staged', '--json'),
    run(root, 'mcp', 'list', root, '--json'),
    run(root, 'mcp', 'skills', 'list', root, '--json'),
  ];
  for (const raw of jsonOutputs) {
    assert.equal(raw.startsWith('\n'), false, `JSON output must not start with a blank line: ${JSON.stringify(raw.slice(0, 20))}`);
    assert.ok(raw.startsWith('{'), 'JSON output must start directly with "{"');
    assert.doesNotThrow(() => JSON.parse(raw));
  }

  const skillMarkdown = run(root, 'mcp', 'skills', 'print');
  assert.equal(skillMarkdown.startsWith('\n'), false, 'skills print markdown must not add leading blank line');
  assert.ok(skillMarkdown.startsWith('---'), 'skills print markdown should start directly with frontmatter');

  const mcpOut = execFileSync(process.execPath, [cli, 'mcp', root], {
    cwd: root,
    input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n',
    encoding: 'utf8',
  });
  assert.equal(mcpOut.startsWith('\n'), false, 'mcp output must not add leading blank line');
  assert.ok(mcpOut.startsWith('{'), 'mcp stdout must emit strict NDJSON');
  assert.doesNotThrow(() => JSON.parse(mcpOut.trim()));
});

test('watch stays active and closes cleanly on Ctrl-C', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'weavex-watch-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: root });
  writeFileSync(join(root, 'app.js'), 'const ready = true;\n');
  run(root, 'init', root);

  const child = spawn(process.execPath, [cli, 'watch', root], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  await Promise.race([
    new Promise((resolve) => child.stdout.once('data', resolve)),
    delay(3000).then(() => { throw new Error('watch did not report its initial snapshot'); }),
  ]);
  child.kill('SIGINT');
  const result = await Promise.race([exited, delay(3000).then(() => null)]);
  if (!result) child.kill('SIGKILL');
  assert.deepEqual(result, { code: 0, signal: null });
});
