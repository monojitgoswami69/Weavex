// Regression tests for F-CFG-01 (HIGH): TOML multiline escaped-quote mis-parse
// silently DELETES unrelated tables on Codex install/remove (data loss).
//
// Verified pre-fix (CLI + Python tomllib): for the VALID value
//   desc = """a\"""b"""   (tomllib -> a"""b)
// scanTomlLines used line.indexOf('"""', i+3), treating the escaped \""" as the
// close and re-opening a PHANTOM multiline at the trailing """. The phantom
// swallowed every following line; [projects."/important"] was marked skipped,
// parseTomlMcpSection extended the weavex section to EOF (endLine = lines.length),
// and install-replace/remove deleted EVERY table after weavex while
// validateTomlSyntax still passed and the CLI reported success.
//
// Fix: escape-aware multiline basic-string close detection (same-line AND
// continuation lines; literal ''' has no escapes) + a defense-in-depth safety net
// that refuses any edit dropping an unrelated table. C/D behavior preserved.
//
// Resulting TOML validated with Python tomllib when available; structural
// invariants always asserted. Fixtures in isolated mkdtemp sandboxes.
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
  findDroppedUnrelatedTomlTable,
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
  const base = mkdtempSync(join(tmpdir(), 'weavex-cfg-cycle-f-'));
  const home = join(base, 'home');
  const codexHome = join(home, '.codex');
  const repo = join(base, 'repo');
  mkdirSync(codexHome, { recursive: true });
  mkdirSync(repo, { recursive: true });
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

const NEW_ENTRY = { command: 'new-node', args: ['mcp', '/repo'], enabled: true };
const PROJECTS_HEADER = '[projects."/important"]';

// The reported repro: escaped triple quote inside a multiline basic string,
// followed by an unrelated [projects] table and another multiline value.
const REPORTED = `[mcp_servers.weavex]
command = "old-node"
desc = """a\\"""b"""
[projects."/important"]
trust_level = "trusted"
note = """z"""
`;

// ---------------------------------------------------------------------------
// Reported repro: detection stops at [projects]; install/remove preserve it.
// ---------------------------------------------------------------------------

test('F-CFG-01: escaped-triple multiline parses correctly (section ends at [projects], not EOF)', () => {
  assertTomlValid(REPORTED, 'reported fixture');
  const value = tomlValue(REPORTED);
  if (value) assert.equal(value.mcp_servers.weavex.desc, 'a"""b', 'tomllib decodes escaped triple');
  const parsed = parseTomlMcpSection(REPORTED);
  assert.equal(parsed.exists, true);
  const projectsLine = REPORTED.split('\n').indexOf(PROJECTS_HEADER);
  assert.equal(parsed.endLine, projectsLine, 'weavex section must end at the [projects] header, not EOF');
});

test('F-CFG-01: install preserves [projects] and yields valid TOML (no silent deletion)', () => {
  const res = computeTomlMcpEdit({ currentText: REPORTED, serverName: 'weavex', entry: NEW_ENTRY });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.changed, true);
  assertTomlValid(res.nextText, 'reported install');
  assert.ok(res.nextText.includes(PROJECTS_HEADER), '[projects."/important"] preserved');
  assert.ok(res.nextText.includes('trust_level = "trusted"'), 'projects body preserved');
  const value = tomlValue(res.nextText);
  if (value) {
    assert.deepEqual(value.projects, { '/important': { trust_level: 'trusted', note: 'z' } });
    assert.equal(value.mcp_servers.weavex.command, 'new-node');
  }
});

test('F-CFG-01: remove preserves [projects] and actually removes weavex', () => {
  const res = computeTomlMcpEdit({ currentText: REPORTED, serverName: 'weavex', entry: null });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.changed, true);
  assertTomlValid(res.nextText, 'reported remove');
  assert.ok(res.nextText.includes(PROJECTS_HEADER), '[projects."/important"] preserved');
  assert.ok(!/mcp_servers\.weavex/.test(res.nextText), 'weavex removed');
  const value = tomlValue(res.nextText);
  if (value) {
    assert.deepEqual(value.projects, { '/important': { trust_level: 'trusted', note: 'z' } });
    assert.ok(!value.mcp_servers?.weavex);
  }
});

