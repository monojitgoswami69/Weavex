// Cycle-B regression tests for H2: the comment stripper must be regex-literal
// aware so a genuine required-parameter breaking change is STILL detected when a
// regex like /[/*]/ (spurious block comment) or /\/\// (spurious line comment) is
// present. Before the fix these swallowed the rest of the file, making before/after
// normalize equal -> formattingOnly:true -> the strict guard PASSED a breaking change.
// Also guards against over-correction: real comments and GG-07 string-awareness.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { analyzeChangeReport } from '../src/change-intelligence.mjs';

const CALLER = "import { greet } from './lib.js';\nexport function run() { return greet('x'); }\n";

function makeRepo(t) {
  const root = mkdtempSync(join(tmpdir(), 'weavex-cycle-b-ci-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q');
  git('config', 'user.email', 'cycle-b@example.invalid');
  git('config', 'user.name', 'Cycle B');
  git('config', 'commit.gpgSign', 'false');
  return { root, git };
}

// Commit libBefore + caller, then edit lib.js in the worktree to libAfter and
// analyze HEAD -> WORKTREE (the canonical strict-guard path).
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

test('H2 control: required-param addition without any regex is flagged HIGH', async (t) => {
  const report = await scenario(t,
    'export function greet(name) { return name; }\n',
    'export function greet(name, title) { return name + title; }\n');
  assertBreakingDetected(report, 'control');
});

test('H2 trigger 1: regex char class /[/*]/ on an earlier line does NOT hide a later breaking change', async (t) => {
  const report = await scenario(t,
    'const RE = /[/*]/;\nexport function greet(name) { return name; }\n',
    'const RE = /[/*]/;\nexport function greet(name, title) { return name + title; }\n');
  assertBreakingDetected(report, 'regex[/*] multi-line');
});

test('H2 trigger 2: same-line // -containing regex /\\/\\// does NOT hide a breaking change', async (t) => {
  const report = await scenario(t,
    'const RE = /\\/\\//; export function greet(name) { return name; }\n',
    'const RE = /\\/\\//; export function greet(name, title) { return name + title; }\n');
  assertBreakingDetected(report, 'regex // same-line');
});

test('H2 trigger 3: regex after a keyword (return /[/*]/) does NOT hide a breaking change', async (t) => {
  const report = await scenario(t,
    'export function greet(name) { const RE = /[/*]/; return name; }\n',
    'export function greet(name, title) { const RE = /[/*]/; return name + title; }\n');
  assertBreakingDetected(report, 'regex after = inside body');
});

test('H2 guard: genuine comment-only edits remain formatting-only (no over-correction)', async (t) => {
  const report = await scenario(t,
    'export function greet(name) { return name; } // old note\n',
    'export function greet(name) { return name; } // new note\n');
  const libChange = report.fileChanges.find((c) => c.file === 'lib.js');
  assert.ok(libChange, 'lib.js changed');
  assert.equal(libChange.formattingOnly, true, 'a comment-only edit must still be suppressed as formatting-only');
  assert.equal(report.summary.breakingChanges, 0, 'no breaking change from a comment edit');
});

test('H2 guard: block comments outside strings are still stripped (formatting-only)', async (t) => {
  const report = await scenario(t,
    '/* old banner */\nexport function greet(name) { return name; }\n',
    '/* new banner */\nexport function greet(name) { return name; }\n');
  const libChange = report.fileChanges.find((c) => c.file === 'lib.js');
  assert.equal(libChange.formattingOnly, true, 'block-comment-only edit stays formatting-only');
  assert.equal(report.summary.breakingChanges, 0);
});

test('H2 guard (GG-07 preserved): a real value change inside a string containing // is NOT formatting-only', async (t) => {
  const report = await scenario(t,
    'export const url = "http://old.example.com//path";\nexport function greet(name) { return name; }\n',
    'export const url = "http://new.example.com//path";\nexport function greet(name) { return name; }\n');
  const libChange = report.fileChanges.find((c) => c.file === 'lib.js');
  assert.equal(libChange.formattingOnly, false, 'string contents must survive normalization so real value changes surface');
});