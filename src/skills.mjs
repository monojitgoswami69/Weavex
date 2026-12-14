import { existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, statSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { writeConfigAtomic } from './config-editor.mjs';
import {
  SUPPORTED_CLIENT_IDS,
  getClientDefinitions,
  resolvePlatformEnv,
} from './integrations.mjs';

export const WEAVEX_SKILL_NAME = 'weavex';
export const WEAVEX_SKILL_MARKER = '<!-- weavex-managed-skill:v1 -->';

export function renderWeavexSkillMarkdown({ clientName = null } = {}) {
  return `---
name: weavex
description: >-
  Use Weavex's local code-graph MCP tools to map architecture, trace cross-service dependencies
  and API consumers, check blast radius and breaking contract changes before editing, identify
  affected tests, and verify fixes after edits.
---
${WEAVEX_SKILL_MARKER}
# Weavex Architecture & Change Intelligence Workflow

Distinguish **MCP tools** (structured graph & lifecycle operations exposed by the \`weavex\` server) from **this skill** (workflow guidance for combining Weavex intelligence with your normal coding tools).${clientName ? ` Target client: ${clientName}.` : ''}

## 1. Check & Bootstrap Repository State

1. Run \`get_weavex_status\` first to confirm whether \`.weavex/project.weavex\` is initialized and a graph snapshot exists.
2. If \`initialized\` is \`false\`, call \`initialize_weavex\` explicitly, then call \`analyze_repository\`.
3. Never assume stale data: if you just pulled, switched branches, or edited code outside a watcher, run \`analyze_repository\` before trusting query results.

## 2. Explore Architecture & Dependencies

- **Find symbols, endpoints, tables, or services:** call \`search_symbols\` or \`get_service_map\`.
- **Inspect a symbol or endpoint:** call \`get_node\`, \`get_dependencies\`, and \`get_dependents\`.
- **Trace full request flows:** call \`trace_request\` to follow frontend callers through routes/endpoints to backend handlers.

## 3. Assess Blast Radius & Contract Safety Before Editing

- Before modifying any exported function, route, response field, or shared schema, call \`get_blast_radius\` on the target symbol.
- For uncommitted or staged changes, call \`get_worktree_changes\` and \`get_breaking_changes\` to inspect cross-service impact and potentially stale consumers (with exact file and line citations).
- For historical comparisons or incoming commits, call \`compare_revisions\` or \`get_worktree_changes({ incoming: true })\`.

## 4. Distinguish Evidence from Static Limits

- Treat \`RESOLVED\` and \`EXTRACTED\` graph edges with file/line citations as verified static evidence.
- Treat dynamic runtime dispatch, untyped payloads, or \`INFERRED\`/\`UNRESOLVED\` links honestly as uncertain—state what static analysis could not verify instead of guessing runtime behavior.

## 5. Edit with Coding Tools, Verify Tests, and Re-Query Weavex

1. Do **not** look for file-editing or shell-execution capabilities in Weavex MCP tools—the MCP server intentionally exposes repository analysis/graph queries only and never writes source code.
2. Make edits using your ordinary coding/file tools.
3. Call \`get_affected_tests\` (or inspect \`tests\` output from change reports) and run those test commands using your test/shell tools.
4. Re-run \`analyze_repository\`, \`get_worktree_changes\`, and \`get_breaking_changes\` after edits to confirm breaking findings are cleared.
`;
}

export function renderGenericInstructionMarkdown() {
  return `# Weavex Agent Instructions (Portable / Manual Workflow)

Use this generic instruction snippet in any coding assistant rules file (for example \`AGENTS.md\`, \`CLAUDE.md\`, \`.github/copilot-instructions.md\`, or \`.cursor/rules/weavex.mdc\`):

${renderWeavexSkillMarkdown().replace(/^---[\s\S]*?---\n/, '')}`;
}

export function planSkillInstall({
  clientIds,
  scope = 'project',
  projectRoot = process.cwd(),
  platform = process.platform,
  homeDir = homedir(),
  env = process.env,
} = {}) {
  const ctx = resolvePlatformEnv({ platform, homeDir, env, projectRoot });
  if (!existsSync(ctx.projectRoot) || !statSync(ctx.projectRoot).isDirectory()) {
    throw new Error(`Project directory does not exist: ${ctx.projectRoot}`);
  }
  if (!['user', 'project'].includes(scope)) {
    throw new Error(`Invalid scope "${scope}". Expected "user" or "project".`);
  }

  const defs = getClientDefinitions(ctx);
  const byId = new Map(defs.map((d) => [d.id, d]));
  // Some clients share a skill path (e.g. Codex & Antigravity both use .agents/skills/weavex).
  // Shared paths must render identical content so repeated installs across clients stay idempotent.
  const pathCounts = new Map();
  for (const d of defs) {
    for (const p of [d.skills?.userPath, d.skills?.projectPath]) {
      if (p) pathCounts.set(p, (pathCounts.get(p) ?? 0) + 1);
    }
  }
  const targets = [...new Set(clientIds ?? [])].map((id) => {
    const c = byId.get(id);
    if (!c) {
      throw new Error(`Unsupported client "${id}". Supported clients: ${SUPPORTED_CLIENT_IDS.join(', ')}`);
    }
    return c;
  });
  if (!targets.length) throw new Error('Select at least one client.');

  return {
    scope,
    projectRoot: ctx.projectRoot,
    operations: targets.map((client) => {
      if (!client.skills?.supported) {
        return {
          clientId: client.id,
          clientName: client.name,
          supported: false,
          scope,
          reason: client.skills?.reason ?? `${client.name} does not support skill installation; use "weavex mcp skills print" for manual instructions.`,
        };
      }

      const targetPath = scope === 'user' ? client.skills.userPath : client.skills.projectPath;
      const sharedPath = (pathCounts.get(targetPath) ?? 0) > 1;
      const content = renderWeavexSkillMarkdown({ clientName: sharedPath ? null : client.name });
      let exists = false;
      let current = '';
      try {
        exists = existsSync(targetPath);
        if (exists) current = readFileSync(targetPath, 'utf8');
      } catch (err) {
        return {
          clientId: client.id,
          clientName: client.name,
          supported: true,
          ok: false,
          scope,
          targetPath,
          error: `Cannot read ${targetPath}: ${err.code || 'ERR'} ${err.message}`,
        };
      }

      const changed = !exists || current !== content;
      return {
        clientId: client.id,
        clientName: client.name,
        supported: true,
        ok: true,
        scope,
        format: client.skills.format,
        teamCommitted: scope === 'project',
        targetPath,
        fileExists: exists,
        willCreateBackup: exists && changed,
        changed,
        content,
        rulesNote: client.skills.rulesNote ?? null,
      };
    }),
  };
}

export function applySkillInstallPlan(plan, { dryRun = false } = {}) {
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
      const writeRes = writeConfigAtomic(op.targetPath, op.content, {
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
  return { ...plan, dryRun, results };
}

export function removeSkill({
  clientIds,
  scope = 'all',
  projectRoot = process.cwd(),
  platform = process.platform,
  homeDir = homedir(),
  env = process.env,
  dryRun = false,
} = {}) {
  const ctx = resolvePlatformEnv({ platform, homeDir, env, projectRoot });
  const defs = getClientDefinitions(ctx);
  const byId = new Map(defs.map((d) => [d.id, d]));
  const targets = [...new Set(clientIds ?? [])].map((id) => {
    const c = byId.get(id);
    if (!c) throw new Error(`Unsupported client "${id}". Supported clients: ${SUPPORTED_CLIENT_IDS.join(', ')}`);
    return c;
  });
  if (!targets.length) throw new Error('Select at least one client.');

  if (!['user', 'project', 'all'].includes(scope)) {
    throw new Error(`Invalid scope "${scope}". Expected "user", "project", or "all".`);
  }
  const scopes = scope === 'all' ? ['user', 'project'] : [scope];
  const results = [];

  for (const client of targets) {
    for (const sc of scopes) {
      const targetPath = sc === 'user' ? client.skills?.userPath : client.skills?.projectPath;
      if (!targetPath) continue;
      if (!existsSync(targetPath)) {
        results.push({ clientId: client.id, clientName: client.name, scope: sc, targetPath, status: 'absent', removed: false });
        continue;
      }
      try {
        const text = readFileSync(targetPath, 'utf8');
        if (!text.includes(WEAVEX_SKILL_MARKER)) {
          results.push({
            clientId: client.id,
            clientName: client.name,
            scope: sc,
            targetPath,
            status: 'skipped-unmanaged',
            removed: false,
            error: 'Refusing to delete skill file not created by Weavex.',
          });
          continue;
        }
        if (dryRun) {
          results.push({ clientId: client.id, clientName: client.name, scope: sc, targetPath, status: 'dry-run', removed: false });
          continue;
        }
        unlinkSync(targetPath);
        // Clean up empty `<client>/skills/weavex` directory only if empty
        const skillDir = dirname(targetPath);
        try {
          if (readdirSync(skillDir).length === 0) rmdirSync(skillDir);
        } catch {}
        results.push({ clientId: client.id, clientName: client.name, scope: sc, targetPath, status: 'removed', removed: true });
      } catch (err) {
        results.push({
          clientId: client.id,
          clientName: client.name,
          scope: sc,
          targetPath,
          status: 'error',
          removed: false,
          error: `Remove failed (${err.code || 'ERR'}): ${err.message}`,
        });
      }
    }
  }
  return { projectRoot: ctx.projectRoot, dryRun, results };
}
