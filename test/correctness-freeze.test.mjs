import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chmod, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyze } from '../src/analyze.mjs';
import { computeAnalysisCapability, detectRuntimeCapabilities } from '../src/analysis-mode.mjs';
import { openStore, initStore } from '../src/store.mjs';
import { sync } from '../src/sync.mjs';
import { createWorktreeAnalyzer } from '../src/worktree.mjs';
import { programFor } from '../src/typescript.mjs';

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/cli.mjs');

async function makeGitRepo(files) {
  const dir = await mkdtemp(path.join(tmpdir(), 'weavex-freeze-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, content, 'utf8');
  }
  await execFileAsync('git', ['init'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  await execFileAsync('git', ['add', '.'], { cwd: dir });
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: dir });
  return dir;
}

const hasEdge = (g, src, label, dst) =>
  g.edges.some((e) => e.source === src && e.label === label && e.target === dst);

test('Issue 1 CLI: runtime capability changes invalidate cached WORKTREE snapshots while keeping valid AI summaries', async () => {
  const dir = await makeGitRepo({
    'main.py': 'def hello():\n    return 1\n',
  });
  let store;
  try {
    const noPyEnv = { ...process.env, WEAVEX_PYTHON_BIN: '/nonexistent/python' };
    delete noPyEnv.WEAVEX_ANALYSIS_MODE;
    delete noPyEnv.WEAVEX_DISABLE_PYRIGHT;

    // 1. Initialize with Python unavailable
    await execFileAsync(process.execPath, [CLI_PATH, 'init', dir], { env: noPyEnv });
    const { stdout: s1 } = await execFileAsync(process.execPath, [CLI_PATH, 'status', dir], { env: noPyEnv });
    assert.match(s1, /python=unavailable/);

    // Seed legacy obsolete enrichment fields to confirm compatibility + automatic stripping on reload/sync
    store = openStore(dir);
    const snap1 = store.load('WORKTREE');
    const helloNode = snap1.nodes.find((n) => n.id === 'function:main.py:hello');
    assert.ok(helloNode);
    helloNode.summary = 'Legacy summary.';
    helloNode.summaryDigest = 'legacy-digest';
    store.save('WORKTREE', snap1);
    store.close();
    store = undefined;

    // 2. Restore normal environment without editing files -> sync MUST invalidate & run Python
    const normalEnv = { ...process.env };
    delete normalEnv.WEAVEX_PYTHON_BIN;
    delete normalEnv.WEAVEX_ANALYSIS_MODE;
    delete normalEnv.WEAVEX_DISABLE_PYRIGHT;

    const caps = detectRuntimeCapabilities({ bypassCache: true });
    await execFileAsync(process.execPath, [CLI_PATH, 'sync', dir], { env: normalEnv });
    const { stdout: s2 } = await execFileAsync(process.execPath, [CLI_PATH, 'status', dir], { env: normalEnv });
    if (caps.pythonAvailable) {
      assert.match(s2, /python=active/);
      assert.match(s2, /pyright=not-needed/);
    } else {
      assert.match(s2, /python=unavailable/);
    }

    store = openStore(dir);
    const snap2 = store.load('WORKTREE');
    const helloAfter = snap2.nodes.find((n) => n.id === 'function:main.py:hello');
    assert.ok(helloAfter);
    assert.equal(helloAfter.summary, undefined);
    store.close();
    store = undefined;

    // 3. Disable Python again -> sync MUST reflect unavailable fallback cleanly
    await execFileAsync(process.execPath, [CLI_PATH, 'sync', dir], { env: noPyEnv });
    const { stdout: s3 } = await execFileAsync(process.execPath, [CLI_PATH, 'status', dir], { env: noPyEnv });
    assert.match(s3, /python=unavailable/);
  } finally {
    store?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Issue 1 programmatic & legacy/Pyright toggles: capability cache checks, JS-only skip, and no stale _python leak', async () => {
  const dir = await makeGitRepo({
    'channels.py': [
      'class Sms:',
      '    def send(self): return "sms"',
      'class Email:',
      '    def send(self): return "email"',
      'def make_sender() -> Sms:',
      '    return Sms()',
      'def notify():',
      '    s = make_sender()',
      '    return s.send()',
    ].join('\n'),
  });
  let store;
  const origDisablePyright = process.env.WEAVEX_DISABLE_PYRIGHT;
  try {
    initStore(dir);
    store = openStore(dir);

    // Confirm JS-only capability check does not invoke Python runtime probe unnecessarily
    const jsCap = computeAnalysisCapability({ 'index.ts': 'export const x = 1;' }, {
      analysisMode: 'auto',
      pythonBin: '/nonexistent/python',
    });
    assert.equal(jsCap.hasPython, false);
    assert.equal(jsCap.runtime, null);

    // Simulated legacy WORKTREE snapshot without capabilityKey must invalidate cleanly without crashing
    const legacyWorktree = createWorktreeAnalyzer({ store, analysisMode: 'auto', pythonBin: '/nonexistent/python' });
    const gMissing = await sync(dir, store, legacyWorktree);
    assert.equal(gMissing.analysis.engines.python, 'unavailable');
    assert.ok(gMissing.analysis.capabilityKey);

    const stripped = structuredClone(gMissing);
    delete stripped.analysis.capabilityKey;
    store.save('WORKTREE', stripped);

    const gUpgraded = await sync(dir, store, legacyWorktree);
    assert.ok(gUpgraded.analysis.capabilityKey);

    // Toggling WEAVEX_DISABLE_PYRIGHT invalidates Pyright results & status cleanly
    const caps = detectRuntimeCapabilities({ bypassCache: true });
    if (caps.pythonAvailable && caps.pyrightInstalled) {
      delete process.env.WEAVEX_DISABLE_PYRIGHT;
      const analyzerWithPy = createWorktreeAnalyzer({ store, analysisMode: 'auto' });
      const gWithPyright = await sync(dir, store, analyzerWithPy);
      assert.equal(gWithPyright.analysis.engines.pyright, 'active');
      assert.ok(hasEdge(gWithPyright, 'function:channels.py:notify', 'calls', 'function:channels.py:Sms.send'));

      process.env.WEAVEX_DISABLE_PYRIGHT = '1';
      const gDisabled = await sync(dir, store, analyzerWithPy);
      assert.equal(gDisabled.analysis.engines.pyright, 'disabled');
      assert.ok(!hasEdge(gDisabled, 'function:channels.py:notify', 'calls', 'function:channels.py:Sms.send'));

      // Direct in-memory analyze(): verify same capabilities reuse _python while changed capabilities do not leak
      const pyFiles = { 'channels.py': await (await import('node:fs/promises')).readFile(path.join(dir, 'channels.py'), 'utf8') };
      const memA = await analyze(pyFiles, null, null, { analysisMode: 'auto' }); // Pyright disabled
      assert.equal(memA.analysis.engines.pyright, 'disabled');
      delete process.env.WEAVEX_DISABLE_PYRIGHT;
      const memB = await analyze(pyFiles, memA, null, { analysisMode: 'auto' });
      assert.equal(memB.analysis.engines.pyright, 'active');
      assert.ok(hasEdge(memB, 'function:channels.py:notify', 'calls', 'function:channels.py:Sms.send'));
    }
  } finally {
    if (origDisablePyright === undefined) delete process.env.WEAVEX_DISABLE_PYRIGHT;
    else process.env.WEAVEX_DISABLE_PYRIGHT = origDisablePyright;
    store?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Issue 2: WEAVEX_ANALYSIS_MODE, CLI override precedence, default restoration, and all 6 mode transitions', async () => {
  const dir = await makeGitRepo({
    'types.ts': 'export interface Shape { area(): number }\nexport class Box implements Shape { area() { return 1; } }\n',
    'app.ts': "import { Box } from './types';\nexport function run(b: Box) { return b.area(); }\n",
  });
  let store;
  try {
    const cleanEnv = { ...process.env };
    delete cleanEnv.WEAVEX_ANALYSIS_MODE;
    delete cleanEnv.WEAVEX_PYTHON_BIN;

    await execFileAsync(process.execPath, [CLI_PATH, 'init', dir, '--analysis', 'full'], { env: cleanEnv });
    store = openStore(dir);
    let snap = store.load('WORKTREE');
    assert.equal(snap.analysis.mode, 'full');
    assert.ok(snap.nodes.some((n) => n.type === 'interface' && n.name === 'Shape'));
    assert.ok(hasEdge(snap, 'function:app.ts:run', 'calls', 'function:types.ts:Box.area'));
    store.close();
    store = undefined;

    // 1. Environment switch full -> structural MUST invalidate & remove semantic-only edges (e.g. semantic TS typed param/implements)
    const structEnv = { ...cleanEnv, WEAVEX_ANALYSIS_MODE: 'structural' };
    await execFileAsync(process.execPath, [CLI_PATH, 'sync', dir], { env: structEnv });
    const { stdout: statusStruct } = await execFileAsync(process.execPath, [CLI_PATH, 'status', dir], { env: cleanEnv });
    assert.match(statusStruct, /Analysis mode:\s*structural/);
    assert.match(statusStruct, /typescript=skipped/);

    store = openStore(dir);
    snap = store.load('WORKTREE');
    assert.equal(snap.analysis.mode, 'structural');
    assert.ok(!hasEdge(snap, 'function:app.ts:run', 'calls', 'function:types.ts:Box.area'),
      'structural mode must not keep stale TS TypeChecker typed-parameter call edges');
    store.close();
    store = undefined;

    // 2. Explicit --analysis flag overrides WEAVEX_ANALYSIS_MODE (`--analysis auto` overrides WEAVEX_ANALYSIS_MODE=structural)
    await execFileAsync(process.execPath, [CLI_PATH, 'sync', dir, '--analysis', 'auto'], { env: structEnv });
    store = openStore(dir);
    snap = store.load('WORKTREE');
    assert.equal(snap.analysis.mode, 'auto');
    assert.ok(hasEdge(snap, 'function:app.ts:run', 'calls', 'function:types.ts:Box.area'));
    store.close();
    store = undefined;

    // 3. Removing WEAVEX_ANALYSIS_MODE restores auto even if previous persisted was structural
    await execFileAsync(process.execPath, [CLI_PATH, 'sync', dir], { env: structEnv });
    await execFileAsync(process.execPath, [CLI_PATH, 'sync', dir], { env: cleanEnv });
    store = openStore(dir);
    snap = store.load('WORKTREE');
    assert.equal(snap.analysis.mode, 'auto');

    // 4. Verify all 6 transitions + repeated same-mode cache reuse cleanly via sync()
    const transitions = [
      ['structural', 'auto'],
      ['auto', 'structural'],
      ['structural', 'full'],
      ['full', 'structural'],
      ['structural', 'auto'],
      ['auto', 'full'],
      ['full', 'auto'],
    ];
    for (const [fromMode, toMode] of transitions) {
      const a1 = createWorktreeAnalyzer({ store, analysisMode: fromMode });
      const g1 = await sync(dir, store, a1);
      assert.equal(g1.analysis.mode, fromMode);

      const a2 = createWorktreeAnalyzer({ store, analysisMode: toMode });
      const g2 = await sync(dir, store, a2);
      assert.equal(g2.analysis.mode, toMode);

      // Repeated sync in identical mode must hit persisted cache without calling analyze again
      let calls = 0;
      const spyAnalyzer = async (files, prev, onS) => {
        calls++;
        return a2(files, prev, onS);
      };
      spyAnalyzer.pipelineVersion = a2.pipelineVersion;
      spyAnalyzer.analysisMode = toMode;
      spyAnalyzer.supportsAnalysisCapability = true;
      const gCached = await sync(dir, store, spyAnalyzer);
      assert.equal(calls, 0, `expected cached WORKTREE reuse for repeated ${toMode}`);
      assert.equal(gCached.analysis.mode, toMode);
    }

    // Invalid CLI and env analysis modes produce helpful errors
    await assert.rejects(
      () => execFileAsync(process.execPath, [CLI_PATH, 'sync', dir, '--analysis']),
      /--analysis requires/,
    );
    await assert.rejects(
      () => execFileAsync(process.execPath, [CLI_PATH, 'sync', dir], { env: { ...cleanEnv, WEAVEX_ANALYSIS_MODE: 'bogus' } }),
      /Invalid analysis mode/,
    );
  } finally {
    store?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Issue 3: accurate engine status reporting for Python, Pyright (not-needed/disabled/failed/active), and unsupported Python versions', async () => {
  // 1. Reject unsupported Python 2.7 and invalid --version executable output cleanly
  const binDir = await mkdtemp(path.join(tmpdir(), 'weavex-fake-py-'));
  try {
    const py2 = path.join(binDir, 'python2');
    await writeFile(py2, '#!/bin/sh\necho "Python 2.7.18"\n', 'utf8');
    await chmod(py2, 0o755);
    const capPy2 = detectRuntimeCapabilities({ pythonBin: py2, bypassCache: true });
    assert.equal(capPy2.pythonAvailable, false);
    assert.match(capPy2.pythonUnavailableReason, /requires Python >= 3\.8/);

    const garbage = path.join(binDir, 'garbage-bin');
    await writeFile(garbage, '#!/bin/sh\necho "hello world"\n', 'utf8');
    await chmod(garbage, 0o755);
    const capGarbage = detectRuntimeCapabilities({ pythonBin: garbage, bypassCache: true });
    assert.equal(capGarbage.pythonAvailable, false);
    assert.match(capGarbage.pythonUnavailableReason, /Invalid Python --version/);

    // 2. Crashing Python 3 binary (valid --version, non-zero execution exit) -> pythonStatus = 'failed', preserves structural graph
    const crashPy = path.join(binDir, 'crash-py3');
    await writeFile(crashPy, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "Python 3.12.1"; exit 0; fi\nexit 2\n', 'utf8');
    await chmod(crashPy, 0o755);
    const gCrash = await analyze({ 'app.py': 'def hi():\n    return 1\n' }, null, null, {
      analysisMode: 'auto',
      pythonBin: crashPy,
    });
    assert.equal(gCrash.analysis.engines.python, 'failed');
    assert.equal(gCrash.analysis.engines.pyright, 'unavailable');
    assert.ok(gCrash.nodes.some((n) => n.id === 'function:app.py:hi'));
    assert.ok(gCrash.diagnostics.some((d) => d.kind === 'engine-fallback' && d.engine === 'python'));
  } finally {
    await rm(binDir, { recursive: true, force: true });
  }

  // 3. JavaScript-only repository -> python='not-needed', pyright='not-needed'
  const jsOnly = await analyze({ 'index.ts': 'export const ok = () => 1;\n' }, null, null, { analysisMode: 'auto' });
  assert.equal(jsOnly.analysis.engines.typescript, 'active');
  assert.equal(jsOnly.analysis.engines.python, 'not-needed');
  assert.equal(jsOnly.analysis.engines.pyright, 'not-needed');

  // 4. Structural mode on polyglot repo -> all semantic engines 'skipped', never builds ts.Program
  const polyStruct = await analyze({ 'a.ts': 'export const a = 1;\n', 'b.py': 'def b():\n    return 1\n' }, null, null, { analysisMode: 'structural' });
  assert.equal(programFor(polyStruct), undefined);
  assert.equal(polyStruct.analysis.engines.structural, 'tree-sitter');
  assert.equal(polyStruct.analysis.engines.typescript, 'skipped');
  assert.equal(polyStruct.analysis.engines.python, 'skipped');
  assert.equal(polyStruct.analysis.engines.pyright, 'skipped');

  // 5. Python available with NO Pyright queries -> python='active', pyright='not-needed', NO fallback warnings
  const origDisable = process.env.WEAVEX_DISABLE_PYRIGHT;
  try {
    delete process.env.WEAVEX_DISABLE_PYRIGHT;
    const caps = detectRuntimeCapabilities({ bypassCache: true });
    if (caps.pythonAvailable) {
      const simplePy = await analyze({ 'simple.py': 'def hello():\n    return 1\n' }, null, null, { analysisMode: 'auto' });
      assert.equal(simplePy.analysis.engines.python, 'active');
      assert.equal(simplePy.analysis.engines.pyright, 'not-needed');
      assert.equal(simplePy.analysis.fallbackReasons.length, 0);
    }
  } finally {
    if (origDisable === undefined) delete process.env.WEAVEX_DISABLE_PYRIGHT;
    else process.env.WEAVEX_DISABLE_PYRIGHT = origDisable;
  }
});
