// Cycle-C regression tests for C-H2-01: the H2 regex-aware comment stripper was
// INCOMPLETE. A regex literal in STATEMENT POSITION — after a control-flow ')'
// (if/while/for/switch/catch), after a division operator, or on a new line after a
// call statement (ASI) — was misjudged as division, so the '/*' or '//' INSIDE its
// character class hit the comment branch and swallowed the rest of the file. That
// made before/after normalize equal -> formattingOnly:true -> the strict guard
// PASSED a genuine required-parameter breaking change. The stateful lexer now
// classifies each opening '/' correctly. Guards: no over-correction (comment-only
// edits stay formatting-only) and GG-07 string-awareness preserved.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { analyzeChangeReport } from '../src/change-intelligence.mjs';

const CALLER = "import { greet } from './lib.js';\nexport function run() { return greet('x'); }\n";

function makeRepo(t) {
  const root = mkdtempSync(join(tmpdir(), 'weavex-cycle-c-ci-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q');
  git('config', 'user.email', 'cycle-c@example.invalid');
  git('config', 'user.name', 'Cycle C');
  git('config', 'commit.gpgSign', 'false');
  return { root, git };
}

async function scenario(t, libBefore, libAfter) {
  const { root, git } = makeRepo(t);
  writeFileSync(join(root, 'lib.js'), libBefore);
  writeFileSync(join(root, 'caller.js'), CALLER);
  git('add', '.');
  git('commit', '-qm', 'base');
  writeFileSync(join(root, 'lib.js'), libAfter);
  return analyzeChangeReport({ root, base: 'HEAD', target: 'WORKTREE' });
}

function assertBreakingDetected(report, label) {
  const libChange = report.fileChanges.find((c) => c.file === 'lib.js');
  assert.ok(libChange, `${label}: lib.js must appear as changed`);
  assert.equal(libChange.formattingOnly, false, `${label}: a real signature change must NOT be formatting-only`);
  assert.ok(report.summary.symbolsChanged >= 1, `${label}: the modified symbol must be detected`);
  assert.ok(report.summary.breakingChanges >= 1, `${label}: breaking change must be counted`);
  const sig = report.findings.find((f) => f.category === 'signature-breaking');
  assert.ok(sig, `${label}: a signature-breaking finding must fire`);
  assert.equal(sig.severity, 'HIGH', `${label}: required-param break on a production caller is HIGH`);
  assert.match(sig.title, /greet/, `${label}: finding names the broken function`);
}

const BEFORE = 'export function greet(name) { return name; }\n';
const AFTER = 'export function greet(name, title) { return name + title; }\n';

test('C-H2-01: regex after if-condition ) does NOT hide a breaking change', async (t) => {
  const trigger = 'if (x) /[/*]/.test(s);\n';
  const report = await scenario(t, trigger + BEFORE, trigger + AFTER);
  assertBreakingDetected(report, 'if-condition regex');
});

test('C-H2-01: regex after while-condition ) does NOT hide a breaking change', async (t) => {
  const trigger = 'while (p) /[/*?]/.test(g);\n';
  const report = await scenario(t, trigger + BEFORE, trigger + AFTER);
  assertBreakingDetected(report, 'while-condition regex');
});

test('C-H2-01: regex after for-condition ) does NOT hide a breaking change', async (t) => {
  const trigger = 'for (;;) /[/*]/.test(s);\n';
  const report = await scenario(t, trigger + BEFORE, trigger + AFTER);
  assertBreakingDetected(report, 'for-condition regex');
});

test('C-H2-01: regex after a division operator does NOT hide a breaking change', async (t) => {
  const trigger = 'const z = a / /[/*]/.source;\n';
  const report = await scenario(t, trigger + BEFORE, trigger + AFTER);
  assertBreakingDetected(report, 'division-then-regex');
});

test('C-H2-01: regex on a new line after a call statement (ASI) does NOT hide a breaking change', async (t) => {
  const trigger = 'foo(); // note\n/[/*]/.test(s);\n';
  const report = await scenario(t, trigger + BEFORE, trigger + AFTER);
  assertBreakingDetected(report, 'call-comment-newline-regex');
});

test('C-H2-01: escaped-trailing-slash regex /foo\\// after if does NOT hide a breaking change', async (t) => {
  const trigger = 'if (x) /foo\\//.test(s);\n';
  const report = await scenario(t, trigger + BEFORE, trigger + AFTER);
  assertBreakingDetected(report, 'escaped-slash regex');
});

test('C-H2-01 guard: comment-only edit alongside a statement-position regex stays formatting-only', async (t) => {
  const report = await scenario(t,
    'if (x) /[/*]/.test(s);\nexport function greet(name) { return name; } // old\n',
    'if (x) /[/*]/.test(s);\nexport function greet(name) { return name; } // new\n');
  const libChange = report.fileChanges.find((c) => c.file === 'lib.js');
  assert.ok(libChange, 'lib.js changed');
  assert.equal(libChange.formattingOnly, true, 'comment-only edit must remain formatting-only (no over-correction)');
  assert.equal(report.summary.breakingChanges, 0, 'no breaking change from a comment edit');
});

test('C-H2-01 guard (GG-07): string value change with a statement-position regex present is detected', async (t) => {
  const report = await scenario(t,
    'if (x) /[/*]/.test(s);\nexport const url = "http://old.example.com//p";\nexport function greet(name) { return name; }\n',
    'if (x) /[/*]/.test(s);\nexport const url = "http://new.example.com//p";\nexport function greet(name) { return name; }\n');
  const libChange = report.fileChanges.find((c) => c.file === 'lib.js');
  assert.equal(libChange.formattingOnly, false, 'string contents survive normalization so real value changes surface');
});
