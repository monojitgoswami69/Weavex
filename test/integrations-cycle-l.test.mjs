// Regression tests for L-5 (HIGH): the OpenCode integration wrote an invalid config
// and destroyed working ones — a regression introduced by the cycle-A MCP-08 "V2" fix.
//
// OFFICIAL SCHEMA (fetched live from https://opencode.ai/config.json, the exact $schema
// Weavex writes): `mcp` is a FLAT map of server-name -> config. McpLocalConfig requires
// `type` ("local") + `command` (array<string>), allows `enabled` (boolean), cwd,
// environment, timeout, and sets additionalProperties:false. Weavex writes the flat
// mcp.<name> form with enabled:true. (Note: the live schema also now defines an
// mcp.servers "Encoded" variant and marks the flat map deprecated; the flat form remains
// schema-valid and is the form the audited OpenCode runtime reads. Weavex must never
// migrate/move a working flat entry into mcp.servers — that destroyed working configs.)
//
// Pre-fix proofs reproduced: (A) fresh install wrote mcp.servers.weavex{disabled:false}
// and no flat mcp.weavex; (B) seeding a working flat mcp.weavex then installing DELETED it
// and moved it to mcp.servers.weavex. Fix: containerPath ['mcp'], buildEntry enabled:true,
// legacyContainerPath migration removed.
//
// ajv is not installed, so the produced mcp.* entries are validated with a structural
// check faithful to the official McpLocalConfig (required fields + additionalProperties:false).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseJsonConfig } from '../src/config-editor.mjs';
import {
  applyIntegrationPlan,
  applyRemovalPlan,
  planIntegrationRemoval,
  planIntegrationSetup,
} from '../src/integrations.mjs';

const CLI_PATH = resolve('src/cli.mjs');

// --- Structural validator faithful to official McpLocalConfig (https://opencode.ai/config.json) ---
const MCP_LOCAL_ALLOWED = new Set(['type', 'command', 'cwd', 'environment', 'enabled', 'timeout']);
const MCP_LOCAL_REQUIRED = ['type', 'command'];

function assertMcpLocalConfig(entry, label = 'mcp entry') {
  assert.ok(entry && typeof entry === 'object' && !Array.isArray(entry), `${label}: must be an object`);
  for (const req of MCP_LOCAL_REQUIRED) {
    assert.ok(Object.hasOwn(entry, req), `${label}: missing required field "${req}"`);
  }
  assert.equal(entry.type, 'local', `${label}: type must be "local"`);
  assert.ok(Array.isArray(entry.command), `${label}: command must be an array`);
  assert.ok(entry.command.length >= 1, `${label}: command must be non-empty`);
  assert.ok(entry.command.every((c) => typeof c === 'string'), `${label}: command items must be strings`);
  if (Object.hasOwn(entry, 'enabled')) assert.equal(typeof entry.enabled, 'boolean', `${label}: enabled must be boolean`);
  if (Object.hasOwn(entry, 'cwd')) assert.equal(typeof entry.cwd, 'string', `${label}: cwd must be string`);
  if (Object.hasOwn(entry, 'environment')) {
    assert.ok(entry.environment && typeof entry.environment === 'object', `${label}: environment must be object`);
    assert.ok(Object.values(entry.environment).every((v) => typeof v === 'string'), `${label}: environment values must be strings`);
  }
  if (Object.hasOwn(entry, 'timeout')) {
    assert.ok(Number.isInteger(entry.timeout) && entry.timeout > 0, `${label}: timeout must be positive integer`);
  }
  // additionalProperties:false
  for (const key of Object.keys(entry)) {
    assert.ok(MCP_LOCAL_ALLOWED.has(key), `${label}: unexpected property "${key}" (additionalProperties:false)`);
  }
}

function assertFlatOpenCodeMcp(value, label = 'opencode config') {
  assert.ok(value.mcp && typeof value.mcp === 'object', `${label}: mcp must be an object`);
  assert.equal(value.mcp.servers, undefined, `${label}: NO mcp.servers nesting`);
  assert.ok(Object.hasOwn(value.mcp, 'weavex'), `${label}: flat mcp.weavex must exist`);
  assertMcpLocalConfig(value.mcp.weavex, `${label} mcp.weavex`);
  assert.equal(value.mcp.weavex.enabled, true, `${label}: enabled must be true`);
  assert.equal(value.mcp.weavex.disabled, undefined, `${label}: NO disabled property`);
}