test('F-CFG-01 CLI: install keeps [projects], valid TOML, byte-for-byte backup', (t) => {
  const { home, codexHome, repo, configPath } = makeSandbox(t);
  writeFileSync(configPath, REPORTED);
  const res = runCli(['mcp', 'install', repo, '--agent', 'codex', '--scope', 'global', '--skills', 'no', '--yes', '--json'], { home, codexHome, repo });
  assert.equal(res.status, 0, res.stderr);
  const payload = JSON.parse(res.stdout);
  assert.equal(payload.results[0].ok, true);
  assert.equal(payload.results[0].status, 'updated');
  const after = readFileSync(configPath, 'utf8');
  assertTomlValid(after, 'CLI install');
  assert.ok(after.includes(PROJECTS_HEADER), '[projects] preserved on disk');
  assert.ok(after.includes('trust_level = "trusted"'));
  const value = tomlValue(after);
  if (value) assert.deepEqual(value.projects, { '/important': { trust_level: 'trusted', note: 'z' } });
  assert.ok(payload.results[0].backupPath && existsSync(payload.results[0].backupPath), 'backup created');
  assert.equal(readFileSync(payload.results[0].backupPath, 'utf8'), REPORTED, 'backup byte-for-byte');
  assert.ok(!readdirSync(codexHome).some((f) => f.includes('.weavex-tmp-') || f.endsWith('.weavex-lock')), 'no temp/lock litter');
});

test('F-CFG-01 CLI: remove keeps [projects] and deletes weavex', (t) => {
  const { home, codexHome, repo, configPath } = makeSandbox(t);
  writeFileSync(configPath, REPORTED);
  const res = runCli(['mcp', 'remove', repo, '--agent', 'codex', '--scope', 'global', '--yes', '--json'], { home, codexHome, repo });
  assert.equal(res.status, 0, res.stderr);
  const payload = JSON.parse(res.stdout);
  assert.equal(payload.results[0].status, 'removed');
  assert.equal(payload.results[0].changed, true);
  const after = readFileSync(configPath, 'utf8');
  assertTomlValid(after, 'CLI remove');
  assert.ok(after.includes(PROJECTS_HEADER), '[projects] preserved on disk');
  assert.ok(!/mcp_servers\.weavex/.test(after), 'weavex removed');
});

// ---------------------------------------------------------------------------
// Escape-parity variants and multiline literal strings.
// ---------------------------------------------------------------------------

test('F-CFG-01: even-backslash close ("""x\\\\""") is a real close; projects preserved', () => {
  const fixture = `[mcp_servers.weavex]\ncommand = "old"\ndesc = """x\\\\"""\n${PROJECTS_HEADER}\ntrust_level = "trusted"\n`;
  assertTomlValid(fixture, 'even-backslash fixture');
  const value = tomlValue(fixture);
  if (value) assert.equal(value.mcp_servers.weavex.desc, 'x\\');
  const parsed = parseTomlMcpSection(fixture);
  assert.equal(parsed.endLine, fixture.split('\n').indexOf(PROJECTS_HEADER));
  const res = computeTomlMcpEdit({ currentText: fixture, serverName: 'weavex', entry: NEW_ENTRY });
  assert.equal(res.ok, true);
  assertTomlValid(res.nextText, 'even-backslash install');
  assert.ok(res.nextText.includes(PROJECTS_HEADER));
});

test('F-CFG-01: escaped quote then close ("""a\\"""") preserves projects', () => {
  const fixture = `[mcp_servers.weavex]\ncommand = "old"\ndesc = """a\\""""\n${PROJECTS_HEADER}\ntrust_level = "trusted"\n`;
  assertTomlValid(fixture, 'escaped-quote-close fixture');
  const value = tomlValue(fixture);
  if (value) assert.equal(value.mcp_servers.weavex.desc, 'a"');
  const res = computeTomlMcpEdit({ currentText: fixture, serverName: 'weavex', entry: NEW_ENTRY });
  assert.equal(res.ok, true);
  assertTomlValid(res.nextText, 'escaped-quote-close install');
  assert.ok(res.nextText.includes(PROJECTS_HEADER));
});

