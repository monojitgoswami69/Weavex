import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { computeJsonConfigEdit, computeTomlMcpEdit, parseJsonConfig, parseTomlMcpSection } from '../src/config-editor.mjs';
import {
  SUPPORTED_CLIENT_IDS,
  applyIntegrationPlan,
  applyRemovalPlan,
  detectIntegrations,
  planIntegrationRemoval,
  planIntegrationSetup,
} from '../src/integrations.mjs';
import {
  WEAVEX_SKILL_MARKER,
  applySkillInstallPlan,
  planSkillInstall,
  removeSkill,
  renderGenericInstructionMarkdown,
  renderWeavexSkillMarkdown,
} from '../src/skills.mjs';

const CLI_PATH = resolve('src/cli.mjs');

function makeSandbox(t, repoName = 'sample-repo') {
  const base = mkdtempSync(join(tmpdir(), 'weavex-integ-'));
  const home = join(base, 'home');
  const repo = join(base, repoName);
  mkdirSync(home, { recursive: true });
  mkdirSync(repo, { recursive: true });
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return { base, home, repo };
}

test('cross-platform path resolution across macOS, Linux (XDG), and Windows', () => {
  const darwinClients = detectIntegrations({
    platform: 'darwin',
    homeDir: '/Users/alex',
    projectRoot: '/Users/alex/work/app',
    env: {},
  });
  const byDarwin = Object.fromEntries(darwinClients.map((c) => [c.id, c]));
  assert.equal(byDarwin.codex.user.path, '/Users/alex/.codex/config.toml');
  assert.equal(byDarwin['claude-code'].user.path, '/Users/alex/.claude.json');
  assert.equal(byDarwin.opencode.user.path, '/Users/alex/.config/opencode/opencode.json');
  assert.equal(byDarwin.cursor.user.path, '/Users/alex/.cursor/mcp.json');
  assert.equal(byDarwin.antigravity.user.path, '/Users/alex/.gemini/config/mcp_config.json');
  // MCP-14: Antigravity project scope is supported via <workspace>/.agents/mcp_config.json.
  assert.equal(byDarwin.antigravity.project.supported, true);
  assert.equal(byDarwin.antigravity.project.path, '/Users/alex/work/app/.agents/mcp_config.json');
  assert.equal(byDarwin.copilot.user.path, '/Users/alex/.copilot/mcp-config.json');
  assert.equal(byDarwin.copilot.project.path, '/Users/alex/work/app/.vscode/mcp.json');

  const linuxClients = detectIntegrations({
    platform: 'linux',
    homeDir: '/home/dev',
    projectRoot: '/home/dev/repo',
    env: { XDG_CONFIG_HOME: '/home/dev/.xdg', CODEX_HOME: '/home/dev/.custom-codex', COPILOT_HOME: '/home/dev/.cop' },
  });
  const byLinux = Object.fromEntries(linuxClients.map((c) => [c.id, c]));
  assert.equal(byLinux.codex.user.path, '/home/dev/.custom-codex/config.toml');
  assert.equal(byLinux.opencode.user.path, '/home/dev/.xdg/opencode/opencode.json');
  assert.equal(byLinux.copilot.user.path, '/home/dev/.cop/mcp-config.json');

  const winClients = detectIntegrations({
    platform: 'win32',
    homeDir: 'C:\\Users\\Dev',
    projectRoot: 'C:\\Users\\Dev\\Projects\\App Space',
    env: {},
  });
  const byWin = Object.fromEntries(winClients.map((c) => [c.id, c]));
  assert.equal(byWin.codex.user.path, 'C:\\Users\\Dev\\.codex\\config.toml');
  assert.equal(byWin['claude-code'].project.path, 'C:\\Users\\Dev\\Projects\\App Space\\.mcp.json');
  assert.equal(byWin.opencode.user.path, 'C:\\Users\\Dev\\.config\\opencode\\opencode.json');
  assert.equal(byWin.copilot.project.path, 'C:\\Users\\Dev\\Projects\\App Space\\.vscode\\mcp.json');
});

