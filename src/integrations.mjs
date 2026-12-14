import { spawn } from 'node:child_process';
import { accessSync, constants as fsConstants, existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  computeJsonConfigEdit,
  computeTomlMcpEdit,
  isPlainObject,
  parseJsonConfig,
  parseTomlMcpSection,
  writeConfigAtomic,
} from './config-editor.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const CLI_SCRIPT_PATH = path.resolve(HERE, 'cli.mjs');
export const BIN_SCRIPT_PATH = path.resolve(HERE, '../bin/weavex.js');

function pathApiFor(platform) {
  return platform === 'win32' ? path.win32 : path.posix;
}

function isAbsoluteFor(P, value) {
  return typeof value === 'string' && value.length > 0 && P.isAbsolute(value);
}

export function resolvePlatformEnv({
  platform = process.platform,
  homeDir = homedir(),
  env = process.env,
  projectRoot = process.cwd(),
} = {}) {
  const P = pathApiFor(platform);
  const absProjectRoot = P.resolve(String(projectRoot));
  const xdgConfigHome = isAbsoluteFor(P, env.XDG_CONFIG_HOME)
    ? env.XDG_CONFIG_HOME
    : P.join(homeDir, '.config');
  const codexHome = isAbsoluteFor(P, env.CODEX_HOME) ? env.CODEX_HOME : P.join(homeDir, '.codex');
  const claudeDir = isAbsoluteFor(P, env.CLAUDE_CONFIG_DIR) ? env.CLAUDE_CONFIG_DIR : null;
  const copilotHome = isAbsoluteFor(P, env.COPILOT_HOME) ? env.COPILOT_HOME : P.join(homeDir, '.copilot');

  return {
    platform,
    P,
    homeDir,
    env,
    projectRoot: absProjectRoot,
    xdgConfigHome,
    codexHome,
    claudeDir,
    copilotHome,
  };
}

function pickOpencodePath(P, baseDir, rootIsDir = false) {
  const primary = rootIsDir ? P.join(baseDir, 'opencode.json') : P.join(baseDir, 'opencode.json');
  const jsonc = P.join(baseDir, 'opencode.jsonc');
  if (!existsSync(primary) && existsSync(jsonc)) return jsonc;
  return primary;
}

/**
 * Resolve how the configured client should invoke Weavex's stdio MCP server.
 * Prefers portable `weavex` on PATH; falls back cleanly to `process.execPath` + launcher script.
 */
export function resolveWeavexExecutable({
  platform = process.platform,
  env = process.env,
  launcherPath = existsSync(BIN_SCRIPT_PATH) ? BIN_SCRIPT_PATH : CLI_SCRIPT_PATH,
} = {}) {
  const P = pathApiFor(platform);
  const delim = platform === 'win32' ? ';' : ':';
  const pathRaw = String(env.PATH ?? env.Path ?? '');
  const dirs = pathRaw.split(delim).filter(Boolean);
  const candidates = platform === 'win32' ? ['weavex.cmd', 'weavex.exe', 'weavex'] : ['weavex'];

  for (const dir of dirs) {
    for (const exe of candidates) {
      const candidate = P.join(dir, exe);
      try {
        if (existsSync(candidate) && statSync(candidate).isFile()) {
          if (platform !== 'win32') accessSync(candidate, fsConstants.X_OK);
          return {
            portable: true,
            command: 'weavex',
            prefixArgs: [],
            resolvedPath: candidate,
            note: 'Using installed "weavex" executable on PATH (portable across team configs).',
          };
        }
      } catch {}
    }
  }

  return {
    portable: false,
    command: process.execPath,
    prefixArgs: [launcherPath],
    resolvedPath: launcherPath,
    note: `"weavex" is not on PATH; using ${process.execPath} with launcher ${launcherPath} (machine-local path).`,
  };
}

export const SUPPORTED_CLIENT_IDS = Object.freeze([
  'codex',
  'claude-code',
  'opencode',
  'cursor',
  'antigravity',
  'copilot',
]);