function makeSandbox(t) {
  const base = mkdtempSync(join(tmpdir(), 'weavex-integ-cycle-l-'));
  const home = join(base, 'home');
  const repo = join(base, 'repo');
  const bin = join(base, 'bin');
  mkdirSync(home, { recursive: true });
  mkdirSync(repo, { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(home, '.config', 'opencode'), { recursive: true });
  writeFileSync(join(bin, 'weavex'), `#!/bin/sh\nexec "${process.execPath}" "${CLI_PATH}" "$@"\n`, { mode: 0o755 });
  chmodSync(join(bin, 'weavex'), 0o755);
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const env = { ...process.env, PATH: `${bin}:/usr/bin:/bin`, HOME: home, XDG_CONFIG_HOME: join(home, '.config') };
  const opts = { projectRoot: repo, homeDir: home, env, platform: 'darwin' };
  return { base, home, repo, bin, env, opts, ocDir: join(home, '.config', 'opencode') };
}

function runCli(args, { env, repo }) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], { cwd: repo, env, encoding: 'utf8', timeout: 60_000 });
}

const readJsonc = (p) => parseJsonConfig(readFileSync(p, 'utf8'), { allowComments: true });

// ---------------------------------------------------------------------------
// Fresh install produces schema-valid flat mcp.weavex (API + CLI, user + project).
// ---------------------------------------------------------------------------

test('L-5: fresh user install writes schema-valid flat mcp.weavex (enabled, no servers/disabled)', async (t) => {
  const { opts, ocDir } = makeSandbox(t);
  const plan = planIntegrationSetup({ ...opts, clientIds: ['opencode'], scope: 'user' });
  const op = plan.operations[0];
  assert.equal(op.ok, true);
  assert.deepEqual(op.entry, { type: 'local', command: ['weavex', 'mcp', opts.projectRoot], enabled: true });
  await applyIntegrationPlan(plan, { skipLaunchValidation: true });
  const parsed = readJsonc(op.configPath);
  assert.equal(parsed.ok, true);
  assertFlatOpenCodeMcp(parsed.value, 'fresh user');
  assert.deepEqual(parsed.value.mcp.weavex.command, ['weavex', 'mcp', opts.projectRoot]);
  assert.ok(op.configPath.endsWith('opencode.json'), 'fresh install creates opencode.json');
  assert.ok(existsSync(join(ocDir, 'opencode.json')));
});

test('L-5: fresh project install writes schema-valid flat mcp.weavex', async (t) => {
  const { opts, repo } = makeSandbox(t);
  const plan = planIntegrationSetup({ ...opts, clientIds: ['opencode'], scope: 'project' });
  const op = plan.operations[0];
  await applyIntegrationPlan(plan, { skipLaunchValidation: true });
  const parsed = readJsonc(op.configPath);
  assert.equal(parsed.ok, true);
  assertFlatOpenCodeMcp(parsed.value, 'fresh project');
  assert.ok(op.configPath.startsWith(repo), 'project config lives in repo');
});

test('L-5 CLI: fresh global install writes schema-valid flat mcp.weavex on disk', (t) => {
  const { env, repo, ocDir } = makeSandbox(t);
  const res = runCli(['mcp', 'install', repo, '--agent', 'opencode', '--scope', 'global', '--skills', 'no', '--yes', '--json'], { env, repo });
  assert.equal(res.status, 0, res.stderr);
  const payload = JSON.parse(res.stdout);
  const r = payload.results.find((x) => x.clientId === 'opencode');
  assert.equal(r.ok, true);
  assert.equal(r.status, 'created');
  const cfgPath = join(ocDir, 'opencode.json');
  assert.ok(existsSync(cfgPath), 'opencode.json written');
  const parsed = readJsonc(cfgPath);
  assert.equal(parsed.ok, true);
  assertFlatOpenCodeMcp(parsed.value, 'CLI fresh');
  assert.equal(parsed.value.$schema, 'https://opencode.ai/config.json');
  assert.ok(!readdirSync(ocDir).some((f) => f.includes('.weavex-tmp-') || f.endsWith('.weavex-lock')), 'no temp/lock litter');
});

