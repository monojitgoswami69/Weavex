// Regression tests for C-CFG-01 (HIGH): Codex TOML config corruption via a
// non-quote-aware table-header parser in src/config-editor.mjs.
//
// Verified failure modes (reproduced via CLI + Python tomllib before the fix):
//   1. removal deleted unrelated tables after an unparseable quoted header
//      (e.g. [projects."/Users/test/repo#frag"] — '#' inside a quoted key);
//   2. replace swallowed unrelated tables / removal emptied the whole config
//      (e.g. [projects."/Users/test/repo[1]"] — brackets inside a quoted key);
//   3. install appended a duplicate bare [mcp_servers.weavex] next to an
//      existing quoted [mcp_servers."weavex"], producing TOML that tomllib
//      rejects ("Cannot declare ('mcp_servers', 'weavex') twice").
//
// The fix makes header parsing quote-aware, compares canonical (unquoted) key
// segments, and rechecks edits for duplicate table declarations. These tests
// cover all three modes, canonical quoted/bare equivalence, and bare-key
// controls. Resulting TOML is validated with Python tomllib when available
// (python3/python with tomllib on PATH); otherwise the built-in validator plus
// structural invariants are asserted. All fixtures live in isolated mkdtemp
// sandboxes; no real user config is touched.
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

// Locate a Python with tomllib (3.11+) for authoritative TOML validation.
const PYTHON = (() => {
  for (const cand of ['python3', 'python']) {
    const probe = spawnSync(cand, ['-c', 'import tomllib'], { encoding: 'utf8' });
    if (probe.status === 0) return cand;
  }
  return null;
})();

function assertTomlValid(text, label = 'result') {
  const syntax = validateTomlSyntax(text);
  assert.equal(syntax.ok, true, `built-in validator must accept ${label}: ${syntax.error}`);
  if (PYTHON) {
    const res = spawnSync(PYTHON, ['-c', 'import tomllib,sys; tomllib.loads(sys.stdin.read())'], {
      input: text, encoding: 'utf8',
    });
    assert.equal(res.status, 0, `tomllib must accept ${label}: ${res.stderr}`);
  }
}

// Semantic parse via tomllib when available; null otherwise (structural asserts still run).
function tomlValue(text) {
  if (!PYTHON) return null;
  const res = spawnSync(PYTHON, ['-c', 'import tomllib,json,sys; print(json.dumps(tomllib.loads(sys.stdin.read())))'], {
    input: text, encoding: 'utf8',
  });
  assert.equal(res.status, 0, `tomllib parse failed: ${res.stderr}`);
  return JSON.parse(res.stdout);
}

function makeSandbox(t) {
  const base = mkdtempSync(join(tmpdir(), 'weavex-cfg-cycle-c-'));
  const home = join(base, 'home');
  const codexHome = join(home, '.codex');
  const repo = join(base, 'repo');
  mkdirSync(codexHome, { recursive: true });
  mkdirSync(repo, { recursive: true });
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

const ENTRY = { command: 'weavex', args: ['mcp', '/repo'], enabled: true };

const HASH_PROJECTS_FIXTURE = `# Codex config
[mcp_servers.weavex]
command = "weavex"
args = ["mcp", "/repo"]
enabled = true

[projects."/Users/test/repo#frag"]
trust_level = "trusted"

[notice]
hide_rate_limit_prompt = true
`;

const BRACKET_PROJECTS_FIXTURE = `[mcp_servers.weavex]
command = "weavex"
args = ["mcp"]

[projects."/Users/test/repo[1]"]
trust_level = "trusted"
`;

const QUOTED_WEAVEX_FIXTURE = `[mcp_servers."weavex"]
command = "weavex"
args = ["mcp"]
enabled = true
`;

// ---------------------------------------------------------------------------
// (a) Removal must preserve a following [projects."...#frag"] table.
// ---------------------------------------------------------------------------

test('C-CFG-01 (a): removal preserves following [projects."...#frag"] table', () => {
  const removed = computeTomlMcpEdit({ currentText: HASH_PROJECTS_FIXTURE, serverName: 'weavex', entry: null });
  assert.equal(removed.ok, true);
  assert.equal(removed.changed, true);
  assert.ok(!removed.nextText.includes('mcp_servers.weavex'), 'weavex section removed');
  assert.ok(removed.nextText.includes('[projects."/Users/test/repo#frag"]'), 'quoted projects header preserved verbatim');
  assert.ok(removed.nextText.includes('trust_level = "trusted"'), 'projects body preserved');
  assert.ok(removed.nextText.includes('# Codex config'), 'leading comment preserved');
  assert.ok(removed.nextText.includes('[notice]'), 'later unrelated table preserved');
  assertTomlValid(removed.nextText, 'removal with # projects path');
  const value = tomlValue(removed.nextText);
  if (value) {
    assert.deepEqual(value.projects, { '/Users/test/repo#frag': { trust_level: 'trusted' } });
    assert.equal(value.mcp_servers, undefined);
    assert.equal(value.notice.hide_rate_limit_prompt, true);
  }
  // Section end-detection stops at the quoted header, not EOF.
  const parsed = parseTomlMcpSection(HASH_PROJECTS_FIXTURE);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.exists, true);
  const projectsLine = HASH_PROJECTS_FIXTURE.split('\n').findIndex((l) => l.startsWith('[projects."'));
  assert.equal(parsed.endLine, projectsLine, 'section must end at the quoted projects header');
});

