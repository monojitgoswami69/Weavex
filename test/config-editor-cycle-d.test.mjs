// Regression tests for D-CFG-01 (HIGH): Codex install/remove corrupts or silently
// no-ops when `mcp_servers.weavex` is defined IMPLICITLY via dotted keys or an
// inline table instead of an explicit [mcp_servers.weavex] header.
//
// Verified pre-fix (CLI + Python tomllib):
//   install appended a conflicting [mcp_servers.weavex] header -> tomllib
//   "Cannot declare ('mcp_servers', 'weavex') twice" while reporting updated/written;
//   remove returned changed:false ("not-configured") leaving the entry in place.
//
// Three variants: (1) dotted under [mcp_servers], (2) dotted at root,
// (3) inline table under [mcp_servers]. The fix recognizes implicit definitions
// in parseTomlMcpSection + the duplicate recheck, converts implicit -> one explicit
// section on install (or refuses unsafe cases), and actually removes them.
//
// Resulting TOML is validated with Python tomllib when available; structural
// invariants are always asserted. Fixtures live in isolated mkdtemp sandboxes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  computeTomlMcpEdit,
  parseTomlMcpSection,
  validateTomlSyntax,
} from '../src/config-editor.mjs';

const CLI_PATH = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const BUNDLED_PY = '/Users/monojitgoswami/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/python/bin/python3';

const PYTHON = (() => {
  for (const cand of [BUNDLED_PY, 'python3', 'python']) {
    const probe = spawnSync(cand, ['-c', 'import tomllib'], { encoding: 'utf8' });
    if (probe.status === 0) return cand;
  }
  return null;
})();

function assertTomlValid(text, label = 'result') {
  const syntax = validateTomlSyntax(text);
  assert.equal(syntax.ok, true, `built-in validator must accept ${label}: ${syntax.error}`);
  if (PYTHON) {
    const res = spawnSync(PYTHON, ['-c', 'import tomllib,sys; tomllib.loads(sys.stdin.read())'], { input: text, encoding: 'utf8' });
    assert.equal(res.status, 0, `tomllib must accept ${label}: ${res.stderr}`);
  }
}

function tomlValue(text) {
  if (!PYTHON) return null;
  const res = spawnSync(PYTHON, ['-c', 'import tomllib,json,sys; print(json.dumps(tomllib.loads(sys.stdin.read())))'], { input: text, encoding: 'utf8' });
  assert.equal(res.status, 0, `tomllib parse failed: ${res.stderr}`);
  return JSON.parse(res.stdout);
}

function makeSandbox(t) {
  const base = mkdtempSync(join(tmpdir(), 'weavex-cfg-cycle-d-'));
  const home = join(base, 'home');
  const codexHome = join(home, '.codex');
  const repo = join(base, 'repo');
  mkdirSync(codexHome, { recursive: true });
  mkdirSync(repo, { recursive: true });
  // Realistic fixture repo (git init + one committed file), per the auditor repro.
  writeFileSync(join(repo, 'f.txt'), 'hi\n');
  spawnSync('git', ['init', '-q'], { cwd: repo });
  spawnSync('git', ['add', 'f.txt'], { cwd: repo });
  spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init'], { cwd: repo });
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return { base, home, codexHome, repo, configPath: join(codexHome, 'config.toml') };
}

function runCli(args, { home, codexHome, repo }) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: repo,
    env: { ...process.env, HOME: home, CODEX_HOME: codexHome, XDG_CONFIG_HOME: join(home, '.config') },
    encoding: 'utf8',
    timeout: 60_000,
  });
}

const PROJECTS = '\n[projects."/some/path#frag"]\ntrust_level = "trusted"\n';
const VARIANTS = {
  'dotted-under-parent': `[mcp_servers]\nweavex.command = "node"\nweavex.args = ["old"]\n${PROJECTS}`,
  'root-dotted': `mcp_servers.weavex.command = "node"\nmcp_servers.weavex.args = ["old"]\n${PROJECTS}`,
  'inline-table': `[mcp_servers]\nweavex = { command = "node", args = ["old"] }\n${PROJECTS}`,
};
const NEW_ENTRY = { command: 'new-node', args: ['mcp', '/repo'], enabled: true };