export function getClientDefinitions(ctxInput = {}) {
  const ctx = ctxInput.P ? ctxInput : resolvePlatformEnv(ctxInput);
  const { P, homeDir, projectRoot, xdgConfigHome, codexHome, claudeDir, copilotHome } = ctx;

  return [
    {
      id: 'codex',
      name: 'Codex',
      transport: 'stdio',
      format: 'toml',
      restartHint: 'Restart Codex or start a new session to reload [mcp_servers.weavex]. Project scope also requires trusting the repo: add [projects."<absolute repo path>"] trust_level = "trusted" to ~/.codex/config.toml (Weavex does not auto-trust).',
      installedHints: [codexHome, P.join(homeDir, '.agents')],
      user: {
        supported: true,
        configPath: P.join(codexHome, 'config.toml'),
        teamCommitted: false,
        format: 'toml',
      },
      project: {
        supported: true,
        configPath: P.join(projectRoot, '.codex', 'config.toml'),
        teamCommitted: true,
        format: 'toml',
      },
      skills: {
        supported: true,
        format: 'SKILL.md',
        userPath: P.join(homeDir, '.agents', 'skills', 'weavex', 'SKILL.md'),
        projectPath: P.join(projectRoot, '.agents', 'skills', 'weavex', 'SKILL.md'),
      },
      buildEntry({ command, args }) {
        return { command, args, enabled: true };
      },
    },
    {
      id: 'claude-code',
      name: 'Claude Code',
      transport: 'stdio',
      format: 'json',
      restartHint: 'Restart Claude Code (or run /mcp) and accept workspace trust if configuring project .mcp.json.',
      installedHints: [claudeDir ?? P.join(homeDir, '.claude'), claudeDir ? P.join(claudeDir, '.claude.json') : P.join(homeDir, '.claude.json')],
      user: {
        supported: true,
        configPath: claudeDir ? P.join(claudeDir, '.claude.json') : P.join(homeDir, '.claude.json'),
        containerPath: ['mcpServers'],
        teamCommitted: false,
        format: 'json',
        allowComments: false,
      },
      project: {
        supported: true,
        configPath: P.join(projectRoot, '.mcp.json'),
        containerPath: ['mcpServers'],
        teamCommitted: true,
        format: 'json',
        allowComments: false,
      },
      skills: {
        supported: true,
        format: 'SKILL.md',
        userPath: P.join(claudeDir ?? P.join(homeDir, '.claude'), 'skills', 'weavex', 'SKILL.md'),
        projectPath: P.join(projectRoot, '.claude', 'skills', 'weavex', 'SKILL.md'),
      },
      buildEntry({ command, args }) {
        return { type: 'stdio', command, args };
      },
    },
    {
      id: 'opencode',
      name: 'OpenCode',
      transport: 'stdio',
      format: 'jsonc',
      restartHint: 'Restart OpenCode (`opencode service restart`) or start a new session to pick up opencode.json; allow a brief warm-up before the first MCP call so the server is detected.',
      installedHints: [P.join(xdgConfigHome, 'opencode'), P.join(projectRoot, '.opencode')],
      user: {
        supported: true,
        configPath: pickOpencodePath(P, P.join(xdgConfigHome, 'opencode')),
        // Official schema (https://opencode.ai/config.json): `mcp` is a flat map of
        // server-name -> McpLocalConfig { type:"local", command:[...], enabled }.
        // Write flat mcp.<name>; never migrate/move a working entry (L-5).
        containerPath: ['mcp'],
        scaffold: { $schema: 'https://opencode.ai/config.json' },
        teamCommitted: false,
        format: 'jsonc',
        allowComments: true,
      },
      project: {
        supported: true,
        configPath: pickOpencodePath(P, projectRoot, true),
        containerPath: ['mcp'],
        scaffold: { $schema: 'https://opencode.ai/config.json' },
        teamCommitted: true,
        format: 'jsonc',
        allowComments: true,
      },
      skills: {
        supported: true,
        format: 'SKILL.md',
        userPath: P.join(xdgConfigHome, 'opencode', 'skills', 'weavex', 'SKILL.md'),
        projectPath: P.join(projectRoot, '.opencode', 'skills', 'weavex', 'SKILL.md'),
      },
      buildEntry({ command, args }) {
        return { type: 'local', command: [command, ...args], enabled: true };
      },
    },
    {
      id: 'cursor',
      name: 'Cursor',
      transport: 'stdio',
      format: 'json',
      restartHint: 'Open Cursor Settings -> Tools & MCP to refresh/enable "weavex" (or reload window).',
      installedHints: [P.join(homeDir, '.cursor')],
      user: {
        supported: true,
        configPath: P.join(homeDir, '.cursor', 'mcp.json'),
        containerPath: ['mcpServers'],
        teamCommitted: false,
        format: 'json',
        allowComments: true,
      },
      project: {
        supported: true,
        configPath: P.join(projectRoot, '.cursor', 'mcp.json'),
        containerPath: ['mcpServers'],
        teamCommitted: true,
        format: 'json',
        allowComments: true,
      },
      skills: {
        supported: true,
        format: 'SKILL.md',
        userPath: P.join(homeDir, '.cursor', 'skills', 'weavex', 'SKILL.md'),
        projectPath: P.join(projectRoot, '.cursor', 'skills', 'weavex', 'SKILL.md'),
        rulesNote: 'Cursor also discovers .cursor/rules/*.mdc rules for always-on project guardrails.',
      },
      buildEntry({ command, args }) {
        return { command, args };
      },
    },
    {
      id: 'antigravity',
      name: 'Antigravity',
      transport: 'stdio',
      format: 'json',
      restartHint: 'Refresh MCP Servers in Antigravity (... -> MCP Servers -> Refresh) or restart your session.',
      installedHints: [P.join(homeDir, '.gemini', 'config'), P.join(homeDir, '.gemini', 'antigravity')],
      user: {
        supported: true,
        configPath: P.join(homeDir, '.gemini', 'config', 'mcp_config.json'),
        legacyPaths: [P.join(homeDir, '.gemini', 'antigravity', 'mcp_config.json')],
        containerPath: ['mcpServers'],
        teamCommitted: false,
        format: 'json',
        allowComments: false,
      },
      project: {
        supported: true,
        configPath: P.join(projectRoot, '.agents', 'mcp_config.json'),
        containerPath: ['mcpServers'],
        teamCommitted: true,
        format: 'json',
        allowComments: false,
      },
      skills: {
        supported: true,
        format: 'SKILL.md',
        userPath: P.join(homeDir, '.gemini', 'config', 'skills', 'weavex', 'SKILL.md'),
        projectPath: P.join(projectRoot, '.agents', 'skills', 'weavex', 'SKILL.md'),
      },
      buildEntry({ command, args }) {
        return { command, args };
      },
    },
    {
      id: 'copilot',
      name: 'GitHub Copilot',
      transport: 'stdio',
      format: 'json',
      restartHint: 'VS Code Copilot: open .vscode/mcp.json and click Start/Trust. Copilot CLI: restart your session.',
      installedHints: [copilotHome, P.join(projectRoot, '.vscode'), P.join(projectRoot, '.github')],
      user: {
        supported: true,
        surfaceLabel: 'GitHub Copilot CLI',
        configPath: P.join(copilotHome, 'mcp-config.json'),
        containerPath: ['mcpServers'],
        teamCommitted: false,
        format: 'json',
        allowComments: true,
      },
      project: {
        supported: true,
        surfaceLabel: 'VS Code GitHub Copilot Workspace',
        configPath: P.join(projectRoot, '.vscode', 'mcp.json'),
        containerPath: ['servers'],
        teamCommitted: true,
        format: 'json',
        allowComments: true,
      },
      skills: {
        supported: true,
        format: 'SKILL.md',
        userPath: P.join(copilotHome, 'skills', 'weavex', 'SKILL.md'),
        projectPath: P.join(projectRoot, '.github', 'skills', 'weavex', 'SKILL.md'),
        rulesNote: 'Repo-wide Copilot instructions can also reference .github/copilot-instructions.md.',
      },
      buildEntry({ command, args, scope }) {
        // Copilot CLI user scope (~/.copilot/mcp-config.json) uses type:"local" with tools:["*"];
        // VS Code workspace scope (.vscode/mcp.json) uses type:"stdio".
        return scope === 'user'
          ? { type: 'local', command, args, tools: ['*'] }
          : { type: 'stdio', command, args };
      },
    },
  ];
}