test('C-CFG-01 (a) CLI: mcp remove --json keeps quoted projects table and writes a backup', (t) => {
  const { home, codexHome, repo, configPath } = makeSandbox(t);
  writeFileSync(configPath, HASH_PROJECTS_FIXTURE);
  const res = runCli(['mcp', 'remove', repo, '--agent', 'codex', '--scope', 'global', '--yes', '--json'], { home, codexHome, repo });
  assert.equal(res.status, 0, res.stderr);
  const payload = JSON.parse(res.stdout);
  assert.equal(payload.results[0].status, 'removed');
  assert.equal(payload.results[0].ok, true);
  const after = readFileSync(configPath, 'utf8');
  assert.ok(after.includes('[projects."/Users/test/repo#frag"]'), 'CLI removal must not delete the projects table');
  assert.ok(!after.includes('mcp_servers.weavex'));
  assertTomlValid(after, 'CLI removal with # projects path');
  // Backup + atomic write contract remains intact.
  const backupPath = payload.results[0].backupPath;
  assert.ok(backupPath && existsSync(backupPath), 'timestamped .bak backup created');
  assert.equal(readFileSync(backupPath, 'utf8'), HASH_PROJECTS_FIXTURE);
  assert.ok(!readdirSync(codexHome).some((f) => f.includes('.weavex-tmp-') || f.endsWith('.weavex-lock')), 'no temp/lock litter');
});

// ---------------------------------------------------------------------------
// (b) Replace must preserve [projects."...[1]"] and never empty the config.
// ---------------------------------------------------------------------------

test('C-CFG-01 (b): replace preserves [projects."...[1]"] and never empties the config', () => {
  const updated = computeTomlMcpEdit({
    currentText: BRACKET_PROJECTS_FIXTURE,
    serverName: 'weavex',
    entry: { command: 'new-node', args: ['mcp', '/other'], enabled: true },
  });
  assert.equal(updated.ok, true);
  assert.equal(updated.changed, true);
  assert.ok(updated.nextText.length > 0, 'replace must never empty the file');
  assert.ok(updated.nextText.includes('[projects."/Users/test/repo[1]"]'), 'bracketed projects header preserved');
  assert.ok(updated.nextText.includes('trust_level = "trusted"'));
  assert.ok(updated.nextText.includes('command = "new-node"'), 'weavex entry updated');
  assert.equal((updated.nextText.match(/\[mcp_servers\.weavex\]/g) || []).length, 1, 'exactly one weavex table');
  assertTomlValid(updated.nextText, 'replace with bracketed projects path');
  const value = tomlValue(updated.nextText);
  if (value) {
    assert.deepEqual(value.projects, { '/Users/test/repo[1]': { trust_level: 'trusted' } });
    assert.equal(value.mcp_servers.weavex.command, 'new-node');
  }
  // The removal variant must not empty the file either (pre-fix: 0 bytes).
  const removed = computeTomlMcpEdit({ currentText: BRACKET_PROJECTS_FIXTURE, serverName: 'weavex', entry: null });
  assert.equal(removed.ok, true);
  assert.ok(removed.nextText.length > 0, 'removal must never empty a config with unrelated tables');
  assert.ok(removed.nextText.includes('[projects."/Users/test/repo[1]"]'));
  assert.ok(!removed.nextText.includes('mcp_servers'));
  assertTomlValid(removed.nextText, 'removal with bracketed projects path');
  // End-detection stops at the bracketed quoted header.
  const parsed = parseTomlMcpSection(BRACKET_PROJECTS_FIXTURE);
  const projectsLine = BRACKET_PROJECTS_FIXTURE.split('\n').findIndex((l) => l.startsWith('[projects."'));
  assert.equal(parsed.endLine, projectsLine);
});