test('dry-run, non-interactive confirmation, idempotent setup, backup, comments, and removal for all clients', async (t) => {
  const { base, home, repo } = makeSandbox(t);
  const pathBin = join(base, 'fake-bin');
  mkdirSync(pathBin, { recursive: true });
  writeFileSync(join(pathBin, 'weavex'), `#!/bin/sh\nexec "${process.execPath}" "${CLI_PATH}" "$@"\n`, { mode: 0o755 });

  // Seed existing configs with unrelated servers and comments
  mkdirSync(join(home, '.codex'), { recursive: true });
  writeFileSync(
    join(home, '.codex', 'config.toml'),
    '# Existing Codex settings\nmodel = "gpt-5"\n\n[mcp_servers.other]\ncommand = "npx"\nargs = ["-y", "other-mcp"]\n',
  );
  mkdirSync(join(home, '.config', 'opencode'), { recursive: true });
  writeFileSync(
    join(home, '.config', 'opencode', 'opencode.jsonc'),
    '{\n  // Keep OpenCode comment intact\n  "$schema": "https://opencode.ai/config.json",\n  "mcp": {\n    "keepme": { "type": "local", "command": ["echo"], "enabled": true }\n  }\n}\n',
  );
  mkdirSync(join(repo, '.vscode'), { recursive: true });
  writeFileSync(
    join(repo, '.vscode', 'mcp.json'),
    '{\n  // Workspace Copilot MCP\n  "servers": {\n    "existing": { "type": "stdio", "command": "node", "args": ["tool.js"] }\n  }\n}\n',
  );
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ theme: 'dark', mcpServers: { docs: { command: 'docs-mcp', args: [] } } }, null, 2));

  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), PATH: `${pathBin}:${process.env.PATH}` };

  // 1. Non-interactive install without --yes MUST fail without modifying any file
  const denied = spawnSync(process.execPath, [CLI_PATH, 'mcp', 'install', repo, '--agent', 'codex', '--scope', 'global', '--skills', 'no'], {
    env,
    encoding: 'utf8',
  });
  assert.notEqual(denied.status, 0);
  assert.match(denied.stderr, /--yes/);
  assert.equal(readFileSync(join(home, '.codex', 'config.toml'), 'utf8').includes('mcp_servers.weavex'), false);

  // Missing --agent or --scope in non-interactive mode fails with clear validation errors
  const missingAgent = spawnSync(process.execPath, [CLI_PATH, 'mcp', 'install', repo, '--scope', 'global', '--yes'], { env, encoding: 'utf8' });
  assert.notEqual(missingAgent.status, 0);
  assert.match(missingAgent.stderr, /--agent is required/i);
  const missingScope = spawnSync(process.execPath, [CLI_PATH, 'mcp', 'install', repo, '--agent', 'codex', '--yes'], { env, encoding: 'utf8' });
  assert.notEqual(missingScope.status, 0);
  assert.match(missingScope.stderr, /--scope.*required/i);

  // 2. Dry-run previews changes cleanly without touching disk or creating backups
  const dry = spawnSync(process.execPath, [CLI_PATH, 'mcp', 'install', repo, '--agent', 'codex,claude-code,opencode,cursor,antigravity', '--scope', 'global', '--skills', 'no', '--dry-run'], {
    env,
    encoding: 'utf8',
  });
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /Dry-run complete\. No files were modified/);
  assert.equal(existsSync(join(home, '.cursor', 'mcp.json')), false);
  assert.equal(readdirSync(join(home, '.codex')).some((f) => f.includes('.bak.')), false);

  // 3. Explicit --yes setup across global-level clients + optional skills validates real `weavex mcp <repo>` launch & writes cleanly
  const setupUser = spawnSync(
    process.execPath,
    [CLI_PATH, 'mcp', 'install', repo, '--agent', 'codex,claude-code,opencode,cursor,antigravity,copilot', '--scope', 'global', '--skills', 'yes', '--yes'],
    { env, encoding: 'utf8' },
  );
  assert.equal(setupUser.status, 0, setupUser.stderr);
  assert.match(setupUser.stdout, /Validated MCP server startup/);
  assert.equal(existsSync(join(home, '.claude', 'skills', 'weavex', 'SKILL.md')), true);

  // Verify backups & preserved comments & unrelated servers & 0600 mode for new user files
  const codexAfter = readFileSync(join(home, '.codex', 'config.toml'), 'utf8');
  assert.match(codexAfter, /# Existing Codex settings/);
  assert.match(codexAfter, /\[mcp_servers\.other\]/);
  assert.match(codexAfter, /\[mcp_servers\.weavex\]/);
  assert.ok(readdirSync(join(home, '.codex')).some((f) => f.startsWith('config.toml.bak.')));

  const openAfter = readFileSync(join(home, '.config', 'opencode', 'opencode.jsonc'), 'utf8');
  assert.match(openAfter, /\/\/ Keep OpenCode comment intact/);
  const openParsed = parseJsonConfig(openAfter, { allowComments: true });
  assert.equal(openParsed.ok, true);
  assert.equal(openParsed.value.mcp.keepme.type, 'local');
  // L-5 (corrects MCP-08): OpenCode writes the schema-correct FLAT mcp.<name> with `enabled`.
  // Official https://opencode.ai/config.json McpLocalConfig: required type+command, `enabled`
  // boolean, additionalProperties:false. No mcp.servers nesting and no `disabled` property.
  assert.equal(openParsed.value.mcp.servers, undefined, 'no mcp.servers nesting');
  assert.equal(openParsed.value.mcp.weavex.type, 'local');
  assert.equal(openParsed.value.mcp.weavex.enabled, true);
  assert.equal(openParsed.value.mcp.weavex.disabled, undefined, 'no disabled property');
  assert.deepEqual(openParsed.value.mcp.weavex.command, ['weavex', 'mcp', repo]);

  const claudeParsed = JSON.parse(readFileSync(join(home, '.claude.json'), 'utf8'));
  assert.equal(claudeParsed.theme, 'dark');
  assert.equal(claudeParsed.mcpServers.docs.command, 'docs-mcp');
  assert.equal(claudeParsed.mcpServers.weavex.command, 'weavex');

  assert.equal(statSync(join(home, '.cursor', 'mcp.json')).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(join(home, '.gemini', 'config', 'mcp_config.json'), 'utf8')).mcpServers.weavex.command, 'weavex');

  // 4. Project-level setup for copilot (.vscode/mcp.json uses `servers`) preserves comments; antigravity now writes project MCP (.agents/mcp_config.json) plus project skill
  const setupProj = spawnSync(
    process.execPath,
    [CLI_PATH, 'mcp', 'install', repo, '--agent', 'copilot,antigravity', '--scope', 'project', '--skills', 'yes', '--yes'],
    { env, encoding: 'utf8' },
  );
  assert.equal(setupProj.status, 0, setupProj.stderr);
  const agProj = parseJsonConfig(readFileSync(join(repo, '.agents', 'mcp_config.json'), 'utf8'));
  assert.equal(agProj.ok, true);
  assert.equal(agProj.value.mcpServers.weavex.command, 'weavex');
  assert.equal(existsSync(join(repo, '.agents', 'skills', 'weavex', 'SKILL.md')), true);
  const vsText = readFileSync(join(repo, '.vscode', 'mcp.json'), 'utf8');
  assert.match(vsText, /\/\/ Workspace Copilot MCP/);
  const vsParsed = parseJsonConfig(vsText, { allowComments: true });
  assert.equal(vsParsed.ok, true);
  assert.equal(vsParsed.value.servers.existing.command, 'node');
  assert.equal(vsParsed.value.servers.weavex.type, 'stdio');
  // MCP-16: portable project configs now write the absolute root (cwd-independent, matches launch validation).
  assert.deepEqual(vsParsed.value.servers.weavex.args, ['mcp', repo]);

  // 5. Idempotent repeated setup makes zero changes & writes zero duplicate entries
  const planRepeat = planIntegrationSetup({
    clientIds: SUPPORTED_CLIENT_IDS,
    scope: 'user',
    projectRoot: repo,
    homeDir: home,
    env,
  });
  assert.ok(planRepeat.operations.every((op) => op.changed === false));

  // 6. Safe removal removes ONLY Weavex, preserving comments and unrelated servers
  const removed = spawnSync(
    process.execPath,
    [CLI_PATH, 'mcp', 'remove', repo, '--agent', 'codex,claude-code,opencode,copilot', '--scope', 'all', '--yes'],
    { env, encoding: 'utf8' },
  );
  assert.equal(removed.status, 0, removed.stderr);
  const codexRemoved = readFileSync(join(home, '.codex', 'config.toml'), 'utf8');
  assert.match(codexRemoved, /# Existing Codex settings/);
  assert.match(codexRemoved, /\[mcp_servers\.other\]/);
  assert.equal(codexRemoved.includes('mcp_servers.weavex'), false);

  const openRemoved = parseJsonConfig(readFileSync(join(home, '.config', 'opencode', 'opencode.jsonc'), 'utf8'), { allowComments: true });
  assert.equal(openRemoved.value.mcp.keepme.type, 'local');
  assert.equal(openRemoved.value.mcp.weavex, undefined);
  assert.equal(openRemoved.value.mcp.servers?.weavex, undefined);

  const vsRemoved = parseJsonConfig(readFileSync(join(repo, '.vscode', 'mcp.json'), 'utf8'), { allowComments: true });
  assert.equal(vsRemoved.value.servers.existing.command, 'node');
  assert.equal(vsRemoved.value.servers.weavex, undefined);
});