function inspectJsonContainer(rootValue, containerPath, serverName) {
  let container = rootValue;
  for (const seg of containerPath) {
    if (container[seg] === undefined) return { configured: false, entry: null };
    if (!isPlainObject(container[seg])) return { error: `Expected "${containerPath.join('.')}" to be an object` };
    container = container[seg];
  }
  if (Object.hasOwn(container, serverName)) return { configured: true, entry: container[serverName] };
  return { configured: false, entry: null };
}

function safeInspectConfigFile(configSpec, serverName = 'weavex') {
  const { configPath, format, containerPath, legacyContainerPath, allowComments } = configSpec;
  const result = {
    exists: false,
    readable: true,
    valid: true,
    configured: false,
    entry: null,
    error: null,
    relio: { configured: false, entry: null },
  };
  try {
    if (!existsSync(configPath)) return result;
    const st = statSync(configPath);
    if (!st.isFile()) {
      return { ...result, exists: true, valid: false, error: 'Config path is not a regular file' };
    }
    result.exists = true;
    const raw = readFileSync(configPath, 'utf8');
    if (format === 'toml') {
      const parsed = parseTomlMcpSection(raw, serverName);
      if (!parsed.ok) return { ...result, valid: false, error: parsed.error };
      result.configured = parsed.exists;
      result.entry = parsed.entry;
      const relioParsed = parseTomlMcpSection(raw, 'relio');
      if (relioParsed.ok && relioParsed.exists) result.relio = { configured: true, entry: relioParsed.entry };
      return result;
    }
    const parsed = parseJsonConfig(raw, { allowComments });
    if (!parsed.ok) return { ...result, valid: false, error: parsed.error };
    const containers = legacyContainerPath ? [containerPath, legacyContainerPath] : [containerPath];
    for (const cp of containers) {
      const insp = inspectJsonContainer(parsed.value, cp, serverName);
      if (insp.error) return { ...result, valid: false, error: insp.error };
      if (insp.configured && !result.configured) {
        result.configured = true;
        result.entry = insp.entry;
      }
      const relioInsp = inspectJsonContainer(parsed.value, cp, 'relio');
      if (relioInsp.configured && !result.relio.configured) result.relio = { configured: true, entry: relioInsp.entry };
    }
    return result;
  } catch (err) {
    return {
      ...result,
      exists: existsSync(configPath),
      readable: false,
      valid: false,
      error: `${err.code || 'ERR'}: ${err.message}`,
    };
  }
}