test('C-CFG-01 (b) CLI: mcp install keeps bracketed projects table and stays valid TOML', (t) => {
  const { home, codexHome, repo, configPath } = makeSandbox(t);
  writeFileSync(configPath, BRACKET_PROJECTS_FIXTURE);
  const res = runCli(['mcp', 'install', repo, '--agent', 'codex', '--scope', 'global', '--skills', 'no', '--yes', '--json'], { home, codexHome, repo });
  assert.equal(res.status, 0, res.stderr);
  const payload = JSON.parse(res.stdout);
  assert.equal(payload.results[0].status, 'updated');
  const after = readFileSync(configPath, 'utf8');
  assert.ok(after.length > 0, 'install must never empty the config');
  assert.ok(after.includes('[projects."/Users/test/repo[1]"]'), 'CLI install must not swallow the projects table');
  assertTomlValid(after, 'CLI install with bracketed projects path');
  const value = tomlValue(after);
  if (value) assert.deepEqual(value.projects, { '/Users/test/repo[1]': { trust_level: 'trusted' } });
  assert.ok(payload.results[0].backupPath && existsSync(payload.results[0].backupPath), 'backup created');
  assert.equal(readFileSync(payload.results[0].backupPath, 'utf8'), BRACKET_PROJECTS_FIXTURE);
});

// ---------------------------------------------------------------------------
// (c) Install into a config with quoted [mcp_servers."weavex"] updates in place.
// ---------------------------------------------------------------------------

