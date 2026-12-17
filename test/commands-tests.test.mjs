/**
 * Unit tests for src/commands/tests.mjs using a mock command ctx.
 * No real graph/git/MCP execution: executeMcpTool returns canned results.
 * process.exitCode is saved/restored around every test to avoid leaking state.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { run } from '../src/commands/tests.mjs';

// --- mock helpers -----------------------------------------------------------

const SYM = { dot: '|', info: '[INFO]', fail: '[FAIL]', ok: '[OK]', warn: '[WARN]', check: '+', arrow: '->' };

function makeFmt() {
  const printed = [];
  const pass = (s) => String(s);
  const fmt = {
    heading: pass,
    bold: pass,
    dim: pass,
    cmd: pass,
    sym: SYM,
    print: (lines) => { for (const l of Array.isArray(lines) ? lines : [lines]) printed.push(String(l)); },
    blank: () => {},
  };
  return { fmt, printed };
}

function makeCtx({ args = [], flags = {}, responses = {}, asJson = false } = {}) {
  const { fmt, printed } = makeFmt();
  const calls = [];
  const ctx = {
    root: '/repo',
    args,
    positional: [],
    flagValue: (name) => flags[name],
    fmt,
    asJson,
    executeMcpTool: async (root, name, toolArgs) => {
      calls.push({ root, name, args: toolArgs });
      const resp = responses[name];
      if (typeof resp === 'function') return resp(toolArgs);
      if (resp === undefined) return { error: `unexpected tool call: ${name}` };
      return resp;
    },
    openStore: () => { throw new Error('openStore must not be used by command modules'); },
    resolve: (p) => p,
  };
  return { ctx, printed, calls };
}

async function captureLog(fn) {
  const original = console.log;
  const logs = [];
  console.log = (...a) => { logs.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')); };
  try { return { logs, result: await fn() }; }
  finally { console.log = original; }
}

// Save/restore process.exitCode around every test so state never leaks.
function guarded(name, fn) {
  test(name, async (t) => {
    const previous = process.exitCode;
    try { await fn(t); }
    finally { process.exitCode = previous; }
  });
}

// --- canned get_affected_tests / verify_change results ----------------------

const COMMAND = 'node --test test/api.test.mjs test/util.test.mjs';

const affectedResult = {
  base: 'HEAD',
  target: 'WORKTREE',
  totalFiles: 2,
  tests: [
    { file: 'test/api.test.mjs', runner: 'node:test', nodeIds: ['function:src/api.mjs:foo'], cases: ['foo'], reasons: ['tests foo', 'reaches bar via calls'], via: ['foo'] },
    { file: 'test/util.test.mjs', runner: 'node:test', nodeIds: [], cases: [], reasons: ['modified test file'], via: [] },
  ],
  commands: [{ runner: 'node:test', command: COMMAND, files: ['test/api.test.mjs', 'test/util.test.mjs'] }],
  message: '2 relevant test files identified.',
  truncation: {
    'affectedTests.tests': { total: 2, truncated: false },
    'affectedTests.commands': { total: 1, truncated: false },
  },
  truncated: false,
};

const emptyResult = {
  base: 'HEAD',
  target: 'WORKTREE',
  totalFiles: 0,
  tests: [],
  commands: [],
  message: 'No statically linked tests identified.',
  truncation: {
    'affectedTests.tests': { total: 0, truncated: false },
    'affectedTests.commands': { total: 0, truncated: false },
  },
  truncated: false,
};

const verifyRunPass = {
  base: 'HEAD',
  target: 'WORKTREE',
  verdict: 'pass',
  safeToCommit: true,
  reviewRequired: false,
  breakingCount: 0,
  findings: [],
  affectedTests: { count: 2, tests: affectedResult.tests, commands: affectedResult.commands, executed: true },
  testResults: [{ command: COMMAND, exitCode: 0, timedOut: false, output: 'ok 2' }],
  recommendations: ['Gate clean and affected tests passed — safe to commit.'],
};

const verifyRunFail = {
  ...verifyRunPass,
  verdict: 'fail',
  safeToCommit: false,
  reviewRequired: true,
  testResults: [{ command: COMMAND, exitCode: 1, timedOut: false, output: 'not ok 1' }],
  recommendations: ['One or more affected test commands failed — inspect the output and fix before committing.'],
};

const verifyRunTimeout = {
  ...verifyRunFail,
  testResults: [{ command: COMMAND, exitCode: null, timedOut: true, output: '' }],
};

const verifyNoCommands = {
  ...verifyRunPass,
  affectedTests: { count: 0, tests: [], commands: [], executed: false },
  testResults: null,
  recommendations: ['No breaking changes and no statically linked tests affected — proceed with normal review.'],
};

// --- tests ------------------------------------------------------------------

guarded('tests: lists affected files + exact commands, exitCode 0, no execution', async () => {
  const { ctx, printed, calls } = makeCtx({ responses: { get_affected_tests: affectedResult } });
  await run(ctx);
  assert.equal(process.exitCode, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'get_affected_tests');
  assert.deepEqual(calls[0].args, { staged: false });
  const text = printed.join('\n');
  assert.match(text, /Affected tests: HEAD -> WORKTREE/);
  assert.match(text, /Test files \(2\)/);
  assert.ok(text.includes('test/api.test.mjs'));
  assert.ok(text.includes('test/util.test.mjs'));
  assert.match(text, /\[node:test\]/);
  assert.match(text, /tests foo; reaches bar via calls/);
  assert.match(text, /modified test file/);
  assert.match(text, /Commands:/);
  assert.ok(text.includes(COMMAND));
  assert.ok(!text.includes('Test results:'));
});

guarded('tests: --staged is forwarded and shown in the heading', async () => {
  const stagedResult = { ...affectedResult, target: 'INDEX' };
  const { ctx, printed, calls } = makeCtx({ args: ['--staged'], responses: { get_affected_tests: stagedResult } });
  await run(ctx);
  assert.equal(process.exitCode, 0);
  assert.deepEqual(calls[0].args, { staged: true });
  const text = printed.join('\n');
  assert.match(text, /HEAD -> INDEX \(staged\)/);
});

guarded('tests: empty selection prints the no-tests message, exitCode 0', async () => {
  const { ctx, printed } = makeCtx({ responses: { get_affected_tests: emptyResult } });
  await run(ctx);
  assert.equal(process.exitCode, 0);
  const text = printed.join('\n');
  assert.match(text, /No statically linked tests identified\./);
  assert.ok(!text.includes('Commands:'));
});

guarded('tests: unconfigured runner lists files but notes no runnable commands', async () => {
  const unconfigured = {
    ...affectedResult,
    totalFiles: 1,
    tests: [{ file: 'src/app.test.ts', runner: 'unconfigured', reasons: ['tests app'] }],
    commands: [],
  };
  const { ctx, printed } = makeCtx({ responses: { get_affected_tests: unconfigured } });
  await run(ctx);
  assert.equal(process.exitCode, 0);
  const text = printed.join('\n');
  assert.ok(text.includes('src/app.test.ts'));
  assert.match(text, /No runnable commands could be determined/);
});

guarded('tests: truncated results are flagged', async () => {
  const truncated = { ...affectedResult, truncated: true };
  const { ctx, printed } = makeCtx({ responses: { get_affected_tests: truncated } });
  await run(ctx);
  assert.match(printed.join('\n'), /Results truncated/);
});

guarded('tests: --run executes via verify_change and shows green results, exitCode 0', async () => {
  const { ctx, printed, calls } = makeCtx({
    args: ['--run'],
    responses: { get_affected_tests: affectedResult, verify_change: verifyRunPass },
  });
  await run(ctx);
  assert.equal(process.exitCode, 0);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].name, 'verify_change');
  assert.deepEqual(calls[1].args, { staged: false, runTests: true });
  const text = printed.join('\n');
  assert.match(text, /Test results:/);
  assert.match(text, /exit 0/);
  assert.ok(text.includes(COMMAND));
  assert.match(text, /All executed test commands passed\./);
});

guarded('tests: --run with a failing command sets exitCode 1', async () => {
  const { ctx, printed } = makeCtx({
    args: ['--run'],
    responses: { get_affected_tests: affectedResult, verify_change: verifyRunFail },
  });
  await run(ctx);
  assert.equal(process.exitCode, 1);
  const text = printed.join('\n');
  assert.match(text, /exit 1/);
  assert.match(text, /One or more test commands failed\./);
});

guarded('tests: --run with a timed-out command sets exitCode 1', async () => {
  const { ctx, printed } = makeCtx({
    args: ['--run'],
    responses: { get_affected_tests: affectedResult, verify_change: verifyRunTimeout },
  });
  await run(ctx);
  assert.equal(process.exitCode, 1);
  assert.match(printed.join('\n'), /timed out/);
});

guarded('tests: --run with no runnable commands stays exitCode 0', async () => {
  const { ctx, printed } = makeCtx({
    args: ['--run'],
    responses: { get_affected_tests: emptyResult, verify_change: verifyNoCommands },
  });
  await run(ctx);
  assert.equal(process.exitCode, 0);
  assert.match(printed.join('\n'), /No test commands were executed\./);
});

guarded('tests: --run --staged forwards staged to both tools', async () => {
  const { ctx, calls } = makeCtx({
    args: ['--run', '--staged'],
    responses: { get_affected_tests: { ...affectedResult, target: 'INDEX' }, verify_change: verifyRunPass },
  });
  await run(ctx);
  assert.deepEqual(calls[0].args, { staged: true });
  assert.deepEqual(calls[1].args, { staged: true, runTests: true });
});

guarded('tests: --json dumps the affected-tests result unchanged, exitCode 0', async () => {
  const { ctx, printed, calls } = makeCtx({
    args: ['--json'],
    asJson: true,
    responses: { get_affected_tests: affectedResult },
  });
  const { logs } = await captureLog(() => run(ctx));
  assert.equal(process.exitCode, 0);
  assert.equal(printed.length, 0);
  assert.equal(calls.length, 1);
  assert.deepEqual(JSON.parse(logs[0]), affectedResult);
});

guarded('tests: --json --run adds testResults and gates exitCode on failure', async () => {
  const { ctx, printed } = makeCtx({
    args: ['--json', '--run'],
    asJson: true,
    responses: { get_affected_tests: affectedResult, verify_change: verifyRunFail },
  });
  const { logs } = await captureLog(() => run(ctx));
  assert.equal(process.exitCode, 1);
  assert.equal(printed.length, 0);
  const parsed = JSON.parse(logs[0]);
  assert.equal(parsed.totalFiles, 2);
  assert.deepEqual(parsed.tests, affectedResult.tests);
  assert.deepEqual(parsed.commands, affectedResult.commands);
  assert.deepEqual(parsed.testResults, verifyRunFail.testResults);
});

guarded('tests: get_affected_tests tool error is thrown as Error', async () => {
  const before = process.exitCode;
  const { ctx } = makeCtx({ responses: { get_affected_tests: { error: 'Graph unavailable; initialize and analyze first.' } } });
  await assert.rejects(run(ctx), /Graph unavailable; initialize and analyze first\./);
  assert.equal(process.exitCode, before);
});

guarded('tests: --run verify_change tool error is thrown as Error', async () => {
  const before = process.exitCode;
  const { ctx } = makeCtx({
    args: ['--run'],
    responses: { get_affected_tests: affectedResult, verify_change: { error: 'diff failed' } },
  });
  await assert.rejects(run(ctx), /diff failed/);
  assert.equal(process.exitCode, before);
});
