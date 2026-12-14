// Cycle-E regression tests for E-H2-01 / E-H2-02: the hand-rolled comment lexer kept
// finding NEW paths where it DROPPED real code, hiding genuine required-parameter
// breaking changes as "formatting-only" (strict guard exited 0).
//   E-H2-01: scanStringLiteral's `${...}` loop was not regex-literal-aware. A regex
//            containing `}` (/}/, /\}/, /[}]/) inside an interpolation prematurely closed
//            the interpolation; a nested template backtick then ended the outer string
//            early and the nested template's `/*` was lexed as a real block comment that
//            swallowed code up to a later `*/`.
//   E-H2-02: stripJsComments treated JSX TEXT children as JS comments — `/*` rendered as
//            JSX text opened a spurious block comment across real declarations, and `//`
//            in a displayed URL deleted the rest of the line including same-line code.
// Fix: for AST_EXTS files, normalizeCodeNoise now strips ONLY true comment ranges identified
// by the TypeScript parser (correct ScriptKind so JSX text parses as JSX). Regex literals,
// template interpolation and JSX text can never be mistaken for comments. Guards preserve
// GG-07 (string value changes are NOT formatting-only) and comment-only edits (still
// formatting-only:true — no over-correction). The .py branch is unchanged (MEDIUM deferral).
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { analyzeChangeReport } from '../src/change-intelligence.mjs';