/**
 * Compute the primary config edit. Optionally composes a legacy-container cleanup for
 * clients that define `legacyContainerPath` (none currently do: OpenCode writes the
 * schema-correct flat `mcp.<name>` and must never move/migrate a working entry, L-5).
 * When a legacy container is configured, on write its `weavex` entry is removed and on
 * removal both are deleted. Unrelated servers and comments are preserved by the editor.
 */
function computeEditWithLegacy(target, { currentText, entry }) {
  const primary = target.format === 'toml'
    ? computeTomlMcpEdit({ currentText, serverName: 'weavex', entry })
    : computeJsonConfigEdit({
        currentText,
        containerPath: target.containerPath,
        entryKey: 'weavex',
        entryValue: entry,
        allowComments: Boolean(target.allowComments),
        scaffold: target.scaffold ?? {},
      });
  if (!primary.ok || !target.legacyContainerPath || target.format === 'toml') return primary;
  const baseText = primary.nextText ?? currentText;
  const legacy = computeJsonConfigEdit({
    currentText: baseText,
    containerPath: target.legacyContainerPath,
    entryKey: 'weavex',
    entryValue: null,
    allowComments: Boolean(target.allowComments),
  });
  if (!legacy.ok) return primary;
  return {
    ok: true,
    changed: Boolean(primary.changed || legacy.changed),
    nextText: legacy.nextText ?? baseText,
    error: null,
  };
}

/**
 * Pure read-only inspection of all supported coding agent integrations on the current host/project.
 * Never writes any files, creates directories, or starts inference.
 */
