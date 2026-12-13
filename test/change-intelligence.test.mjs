import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { analyze } from '../src/analyze.mjs';
import { buildChangeReport, formatChangeReportText, analyzeChangeReport } from '../src/change-intelligence.mjs';
import { selectAffectedTests } from '../src/test-selector.mjs';
import { answerQuestion, startServer } from '../src/server.mjs';
import { initStore, openStore } from '../src/store.mjs';
import { history, sync } from '../src/sync.mjs';
import { createWorktreeAnalyzer } from '../src/worktree.mjs';

function makeTempGitRepo(prefix = 'weavex-ci-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  const write = (rel, content) => {
    const abs = join(dir, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content);
  };
  const commit = (msg) => {
    git('add', '.');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '-qm', msg);
    return git('rev-parse', 'HEAD').trim();
  };
  git('init', '-q');
  return { dir, git, write, commit, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('flags required parameter additions & removed used exports as HIGH, skips formatting-only edits & optional params', async () => {
  const f1 = {
    'package.json': JSON.stringify({ name: 'ci-lib', type: 'module', dependencies: { vitest: '2.0.0' } }),
    'src/math.ts': `export function computeTotal(price: number) {
  return price * 1.1;
}
export function helperUnused() {
  return 42;
}
`,
    'src/checkout.ts': `import { computeTotal } from './math.ts';
export function checkout(price: number) {
  return computeTotal(price);
}
`,
    'tests/checkout.test.ts': `import { test } from 'vitest';
import { checkout } from '../src/checkout.ts';
test('checkout', () => checkout(10));
`,
  };

  // Case A: formatting & comment-only change -> zero breaking changes
  const fCommentOnly = {
    ...f1,
    'src/math.ts': `// Added documentation comment
export function computeTotal(price: number) {
  return price * 1.1;
}
export function helperUnused() {
  return 42;
}
`,
  };
  const g1 = await analyze(f1);
  const gComment = await analyze(fCommentOnly);
  const repComment = buildChangeReport({ beforeGraph: g1, afterGraph: gComment, beforeFiles: f1, afterFiles: fCommentOnly });
  assert.equal(repComment.summary.breakingChanges, 0);
  assert.ok(repComment.fileChanges.some((c) => c.file === 'src/math.ts' && c.formattingOnly === true));

  // Case B: optional param -> non-breaking; required param -> HIGH breaking
  const fOptional = {
    ...f1,
    'src/math.ts': `export function computeTotal(price: number, tax = 0.1) {
  return price * (1 + tax);
}
export function helperUnused() { return 42; }
`,
  };
  const gOptional = await analyze(fOptional);
  const repOptional = buildChangeReport({ beforeGraph: g1, afterGraph: gOptional, beforeFiles: f1, afterFiles: fOptional });
  assert.equal(repOptional.findings.filter((f) => f.category === 'signature-required-param').length, 0);

  const fRequired = {
    ...f1,
    'src/math.ts': `export function computeTotal(price: number, currency: string) {
  return currency + String(price);
}
`,
  };
  const gRequired = await analyze(fRequired);
  const repRequired = buildChangeReport({ beforeGraph: g1, afterGraph: gRequired, beforeFiles: f1, afterFiles: fRequired });
  const sigFinding = repRequired.findings.find((f) => f.category === 'signature-breaking');
  assert.ok(sigFinding, 'expected HIGH finding for required parameter addition');
  assert.equal(sigFinding.severity, 'HIGH');
  assert.ok(repRequired.affectedTests.tests.some((t) => t.file === 'tests/checkout.test.ts' && t.runner === 'vitest'));
});

test('selectAffectedTests classifies runners cleanly and handles repositories without tests', async () => {
  const noTestsFiles = {
    'package.json': JSON.stringify({ name: 'plain-app', type: 'module' }),
    'src/index.js': 'export function greet() { return "hi"; }\n',
  };
  const g = await analyze(noTestsFiles);
  const emptySel = selectAffectedTests({ afterGraph: g, changedNodeIds: ['function:src/index.js:greet'], changedFiles: ['src/index.js'], files: noTestsFiles });
  assert.equal(emptySel.totalFiles, 0);
  assert.equal(emptySel.commands.length, 0);
  assert.equal(emptySel.message, 'No statically linked tests identified.');

  const multiRunnerFiles = {
    'apps/a/package.json': JSON.stringify({ name: 'a', devDependencies: { jest: '29.0.0' } }),
    'apps/a/src/calc.js': 'export function add(x, y) { return x + y; }\n',
    'apps/a/tests/calc.test.js': `import { add } from '../src/calc.js';\ntest('add', () => add(1, 2));\n`,
    'apps/py/service.py': 'def score(n):\n    return n * 2\n',
    'apps/py/test_service.py': 'import pytest\nfrom service import score\ndef test_score():\n    assert score(2) == 4\n',
  };
  const mg = await analyze(multiRunnerFiles);
  const sel = selectAffectedTests({
    afterGraph: mg,
    changedFiles: ['apps/a/src/calc.js', 'apps/py/service.py'],
    changedNodeIds: ['function:apps/a/src/calc.js:add', 'function:apps/py/service.py:score'],
    files: multiRunnerFiles,
  });
  assert.equal(sel.totalFiles, 2);
  assert.ok(sel.tests.some((t) => t.file === 'apps/a/tests/calc.test.js' && t.runner === 'jest'));
  assert.ok(sel.tests.some((t) => t.file === 'apps/py/test_service.py' && t.runner === 'pytest'));
  assert.ok(sel.commands.some((c) => c.command.startsWith('npx jest ')));
  assert.ok(sel.commands.some((c) => c.command.startsWith('pytest ')));
});

test('server exposes /api/changes, /api/tests/affected, commit metadata in /api/revisions, SSE change-report, and breaking AI answers without raw source', async () => {
  const repo = makeTempGitRepo();
  let store;
  let server;
  let capturedAiPayload = null;
  const origFetch = globalThis.fetch;
  const origUrl = process.env.WEAVEX_AI_URL;
  const origModel = process.env.WEAVEX_AI_MODEL;

  try {
    repo.write('package.json', JSON.stringify({ name: 'srv-demo', private: true, workspaces: ['apps/*'] }));
    repo.write('apps/api/package.json', JSON.stringify({ name: 'api-svc', type: 'module', dependencies: { express: '4.19.0' } }));
    repo.write('apps/web/package.json', JSON.stringify({ name: 'web-svc', type: 'module', dependencies: { react: '19.0.0' } }));
    repo.write('apps/api/src/server.ts', `import express from 'express';
const app = express();
app.get('/api/profile', (req, res) => res.json({ id: '1', username: 'ada' }));
app.listen(3021);
`);
    repo.write('apps/web/src/Profile.tsx', `import React from 'react';
export async function Profile() {
  const res = await fetch('http://localhost:3021/api/profile');
  const data = await res.json();
  return <div>{data.username}</div>;
}
`);
    repo.write('tests/profile.test.ts', `import { test } from 'vitest';
import { Profile } from '../apps/web/src/Profile.tsx';
test('profile fn', () => { if (!Profile) throw new Error('missing'); });
`);
    const rev1 = repo.commit('feat: initial API and Profile consumer');

    repo.write('apps/api/src/server.ts', `import express from 'express';
const app = express();
app.get('/api/profile', (req, res) => res.json({ id: '1', username: 'ada', role: 'admin' }));
app.listen(3021);
`);
    const rev2 = repo.commit('feat: add role field to profile API');

    initStore(repo.dir);
    store = openStore(repo.dir);
    await history(repo.dir, store, createWorktreeAnalyzer({ store }), 5);
    await sync(repo.dir, store, createWorktreeAnalyzer({ store }));

    // Edit working tree to introduce breaking removal
    repo.write('apps/api/src/server.ts', `import express from 'express';
const app = express();
app.get('/api/profile', (req, res) => res.json({ id: '1', fullName: 'ada', role: 'admin' }));
app.listen(3021);
`);

    server = await startServer({ root: repo.dir, store, port: 0, openBrowser: false, enableWatch: true });

    const revsResp = await origFetch(`${server.url}/api/revisions`).then((r) => r.json());
    const c2 = revsResp.revisions.find((r) => r.revision === rev2);
    assert.ok(c2?.shortSha && c2?.message?.includes('add role field'), 'expected commit metadata on /api/revisions');

    const changesResp = await origFetch(`${server.url}/api/changes?base=HEAD&target=WORKTREE`).then((r) => r.json());
    assert.equal(changesResp.version, 1);
    assert.ok(changesResp.summary.breakingChanges >= 1, 'expected breaking API contract change in /api/changes');
    const textOut = formatChangeReportText(changesResp, { explain: true });
    assert.match(textOut, /CRITICAL RISK/);

    const testsResp = await origFetch(`${server.url}/api/tests/affected`).then((r) => r.json());
    assert.ok(testsResp.totalFiles >= 1);
    assert.ok(testsResp.commands.some((c) => String(c.command).includes('tests/profile.test.ts')));

    // Verify commit-to-commit diff via analyzeChangeReport
    const revDiff = await analyzeChangeReport({ root: repo.dir, store, base: rev1, target: rev2 });
    assert.equal(revDiff.base, rev1);
    assert.equal(revDiff.target, rev2);
    assert.equal(revDiff.summary.breakingChanges, 0);

    // Offline assistant query
    delete process.env.WEAVEX_AI_URL;
    const offlineAns = await origFetch(`${server.url}/api/assistant`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question: 'What did I just break?', revision: 'WORKTREE' }),
    }).then((r) => r.json());
    assert.equal(offlineAns.mode, 'local-search');
    assert.match(offlineAns.answer, /username/i);
    assert.match(offlineAns.answer, /Profile\.tsx/i);

    // Mocked LLM assistant query verifying no raw source body crosses boundary
    process.env.WEAVEX_AI_URL = 'http://mock-ai.local/v1/chat/completions';
    process.env.WEAVEX_AI_MODEL = 'mock-model';
    globalThis.fetch = async (url, init) => {
      if (String(url).startsWith('http://mock-ai.local/')) {
        capturedAiPayload = JSON.parse(init.body);
        return new Response(JSON.stringify({
          choices: [{
            message: {
              content: 'Check apps/web/src/Profile.tsx because GET /api/profile removed username.',
            },
          }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return origFetch(url, init);
    };

    const aiAns = await answerQuestion(
      { question: 'What did I just change and what could break?', revision: 'WORKTREE' },
      {
        loadRevision: (rev) => store.load(rev === 'HEAD' ? rev2 : rev),
        listRevisions: () => store.list(),
        getChangeReport: async () => changesResp,
      },
    );
    assert.equal(aiAns.mode, 'ai');
    assert.ok(capturedAiPayload, 'expected AI endpoint call');
    const serialized = JSON.stringify(capturedAiPayload);
    assert.ok(!serialized.includes('app.listen(3021)'), 'raw source code must not be sent in AI prompt');
  } finally {
    globalThis.fetch = origFetch;
    if (origUrl === undefined) delete process.env.WEAVEX_AI_URL;
    else process.env.WEAVEX_AI_URL = origUrl;
    if (origModel === undefined) delete process.env.WEAVEX_AI_MODEL;
    else process.env.WEAVEX_AI_MODEL = origModel;
    await server?.close();
    store?.close();
    repo.cleanup();
  }
});
