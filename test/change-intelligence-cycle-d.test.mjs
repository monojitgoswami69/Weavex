// Cycle-D regression tests for D-H2-01: the C-H2-01 stateful regex lexer still hid a
// breaking change after `export default <regex>` because `default` was missing from
// KEYWORDS_BEFORE_REGEX (lastKind='value' -> the regex opening '/' was lexed as
// division -> the char-class '/*' opened a spurious block comment swallowing the file).
// Fix: add `default` to the regex-introducing keywords (switch...default: stays safe
// because ':' resets to operator), plus a block-comment safety net that emits an
// unterminated '/*' verbatim instead of swallowing real code to EOF.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { analyzeChangeReport } from '../src/change-intelligence.mjs';

const CALLER = "import { greet } from './lib.js';\nexport function run() { return greet('x'); }\n";

function makeRepo(t) {
  const root = mkdtempSync(join(tmpdir(), 'weavex-cycle-d-ci-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q');
  git('config', 'user.email', 'cycle-d@example.invalid');
  git('config', 'user.name', 'Cycle D');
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
}

const BEFORE = 'export function greet(name) { return name; }\n';
const AFTER = 'export function greet(name, title) { return name + title; }\n';

test('D-H2-01: export default /[/*]/ (multi-line) does NOT hide a breaking change', async (t) => {
  const trigger = 'export default /[/*]/;\n';
  const report = await scenario(t, trigger + BEFORE, trigger + AFTER);
  assertBreakingDetected(report, 'export default regex multi-line');
});

test('D-H2-01: export default /[/*]/; same-line does NOT hide a breaking change', async (t) => {
  const trigger = 'export default /[/*]/; ';
  const report = await scenario(t, trigger + BEFORE, trigger + AFTER);
  assertBreakingDetected(report, 'export default regex same-line');
});

test('D-H2-01: export default regex coexists with a later real block comment', async (t) => {
  const trigger = 'export default /[/*]/;\n/* banner */\n';
  const report = await scenario(t, trigger + BEFORE, trigger + AFTER);
  assertBreakingDetected(report, 'export default regex + real block comment');
});

test('D-H2-01: switch...default: regex still does NOT hide a breaking change', async (t) => {
  const trigger = 'switch (x) { default: /[/*]/.test(s); }\n';
  const report = await scenario(t, trigger + BEFORE, trigger + AFTER);
  assertBreakingDetected(report, 'switch default colon regex');
});

test('D-H2-01 guard: comment-only edit alongside export default regex stays formatting-only', async (t) => {
  const report = await scenario(t,
    'export default /[/*]/;\nexport function greet(name) { return name; } // old\n',
    'export default /[/*]/;\nexport function greet(name) { return name; } // new\n');
  const libChange = report.fileChanges.find((c) => c.file === 'lib.js');
  assert.ok(libChange, 'lib.js changed');
  assert.equal(libChange.formattingOnly, true, 'comment-only edit must remain formatting-only (no over-correction)');
  assert.equal(report.summary.breakingChanges, 0, 'no breaking change from a comment edit');
});