export function detectIntegrations(options = {}) {
  const ctx = resolvePlatformEnv(options);
  const defs = getClientDefinitions(ctx);

  return defs.map((client) => {
    let installed = false;
    for (const hint of client.installedHints) {
      try {
        if (existsSync(hint)) { installed = true; break; }
      } catch {}
    }

    const userState = client.user.supported
      ? safeInspectConfigFile(client.user)
      : { supported: false };
    const projectState = client.project.supported
      ? safeInspectConfigFile(client.project)
      : { supported: false, reason: client.project.reason };

    let skillUserInstalled = false;
    let skillProjectInstalled = false;
    try { skillUserInstalled = Boolean(client.skills.userPath && existsSync(client.skills.userPath)); } catch {}
    try { skillProjectInstalled = Boolean(client.skills.projectPath && existsSync(client.skills.projectPath)); } catch {}
    const relioSkillPath = (p) => (p ? p.replace(/weavex([/\\])SKILL\.md$/, 'relio$1SKILL.md') : null);
    const relioUserPath = relioSkillPath(client.skills.userPath);
    const relioProjectPath = relioSkillPath(client.skills.projectPath);
    let relioUserInstalled = false;
    let relioProjectInstalled = false;
    try { relioUserInstalled = Boolean(relioUserPath && existsSync(relioUserPath)); } catch {}
    try { relioProjectInstalled = Boolean(relioProjectPath && existsSync(relioProjectPath)); } catch {}

    return {
      id: client.id,
      name: client.name,
      transport: client.transport,
      format: client.format,
      installed,
      configured: Boolean(userState.configured || projectState.configured),
      restartHint: client.restartHint,
      user: {
        supported: client.user.supported,
        ...(client.user.supported ? {
          path: client.user.configPath,
          surfaceLabel: client.user.surfaceLabel ?? null,
          teamCommitted: client.user.teamCommitted,
          ...userState,
        } : { reason: client.user.reason }),
      },
      project: {
        supported: client.project.supported,
        ...(client.project.supported ? {
          path: client.project.configPath,
          surfaceLabel: client.project.surfaceLabel ?? null,
          teamCommitted: client.project.teamCommitted,
          ...projectState,
        } : { reason: client.project.reason }),
      },
      skills: {
        supported: client.skills.supported,
        format: client.skills.format,
        userPath: client.skills.userPath,
        projectPath: client.skills.projectPath,
        userInstalled: skillUserInstalled,
        projectInstalled: skillProjectInstalled,
        relio: {
          userPath: relioUserPath,
          projectPath: relioProjectPath,
          userInstalled: relioUserInstalled,
          projectInstalled: relioProjectInstalled,
        },
      },
    };
  });
}

/**
 * Verify that invoking `weavex mcp <projectRoot>` speaks valid JSON-RPC 2.0 on stdout cleanly
 * before persisting client configurations. Uses direct process spawn (`shell: false`).
 */
export async function validateMcpLaunch({
  command,
  args,
  cwd = process.cwd(),
  timeoutMs = 8_000,
} = {}) {
  return await new Promise((resolveValidation) => {
    let settled = false;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      resolveValidation(outcome);
    };

    let child;
    try {
      child = spawn(command, args, {
        cwd,
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      finish({ ok: false, error: `Failed to spawn MCP server: ${err.message}` });
      return;
    }

    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      finish({ ok: false, error: 'Timed out waiting for MCP initialize/tools/list response' });
    }, timeoutMs);

    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      stdout += chunk;
      const lines = stdout.split('\n').map((l) => l.trim()).filter(Boolean);
      if (lines.length >= 2) {
        try {
          const initMsg = JSON.parse(lines[0]);
          const listMsg = JSON.parse(lines[1]);
          if (initMsg?.result?.serverInfo?.name === 'weavex' && Array.isArray(listMsg?.result?.tools)) {
            clearTimeout(timer);
            try { child.stdin.end(); child.kill('SIGTERM'); } catch {}
            finish({
              ok: true,
              serverName: initMsg.result.serverInfo.name,
              toolCount: listMsg.result.tools.length,
            });
          }
        } catch {
          // Wait for complete newline-delimited JSON or fail cleanly on exit
        }
      }
    });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.on('error', (err) => {
      clearTimeout(timer);
      finish({ ok: false, error: `MCP server launch failed: ${err.message}` });
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (!settled) {
        finish({
          ok: false,
          error: `MCP server exited (code ${code}) without valid JSON-RPC handshake.${stderr ? ` stderr: ${stderr.trim()}` : ''}`,
        });
      }
    });

    const req1 = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', clientInfo: { name: 'weavex-setup-check', version: '0.1.0' } } });
    const req2 = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    child.stdin?.on?.('error', () => {});
    child.stdin.write(`${req1}\n${req2}\n`);
  });
}

