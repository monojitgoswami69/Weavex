import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseJsonConfig } from '../src/config-editor.mjs';
import {
  applyIntegrationPlan,
  applyRemovalPlan,
  detectIntegrations,
  planIntegrationRemoval,
  planIntegrationSetup,
} from '../src/integrations.mjs';
import { planSkillInstall, applySkillInstallPlan } from '../src/skills.mjs';

const CLI_PATH = resolve('src/cli.mjs');

function makeSandbox(t) {
  const base = mkdtempSync(join(tmpdir(), 'weavex-integ-audit-'));
  const home = join(base, 'home');
  const repo = join(base, 'repo');
  const bin = join(base, 'bin');
  mkdirSync(home, { recursive: true });
  mkdirSync(repo, { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'weavex'), `#!/bin/sh\nexec "${process.execPath}" "${CLI_PATH}" "$@"\n`, { mode: 0o755 });
  chmodSync(join(bin, 'weavex'), 0o755);
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: home };
  const opts = { projectRoot: repo, homeDir: home, env, platform: 'darwin' };
  return { base, home, repo, bin, env, opts };
}

test('MCP-01: Copilot user scope uses type:local + tools:[*], project scope keeps type:stdio', () => {
  const base = mkdtempSync(join(tmpdir(), 'weavex-cop-'));
  try {
    const opts = { projectRoot: join(base, 'repo'), homeDir: join(base, 'home'), env: { PATH: '/usr/bin:/bin' }, platform: 'darwin' };
    mkdirSync(opts.projectRoot, { recursive: true });
    const user = planIntegrationSetup({ ...opts, clientIds: ['copilot'], scope: 'user' });
    assert.equal(user.operations[0].entry.type, 'local');
    assert.deepEqual(user.operations[0].entry.tools, ['*']);
    const proj = planIntegrationSetup({ ...opts, clientIds: ['copilot'], scope: 'project' });
    assert.equal(proj.operations[0].entry.type, 'stdio');
    assert.equal(proj.operations[0].entry.tools, undefined);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('L-5 (corrects MCP-08): OpenCode writes schema-correct flat mcp.weavex/enabled, preserves working entry, removes only weavex, idempotent', async (t) => {
  const { home, opts } = makeSandbox(t);
  mkdirSync(join(home, '.config', 'opencode'), { recursive: true });
  const ocPath = join(home, '.config', 'opencode', 'opencode.jsonc');
  // Seed a CORRECT working flat mcp.weavex (enabled) + unrelated mcp.keepme. A pre-existing
  // working entry must be preserved/updated in place, NEVER moved to mcp.servers (L-5).
  writeFileSync(ocPath, '{\n  // keep\n  "mcp": { "keepme": { "type": "local", "command": ["echo"], "enabled": true }, "weavex": { "type": "local", "command": ["weavex","mcp","."], "enabled": true } }\n}\n');
  const plan = planIntegrationSetup({ ...opts, clientIds: ['opencode'], scope: 'user' });
  assert.match(plan.operations[0].restartHint, /opencode service restart/i);
  assert.match(plan.operations[0].restartHint, /warm-up/i);
  await applyIntegrationPlan(plan, { skipLaunchValidation: true });
  const after = parseJsonConfig(readFileSync(ocPath, 'utf8'), { allowComments: true }).value;
  // Official schema McpLocalConfig: flat mcp.<name>, required type+command, enabled boolean,
  // additionalProperties:false. No mcp.servers nesting, no disabled property.
  assert.equal(after.mcp.servers, undefined, 'no mcp.servers nesting');
  assert.equal(after.mcp.weavex.type, 'local');
  assert.equal(after.mcp.weavex.enabled, true);
  assert.equal(after.mcp.weavex.disabled, undefined, 'no disabled property');
  assert.ok(Array.isArray(after.mcp.weavex.command) && after.mcp.weavex.command.length >= 1, 'command array present');
  assert.equal(after.mcp.keepme.type, 'local', 'unrelated server preserved');
  assert.match(readFileSync(ocPath, 'utf8'), /\/\/ keep/);
  const repeat = planIntegrationSetup({ ...opts, clientIds: ['opencode'], scope: 'user' });
  assert.equal(repeat.operations[0].changed, false, 'idempotent');
  const rem = planIntegrationRemoval({ ...opts, clientIds: ['opencode'], scope: 'user' });
  applyRemovalPlan(rem);
  const removed = parseJsonConfig(readFileSync(ocPath, 'utf8'), { allowComments: true }).value;
  assert.equal(removed.mcp.weavex, undefined, 'weavex removed');
  assert.equal(removed.mcp.servers?.weavex, undefined);
  assert.equal(removed.mcp.keepme.type, 'local', 'unrelated preserved on remove');
});

test('MCP-09: Codex project scope surfaces trust requirement without auto-trusting', async (t) => {
  const { home, repo, opts } = makeSandbox(t);
  const plan = planIntegrationSetup({ ...opts, clientIds: ['codex'], scope: 'project' });
  const op = plan.operations[0];
  assert.match(op.restartHint, /trust_level = "trusted"/);
  assert.ok(op.trustNote && op.trustNote.includes(repo), 'trustNote names the real repo path');
  assert.match(op.trustNote, /trust_level = "trusted"/);
  await applyIntegrationPlan(plan, { skipLaunchValidation: true });
  const written = readFileSync(join(repo, '.codex', 'config.toml'), 'utf8');
  assert.match(written, /\[mcp_servers\.weavex\]/);
  assert.ok(!written.includes('trust_level'), 'Weavex must not auto-trust the project');
});

test('MCP-14: Antigravity project scope is supported and writes .agents/mcp_config.json', async (t) => {
  const { repo, opts } = makeSandbox(t);
  const plan = planIntegrationSetup({ ...opts, clientIds: ['antigravity'], scope: 'project' });
  const op = plan.operations[0];
  assert.equal(op.supported, true);
  assert.equal(op.configPath, join(repo, '.agents', 'mcp_config.json'));
  await applyIntegrationPlan(plan, { skipLaunchValidation: true });
  const parsed = parseJsonConfig(readFileSync(join(repo, '.agents', 'mcp_config.json'), 'utf8'));
  assert.equal(parsed.value.mcpServers.weavex.command, 'weavex');
});

test('MCP-15: shared .agents skill path renders identical content across Codex/Antigravity (idempotent)', (t) => {
  const { opts } = makeSandbox(t);
  const cx = planSkillInstall({ ...opts, clientIds: ['codex'], scope: 'project' });
  const ag = planSkillInstall({ ...opts, clientIds: ['antigravity'], scope: 'project' });
  assert.equal(cx.operations[0].targetPath, ag.operations[0].targetPath);
  assert.equal(cx.operations[0].content, ag.operations[0].content, 'shared path content identical');
  assert.ok(!cx.operations[0].content.includes('Target client:'), 'clientName dropped on shared path');
  // Installing for one then the other makes no change.
  applySkillInstallPlan(cx);
  const ag2 = planSkillInstall({ ...opts, clientIds: ['antigravity'], scope: 'project' });
  assert.equal(ag2.operations[0].changed, false);
});

test('MCP-16: portable project args use the absolute root and match launch validation', (t) => {
  const { repo, opts } = makeSandbox(t);
  const plan = planIntegrationSetup({ ...opts, clientIds: ['copilot'], scope: 'project' });
  assert.equal(plan.executable.portable, true);
  assert.deepEqual(plan.args, ['mcp', repo]);
  assert.ok(resolve(plan.args[1]) === plan.projectRoot, 'args root is absolute and equals projectRoot');
  assert.deepEqual(plan.operations[0].entry.args, ['mcp', repo]);
});

test('RELIO: legacy relio MCP entries and skill dirs are detected and reported, never auto-migrated', async (t) => {
  const { home, repo, opts } = makeSandbox(t);
  mkdirSync(join(home, '.cursor'), { recursive: true });
  writeFileSync(join(home, '.cursor', 'mcp.json'), JSON.stringify({ mcpServers: { relio: { command: 'relio', args: ['mcp', repo] } } }));
  mkdirSync(join(home, '.cursor', 'skills', 'relio'), { recursive: true });
  writeFileSync(join(home, '.cursor', 'skills', 'relio', 'SKILL.md'), '---\nname: relio\n---\nlegacy\n');
  const detected = detectIntegrations(opts);
  const cursor = detected.find((c) => c.id === 'cursor');
  assert.equal(cursor.user.relio.configured, true, 'legacy relio MCP entry detected');
  assert.equal(cursor.user.configured, false, 'relio does not count as weavex configured');
  assert.equal(cursor.skills.relio.userInstalled, true, 'legacy relio skill dir detected');
  // Installing weavex must not delete or migrate the legacy relio entry.
  const plan = planIntegrationSetup({ ...opts, clientIds: ['cursor'], scope: 'user' });
  await applyIntegrationPlan(plan, { skipLaunchValidation: true });
  const after = JSON.parse(readFileSync(join(home, '.cursor', 'mcp.json'), 'utf8'));
  assert.ok(after.mcpServers.relio, 'legacy relio preserved');
  assert.ok(after.mcpServers.weavex, 'weavex added alongside');
  assert.ok(existsSync(join(home, '.cursor', 'skills', 'relio', 'SKILL.md')), 'legacy relio skill preserved');
});

test('CW-04: mcp skills remove --json always emits JSON even when nothing is installed', (t) => {
  const { repo, env } = makeSandbox(t);
  const res = spawnSync(process.execPath, [CLI_PATH, 'mcp', 'skills', 'remove', repo, '--json'], { env, encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  const payload = JSON.parse(res.stdout);
  assert.deepEqual(payload.results, []);
  assert.equal(payload.projectRoot, repo);
});

test('CW-05: --json install/remove/skills set exitCode=1 when any result has an error', (t) => {
  const { home, repo, env } = makeSandbox(t);
  mkdirSync(join(home, '.cursor'), { recursive: true });
  writeFileSync(join(home, '.cursor', 'mcp.json'), '{ broken json');
  const install = spawnSync(process.execPath, [CLI_PATH, 'mcp', 'install', repo, '--agent', 'cursor', '--scope', 'global', '--skills', 'no', '--yes', '--json'], { env, encoding: 'utf8' });
  const installPayload = JSON.parse(install.stdout);
  assert.equal(installPayload.results[0].status, 'error');
  assert.equal(install.status, 1, 'install --json exits 1 on error');
  const remove = spawnSync(process.execPath, [CLI_PATH, 'mcp', 'remove', repo, '--agent', 'cursor', '--scope', 'global', '--yes', '--json'], { env, encoding: 'utf8' });
  assert.equal(remove.status, 1, 'remove --json exits 1 on error');
  // Force a skills install write error: block the managed skill directory with a regular file.
  mkdirSync(join(home, '.cursor', 'skills'), { recursive: true });
  writeFileSync(join(home, '.cursor', 'skills', 'weavex'), 'blocker');
  const skills = spawnSync(process.execPath, [CLI_PATH, 'mcp', 'skills', 'install', repo, '--agent', 'cursor', '--scope', 'global', '--yes', '--json'], { env, encoding: 'utf8' });
  const skillsPayload = JSON.parse(skills.stdout);
  assert.equal(skillsPayload.results[0].status, 'error');
  assert.equal(skills.status, 1, 'skills install --json exits 1 on error');
});