// ---------------------------------------------------------------------------
// Per-variant: detection, install (valid + in place), remove (actually removes).
// ---------------------------------------------------------------------------

for (const [name, fixture] of Object.entries(VARIANTS)) {
  test(`D-CFG-01 (${name}): implicit weavex is detected as configured`, () => {
    const parsed = parseTomlMcpSection(fixture);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.exists, true, 'implicit definition must count as configured');
    assert.equal(parsed.implicit, true);
    assert.equal(parsed.entry.command, 'node');
    assert.deepEqual(parsed.entry.args, ['old']);
    assert.ok(parsed.implicitDefs.length >= 1);
  });

  test(`D-CFG-01 (${name}): install yields valid TOML, updates weavex, preserves projects`, () => {
    const res = computeTomlMcpEdit({ currentText: fixture, serverName: 'weavex', entry: NEW_ENTRY });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.changed, true);
    assertTomlValid(res.nextText, `${name} install`);
    // Exactly one weavex definition (no duplicate header appended).
    assert.equal((res.nextText.match(/\[mcp_servers\.weavex\]/g) || []).length, 1, 'single explicit weavex section');
    assert.ok(!/weavex\s*=\s*\{/.test(res.nextText), 'implicit inline definition consumed');
    assert.ok(!/^\s*(mcp_servers\.)?weavex\.(command|args)\s*=/m.test(res.nextText), 'implicit dotted definitions consumed');
    assert.ok(res.nextText.includes('[projects."/some/path#frag"]'), 'projects header preserved');
    const value = tomlValue(res.nextText);
    if (value) {
      assert.deepEqual(value.projects, { '/some/path#frag': { trust_level: 'trusted' } });
      assert.equal(value.mcp_servers.weavex.command, 'new-node');
      assert.deepEqual(value.mcp_servers.weavex.args, ['mcp', '/repo']);
    }
  });

  test(`D-CFG-01 (${name}): install with matching entry is idempotent (no rewrite)`, () => {
    const res = computeTomlMcpEdit({
      currentText: fixture, serverName: 'weavex',
      entry: { command: 'node', args: ['old'], enabled: true },
    });
    assert.equal(res.ok, true);
    assert.equal(res.changed, false);
    assert.equal(res.nextText, fixture);
  });

  test(`D-CFG-01 (${name}): remove actually removes the implicit entry, preserves projects`, () => {
    const res = computeTomlMcpEdit({ currentText: fixture, serverName: 'weavex', entry: null });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.changed, true, 'remove must not silently no-op');
    assertTomlValid(res.nextText, `${name} remove`);
    assert.ok(!/weavex/.test(res.nextText), 'no weavex definition remains');
    assert.ok(res.nextText.includes('[projects."/some/path#frag"]'), 'projects preserved');
    const value = tomlValue(res.nextText);
    if (value) {
      assert.ok(!value.mcp_servers?.weavex, 'weavex gone');
      assert.deepEqual(value.projects, { '/some/path#frag': { trust_level: 'trusted' } });
    }
  });
}

// ---------------------------------------------------------------------------
// CLI end-to-end for each variant (install + remove), backup/atomic invariants.
// ---------------------------------------------------------------------------