export function planIntegrationSetup({
  clientIds,
  scope = 'user',
  projectRoot = process.cwd(),
  platform = process.platform,
  homeDir = homedir(),
  env = process.env,
  executableOverride = null,
} = {}) {
  const ctx = resolvePlatformEnv({ platform, homeDir, env, projectRoot });
  const { P } = ctx;
  if (!existsSync(ctx.projectRoot) || !statSync(ctx.projectRoot).isDirectory()) {
    throw new Error(`Project directory does not exist: ${ctx.projectRoot}`);
  }
  if (!['user', 'project'].includes(scope)) {
    throw new Error(`Invalid scope "${scope}". Expected "user" or "project".`);
  }

  const defs = getClientDefinitions(ctx);
  const byId = new Map(defs.map((d) => [d.id, d]));
  const targets = [...new Set(clientIds ?? [])].map((id) => {
    const c = byId.get(id);
    if (!c) {
      throw new Error(`Unsupported client "${id}". Supported clients: ${SUPPORTED_CLIENT_IDS.join(', ')}`);
    }
    return c;
  });
  if (!targets.length) {
    throw new Error('Select at least one client.');
  }

  const exe = executableOverride ?? resolveWeavexExecutable({ platform, env });
  // Always write the absolute project root so the written invocation is cwd-independent
  // and matches exactly what applyIntegrationPlan launch validation verifies.
  const fullArgs = [...exe.prefixArgs, 'mcp', ctx.projectRoot];

  return {
    scope,
    projectRoot: ctx.projectRoot,
    executable: exe,
    command: exe.command,
    args: fullArgs,
    operations: targets.map((client) => {
      const target = client[scope];
      if (!target.supported) {
        return {
          clientId: client.id,
          clientName: client.name,
          supported: false,
          scope,
          reason: target.reason,
          restartHint: client.restartHint,
        };
      }

      const configPath = target.configPath;
      let currentText = '';
      let fileExists = false;
      try {
        fileExists = existsSync(configPath);
        if (fileExists) currentText = readFileSync(configPath, 'utf8');
      } catch (err) {
        return {
          clientId: client.id,
          clientName: client.name,
          supported: true,
          ok: false,
          scope,
          configPath,
          teamCommitted: target.teamCommitted,
          error: `Cannot read ${configPath}: ${err.code || 'ERR'} ${err.message}`,
        };
      }

      const entry = client.buildEntry({ command: exe.command, args: fullArgs, scope });
      const editResult = computeEditWithLegacy(target, { currentText, entry });

      let trustNote = null;
      if (client.id === 'codex' && scope === 'project') {
        let real = ctx.projectRoot;
        try { real = realpathSync.native(ctx.projectRoot); } catch {}
        trustNote = `Codex must trust this repo before project MCP loads: add [projects."${real}"] trust_level = "trusted" to ${P.join(ctx.codexHome, 'config.toml')} (Weavex does not auto-trust).`;
      }

      return {
        clientId: client.id,
        clientName: client.name,
        supported: true,
        scope,
        surfaceLabel: target.surfaceLabel ?? null,
        format: target.format,
        configPath,
        fileExists,
        willCreateBackup: fileExists && Boolean(editResult.ok && editResult.changed),
        teamCommitted: target.teamCommitted,
        restartHint: client.restartHint,
        entry,
        ok: editResult.ok,
        changed: Boolean(editResult.changed),
        nextText: editResult.nextText ?? null,
        error: editResult.error ?? null,
        ...(trustNote ? { trustNote } : {}),
      };
    }),
  };
}

export async function applyIntegrationPlan(plan, {
  dryRun = false,
  validateMcp = validateMcpLaunch,
  skipLaunchValidation = false,
} = {}) {
  const validOps = plan.operations.filter((op) => op.supported && op.ok);
  let launchCheck = { ok: true, skipped: true };

  if (validOps.length && !skipLaunchValidation && !dryRun) {
    // Always verify launching Weavex against the real explicit projectRoot before writing config
    const verifyArgs = [...plan.executable.prefixArgs, 'mcp', plan.projectRoot];
    launchCheck = await validateMcp({
      command: plan.executable.command,
      args: verifyArgs,
      cwd: plan.projectRoot,
    });
    if (!launchCheck.ok) {
      throw new Error(`Refusing to write client config because Weavex MCP server check failed: ${launchCheck.error}`);
    }
  }

  const results = [];
  for (const op of plan.operations) {
    if (!op.supported) {
      results.push({ ...op, written: false, status: 'unsupported' });
      continue;
    }
    if (!op.ok) {
      results.push({ ...op, written: false, status: 'error' });
      continue;
    }
    if (!op.changed) {
      results.push({ ...op, written: false, status: 'unchanged' });
      continue;
    }
    if (dryRun) {
      results.push({ ...op, written: false, status: 'dry-run' });
      continue;
    }
    try {
      const writeRes = writeConfigAtomic(op.configPath, op.nextText, {
        scope: op.scope,
        createBackup: op.fileExists,
      });
      results.push({
        ...op,
        written: true,
        backupPath: writeRes.backupPath,
        mode: writeRes.mode,
        status: op.fileExists ? 'updated' : 'created',
      });
    } catch (err) {
      results.push({
        ...op,
        ok: false,
        written: false,
        status: 'error',
        error: `Write failed (${err.code || 'ERR'}): ${err.message}`,
      });
    }
  }

  return {
    scope: plan.scope,
    projectRoot: plan.projectRoot,
    executable: plan.executable,
    command: plan.command,
    args: plan.args,
    dryRun,
    launchCheck,
    results,
  };
}