test('C-CFG-01 (c): install into quoted [mcp_servers."weavex"] updates in place, no duplicate', () => {
  const updated = computeTomlMcpEdit({
    currentText: QUOTED_WEAVEX_FIXTURE,
    serverName: 'weavex',
    entry: { command: 'new-node', args: ['mcp', '/other'], enabled: true },
  });
  assert.equal(updated.ok, true);
  assert.equal(updated.changed, true);
  assert.equal((updated.nextText.match(/\[mcp_servers/g) || []).length, 1, 'quoted section matched in place, not duplicated');
  assert.ok(updated.nextText.includes('command = "new-node"'));
  assertTomlValid(updated.nextText, 'install over quoted weavex header');
  const value = tomlValue(updated.nextText);
  if (value) {
    assert.deepEqual(Object.keys(value.mcp_servers), ['weavex']);
    assert.equal(value.mcp_servers.weavex.command, 'new-node');
  }
  // Identical content is idempotent and keeps the original quoted header verbatim.
  const same = computeTomlMcpEdit({
    currentText: QUOTED_WEAVEX_FIXTURE,
    serverName: 'weavex',
    entry: { command: 'weavex', args: ['mcp'], enabled: true },
  });
  assert.equal(same.ok, true);
  assert.equal(same.changed, false);
  assert.equal(same.nextText, QUOTED_WEAVEX_FIXTURE);
  // Removal also recognizes the quoted section.
  const removed = computeTomlMcpEdit({ currentText: QUOTED_WEAVEX_FIXTURE, serverName: 'weavex', entry: null });
  assert.equal(removed.ok, true);
  assert.equal(removed.changed, true);
  assert.equal(removed.nextText, '');
});

test('C-CFG-01 (c) CLI: mcp install into quoted weavex header produces valid TOML (no duplicate table)', (t) => {
  const { home, codexHome, repo, configPath } = makeSandbox(t);
  writeFileSync(configPath, QUOTED_WEAVEX_FIXTURE);
  const res = runCli(['mcp', 'install', repo, '--agent', 'codex', '--scope', 'global', '--skills', 'no', '--yes', '--json'], { home, codexHome, repo });
  assert.equal(res.status, 0, res.stderr);
  const payload = JSON.parse(res.stdout);
  assert.equal(payload.results[0].status, 'updated');
  const after = readFileSync(configPath, 'utf8');
  assert.equal((after.match(/\[mcp_servers/g) || []).length, 1, 'no duplicate weavex table appended');
  assertTomlValid(after, 'CLI install over quoted weavex header');
  const value = tomlValue(after);
  if (value) assert.deepEqual(Object.keys(value.mcp_servers), ['weavex']);
});

// ---------------------------------------------------------------------------
// (d) Canonical quoted/bare key equivalence.
// ---------------------------------------------------------------------------

test('C-CFG-01 (d): canonical quoted/bare header equivalence (quotes, literals, whitespace, escapes, comments)', () => {
  const variants = [
    '[mcp_servers."weavex"]',
    "[mcp_servers.'weavex']",
    '[ mcp_servers . "weavex" ]',
    '[mcp_servers."\\u0077eavex"]',
    '[mcp_servers."weavex"] # trailing comment',
  ];
  for (const header of variants) {
    const text = `${header}\ncommand = "weavex"\nargs = ["mcp", "/repo"]\nenabled = true\n`;
    assertTomlValid(text, `fixture ${header}`);
    const parsed = parseTomlMcpSection(text);
    assert.equal(parsed.ok, true, header);
    assert.equal(parsed.exists, true, `canonical match for ${header}`);
    assert.equal(parsed.entry.command, 'weavex', header);
    assert.deepEqual(parsed.entry.args, ['mcp', '/repo'], header);
    assert.equal(parsed.entry.enabled, true, header);
    // Idempotent install: semantically identical entry makes no change.
    const same = computeTomlMcpEdit({ currentText: text, serverName: 'weavex', entry: ENTRY });
    assert.equal(same.ok, true, header);
    assert.equal(same.changed, false, `idempotent for ${header}`);
    // Replace yields exactly one (bare) weavex table.
    const upd = computeTomlMcpEdit({ currentText: text, serverName: 'weavex', entry: { ...ENTRY, command: 'new' } });
    assert.equal(upd.ok, true, header);
    assert.equal((upd.nextText.match(/\[mcp_servers/g) || []).length, 1, `single table for ${header}`);
    assertTomlValid(upd.nextText, `replace ${header}`);
    // Removal deletes the quoted section completely.
    const rem = computeTomlMcpEdit({ currentText: text, serverName: 'weavex', entry: null });
    assert.equal(rem.ok, true, header);
    assert.equal(rem.nextText, '', `removal for ${header}`);
  }
  // A quoted key containing a dot is a DIFFERENT server, not a weavex sub-table:
  // canonical comparison is per segment, never a raw string prefix.
  const dotted = `[mcp_servers.weavex]
command = "weavex"
args = ["mcp"]

[mcp_servers."weavex.extra"]
command = "other"
`;
  const remDotted = computeTomlMcpEdit({ currentText: dotted, serverName: 'weavex', entry: null });
  assert.equal(remDotted.ok, true);
  assert.ok(remDotted.nextText.includes('[mcp_servers."weavex.extra"]'), 'quoted dotted server preserved');
  assert.ok(!remDotted.nextText.includes('[mcp_servers.weavex]'));
  assertTomlValid(remDotted.nextText, 'removal with dotted quoted sibling');
});

// ---------------------------------------------------------------------------
// (e) Controls: bare-key behavior, other servers, comments, array tables.
// ---------------------------------------------------------------------------

test('C-CFG-01 (e): bare-key install/remove controls preserve other servers, comments, and [[array]] tables', () => {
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
  const updated = computeTomlMcpEdit({
    currentText: fixture,
    serverName: 'weavex',
    entry: { command: 'weavex', args: ['mcp', '.'], enabled: true },
  });
  assert.equal(updated.ok, true);
  assert.equal(updated.changed, true);
  assert.match(updated.nextText, /# Existing Codex settings/);
  assert.match(updated.nextText, /model = "gpt-5"/);
  assert.match(updated.nextText, /\[mcp_servers\.other\]/);
  assert.match(updated.nextText, /\[\[projects\]\]/);
  assert.match(updated.nextText, /enabled = true/);
  assertTomlValid(updated.nextText, 'bare-key replace control');

  const removed = computeTomlMcpEdit({ currentText: fixture, serverName: 'weavex', entry: null });
  assert.equal(removed.ok, true);
  assert.match(removed.nextText, /# Existing Codex settings/);
  assert.match(removed.nextText, /\[mcp_servers\.other\]/);
  assert.match(removed.nextText, /\[\[projects\]\]/);
  assert.ok(!removed.nextText.includes('mcp_servers.weavex'));
  assertTomlValid(removed.nextText, 'bare-key removal control');

  // Fresh install into an empty config still works.
  const fresh = computeTomlMcpEdit({ currentText: '', serverName: 'weavex', entry: ENTRY });
  assert.equal(fresh.ok, true);
  assertTomlValid(fresh.nextText, 'fresh install control');
  const freshValue = tomlValue(fresh.nextText);
  if (freshValue) assert.deepEqual(freshValue.mcp_servers.weavex, ENTRY);

  // Sub-tables of weavex are removed with it; unrelated tables survive.
  const withSub = `[mcp_servers.weavex]
command = "weavex"
args = ["mcp"]

[mcp_servers.weavex.env]
FOO = "bar"

[other]
x = 1
`;
  const remSub = computeTomlMcpEdit({ currentText: withSub, serverName: 'weavex', entry: null });
  assert.equal(remSub.ok, true);
  assert.ok(!remSub.nextText.includes('weavex'));
  assert.ok(remSub.nextText.includes('[other]'));
  assertTomlValid(remSub.nextText, 'sub-table removal control');
});

// ---------------------------------------------------------------------------
// Duplicate-table recheck (defense in depth for the install/replace paths).
// ---------------------------------------------------------------------------

test('C-CFG-01: duplicate-table recheck refuses invalid output; removal/replace heal duplicates', () => {
  // Pre-existing duplicate UNRELATED table: appending weavex must refuse rather
  // than write TOML that tomllib rejects.
  const dupElsewhere = `[other]
x = 1

[other]
x = 2
`;
  const refused = computeTomlMcpEdit({ currentText: dupElsewhere, serverName: 'weavex', entry: ENTRY });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /duplicate/i);

  // Pre-existing duplicate weavex (quoted + bare): replace consolidates to one
  // valid table instead of preserving the duplicate.
  const dupWeavex = `[mcp_servers."weavex"]
command = "a"
args = []

[mcp_servers.weavex]
command = "b"
args = []
`;
  const consolidated = computeTomlMcpEdit({ currentText: dupWeavex, serverName: 'weavex', entry: ENTRY });
  assert.equal(consolidated.ok, true);
  assert.equal((consolidated.nextText.match(/\[mcp_servers/g) || []).length, 1);
  assertTomlValid(consolidated.nextText, 'consolidated duplicate weavex');
  // Removal deletes every occurrence.
  const healed = computeTomlMcpEdit({ currentText: dupWeavex, serverName: 'weavex', entry: null });
  assert.equal(healed.ok, true);
  assert.ok(!healed.nextText.includes('weavex'));

  // Repeated [[array]] tables are legal TOML and must not be flagged.
  const arrays = `[[projects]]
path = "/a"

[[projects]]
path = "/b"
`;
  const withArrays = computeTomlMcpEdit({ currentText: arrays, serverName: 'weavex', entry: ENTRY });
  assert.equal(withArrays.ok, true);
  assert.equal((withArrays.nextText.match(/\[\[projects\]\]/g) || []).length, 2);
  assertTomlValid(withArrays.nextText, 'repeated array tables');
});

test('C-CFG-01: multiline array continuation lines are not table headers', () => {
  const fixture = `[mcp_servers.weavex]
command = "weavex"
args = [
  "mcp",
  ["nested"]
]

[projects."/x#y"]
trust_level = "trusted"
`;
  const parsed = parseTomlMcpSection(fixture);
  assert.equal(parsed.ok, true);
  const projectsLine = fixture.split('\n').findIndex((l) => l.startsWith('[projects."'));
  assert.equal(parsed.endLine, projectsLine, '["nested"] continuation must not end the section early');
  const upd = computeTomlMcpEdit({ currentText: fixture, serverName: 'weavex', entry: ENTRY });
  assert.equal(upd.ok, true);
  assert.ok(upd.nextText.includes('[projects."/x#y"]'));
  assertTomlValid(upd.nextText, 'replace with multiline args');
  const rem = computeTomlMcpEdit({ currentText: fixture, serverName: 'weavex', entry: null });
  assert.equal(rem.ok, true);
  assert.ok(rem.nextText.includes('[projects."/x#y"]'));
  assert.ok(!rem.nextText.includes('nested'), 'multiline value removed with its section');
  assertTomlValid(rem.nextText, 'removal with multiline args');
});

test('C-CFG-01: malformed TOML and conflicting mcp_servers assignment still refused', () => {
  const malformed = computeTomlMcpEdit({ currentText: '[mcp_servers.broken\ncommand = "oops"\n', serverName: 'weavex', entry: ENTRY });
  assert.equal(malformed.ok, false);
  assert.match(malformed.error, /Malformed/);
  const conflict = computeTomlMcpEdit({ currentText: 'mcp_servers = 1\n', serverName: 'weavex', entry: ENTRY });
  assert.equal(conflict.ok, false);
  assert.match(conflict.error, /Conflicting/);
  // A same-named key INSIDE a quoted projects table is not a top-level conflict.
  const insideTable = '[projects."/x#y"]\nmcp_servers = 1\n';
  const okEdit = computeTomlMcpEdit({ currentText: insideTable, serverName: 'weavex', entry: ENTRY });
  assert.equal(okEdit.ok, true);
  assertTomlValid(okEdit.nextText, 'install beside quoted projects table');
});