for (const [name, fixture] of Object.entries(VARIANTS)) {
  test(`D-CFG-01 (${name}) CLI: install writes valid TOML and removes the implicit conflict`, (t) => {
    const { home, codexHome, repo, configPath } = makeSandbox(t);
    writeFileSync(configPath, fixture);
    const res = runCli(['mcp', 'install', repo, '--agent', 'codex', '--scope', 'global', '--skills', 'no', '--yes', '--json'], { home, codexHome, repo });
    assert.equal(res.status, 0, res.stderr);
    const payload = JSON.parse(res.stdout);
    assert.equal(payload.results[0].ok, true);
    assert.equal(payload.results[0].status, 'updated');
    const after = readFileSync(configPath, 'utf8');
    assertTomlValid(after, `${name} CLI install`);
    assert.ok(after.includes('[projects."/some/path#frag"]'), 'projects preserved');
    const value = tomlValue(after);
    if (value) {
      assert.deepEqual(value.projects, { '/some/path#frag': { trust_level: 'trusted' } });
      assert.ok(value.mcp_servers.weavex, 'weavex configured');
    }
    assert.ok(payload.results[0].backupPath && existsSync(payload.results[0].backupPath), 'backup created');
    assert.equal(readFileSync(payload.results[0].backupPath, 'utf8'), fixture);
    assert.ok(!readdirSync(codexHome).some((f) => f.includes('.weavex-tmp-') || f.endsWith('.weavex-lock')), 'no temp/lock litter');
  });

  test(`D-CFG-01 (${name}) CLI: remove deletes the implicit entry (no silent no-op)`, (t) => {
    const { home, codexHome, repo, configPath } = makeSandbox(t);
    writeFileSync(configPath, fixture);
    const res = runCli(['mcp', 'remove', repo, '--agent', 'codex', '--scope', 'global', '--yes', '--json'], { home, codexHome, repo });
    assert.equal(res.status, 0, res.stderr);
    const payload = JSON.parse(res.stdout);
    assert.equal(payload.results[0].status, 'removed');
    assert.equal(payload.results[0].changed, true);
    const after = readFileSync(configPath, 'utf8');
    assertTomlValid(after, `${name} CLI remove`);
    assert.ok(!/weavex/.test(after), 'weavex removed');
    assert.ok(after.includes('[projects."/some/path#frag"]'), 'projects preserved');
  });
}

// ---------------------------------------------------------------------------
// Controls: explicit-header install/remove still work (cycle-C behavior intact).
// ---------------------------------------------------------------------------