// ---------------------------------------------------------------------------
// Destructive-upgrade control: a working flat mcp.weavex is preserved/updated in place.
// ---------------------------------------------------------------------------

test('L-5: working flat mcp.weavex is preserved/updated in place, NOT moved to mcp.servers', async (t) => {
  const { opts, ocDir } = makeSandbox(t);
  const ocPath = join(ocDir, 'opencode.jsonc');
  const working = {
    $schema: 'https://opencode.ai/config.json',
    mcp: {
      weavex: { type: 'local', command: ['weavex', 'mcp', opts.projectRoot], enabled: true },
      other: { type: 'local', command: ['echo', 'hi'], enabled: true },
    },
  };
  writeFileSync(ocPath, JSON.stringify(working, null, 2));
  const plan = planIntegrationSetup({ ...opts, clientIds: ['opencode'], scope: 'user' });
  await applyIntegrationPlan(plan, { skipLaunchValidation: true });
  const parsed = readJsonc(ocPath);
  assert.equal(parsed.ok, true);
  assertFlatOpenCodeMcp(parsed.value, 'upgrade');
  assert.ok(parsed.value.mcp.other, 'unrelated mcp.other preserved');
  assert.deepEqual(parsed.value.mcp.other, working.mcp.other, 'mcp.other unchanged');
  assert.equal(parsed.value.mcp.servers, undefined, 'weavex NOT moved to mcp.servers');
});

test('L-5 CLI: destructive-upgrade control keeps working mcp.weavex flat and valid', (t) => {
  const { env, repo, ocDir } = makeSandbox(t);
  const ocPath = join(ocDir, 'opencode.jsonc');
  const working = {
    $schema: 'https://opencode.ai/config.json',
    mcp: {
      weavex: { type: 'local', command: ['weavex', 'mcp', repo], enabled: true },
      other: { type: 'local', command: ['echo'], enabled: true },
    },
  };
  writeFileSync(ocPath, JSON.stringify(working, null, 2));
  const before = readFileSync(ocPath, 'utf8');
  const res = runCli(['mcp', 'install', repo, '--agent', 'opencode', '--scope', 'global', '--skills', 'no', '--yes', '--json'], { env, repo });
  assert.equal(res.status, 0, res.stderr);
  const parsed = readJsonc(ocPath);
  assert.equal(parsed.ok, true);
  assertFlatOpenCodeMcp(parsed.value, 'CLI upgrade');
  assert.deepEqual(parsed.value.mcp.other, working.mcp.other, 'mcp.other preserved');
  assert.equal(parsed.value.mcp.servers, undefined, 'NOT moved to mcp.servers');
  // idempotent: the working entry already matches, so no rewrite/backup needed
  const r = JSON.parse(res.stdout).results.find((x) => x.clientId === 'opencode');
  assert.equal(r.changed, false, 'working matching entry is idempotent (no destructive rewrite)');
  assert.equal(readFileSync(ocPath, 'utf8'), before, 'file unchanged when already correct');
});

// ---------------------------------------------------------------------------
// Idempotency, removal, dry-run, comment/top-level preservation.
// ---------------------------------------------------------------------------

test('L-5: repeated install is idempotent (no duplicate weavex, no servers)', async (t) => {
  const { opts } = makeSandbox(t);
  const plan1 = planIntegrationSetup({ ...opts, clientIds: ['opencode'], scope: 'user' });
  await applyIntegrationPlan(plan1, { skipLaunchValidation: true });
  const plan2 = planIntegrationSetup({ ...opts, clientIds: ['opencode'], scope: 'user' });
  assert.equal(plan2.operations[0].changed, false, 'second install makes no change');
  await applyIntegrationPlan(plan2, { skipLaunchValidation: true });
  const parsed = readJsonc(plan1.operations[0].configPath);
  assertFlatOpenCodeMcp(parsed.value, 'idempotent');
  assert.equal(Object.keys(parsed.value.mcp).filter((k) => k === 'weavex').length, 1, 'single weavex key');
});