function makeRepo(t) {
  const root = mkdtempSync(join(tmpdir(), 'weavex-cycle-e-ci-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q');
  git('config', 'user.email', 'cycle-e@example.invalid');
  git('config', 'user.name', 'Cycle E');
  git('config', 'commit.gpgSign', 'false');
  return { root, git };
}

// Commit `before`, then sync the worktree to exactly `after` (deleting removed files) and
// analyze HEAD -> WORKTREE (the canonical strict-guard path).
async function scenario(t, before, after) {
  const { root, git } = makeRepo(t);
  for (const [f, c] of Object.entries(before)) writeFileSync(join(root, f), c);
  git('add', '.');
  git('commit', '-qm', 'base');
  for (const f of Object.keys(before)) if (!Object.hasOwn(after, f)) rmSync(join(root, f));
  for (const [f, c] of Object.entries(after)) writeFileSync(join(root, f), c);
  return analyzeChangeReport({ root, base: 'HEAD', target: 'WORKTREE' });
}

function assertBreakingDetected(report, file, label) {
  const fc = report.fileChanges.find((c) => c.file === file);
  assert.ok(fc, `${label}: ${file} must appear as changed`);
  assert.equal(fc.formattingOnly, false, `${label}: a real signature change must NOT be formatting-only`);
  assert.ok(report.summary.symbolsChanged >= 1, `${label}: the modified symbol must be detected`);
  assert.ok(report.summary.breakingChanges >= 1, `${label}: breaking change must be counted`);
  const sig = report.findings.find((f) => f.category === 'signature-breaking');
  assert.ok(sig, `${label}: a signature-breaking finding must fire`);
  assert.equal(sig.severity, 'HIGH', `${label}: required-param break on a production caller is HIGH`);
  assert.match(sig.title, /greet/, `${label}: finding names the broken function`);
}

function assertFormattingOnly(report, file, label) {
  const fc = report.fileChanges.find((c) => c.file === file);
  assert.ok(fc, `${label}: ${file} changed`);
  assert.equal(fc.formattingOnly, true, `${label}: comment-only edit must remain formatting-only (no over-correction)`);
  assert.equal(report.summary.breakingChanges, 0, `${label}: no breaking change from a comment edit`);
}

const BEFORE = 'export function greet(name) { return name; }\n';
const AFTER = 'export function greet(name, title) { return name + title; }\n';
const RUN = "export function run() { return greet('x'); }\n";

// ---------------------------------------------------------------------------
// E-H2-01: regex containing `}` inside template `${...}` interpolation
// ---------------------------------------------------------------------------
const H201 = 'const s = `${/}/.test(x) ? `/*` : `ok`}`;\n';
const H201_TAIL = 'const z = "*/";\n';

test('E-H2-01: /}/ inside template interpolation does NOT hide a breaking change', async (t) => {
  const report = await scenario(t,
    { 'lib.js': H201 + BEFORE + H201_TAIL + RUN },
    { 'lib.js': H201 + AFTER + H201_TAIL + RUN });
  assertBreakingDetected(report, 'lib.js', 'template /}/');
});

test('E-H2-01: escaped /\\}/ inside template interpolation does NOT hide a breaking change', async (t) => {
  const trig = 'const s = `${/\\}/.test(x) ? `/*` : `ok`}`;\n';
  const report = await scenario(t,
    { 'lib.js': trig + BEFORE + H201_TAIL + RUN },
    { 'lib.js': trig + AFTER + H201_TAIL + RUN });
  assertBreakingDetected(report, 'lib.js', 'template /\\}/');
});

test('E-H2-01: char-class /[}]/ inside template interpolation does NOT hide a breaking change', async (t) => {
  const trig = 'const s = `${/[}]/.test(x) ? `/*` : `ok`}`;\n';
  const report = await scenario(t,
    { 'lib.js': trig + BEFORE + H201_TAIL + RUN },
    { 'lib.js': trig + AFTER + H201_TAIL + RUN });
  assertBreakingDetected(report, 'lib.js', 'template /[}]/');
});

test('E-H2-01 guard: comment-only edit alongside the template/regex trigger stays formatting-only', async (t) => {
  const report = await scenario(t,
    { 'lib.js': H201 + 'export function greet(name) { return name; } // old\n' + H201_TAIL + RUN },
    { 'lib.js': H201 + 'export function greet(name) { return name; } // new\n' + H201_TAIL + RUN });
  assertFormattingOnly(report, 'lib.js', 'template/regex comment-only');
});

// ---------------------------------------------------------------------------
// E-H2-02: JSX text children misread as JS comments (.jsx / .tsx)
// ---------------------------------------------------------------------------
test('E-H2-02: JSX text `/*` does NOT hide a breaking change (.jsx)', async (t) => {
  const trig = 'export function F() { return <div>/*</div>; }\n';
  const report = await scenario(t,
    { 'lib.jsx': trig + BEFORE + RUN + '/* c */\n' },
    { 'lib.jsx': trig + AFTER + RUN + '/* c */\n' });
  assertBreakingDetected(report, 'lib.jsx', 'jsx /* text');
});

test('E-H2-02: JSX text `/*` does NOT hide a breaking change (.tsx)', async (t) => {
  const trig = 'export function F() { return <div>/*</div>; }\n';
  const report = await scenario(t,
    { 'lib.tsx': trig + BEFORE + RUN + '/* c */\n' },
    { 'lib.tsx': trig + AFTER + RUN + '/* c */\n' });
  assertBreakingDetected(report, 'lib.tsx', 'tsx /* text');
});

test('E-H2-02: same-line JSX URL `//` does NOT delete same-line code (.jsx)', async (t) => {
  const trig = 'export const F = () => <p>https://x.test</p>; ';
  const report = await scenario(t,
    { 'lib.jsx': trig + 'export function greet(name){ return name; }\n' + RUN },
    { 'lib.jsx': trig + 'export function greet(name, title){ return name + title; }\n' + RUN });
  assertBreakingDetected(report, 'lib.jsx', 'jsx url // same-line');
});

test('E-H2-02: multi-line JSX text block `/* ... */` does NOT hide a breaking change', async (t) => {
  const trig = 'export const F = () => <div>/*\nstill text\n*/</div>;\n';
  const report = await scenario(t,
    { 'lib.jsx': trig + BEFORE + RUN + '/* real */\n' },
    { 'lib.jsx': trig + AFTER + RUN + '/* real */\n' });
  assertBreakingDetected(report, 'lib.jsx', 'jsx multiline text');
});

test('E-H2-02 guard: comment-only edit alongside JSX text trigger stays formatting-only', async (t) => {
  const trig = 'export function F() { return <div>/*</div>; }\n';
  const report = await scenario(t,
    { 'lib.jsx': trig + 'export function greet(name) { return name; } // old\n' + RUN + '/* c */\n' },
    { 'lib.jsx': trig + 'export function greet(name) { return name; } // new\n' + RUN + '/* c */\n' });
  assertFormattingOnly(report, 'lib.jsx', 'jsx text comment-only');
});

test('E-H2-02 guard: a real JSX expression comment {/* */} edit stays formatting-only', async (t) => {
  const report = await scenario(t,
    { 'lib.jsx': 'export const F = () => <div>{/* old note */}</div>;\nexport const a = 1;\n' },
    { 'lib.jsx': 'export const F = () => <div>{/* new note */}</div>;\nexport const a = 1;\n' });
  assertFormattingOnly(report, 'lib.jsx', 'jsx expression comment-only');
});

// ---------------------------------------------------------------------------
// Cross-cutting guards: GG-07 string-awareness and comment-only suppression preserved
// ---------------------------------------------------------------------------
test('E-H2 guard (GG-07): real value change inside a string containing // is NOT formatting-only', async (t) => {
  const report = await scenario(t,
    { 'lib.js': 'export const url = "http://old.example.com//path";\n' + BEFORE },
    { 'lib.js': 'export const url = "http://new.example.com//path";\n' + BEFORE });
  const fc = report.fileChanges.find((c) => c.file === 'lib.js');
  assert.equal(fc.formattingOnly, false, 'string contents must survive normalization so real value changes surface');
});

test('E-H2 guard (GG-07): template-literal value change with // and a /*keep*/ string is NOT formatting-only', async (t) => {
  const report = await scenario(t,
    { 'lib.js': 'export const u = `http://old.example.com//x`;\nexport const s = "a/*keep*/b";\n' },
    { 'lib.js': 'export const u = `http://new.example.com//x`;\nexport const s = "a/*keep*/b";\n' });
  const fc = report.fileChanges.find((c) => c.file === 'lib.js');
  assert.equal(fc.formattingOnly, false, 'template/string contents must survive normalization');
});

test('E-H2 guard: genuine line-comment-only edit remains formatting-only', async (t) => {
  const report = await scenario(t,
    { 'lib.js': 'export function greet(name) { return name; } // old note\n' },
    { 'lib.js': 'export function greet(name) { return name; } // new note\n' });
  assertFormattingOnly(report, 'lib.js', 'line comment-only');
});

test('E-H2 guard: genuine block-comment-only edit remains formatting-only', async (t) => {
  const report = await scenario(t,
    { 'lib.js': '/* old banner */\n' + BEFORE },
    { 'lib.js': '/* new banner */\n' + BEFORE });
  assertFormattingOnly(report, 'lib.js', 'block comment-only');
});

test('E-H2 guard: inner block comment and same-line trailing comment edits remain formatting-only', async (t) => {
  const report = await scenario(t,
    { 'lib.js': 'foo(/* inner */ x);\nconst a = 1; // note\nconst b = 2;\n' },
    { 'lib.js': 'foo(/* different */ x);\nconst a = 1; // changed\nconst b = 2;\n' });
  assertFormattingOnly(report, 'lib.js', 'inner + trailing comment-only');
});

test('E-H2 control: required-param addition without any trigger is flagged HIGH', async (t) => {
  const report = await scenario(t,
    { 'lib.js': BEFORE + RUN },
    { 'lib.js': AFTER + RUN });
  assertBreakingDetected(report, 'lib.js', 'control');
});