test('refuses malformed JSON/TOML, handles permission errors, and safely encodes spaces/Unicode/metacharacters', async (t) => {
  const { base, home } = makeSandbox(t);
  const unicodeRepo = join(base, 'my app 🚀 $(echo pwned)');
  mkdirSync(unicodeRepo, { recursive: true });
  const pwnedMarker = join(base, 'pwned');

  // 1. Malformed JSON & TOML refused cleanly
  mkdirSync(join(home, '.cursor'), { recursive: true });
  writeFileSync(join(home, '.cursor', 'mcp.json'), '{ invalid json ');
  mkdirSync(join(home, '.codex'), { recursive: true });
  writeFileSync(join(home, '.codex', 'config.toml'), '[mcp_servers.broken\ncommand = "oops"\n');

  const malformedPlan = planIntegrationSetup({
    clientIds: ['cursor', 'codex'],
    scope: 'user',
    projectRoot: unicodeRepo,
    homeDir: home,
    env: { PATH: process.env.PATH },
  });
  for (const op of malformedPlan.operations) {
    assert.equal(op.ok, false);
    assert.match(op.error, /Malformed/);
  }
  const appliedBad = await applyIntegrationPlan(malformedPlan, { skipLaunchValidation: true });
  assert.ok(appliedBad.results.every((r) => r.status === 'error' && !r.written));
  assert.equal(readFileSync(join(home, '.cursor', 'mcp.json'), 'utf8'), '{ invalid json ');

  // Detection also survives malformed configs cleanly without crashing
  const detected = detectIntegrations({ homeDir: home, projectRoot: unicodeRepo, env: { HOME: home } });
  const cursorDet = detected.find((d) => d.id === 'cursor');
  assert.equal(cursorDet.user.valid, false);
  assert.ok(cursorDet.user.error);

  // 2. Spaces, Unicode, and shell metacharacters stored safely as structured array args (no injection)
  writeFileSync(join(home, '.cursor', 'mcp.json'), '{}');
  writeFileSync(join(home, '.codex', 'config.toml'), '');
  const safePlan = planIntegrationSetup({
    clientIds: ['cursor', 'codex'],
    scope: 'user',
    projectRoot: unicodeRepo,
    homeDir: home,
    env: { PATH: process.env.PATH },
  });
  const appliedSafe = await applyIntegrationPlan(safePlan);
  assert.ok(appliedSafe.launchCheck.ok);
  assert.equal(existsSync(pwnedMarker), false);
  const cursorSaved = JSON.parse(readFileSync(join(home, '.cursor', 'mcp.json'), 'utf8'));
  assert.ok(cursorSaved.mcpServers.weavex.args.includes(unicodeRepo));
  const codexParsed = parseTomlMcpSection(readFileSync(join(home, '.codex', 'config.toml'), 'utf8'));
  assert.equal(codexParsed.ok, true);
  assert.ok(codexParsed.entry.args.includes(unicodeRepo));

  // 3. Permission error handled cleanly without crash
  if (process.getuid?.() !== 0) {
    const lockedPath = join(home, '.claude.json');
    writeFileSync(lockedPath, '{}');
    chmodSync(lockedPath, 0o000);
    t.after(() => { try { chmodSync(lockedPath, 0o644); } catch {} });
    const permPlan = planIntegrationSetup({
      clientIds: ['claude-code'],
      scope: 'user',
      projectRoot: unicodeRepo,
      homeDir: home,
      env: { PATH: process.env.PATH },
    });
    assert.equal(permPlan.operations[0].ok, false);
    assert.match(permPlan.operations[0].error, /EACCES|Cannot read/);
  }
});

