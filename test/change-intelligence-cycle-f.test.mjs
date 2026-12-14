// Cycle-F regression tests for F-DIFF-01: the E-DIFF-01 rename break-check FABRICATED
// removed-used-symbol HIGH findings for unrelated member accesses. findUnmigratedRenameConsumers
// flagged ANY Identifier equal to the old name (scanning all afterFiles), so unrelated symbols
// that merely share the name — obj.oldName reads/writes, svc.oldName() method calls,
// <Comp oldName=…> JSX props, A.oldName qualified type names, property keys, labels — produced
// fabricated HIGH breaks and the strict guard rejected legitimate migrated renames.
// Fix: count only GENUINE references (bare identifier / call target / argument / shorthand value
// / computed key / object-side of a member access / JSX tag), excluding non-reference member
// positions (isNonReferencePosition), and skip files where the old name is a LOCAL binding
// (import or top-level declaration) since references there resolve to that binding, not the
// renamed symbol. A genuinely un-migrated bare reference still reports HIGH; migrated renames
// stay benign. E-H2 parser-based formattingOnly is untouched.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeChangeReport } from '../src/change-intelligence.mjs';

const BIN = fileURLToPath(new URL('../bin/weavex.js', import.meta.url));

function makeRepo(t) {
  const root = mkdtempSync(join(tmpdir(), 'weavex-cycle-f-ci-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q');
  git('config', 'user.email', 'cycle-f@example.invalid');
  git('config', 'user.name', 'Cycle F');
  git('config', 'commit.gpgSign', 'false');
  return { root, git };
}

async function scenario(t, before, after) {
  const { root, git } = makeRepo(t);
  for (const [f, c] of Object.entries(before)) writeFileSync(join(root, f), c);
  git('add', '.');
  git('commit', '-qm', 'base');
  for (const f of Object.keys(before)) if (!Object.hasOwn(after, f)) rmSync(join(root, f));
  for (const [f, c] of Object.entries(after)) writeFileSync(join(root, f), c);
  return analyzeChangeReport({ root, base: 'HEAD', target: 'WORKTREE' });
}

const GREET = "function greet(name) { return 'hi ' + name; }\n";
const FORMAT = "function formatName(name) { return 'hi ' + name; }\n";
const EXPORT_GREET = "export function greet(name) { return 'hi ' + name; }\n";
const EXPORT_FORMAT = "export function formatName(name) { return 'hi ' + name; }\n";
const MIGRATED = "export function run() { return formatName('x'); }\n";
const UNMIGRATED = "export function run() { return greet('x'); }\n";
const IMPORT_MIGRATED = "import { formatName } from './lib.js';\nexport function run() { return formatName('x'); }\n";
const IMPORT_UNMIGRATED = "import { greet } from './lib.js';\nexport function run() { return greet('x'); }\n";

// A migrated rename plus an unrelated file: must stay benign (no fabricated break).
function migratedWith(extra) {
  return { before: { 'lib.js': GREET, 'caller.js': UNMIGRATED }, after: { 'lib.js': FORMAT, 'caller.js': MIGRATED, ...extra } };
}

function assertBenignMigrated(report, label) {
  assert.ok(report.changes.some((c) => c.status === 'renamed'), `${label}: the migrated rename is still detected`);
  assert.equal(report.summary.breakingChanges, 0, `${label}: unrelated member access must NOT fabricate a breaking change`);
  assert.ok(!report.findings.some((f) => f.category === 'removed-used-symbol'), `${label}: no removed-used finding for a migrated rename`);
}

function assertUnmigratedHigh(report, label) {
  assert.ok(report.summary.breakingChanges >= 1, `${label}: a genuine un-migrated reference must break`);
  const f = report.findings.find((x) => x.category === 'removed-used-symbol');
  assert.ok(f, `${label}: removed-used-symbol finding must fire`);
  assert.equal(f.severity, 'HIGH', `${label}: un-migrated production reference is HIGH`);
}

// ---------------------------------------------------------------------------
// F-DIFF-01: unrelated member accesses must NOT fabricate breaks (migrated rename)
// ---------------------------------------------------------------------------
test('F-DIFF-01: unrelated property READ (cfg.greet) stays benign', async (t) => {
  const { before, after } = migratedWith({ 'other.js': "export function readCfg(cfg){ return cfg.greet; }\n" });
  assertBenignMigrated(await scenario(t, before, after), 'prop-read');
});

test('F-DIFF-01: unrelated METHOD CALL (svc.greet()) stays benign', async (t) => {
  const { before, after } = migratedWith({ 'other.js': "export function readCfg(svc){ return svc.greet(); }\n" });
  assertBenignMigrated(await scenario(t, before, after), 'method-call');
});

test('F-DIFF-01: unrelated JSX ATTRIBUTE name (<Comp greet=…>) stays benign', async (t) => {
  const { before, after } = migratedWith({ 'other.jsx': "export const C = () => <Comp greet={1} />;\n" });
  assertBenignMigrated(await scenario(t, before, after), 'jsx-attr');
});

test('F-DIFF-01: unrelated OBJECT KEY then read ({greet:1}; o.greet) stays benign', async (t) => {
  const { before, after } = migratedWith({ 'other.js': "export function readCfg(){ const o = {greet: 1}; return o.greet; }\n" });
  assertBenignMigrated(await scenario(t, before, after), 'obj-key-then-read');
});

test('F-DIFF-01: unrelated QUALIFIED TYPE name (A.greet) stays benign', async (t) => {
  const { before, after } = migratedWith({ 'other.ts': "export let x: A.greet;\n" });
  assertBenignMigrated(await scenario(t, before, after), 'qualified-type');
});

test('F-DIFF-01: unrelated property WRITE (obj.greet = …) stays benign', async (t) => {
  const { before, after } = migratedWith({ 'other.js': "export function writeCfg(obj){ obj.greet = 1; }\n" });
  assertBenignMigrated(await scenario(t, before, after), 'prop-write');
});

test('F-DIFF-01: unrelated LABEL (greet: … break greet) stays benign', async (t) => {
  const { before, after } = migratedWith({ 'other.js': "export function f(){ greet: for(;;){ break greet; } }\n" });
  assertBenignMigrated(await scenario(t, before, after), 'label');
});

test('F-DIFF-01: unrelated ACCESSOR member (get/set greet) stays benign', async (t) => {
  const { before, after } = migratedWith({ 'other.js': "export class C { get greet(){return 1;} set greet(v){} }\n" });
  assertBenignMigrated(await scenario(t, before, after), 'accessor-member');
});

test('F-DIFF-01: unrelated IMPORT binding (import {greet} from elsewhere) stays benign', async (t) => {
  const { before, after } = migratedWith({ 'other.js': "import { greet } from './unrelated.js';\nexport const x = greet;\n" });
  assertBenignMigrated(await scenario(t, before, after), 'unrelated-import');
});

test('F-DIFF-01: unrelated local DECLARATION + reference stays benign', async (t) => {
  const { before, after } = migratedWith({ 'other.js': "function greet(){return 1;}\nexport const x = greet();\n" });
  assertBenignMigrated(await scenario(t, before, after), 'unrelated-decl');
});

test('F-DIFF-01: exported rename with fully-migrated importer + unrelated prop-read stays benign', async (t) => {
  const report = await scenario(t,
    { 'lib.js': EXPORT_GREET, 'caller.js': IMPORT_UNMIGRATED },
    { 'lib.js': EXPORT_FORMAT, 'caller.js': IMPORT_MIGRATED, 'other.js': "export function readCfg(cfg){ return cfg.greet; }\n" });
  assertBenignMigrated(report, 'exported-migrated+prop-read');
});

test('F-DIFF-01: migrated rename WITHOUT any unrelated file stays benign (control)', async (t) => {
  assertBenignMigrated(await scenario(t, { 'lib.js': GREET, 'caller.js': UNMIGRATED }, { 'lib.js': FORMAT, 'caller.js': MIGRATED }), 'migrated-control');
});

// ---------------------------------------------------------------------------
// Genuine un-migrated references must STILL report HIGH (no over-suppression)
// ---------------------------------------------------------------------------
test('F-DIFF-01 keep: un-migrated bare call reference (greet(\'x\')) is HIGH', async (t) => {
  const report = await scenario(t, { 'lib.js': GREET, 'caller.js': UNMIGRATED }, { 'lib.js': FORMAT, 'caller.js': UNMIGRATED });
  assertUnmigratedHigh(report, 'un-migrated bare call');
  assert.ok(report.findings.find((f) => f.category === 'removed-used-symbol').consumers.some((c) => c.name === 'run'));
});

test('F-DIFF-01 keep: genuine bare identifier value (const f = greet) is HIGH', async (t) => {
  const report = await scenario(t, { 'lib.js': GREET, 'caller.js': UNMIGRATED }, { 'lib.js': FORMAT, 'caller.js': MIGRATED, 'other.js': "export const f = greet;\n" });
  assertUnmigratedHigh(report, 'bare value');
});

test('F-DIFF-01 keep: genuine argument reference (invoke(greet)) is HIGH', async (t) => {
  const report = await scenario(t, { 'lib.js': GREET, 'caller.js': UNMIGRATED }, { 'lib.js': FORMAT, 'caller.js': MIGRATED, 'other.js': "export function run2(){ return invoke(greet); }\n" });
  assertUnmigratedHigh(report, 'argument');
});

test('F-DIFF-01 keep: genuine SHORTHAND property value ({ greet }) is HIGH', async (t) => {
  const report = await scenario(t, { 'lib.js': GREET, 'caller.js': UNMIGRATED }, { 'lib.js': FORMAT, 'caller.js': MIGRATED, 'other.js': "export function run2(){ return { greet }; }\n" });
  assertUnmigratedHigh(report, 'shorthand value');
});

test('F-DIFF-01 keep: genuine COMPUTED key reference (obj[greet]) is HIGH', async (t) => {
  const report = await scenario(t, { 'lib.js': GREET, 'caller.js': UNMIGRATED }, { 'lib.js': FORMAT, 'caller.js': MIGRATED, 'other.js': "export function run2(o){ return o[greet]; }\n" });
  assertUnmigratedHigh(report, 'computed key');
});

test('F-DIFF-01 keep: genuine OBJECT-SIDE member access (greet.foo) is HIGH', async (t) => {
  const report = await scenario(t, { 'lib.js': GREET, 'caller.js': UNMIGRATED }, { 'lib.js': FORMAT, 'caller.js': MIGRATED, 'other.js': "export function run2(){ return greet.foo; }\n" });
  assertUnmigratedHigh(report, 'object-side member');
});

test('F-DIFF-01 keep: genuine template interpolation reference (`${greet}`) is HIGH', async (t) => {
  const report = await scenario(t, { 'lib.js': GREET, 'caller.js': UNMIGRATED }, { 'lib.js': FORMAT, 'caller.js': MIGRATED, 'other.js': "export const s = `${greet}`;\n" });
  assertUnmigratedHigh(report, 'template interpolation');
});

// ---------------------------------------------------------------------------
// E-DIFF-01 controls preserved
// ---------------------------------------------------------------------------
test('F-DIFF-01 control: pure removal (exported+imported) is HIGH removed-used', async (t) => {
  const report = await scenario(t, { 'lib.js': EXPORT_GREET, 'caller.js': IMPORT_UNMIGRATED }, { 'caller.js': IMPORT_UNMIGRATED });
  const f = report.findings.find((x) => x.category === 'removed-used-symbol');
  assert.ok(f && f.severity === 'HIGH', 'pure removal fires HIGH removed-used');
});

test('F-DIFF-01 control: exported rename un-migrated importer is HIGH removed-export (no double count)', async (t) => {
  const report = await scenario(t, { 'lib.js': EXPORT_GREET, 'caller.js': IMPORT_UNMIGRATED }, { 'lib.js': EXPORT_FORMAT, 'caller.js': IMPORT_UNMIGRATED });
  const exp = report.findings.find((f) => f.category === 'removed-export');
  assert.ok(exp && exp.severity === 'HIGH', 'removed-export fires HIGH');
  assert.equal(report.summary.breakingChanges, 1, 'exactly one HIGH finding (no double count)');
});

test('F-DIFF-01 control: old name only in a comment/string of a migrated caller stays benign', async (t) => {
  const report = await scenario(t,
    { 'lib.js': GREET, 'caller.js': UNMIGRATED },
    { 'lib.js': FORMAT, 'caller.js': "// greet used to live here\nexport const tag = \"greet\";\n" + MIGRATED });
  assertBenignMigrated(report, 'old-name-in-comment/string');
});

// ---------------------------------------------------------------------------
// Real CLI verification (HEAD -> WORKTREE --strict), the lead's repro path
// ---------------------------------------------------------------------------
function cliCheck(t, before, after) {
  const { root, git } = makeRepo(t);
  for (const [f, c] of Object.entries(before)) writeFileSync(join(root, f), c);
  git('add', '.');
  git('commit', '-qm', 'base');
  for (const f of Object.keys(before)) if (!Object.hasOwn(after, f)) rmSync(join(root, f));
  for (const [f, c] of Object.entries(after)) writeFileSync(join(root, f), c);
  return spawnSync(process.execPath, [BIN, 'check', '--strict'], { cwd: root, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1', TERM: 'xterm-256color' } });
}

test('F-DIFF-01 CLI: migrated rename + unrelated prop-read exits 0 (no fabricated block)', async (t) => {
  const r = cliCheck(t, { 'lib.js': GREET, 'caller.js': UNMIGRATED }, { 'lib.js': FORMAT, 'caller.js': MIGRATED, 'other.js': "export function readCfg(cfg){ return cfg.greet; }\n" });
  assert.equal(r.status, 0, `strict guard must pass a benign migrated rename (stdout: ${r.stdout?.slice(-400)})`);
});

test('F-DIFF-01 CLI: un-migrated bare reference exits 1 (real break still blocked)', async (t) => {
  const r = cliCheck(t, { 'lib.js': GREET, 'caller.js': UNMIGRATED }, { 'lib.js': FORMAT, 'caller.js': UNMIGRATED });
  assert.equal(r.status, 1, 'strict guard must block a genuine un-migrated reference');
  assert.match(r.stdout, /BLOCKED/);
});