test('F-CFG-01: multiline literal \'\'\' spanning lines (with fake header inside) preserves real projects', () => {
  const fixture = `[mcp_servers.weavex]
command = "old"
desc = '''line1
a"b
[projects."/fake"]
line2'''
[projects."/important"]
trust_level = "trusted"
`;
  assertTomlValid(fixture, 'literal-span fixture');
  const value = tomlValue(fixture);
  if (value) {
    assert.equal(value.mcp_servers.weavex.desc, 'line1\na"b\n[projects."/fake"]\nline2');
    assert.ok(!value.projects?.['/fake'], 'fake header inside literal is content, not a table');
    assert.deepEqual(value.projects, { '/important': { trust_level: 'trusted' } });
  }
  const parsed = parseTomlMcpSection(fixture);
  assert.equal(parsed.endLine, fixture.split('\n').indexOf(PROJECTS_HEADER));
  const res = computeTomlMcpEdit({ currentText: fixture, serverName: 'weavex', entry: NEW_ENTRY });
  assert.equal(res.ok, true);
  assertTomlValid(res.nextText, 'literal-span install');
  assert.ok(res.nextText.includes(PROJECTS_HEADER), 'real projects preserved');
  const rem = computeTomlMcpEdit({ currentText: fixture, serverName: 'weavex', entry: null });
  assert.equal(rem.ok, true);
  assertTomlValid(rem.nextText, 'literal-span remove');
  assert.ok(rem.nextText.includes(PROJECTS_HEADER));
});

test('F-CFG-01: escaped triple on a continuation line does not falsely close; projects preserved', () => {
  const fixture = `[mcp_servers.weavex]
command = "old"
desc = """start
a\\"""b
end"""
[projects."/important"]
trust_level = "trusted"
`;
  assertTomlValid(fixture, 'continuation-escaped fixture');
  const value = tomlValue(fixture);
  if (value) assert.equal(value.mcp_servers.weavex.desc, 'start\na"""b\nend');
  const parsed = parseTomlMcpSection(fixture);
  assert.equal(parsed.endLine, fixture.split('\n').indexOf(PROJECTS_HEADER));
  const res = computeTomlMcpEdit({ currentText: fixture, serverName: 'weavex', entry: NEW_ENTRY });
  assert.equal(res.ok, true);
  assertTomlValid(res.nextText, 'continuation-escaped install');
  assert.ok(res.nextText.includes(PROJECTS_HEADER));
});

// ---------------------------------------------------------------------------
// Safety net: refuse unsafe writes; never silently drop unrelated data.
// ---------------------------------------------------------------------------

test('F-CFG-01 safety net: genuinely unclosed multiline is refused safely (no write)', () => {
  const fixture = `[mcp_servers.weavex]\ncommand = "old"\ndesc = """never closed\n${PROJECTS_HEADER}\ntrust_level = "trusted"\n`;
  assert.equal(validateTomlSyntax(fixture).ok, false, 'unclosed multiline must fail validation');
  const res = computeTomlMcpEdit({ currentText: fixture, serverName: 'weavex', entry: NEW_ENTRY });
  assert.equal(res.ok, false, 'must refuse, not write');
  assert.match(res.error, /Unclosed TOML/i);
  const rem = computeTomlMcpEdit({ currentText: fixture, serverName: 'weavex', entry: null });
  assert.equal(rem.ok, false, 'remove must also refuse unsafe input');
});

test('F-CFG-01 safety net: predicate detects a dropped unrelated table', () => {
  const before = `[mcp_servers.weavex]\ncommand = "x"\n${PROJECTS_HEADER}\ntrust_level = "trusted"\n`;
  const after = '[mcp_servers.weavex]\ncommand = "y"\n'; // projects dropped (simulated overshoot)
  assert.equal(findDroppedUnrelatedTomlTable(before, after, 'weavex'), 'projects./important');
});

test('F-CFG-01 safety net: predicate passes when unrelated tables are preserved', () => {
  const before = `[mcp_servers.weavex]\ncommand = "x"\n${PROJECTS_HEADER}\ntrust_level = "trusted"\n`;
  const after = `[mcp_servers.weavex]\ncommand = "y"\n${PROJECTS_HEADER}\ntrust_level = "trusted"\n`;
  assert.equal(findDroppedUnrelatedTomlTable(before, after, 'weavex'), null);
});

test('F-CFG-01 safety net: predicate ignores weavex and its sub-tables (intended removal)', () => {
  const before = `[mcp_servers.weavex]\ncommand = "x"\n[mcp_servers.weavex.env]\nFOO = "bar"\n${PROJECTS_HEADER}\ntrust_level = "t"\n`;
  const after = `${PROJECTS_HEADER}\ntrust_level = "t"\n`; // weavex + sub-table removed on purpose
  assert.equal(findDroppedUnrelatedTomlTable(before, after, 'weavex'), null);
});