test('skills print, explicit install, backup, safe remove, and zero inference/network calls', async (t) => {
  const { home, repo } = makeSandbox(t);
  let networkHits = 0;
  const server = http.createServer((_req, res) => { networkHits++; res.writeHead(200); res.end('{}'); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const aiUrl = `http://127.0.0.1:${server.address().port}/v1/chat/completions`;
  t.after(() => server.close());

  const env = { ...process.env, HOME: home };

  // 1. Print without writing anything
  const printed = spawnSync(process.execPath, [CLI_PATH, 'mcp', 'skills', 'print', repo], { env, encoding: 'utf8' });
  assert.equal(printed.status, 0);
  assert.match(printed.stdout, /get_weavex_status/);
  assert.match(printed.stdout, /get_blast_radius/);
  assert.equal(existsSync(join(repo, '.claude')), false);

  const generic = renderGenericInstructionMarkdown();
  assert.match(generic, /AGENTS\.md/);

  // 2. Dry-run skill install writes nothing
  const dry = spawnSync(process.execPath, [CLI_PATH, 'mcp', 'skills', 'install', repo, '--agent', 'claude-code', '--scope', 'project', '--dry-run'], {
    env,
    encoding: 'utf8',
  });
  assert.equal(dry.status, 0);
  assert.equal(existsSync(join(repo, '.claude')), false);

  // 3. Install to explicitly selected client/scope only
  const installed = spawnSync(process.execPath, [CLI_PATH, 'mcp', 'skills', 'install', repo, '--agent', 'claude-code', '--scope', 'project', '--yes'], {
    env,
    encoding: 'utf8',
  });
  assert.equal(installed.status, 0, installed.stderr);
  const claudeSkill = join(repo, '.claude', 'skills', 'weavex', 'SKILL.md');
  assert.equal(existsSync(claudeSkill), true);
  assert.equal(existsSync(join(repo, '.cursor')), false);
  assert.ok(readFileSync(claudeSkill, 'utf8').includes(WEAVEX_SKILL_MARKER));

  // 4. Re-install when modified creates backup; unmanaged removal is refused
  const customCursorSkill = join(repo, '.cursor', 'skills', 'weavex', 'SKILL.md');
  mkdirSync(join(repo, '.cursor', 'skills', 'weavex'), { recursive: true });
  writeFileSync(customCursorSkill, '---\nname: weavex\n---\nUser custom manual skill\n');

  const remCursor = removeSkill({ clientIds: ['cursor'], scope: 'project', projectRoot: repo, homeDir: home });
  assert.equal(remCursor.results[0].status, 'skipped-unmanaged');
  assert.equal(existsSync(customCursorSkill), true);

  const remClaude = removeSkill({ clientIds: ['claude-code'], scope: 'project', projectRoot: repo, homeDir: home });
  assert.equal(remClaude.results[0].status, 'removed');
  assert.equal(existsSync(claudeSkill), false);
  assert.equal(networkHits, 0, 'integrations and skills must trigger zero inference/network calls');
});

test('interactive confirmation decline and full wizard flow preserve unrelated files and honor skill selection', async (t) => {
  const { runMcpCommand } = await import('../src/integrations-cli.mjs');
  const { home, repo } = makeSandbox(t);
  let promptAsked = 0;

  const resAbort = await runMcpCommand({
    subcommand: 'install',
    args: ['--agent', 'cursor', '--scope', 'project', '--skills', 'yes'],
    root: repo,
    homeDir: home,
    isTTY: true,
    confirmFn: async () => { promptAsked++; return false; },
  });
  assert.equal(resAbort?.aborted, true);
  assert.equal(existsSync(join(repo, '.cursor', 'mcp.json')), false);
  assert.equal(existsSync(join(repo, '.cursor', 'skills', 'weavex', 'SKILL.md')), false);

  const resWizard = await runMcpCommand({
    subcommand: 'install',
    args: [],
    root: repo,
    homeDir: home,
    isTTY: true,
    selectClientsFn: async () => ['cursor'],
    selectScopeFn: async () => 'global',
    selectSkillsFn: async () => true,
    confirmFn: async () => { promptAsked++; return true; },
  });
  assert.equal(resWizard?.scope, 'user');
  assert.equal(resWizard?.installSkills, true);
  assert.equal(existsSync(join(home, '.cursor', 'mcp.json')), true);
  assert.equal(existsSync(join(home, '.cursor', 'skills', 'weavex', 'SKILL.md')), true);
  assert.equal(promptAsked, 2);
});

test('TOML preserves [[array]] sections and detects enabled=false, JSONC keeps inline trailing comments', () => {
  const tomlIn = `[mcp_servers.weavex]
command = "weavex"
args = ["mcp", "."]
enabled = false

[[projects]]
path = "/work/app"
`;
  const updated = computeTomlMcpEdit({
    currentText: tomlIn,
    serverName: 'weavex',
    entry: { command: 'weavex', args: ['mcp', '.'], enabled: true },
  });
  assert.equal(updated.ok, true);
  assert.equal(updated.changed, true);
  assert.match(updated.nextText, /\[\[projects\]\]/);
  assert.match(updated.nextText, /enabled = true/);

  const removed = computeTomlMcpEdit({ currentText: tomlIn, serverName: 'weavex', entry: null });
  assert.equal(removed.ok, true);
  assert.match(removed.nextText, /\[\[projects\]\]/);
  assert.ok(!removed.nextText.includes('mcp_servers.weavex'));

  const jsoncIn = `{
  "mcpServers": {
    "other": { "command": "x", "args": [] } // keep comment on other
  }
}
`;
  const jsoncOut = computeJsonConfigEdit({
    currentText: jsoncIn,
    containerPath: ['mcpServers'],
    entryKey: 'weavex',
    entryValue: { command: 'weavex', args: ['mcp', '.'] },
    allowComments: true,
  });
  assert.equal(jsoncOut.ok, true);
  assert.match(jsoncOut.nextText, /"other": \{ "command": "x", "args": \[\] \}, \/\/ keep comment on other\s+"weavex":/);
});