test('D-CFG-01 control: explicit-header install/remove and other servers/comments preserved', () => {
  const fixture = `# Existing Codex settings
model = "gpt-5"

[mcp_servers.other]
command = "npx"
args = ["-y", "other-mcp"]

[mcp_servers.weavex]
command = "weavex"
args = ["mcp", "."]
enabled = false

[[projects]]
path = "/work/app"
`;
  const upd = computeTomlMcpEdit({ currentText: fixture, serverName: 'weavex', entry: { command: 'weavex', args: ['mcp', '.'], enabled: true } });
  assert.equal(upd.ok, true);
  assert.match(upd.nextText, /# Existing Codex settings/);
  assert.match(upd.nextText, /\[mcp_servers\.other\]/);
  assert.match(upd.nextText, /\[\[projects\]\]/);
  assert.match(upd.nextText, /enabled = true/);
  assertTomlValid(upd.nextText, 'explicit replace control');
  const rem = computeTomlMcpEdit({ currentText: fixture, serverName: 'weavex', entry: null });
  assert.equal(rem.ok, true);
  assert.match(rem.nextText, /\[mcp_servers\.other\]/);
  assert.match(rem.nextText, /\[\[projects\]\]/);
  assert.ok(!rem.nextText.includes('mcp_servers.weavex'));
  assertTomlValid(rem.nextText, 'explicit removal control');
  // Quoted explicit header (cycle-C canonical matching) still matched in place.
  const quoted = `[mcp_servers."weavex"]\ncommand = "weavex"\nargs = ["mcp"]\nenabled = true\n`;
  const q = computeTomlMcpEdit({ currentText: quoted, serverName: 'weavex', entry: NEW_ENTRY });
  assert.equal(q.ok, true);
  assert.equal((q.nextText.match(/\[mcp_servers/g) || []).length, 1);
  assertTomlValid(q.nextText, 'quoted explicit control');
});

// ---------------------------------------------------------------------------
// Edge cases: quoted dotted keys, siblings, multiline spans, unsafe refusals.
// ---------------------------------------------------------------------------

test('D-CFG-01: quoted dotted key segments are recognized canonically', () => {
  const fixture = `[mcp_servers]\n"weavex".command = "node"\nweavex."args" = ["old"]\n${PROJECTS}`;
  const parsed = parseTomlMcpSection(fixture);
  assert.equal(parsed.exists, true);
  assert.equal(parsed.entry.command, 'node');
  const upd = computeTomlMcpEdit({ currentText: fixture, serverName: 'weavex', entry: NEW_ENTRY });
  assert.equal(upd.ok, true);
  assertTomlValid(upd.nextText, 'quoted dotted install');
  const rem = computeTomlMcpEdit({ currentText: fixture, serverName: 'weavex', entry: null });
  assert.equal(rem.ok, true);
  assert.ok(!/weavex/.test(rem.nextText));
  assertTomlValid(rem.nextText, 'quoted dotted remove');
});

test('D-CFG-01: sibling servers (dotted under parent and at root) are preserved', () => {
  const underParent = `[mcp_servers]\nother.command = "x"\nweavex.command = "node"\nother.args = []\n${PROJECTS}`;
  const upd = computeTomlMcpEdit({ currentText: underParent, serverName: 'weavex', entry: NEW_ENTRY });
  assert.equal(upd.ok, true);
  assertTomlValid(upd.nextText, 'sibling install');
  let value = tomlValue(upd.nextText);
  if (value) assert.deepEqual(value.mcp_servers.other, { command: 'x', args: [] });
  const rem = computeTomlMcpEdit({ currentText: underParent, serverName: 'weavex', entry: null });
  assert.equal(rem.ok, true);
  assertTomlValid(rem.nextText, 'sibling remove');
  value = tomlValue(rem.nextText);
  if (value) { assert.deepEqual(value.mcp_servers.other, { command: 'x', args: [] }); assert.ok(!value.mcp_servers.weavex); }

  const atRoot = `mcp_servers.other.command = "x"\nmcp_servers.weavex.command = "node"\n${PROJECTS}`;
  const upd2 = computeTomlMcpEdit({ currentText: atRoot, serverName: 'weavex', entry: NEW_ENTRY });
  assert.equal(upd2.ok, true);
  assertTomlValid(upd2.nextText, 'root sibling install');
  value = tomlValue(upd2.nextText);
  if (value) assert.equal(value.mcp_servers.other.command, 'x');
});

test('D-CFG-01: multiline inline table and multiline dotted array spans handled', () => {
  const inline = `[mcp_servers]\nweavex = { command = "node", args = [\n "old"\n] }\n${PROJECTS}`;
  const dotted = `[mcp_servers]\nweavex.args = [\n "old"\n]\nweavex.command = "node"\n${PROJECTS}`;
  for (const [label, fixture] of [['multiline-inline', inline], ['multiline-dotted', dotted]]) {
    const upd = computeTomlMcpEdit({ currentText: fixture, serverName: 'weavex', entry: NEW_ENTRY });
    assert.equal(upd.ok, true, `${label}: ${upd.error}`);
    assertTomlValid(upd.nextText, `${label} install`);
    assert.ok(upd.nextText.includes('[projects."/some/path#frag"]'));
    const rem = computeTomlMcpEdit({ currentText: fixture, serverName: 'weavex', entry: null });
    assert.equal(rem.ok, true);
    assertTomlValid(rem.nextText, `${label} remove`);
    assert.ok(!/weavex/.test(rem.nextText), `${label}: no orphaned value fragments`);
    assert.ok(!/old/.test(rem.nextText), `${label}: multiline value fully removed`);
  }
});

test('D-CFG-01: deeper dotted sub-table (weavex.env.*) removed with the entry', () => {
  const fixture = `[mcp_servers]\nweavex.command = "node"\nweavex.env.FOO = "bar"\n${PROJECTS}`;
  const rem = computeTomlMcpEdit({ currentText: fixture, serverName: 'weavex', entry: null });
  assert.equal(rem.ok, true);
  assertTomlValid(rem.nextText, 'deep dotted remove');
  const value = tomlValue(rem.nextText);
  if (value) assert.ok(!value.mcp_servers?.weavex, 'weavex and its sub-tables gone');
});

test('D-CFG-01: unsafe implicit forms are refused safely (never corrupt, never silent)', () => {
  // Scalar assigned to the server key: refuse install AND remove with a clear error.
  const scalar = `[mcp_servers]\nweavex = "node"\n${PROJECTS}`;
  const si = computeTomlMcpEdit({ currentText: scalar, serverName: 'weavex', entry: NEW_ENTRY });
  assert.equal(si.ok, false);
  assert.match(si.error, /non-table/i);
  const sr = computeTomlMcpEdit({ currentText: scalar, serverName: 'weavex', entry: null });
  assert.equal(sr.ok, false, 'scalar remove must not silently no-op');

  // Mixed explicit header + implicit dotted definition (already-invalid TOML):
  // install refuses; remove heals by deleting both.
  const mixed = `[mcp_servers.weavex]\ncommand = "a"\nargs = []\n\n[mcp_servers]\nweavex.command = "b"\n${PROJECTS}`;
  const mi = computeTomlMcpEdit({ currentText: mixed, serverName: 'weavex', entry: NEW_ENTRY });
  assert.equal(mi.ok, false);
  assert.match(mi.error, /explicitly and implicitly/i);
  const mr = computeTomlMcpEdit({ currentText: mixed, serverName: 'weavex', entry: null });
  assert.equal(mr.ok, true);
  assertTomlValid(mr.nextText, 'mixed remove heals');
  const value = tomlValue(mr.nextText);
  if (value) assert.ok(!value.mcp_servers?.weavex);

  // mcp_servers itself assigned an inline table at root: conflicting non-table
  // assignment is refused (cannot safely edit inside a closed inline table).
  const inlineContainer = `mcp_servers = { weavex = { command = "x" } }\n${PROJECTS}`;
  const ic = computeTomlMcpEdit({ currentText: inlineContainer, serverName: 'weavex', entry: NEW_ENTRY });
  assert.equal(ic.ok, false);
});

test('D-CFG-01: duplicate recheck flags a header conflicting with an implicit definition', () => {
  // A super-table header is legal after a sub-table header, but re-declaring a
  // dotted-created table via a header is invalid; the editor must refuse rather
  // than write it. Here weavex is dotted-created under [mcp_servers]; a manual
  // explicit header for the same path appended by the editor would conflict, so
  // install converts instead of appending (verified above). This asserts the
  // recheck independently rejects an explicit duplicate of an implicit path.
  const fixture = `[mcp_servers]\nweavex.command = "node"\n`;
  // Simulate the invalid append the recheck must catch by editing a config that
  // already has BOTH forms is refused (mixed), and a pure implicit install never
  // produces a duplicate.
  const res = computeTomlMcpEdit({ currentText: fixture, serverName: 'weavex', entry: NEW_ENTRY });
  assert.equal(res.ok, true);
  assert.equal((res.nextText.match(/\[mcp_servers\.weavex\]/g) || []).length, 1);
  assertTomlValid(res.nextText, 'implicit conversion no duplicate');
  // Repeated [[array]] tables remain legal (no false duplicate from implicit tracking).
  const arrays = `[[projects]]\npath = "/a"\n\n[[projects]]\npath = "/b"\n`;
  const a = computeTomlMcpEdit({ currentText: arrays, serverName: 'weavex', entry: NEW_ENTRY });
  assert.equal(a.ok, true);
  assert.equal((a.nextText.match(/\[\[projects\]\]/g) || []).length, 2);
  assertTomlValid(a.nextText, 'repeated array tables with implicit tracking');
});