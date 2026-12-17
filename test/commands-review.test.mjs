/**
 * Unit tests for src/commands/review.mjs using a mock command ctx.
 * No real graph/git/MCP execution: executeMcpTool returns canned results.
 * process.exitCode is saved/restored around every test to avoid leaking state.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { run } from '../src/commands/review.mjs';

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

// --- canned verify_change / get_owners results ------------------------------

const passResult = {
  base: 'HEAD',
  target: 'WORKTREE',
  verdict: 'pass',
  safeToCommit: true,
  reviewRequired: false,
  breakingCount: 0,
  findings: [],
  affectedTests: { count: 0, tests: [], commands: [], executed: false },
  testResults: null,
  recommendations: ['No breaking changes and no statically linked tests affected — proceed with normal review.'],
};

const warnResult = {
  base: 'HEAD',
  target: 'WORKTREE',
  verdict: 'warn',
  safeToCommit: false,
  reviewRequired: true,
  breakingCount: 0,
  findings: [],
  affectedTests: {
    count: 2,
    tests: [
      { file: 'test/a.test.mjs', runner: 'node:test', reasons: ['tests foo'] },
      { file: 'test/b.test.mjs', runner: 'node:test', reasons: ['tests bar'] },
    ],
    commands: [{ runner: 'node:test', command: 'node --test test/a.test.mjs test/b.test.mjs', files: ['test/a.test.mjs', 'test/b.test.mjs'] }],
    executed: false,
  },
  testResults: null,
  recommendations: ['2 affected test(s) were identified but not run — re-run with runTests=true (or --run) to confirm.'],
};

const failResult = {
  base: 'HEAD~1',
  target: 'WORKTREE',
  verdict: 'fail',
  safeToCommit: false,
  reviewRequired: true,
  breakingCount: 2,
  findings: [
    {
      id: 'symbol:removed-used:function:src/api.mjs:foo',
      category: 'removed-used-symbol',
      severity: 'HIGH',
      title: 'Removed function "foo" still has surviving consumers',
      explanation: 'foo (src/api.mjs:12) was removed while 2 consumer(s) still depend on it.',
      file: 'src/api.mjs',
      line: 12,
      location: { file: 'src/api.mjs', line: 12 },
      consumers: [],
    },
    {
      id: 'signature:required-param:function:src/util.mjs:bar',
      category: 'signature-breaking',
      severity: 'MEDIUM',
      title: 'Added required parameter on bar()',
      explanation: 'bar now requires 2 parameter(s); 1 caller(s) pass fewer arguments.',
      file: 'src/util.mjs',
      line: 30,
      location: { file: 'src/util.mjs', line: 30 },
      consumers: [],
    },
  ],
  affectedTests: {
    count: 1,
    tests: [{ file: 'test/api.test.mjs', runner: 'node:test', reasons: ['tests foo'] }],
    commands: [{ runner: 'node:test', command: 'node --test test/api.test.mjs', files: ['test/api.test.mjs'] }],
    executed: true,
  },
  testResults: [{ command: 'node --test test/api.test.mjs', exitCode: 1, timedOut: false, output: 'not ok 1' }],
  recommendations: [
    '2 breaking change(s) detected — fix or version the contract before committing.',
    'One or more affected test commands failed — inspect the output and fix before committing.',
  ],
};

const ownerFor = (file) => ({
  file,
  commits: 7,
  authors: 2,
  owners: [
    { name: 'Jane Doe', email: 'jane@example.com', commits: 5 },
    { name: 'Bob', email: 'bob@example.com', commits: 2 },
  ],
  lastModified: '2026-12-01T00:00:00.000Z',
  churn: 'low',
});

// --- tests ------------------------------------------------------------------

guarded('review: pass verdict prints banner + recommendations, exitCode 0', async () => {
  const { ctx, printed, calls } = makeCtx({ responses: { verify_change: passResult } });
  await run(ctx);
  assert.equal(process.exitCode, 0);
  const text = printed.join('\n');
  assert.match(text, /Review: HEAD -> WORKTREE/);
  assert.match(text, /Verdict: PASS/);
  assert.match(text, /safe to commit: yes/);
  assert.match(text, /breaking changes: 0/);
  assert.match(text, /No breaking-change findings/);
  assert.match(text, /proceed with normal review/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'verify_change');
  assert.deepEqual(calls[0].args, { base: 'HEAD', target: undefined, staged: false, runTests: false });
});

guarded('review: warn verdict lists affected tests + exact commands, exitCode 0', async () => {
  const { ctx, printed } = makeCtx({ responses: { verify_change: warnResult } });
  await run(ctx);
  assert.equal(process.exitCode, 0);
  const text = printed.join('\n');
  assert.match(text, /Verdict: WARN/);
  assert.match(text, /safe to commit: no/);
  assert.match(text, /review required/);
  assert.match(text, /Affected tests: 2/);
  assert.match(text, /executed: no/);
  assert.ok(text.includes('node --test test/a.test.mjs test/b.test.mjs'));
  assert.match(text, /--run/);
});

guarded('review: fail verdict shows findings, test results, recommendations; exitCode 1', async () => {
  const { ctx, printed } = makeCtx({ responses: { verify_change: failResult, get_owners: ownerFor } });
  await run(ctx);
  assert.equal(process.exitCode, 1);
  const text = printed.join('\n');
  assert.match(text, /Verdict: FAIL/);
  assert.match(text, /breaking changes: 2/);
  assert.match(text, /\[HIGH\] removed-used-symbol/);
  assert.match(text, /Removed function "foo" still has surviving consumers/);
  assert.match(text, /src\/api\.mjs:12/);
  assert.match(text, /\[MEDIUM\] signature-breaking/);
  assert.match(text, /src\/util\.mjs:30/);
  assert.match(text, /Affected tests: 1/);
  assert.match(text, /executed: yes/);
  assert.match(text, /Test results:/);
  assert.match(text, /exit 1/);
  assert.ok(text.includes('node --test test/api.test.mjs'));
  assert.match(text, /fix or version the contract before committing/);
  assert.match(text, /inspect the output and fix before committing/);
});

guarded('review: executed green tests show exit 0; timed-out tests are flagged', async () => {
  const mixed = {
    ...passResult,
    verdict: 'fail',
    safeToCommit: false,
    reviewRequired: true,
    affectedTests: { ...passResult.affectedTests, count: 2, executed: true },
    testResults: [
      { command: 'node --test test/ok.test.mjs', exitCode: 0, timedOut: false, output: 'ok' },
      { command: 'node --test test/slow.test.mjs', exitCode: null, timedOut: true, output: '' },
    ],
    recommendations: ['One or more affected test commands failed — inspect the output and fix before committing.'],
  };
  const { ctx, printed } = makeCtx({ responses: { verify_change: mixed } });
  await run(ctx);
  assert.equal(process.exitCode, 1);
  const text = printed.join('\n');
  assert.match(text, /exit 0/);
  assert.ok(text.includes('node --test test/ok.test.mjs'));
  assert.match(text, /timed out/);
  assert.ok(text.includes('node --test test/slow.test.mjs'));
});

guarded('review: owner enrichment is bounded to 3 unique finding files', async () => {
  const multi = {
    ...failResult,
    breakingCount: 5,
    findings: [
      { category: 'removed-used-symbol', severity: 'HIGH', title: 'Removed a', file: 'src/a.mjs', line: 1 },
      { category: 'signature-breaking', severity: 'HIGH', title: 'Changed a again', file: 'src/a.mjs', line: 9 },
      { category: 'removed-used-symbol', severity: 'HIGH', title: 'Removed b', file: 'src/b.mjs', line: 2 },
      { category: 'removed-used-symbol', severity: 'MEDIUM', title: 'Removed c', file: 'src/c.mjs', line: 3 },
      { category: 'removed-used-symbol', severity: 'MEDIUM', title: 'Removed d', file: 'src/d.mjs', line: 4 },
    ],
  };
  const { ctx, printed, calls } = makeCtx({
    responses: {
      verify_change: multi,
      get_owners: ({ file }) => ({ ...ownerFor(file), owners: [{ name: `Owner ${file}`, email: 'o@example.com', commits: 3 }] }),
    },
  });
  await run(ctx);
  assert.equal(process.exitCode, 1);
  const ownerCalls = calls.filter((c) => c.name === 'get_owners');
  assert.equal(ownerCalls.length, 3);
  assert.deepEqual(ownerCalls.map((c) => c.args.file), ['src/a.mjs', 'src/b.mjs', 'src/c.mjs']);
  const text = printed.join('\n');
  assert.match(text, /owner: Owner src\/a\.mjs/);
  assert.ok(!text.includes('Owner src/d.mjs'));
});

guarded('review: get_owners errors are skipped without failing the review', async () => {
  const { ctx, printed } = makeCtx({
    responses: { verify_change: failResult, get_owners: { error: 'no git history' } },
  });
  await run(ctx);
  assert.equal(process.exitCode, 1);
  const text = printed.join('\n');
  assert.match(text, /Verdict: FAIL/);
  assert.ok(!text.includes('owner:'));
});

guarded('review: --json dumps verify_change result + fetched owners, exitCode 1 on fail', async () => {
  const { ctx, printed } = makeCtx({
    args: ['--json'],
    asJson: true,
    responses: { verify_change: failResult, get_owners: ownerFor },
  });
  const { logs } = await captureLog(() => run(ctx));
  assert.equal(process.exitCode, 1);
  assert.equal(printed.length, 0);
  assert.equal(logs.length, 1);
  const parsed = JSON.parse(logs[0]);
  assert.equal(parsed.verdict, 'fail');
  assert.equal(parsed.breakingCount, 2);
  assert.equal(parsed.findings.length, 2);
  assert.equal(parsed.owners['src/api.mjs'].commits, 7);
  assert.equal(parsed.owners['src/util.mjs'].owners[0].name, 'Jane Doe');
});

guarded('review: --json pass dumps the result unchanged (no owners key), exitCode 0', async () => {
  const { ctx, printed } = makeCtx({ args: ['--json'], asJson: true, responses: { verify_change: passResult } });
  const { logs } = await captureLog(() => run(ctx));
  assert.equal(process.exitCode, 0);
  assert.equal(printed.length, 0);
  const parsed = JSON.parse(logs[0]);
  assert.deepEqual(parsed, passResult);
  assert.ok(!Object.hasOwn(parsed, 'owners'));
});

guarded('review: forwards --base/--target/--staged/--run to verify_change', async () => {
  const { ctx, calls } = makeCtx({
    args: ['--base', 'HEAD~2', '--target', 'HEAD', '--staged', '--run'],
    flags: { '--base': 'HEAD~2', '--target': 'HEAD' },
    responses: { verify_change: passResult },
  });
  await run(ctx);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, { base: 'HEAD~2', target: 'HEAD', staged: true, runTests: true });
});

guarded('review: tool error is thrown as Error', async () => {
  const before = process.exitCode;
  const { ctx } = makeCtx({ responses: { verify_change: { error: 'Graph unavailable; initialize and analyze first.' } } });
  await assert.rejects(run(ctx), /Graph unavailable; initialize and analyze first\./);
  assert.equal(process.exitCode, before);
});

guarded('review: --base/--target without a revision is a usage error', async () => {
  for (const args of [['--base'], ['--target'], ['--base', '--run']]) {
    const { ctx } = makeCtx({ args, responses: { verify_change: passResult } });
    await assert.rejects(run(ctx), /usage: weavex review/);
  }
});