// ---------------------------------------------------------------------------
// Controls: plain multiline, single-line escaped quote, explicit + implicit weavex.
// ---------------------------------------------------------------------------

test('F-CFG-01 control: plain multiline and single-line escaped quote do not corrupt', () => {
  const plain = `[mcp_servers.weavex]\ncommand = "old"\ndesc = """hello"""\n${PROJECTS_HEADER}\ntrust_level = "trusted"\n`;
  const single = `[mcp_servers.weavex]\ncommand = "old"\ndesc = "a\\"b"\n${PROJECTS_HEADER}\ntrust_level = "trusted"\n`;
  for (const [label, fixture] of [['plain-multiline', plain], ['single-line-escaped', single]]) {
    assertTomlValid(fixture, `${label} fixture`);
    const inst = computeTomlMcpEdit({ currentText: fixture, serverName: 'weavex', entry: NEW_ENTRY });
    assert.equal(inst.ok, true, `${label}: ${inst.error}`);
    assertTomlValid(inst.nextText, `${label} install`);
    assert.ok(inst.nextText.includes(PROJECTS_HEADER), `${label}: projects preserved`);
    const rem = computeTomlMcpEdit({ currentText: fixture, serverName: 'weavex', entry: null });
    assert.equal(rem.ok, true);
    assertTomlValid(rem.nextText, `${label} remove`);
    assert.ok(rem.nextText.includes(PROJECTS_HEADER));
  }
});

test('F-CFG-01 control: explicit weavex install/remove + other servers/comments preserved (C intact)', () => {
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
  assertTomlValid(upd.nextText, 'explicit replace control');
  const rem = computeTomlMcpEdit({ currentText: fixture, serverName: 'weavex', entry: null });
  assert.equal(rem.ok, true);
  assert.match(rem.nextText, /\[mcp_servers\.other\]/);
  assert.ok(!rem.nextText.includes('mcp_servers.weavex'));
  assertTomlValid(rem.nextText, 'explicit removal control');
});

test('F-CFG-01 control: implicit weavex (dotted + inline) still works (D intact)', () => {
  const dotted = `[mcp_servers]\nweavex.command = "node"\nweavex.args = ["old"]\n${PROJECTS_HEADER}\ntrust_level = "trusted"\n`;
  const inline = `[mcp_servers]\nweavex = { command = "node", args = ["old"] }\n${PROJECTS_HEADER}\ntrust_level = "trusted"\n`;
  for (const [label, fixture] of [['dotted', dotted], ['inline', inline]]) {
    const parsed = parseTomlMcpSection(fixture);
    assert.equal(parsed.exists, true, `${label}: detected`);
    assert.equal(parsed.implicit, true);
    const inst = computeTomlMcpEdit({ currentText: fixture, serverName: 'weavex', entry: NEW_ENTRY });
    assert.equal(inst.ok, true, `${label}: ${inst.error}`);
    assertTomlValid(inst.nextText, `${label} implicit install`);
    assert.ok(inst.nextText.includes(PROJECTS_HEADER));
    const rem = computeTomlMcpEdit({ currentText: fixture, serverName: 'weavex', entry: null });
    assert.equal(rem.ok, true);
    assert.equal(rem.changed, true);
    assertTomlValid(rem.nextText, `${label} implicit remove`);
    assert.ok(!/weavex/.test(rem.nextText));
    assert.ok(rem.nextText.includes(PROJECTS_HEADER));
  }
});

test('F-CFG-01 control: repeated [[projects]] array tables are not falsely flagged', () => {
  const fixture = `[mcp_servers.weavex]\ncommand = "old"\ndesc = """a\\"""b"""\n\n[[projects]]\npath = "/a"\n\n[[projects]]\npath = "/b"\n`;
  const res = computeTomlMcpEdit({ currentText: fixture, serverName: 'weavex', entry: NEW_ENTRY });
  assert.equal(res.ok, true, res.error);
  assert.equal((res.nextText.match(/\[\[projects\]\]/g) || []).length, 2, 'both array tables preserved');
  assertTomlValid(res.nextText, 'array tables control');
});