export function planIntegrationRemoval({
  clientIds,
  scope = 'all', // 'user' | 'project' | 'all'
  projectRoot = process.cwd(),
  platform = process.platform,
  homeDir = homedir(),
  env = process.env,
} = {}) {
  const ctx = resolvePlatformEnv({ platform, homeDir, env, projectRoot });
  const defs = getClientDefinitions(ctx);
  const byId = new Map(defs.map((d) => [d.id, d]));
  const targets = [...new Set(clientIds ?? [])].map((id) => {
    const c = byId.get(id);
    if (!c) {
      throw new Error(`Unsupported client "${id}". Supported clients: ${SUPPORTED_CLIENT_IDS.join(', ')}`);
    }
    return c;
  });
  if (!targets.length) throw new Error('Select at least one client.');

  if (!['user', 'project', 'all'].includes(scope)) {
    throw new Error(`Invalid scope "${scope}". Expected "user", "project", or "all".`);
  }
  const scopes = scope === 'all' ? ['user', 'project'] : [scope];
  const operations = [];

  for (const client of targets) {
    for (const sc of scopes) {
      const target = client[sc];
      if (!target.supported) continue;
      if (!existsSync(target.configPath)) {
        operations.push({
          clientId: client.id,
          clientName: client.name,
          scope: sc,
          configPath: target.configPath,
          ok: true,
          changed: false,
          status: 'absent',
        });
        continue;
      }

      let currentText;
      try {
        currentText = readFileSync(target.configPath, 'utf8');
      } catch (err) {
        operations.push({
          clientId: client.id,
          clientName: client.name,
          scope: sc,
          configPath: target.configPath,
          ok: false,
          changed: false,
          status: 'error',
          error: `Cannot read ${target.configPath}: ${err.code || 'ERR'} ${err.message}`,
        });
        continue;
      }

      const editResult = computeEditWithLegacy(target, { currentText, entry: null });

      operations.push({
        clientId: client.id,
        clientName: client.name,
        scope: sc,
        format: target.format,
        configPath: target.configPath,
        teamCommitted: target.teamCommitted,
        ok: editResult.ok,
        changed: Boolean(editResult.changed),
        nextText: editResult.nextText ?? null,
        error: editResult.error ?? null,
      });
    }
  }

  return { projectRoot: ctx.projectRoot, operations };
}

export function applyRemovalPlan(plan, { dryRun = false } = {}) {
  const results = [];
  for (const op of plan.operations) {
    if (!op.ok) {
      results.push({ ...op, written: false, status: 'error' });
      continue;
    }
    if (!op.changed) {
      results.push({ ...op, written: false, status: op.status ?? 'not-configured' });
      continue;
    }
    if (dryRun) {
      results.push({ ...op, written: false, status: 'dry-run' });
      continue;
    }
    try {
      const writeRes = writeConfigAtomic(op.configPath, op.nextText, {
        scope: op.scope,
        createBackup: true,
      });
      results.push({
        ...op,
        written: true,
        backupPath: writeRes.backupPath,
        status: 'removed',
      });
    } catch (err) {
      results.push({
        ...op,
        ok: false,
        written: false,
        status: 'error',
        error: `Write failed (${err.code || 'ERR'}): ${err.message}`,
      });
    }
  }
  return { ...plan, dryRun, results };
}