test('L-5: remove deletes only mcp.weavex, preserves unrelated entries and comments', async (t) => {
  const { opts, ocDir } = makeSandbox(t);
  const ocPath = join(ocDir, 'opencode.jsonc');
  writeFileSync(ocPath, '{\n  // keep this comment\n  "$schema": "https://opencode.ai/config.json",\n  "theme": "dark",\n  "mcp": {\n    "other": { "type": "local", "command": ["echo"], "enabled": true },\n    "weavex": { "type": "local", "command": ["weavex","mcp","."], "enabled": true }\n  }\n}\n');
  const rem = planIntegrationRemoval({ ...opts, clientIds: ['opencode'], scope: 'user' });
  applyRemovalPlan(rem);
  const text = readFileSync(ocPath, 'utf8');
  assert.match(text, /\/\/ keep this comment/, 'comment preserved');
  const parsed = readJsonc(ocPath);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.value.mcp.weavex, undefined, 'weavex removed');
  assert.equal(parsed.value.mcp.servers, undefined, 'no servers container introduced');
  assert.deepEqual(parsed.value.mcp.other, { type: 'local', command: ['echo'], enabled: true }, 'other preserved');
  assert.equal(parsed.value.theme, 'dark', 'unrelated top-level key preserved');
  assert.equal(parsed.value.$schema, 'https://opencode.ai/config.json');
});

test('L-5 CLI: dry-run previews flat mcp.weavex without writing or backing up', (t) => {
  const { env, repo, ocDir } = makeSandbox(t);
  const ocPath = join(ocDir, 'opencode.jsonc');
  const seed = '{\n  // keep\n  "mcp": { "other": { "type": "local", "command": ["echo"], "enabled": true } }\n}\n';
  writeFileSync(ocPath, seed);
  const res = runCli(['mcp', 'install', repo, '--agent', 'opencode', '--scope', 'global', '--skills', 'no', '--dry-run'], { env, repo });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /Dry-run complete\. No files were modified/);
  assert.equal(readFileSync(ocPath, 'utf8'), seed, 'file byte-for-byte unchanged');
  assert.ok(!readdirSync(ocDir).some((f) => f.startsWith('opencode.jsonc.bak.') || f.startsWith('opencode.json.bak.')), 'no backup created');
});

test('L-5: install preserves JSONC comments and unrelated top-level keys', async (t) => {
  const { opts, ocDir } = makeSandbox(t);
  const ocPath = join(ocDir, 'opencode.jsonc');
  writeFileSync(ocPath, '{\n  // top comment\n  "$schema": "https://opencode.ai/config.json",\n  "theme": "dark",\n  "mcp": {\n    // mcp comment\n    "other": { "type": "local", "command": ["echo"], "enabled": true }\n  }\n}\n');
  const plan = planIntegrationSetup({ ...opts, clientIds: ['opencode'], scope: 'user' });
  await applyIntegrationPlan(plan, { skipLaunchValidation: true });
  const text = readFileSync(ocPath, 'utf8');
  assert.match(text, /\/\/ top comment/);
  assert.match(text, /\/\/ mcp comment/);
  const parsed = readJsonc(ocPath);
  assertFlatOpenCodeMcp(parsed.value, 'comments');
  assert.equal(parsed.value.theme, 'dark');
  assert.deepEqual(parsed.value.mcp.other, { type: 'local', command: ['echo'], enabled: true });
});

// ---------------------------------------------------------------------------
// Validator strictness sanity (the structural check itself rejects bad shapes).
// ---------------------------------------------------------------------------

test('L-5: structural validator rejects disabled/extra props/missing command (strict, not weakened)', () => {
  assert.throws(() => assertMcpLocalConfig({ type: 'local', command: ['x'], disabled: false }), /unexpected property "disabled"/);
  assert.throws(() => assertMcpLocalConfig({ type: 'local', command: ['x'], enabled: true, bogus: 1 }), /unexpected property "bogus"/);
  assert.throws(() => assertMcpLocalConfig({ type: 'local', enabled: true }), /missing required field "command"/);
  assert.throws(() => assertMcpLocalConfig({ type: 'remote', command: ['x'] }), /type must be "local"/);
  assert.throws(() => assertMcpLocalConfig({ type: 'local', command: 'x' }), /command must be an array/);
  assertMcpLocalConfig({ type: 'local', command: ['weavex', 'mcp', '/repo'], enabled: true });
});