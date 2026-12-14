import { createInterface } from 'node:readline/promises';
import {
  SUPPORTED_CLIENT_IDS,
  applyIntegrationPlan,
  applyRemovalPlan,
  detectIntegrations,
  planIntegrationRemoval,
  planIntegrationSetup,
} from './integrations.mjs';
import {
  applySkillInstallPlan,
  planSkillInstall,
  removeSkill,
  renderGenericInstructionMarkdown,
  renderWeavexSkillMarkdown,
} from './skills.mjs';
import { createFormatter } from './term.mjs';

function parseAgentFlags(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    let val;
    if (arg === '--agent' || arg === '--agent-name' || arg === '--client') {
      val = args[i + 1];
      if (!val || val.startsWith('-')) {
        throw new Error(`${arg} requires one or more of: ${SUPPORTED_CLIENT_IDS.join(', ')}`);
      }
      i++;
    } else if (arg.startsWith('--agent=') || arg.startsWith('--agent-name=') || arg.startsWith('--client=')) {
      val = arg.slice(arg.indexOf('=') + 1);
    } else {
      continue;
    }
    for (const part of val.split(',')) {
      const trimmed = part.trim().toLowerCase();
      if (trimmed) out.push(trimmed);
    }
  }
  return [...new Set(out)];
}

function getFlagValue(args, name) {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === name) {
      const val = args[i + 1];
      if (!val || val.startsWith('-')) throw new Error(`${name} requires a value`);
      return val;
    }
    if (arg.startsWith(`${name}=`)) {
      const val = arg.slice(name.length + 1);
      if (!val) throw new Error(`${name} requires a value`);
      return val;
    }
  }
  return undefined;
}

function normalizeScope(raw, { allowAll = false, flagName = '--scope' } = {}) {
  const val = String(raw ?? '').trim().toLowerCase();
  if (val === 'global' || val === 'g' || val === '1' || val === 'user') return 'user';
  if (val === 'this project' || val === 'this-project' || val === 'project' || val === 'p' || val === '2') return 'project';
  if (allowAll && val === 'all') return 'all';
  const expected = allowAll ? '"global" ("user"), "project", or "all"' : '"global" ("user") or "project"';
  throw new Error(`Invalid ${flagName} value "${raw}". Expected ${expected}.`);
}

function scopeDisplay(internalScope) {
  if (internalScope === 'user') return 'global (user)';
  if (internalScope === 'all') return 'all (global + project)';
  return 'project';
}

/** JSON output must still signal failure: exit non-zero when any result carries an error. */
function markErrorExit(results) {
  if ((results ?? []).some((r) => r?.status === 'error')) process.exitCode = 1;
}

function parseSkillsFlag(args) {
  if (args.includes('--no-skills')) return false;
  const raw = getFlagValue(args, '--skills');
  if (raw === undefined) return undefined;
  const val = raw.trim().toLowerCase();
  if (val === 'yes' || val === 'y' || val === 'true' || val === '1') return true;
  if (val === 'no' || val === 'n' || val === 'false' || val === '0') return false;
  throw new Error(`Invalid --skills value "${raw}". Expected "yes" or "no".`);
}

function printMcpList(detected, fmt) {
  const lines = [fmt.heading(`${fmt.sym.diamond} Weavex MCP Connections & Agent Skills`), ''];
  for (const c of detected) {
    const badge = c.configured
      ? fmt.ok('configured')
      : c.installed
        ? fmt.cmd('detected')
        : fmt.dim('not detected');
    lines.push(`  ${fmt.bold(c.id.padEnd(12))}  ${c.name.padEnd(16)}  [${badge}]  ${fmt.dim(`(${c.transport}, ${c.format})`)}`);
    if (c.user.supported) {
      const st = c.user.error
        ? fmt.fail(`ERROR: ${c.user.error}`)
        : c.user.configured
          ? fmt.ok('Weavex configured')
          : c.user.exists
            ? fmt.dim('exists (no Weavex entry)')
            : fmt.dim('not created');
      lines.push(`    global  : ${c.user.path} — ${st}`);
    } else {
      lines.push(`    global  : ${fmt.warn(`unsupported (${c.user.reason})`)}`);
    }
    if (c.project.supported) {
      const st = c.project.error
        ? fmt.fail(`ERROR: ${c.project.error}`)
        : c.project.configured
          ? fmt.ok('Weavex configured')
          : c.project.exists
            ? fmt.dim('exists (no Weavex entry)')
            : fmt.dim('not created');
      lines.push(`    project : ${c.project.path} — ${st}${c.project.teamCommitted ? fmt.dim(' [git-committable]') : ''}`);
    } else {
      lines.push(`    project : ${fmt.warn(`unsupported (${c.project.reason})`)}`);
    }
    const skGlobal = c.skills.userInstalled ? fmt.ok('installed') : fmt.dim('no');
    const skProject = c.skills.projectInstalled ? fmt.ok('installed') : fmt.dim('no');
    lines.push(`    skills  : global=${skGlobal} (${c.skills.userPath}), project=${skProject} (${c.skills.projectPath})`);
    const relioScopes = [];
    if (c.user?.relio?.configured) relioScopes.push('global');
    if (c.project?.relio?.configured) relioScopes.push('project');
    if (relioScopes.length) {
      lines.push(`    ${fmt.warn('legacy "relio" MCP entry present')} (${relioScopes.join(', ')}) — report only, not auto-migrated. Re-run install to add "weavex"; remove "relio" manually if desired.`);
    }
    if (c.skills.relio?.userInstalled || c.skills.relio?.projectInstalled) {
      lines.push(`    ${fmt.warn('legacy "relio" skill dir present')} — report only, not auto-migrated.`);
    }
  }
  fmt.print(lines);
}

function printSetupPreview(plan, skillPlan, fmt) {
  const lines = [
    fmt.bold('Planned Weavex MCP installation changes:'),
    `  Repository directory : ${plan.projectRoot}`,
    `  Scope                : ${scopeDisplay(plan.scope)}`,
    `  MCP command          : ${plan.command}`,
    `  MCP args             : ${JSON.stringify(plan.args)}`,
    `  Executable note      : ${plan.executable.note}`,
    `  Install skill        : ${skillPlan ? 'yes (SKILL.md)' : 'no'}`,
    '',
  ];
  const skillByClient = new Map((skillPlan?.operations ?? []).map((s) => [s.clientId, s]));
  for (const op of plan.operations) {
    lines.push(`  • ${op.clientName} (${op.clientId})${op.surfaceLabel ? ` — ${op.surfaceLabel}` : ''}`);
    if (!op.supported) {
      lines.push(`    MCP    : ${fmt.warn(`UNSUPPORTED at ${scopeDisplay(op.scope)} scope`)} — ${op.reason}`);
    } else if (!op.ok) {
      lines.push(`    MCP    : ${op.configPath}`);
      lines.push(`    Error  : ${fmt.fail(op.error)}`);
    } else {
      lines.push(`    MCP    : ${op.configPath} (${op.format})`);
      lines.push(`    Action : ${!op.changed ? 'unchanged (already configured identically)' : op.fileExists ? 'update existing file' : 'create new file'}`);
      lines.push(`    Backup : ${op.willCreateBackup ? 'yes (timestamped .bak copy)' : 'no'}`);
      lines.push(`    Git    : ${op.teamCommitted ? 'project config — may be committed and shared with team' : 'global config — local to your user account'}`);
      lines.push(`    Reload : ${op.restartHint}`);
    }
    const sop = skillByClient.get(op.clientId);
    if (sop) {
      if (!sop.supported) {
        lines.push(`    Skill  : ${fmt.warn(`UNSUPPORTED`)} — ${sop.reason}`);
      } else if (!sop.ok) {
        lines.push(`    Skill  : ${fmt.fail(sop.error)}`);
      } else {
        const sAction = !sop.changed ? 'unchanged' : sop.fileExists ? 'update existing file' : 'create new file';
        const sharedHint = sop.teamCommitted ? ' (project skill — may be committed and shared)' : '';
        lines.push(`    Skill  : ${sop.targetPath} [${sAction}]${sharedHint}`);
      }
    }
  }
  fmt.print(lines);
}

async function confirmInteractive(question) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(`${question} [y/N] `);
    return /^(?:y|yes)$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

async function promptSelectClients(detected, { header = 'Select coding agent(s) to configure (comma-separated numbers or agent IDs):' } = {}) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error(`--agent is required in non-interactive mode. Supported: ${SUPPORTED_CLIENT_IDS.join(', ')}`);
  }
  console.log(header);
  detected.forEach((c, idx) => {
    const tag = c.configured ? 'configured' : c.installed ? 'detected' : 'not detected';
    const note = !c.project.supported ? ' [global MCP only]' : '';
    console.log(`  [${idx + 1}] ${c.id.padEnd(12)} ${c.name.padEnd(16)} (${tag})${note}`);
  });
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const raw = (await rl.question('Agents (e.g. 1,2 or codex): ')).trim();
    if (!raw) throw new Error('No agents selected.');
    const chosen = [];
    for (const part of raw.split(/[,\s]+/).filter(Boolean)) {
      const n = Number(part);
      if (Number.isInteger(n) && n >= 1 && n <= detected.length) {
        chosen.push(detected[n - 1].id);
      } else {
        chosen.push(part.toLowerCase());
      }
    }
    return [...new Set(chosen)];
  } finally {
    rl.close();
  }
}

async function promptScopeChoice(defaultChoice = 'project') {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return defaultChoice;
  console.log('Choose configuration scope:');
  console.log('  [1] Global       (applies to your user account across repositories)');
  console.log('  [2] This project (writes repository-scoped files that may be committed and shared)');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const raw = (await rl.question(`Scope [global/project] (default: ${defaultChoice}): `)).trim();
    return raw ? normalizeScope(raw, { flagName: 'scope' }) : defaultChoice;
  } finally {
    rl.close();
  }
}

async function promptInstallSkillsChoice() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
  return confirmInteractive('Install optional Weavex agent skill (SKILL.md) for compatible clients?');
}

function reportScopeLimitations(detected, clientIds, scope, fmt) {
  const byId = new Map(detected.map((d) => [d.id, d]));
  const warnings = [];
  for (const id of clientIds) {
    const c = byId.get(id);
    if (!c) continue;
    if (!c[scope].supported) {
      warnings.push(`${fmt.warn(fmt.sym.warn)} ${c.name} (${c.id}): does not support ${scopeDisplay(scope)} MCP config — ${c[scope].reason}`);
    }
  }
  if (warnings.length) fmt.print(warnings);
}

export async function runMcpCommand({
  subcommand = 'list',
  skillSubcommand = undefined,
  args,
  root,
  platform = process.platform,
  homeDir = undefined,
  env = process.env,
  isTTY = Boolean(process.stdin.isTTY && process.stdout.isTTY),
  confirmFn = null,
  selectClientsFn = null,
  selectScopeFn = null,
  selectSkillsFn = null,
  fmt = createFormatter(),
} = {}) {
  const jsonOut = args.includes('--json');
  const dryRun = args.includes('--dry-run');
  const yes = args.includes('--yes') || args.includes('-y');
  const action = ['install', 'list', 'remove', 'skills'].includes(subcommand) ? subcommand : 'list';

  if (action === 'skills') {
    const subSkills = ['list', 'print', 'install', 'remove'].includes(skillSubcommand)
      ? skillSubcommand
      : (['list', 'print', 'install', 'remove'].includes(args[1]) ? args[1] : (['list', 'print', 'install', 'remove'].includes(args[0]) ? args[0] : 'list'));
    return runMcpSkillsCommand({
      subcommand: subSkills,
      args,
      root,
      platform,
      homeDir,
      env,
      isTTY,
      confirmFn,
      selectClientsFn,
      selectScopeFn,
      fmt,
    });
  }

  if (action === 'list') {
    const detected = detectIntegrations({ projectRoot: root, platform, homeDir, env });
    if (jsonOut) console.log(JSON.stringify({ projectRoot: root, clients: detected }, null, 2));
    else printMcpList(detected, fmt);
    return;
  }

  let clientIds = parseAgentFlags(args);
  const rawScope = getFlagValue(args, '--scope');
  const parsedSkills = parseSkillsFlag(args);

  if (action === 'install') {
    const detected = detectIntegrations({ projectRoot: root, platform, homeDir, env });

    if (!clientIds.length) {
      if (selectClientsFn) clientIds = await selectClientsFn(detected);
      else if (isTTY) clientIds = await promptSelectClients(detected);
      else throw new Error(`--agent is required in non-interactive mode. Supported: ${SUPPORTED_CLIENT_IDS.join(', ')}`);
    }

    let scope;
    if (rawScope !== undefined) {
      scope = normalizeScope(rawScope, { allowAll: false });
    } else if (selectScopeFn) {
      scope = normalizeScope(await selectScopeFn('project'), { allowAll: false });
    } else if (isTTY) {
      scope = await promptScopeChoice('project');
    } else {
      throw new Error('--scope <global|project> is required in non-interactive mode.');
    }

    if (!jsonOut) reportScopeLimitations(detected, clientIds, scope, fmt);

    let installSkills;
    if (parsedSkills !== undefined) {
      installSkills = parsedSkills;
    } else if (selectSkillsFn) {
      installSkills = Boolean(await selectSkillsFn());
    } else if (isTTY) {
      installSkills = await promptInstallSkillsChoice();
    } else {
      installSkills = false;
    }

    const plan = planIntegrationSetup({ clientIds, scope, projectRoot: root, platform, homeDir, env });
    const skillPlan = installSkills
      ? planSkillInstall({ clientIds, scope, projectRoot: root, platform, homeDir, env })
      : null;

    if (!dryRun && !jsonOut) printSetupPreview(plan, skillPlan, fmt);

    const hasMcpWrites = plan.operations.some((op) => op.supported && op.ok && op.changed);
    const hasSkillWrites = Boolean(skillPlan?.operations.some((op) => op.supported && op.ok && op.changed));
    if (!dryRun && (hasMcpWrites || hasSkillWrites)) {
      if (!yes) {
        if (!isTTY) {
          throw new Error('Non-interactive "weavex mcp install" requires --yes to write files (or pass --dry-run to preview).');
        }
        const ok = await (confirmFn ? confirmFn('Apply these Weavex MCP configuration changes?') : confirmInteractive('Apply these Weavex MCP configuration changes?'));
        if (!ok) {
          fmt.print('Aborted. No files were modified.');
          return { aborted: true, results: [] };
        }
      }
    }

    const appliedMcp = await applyIntegrationPlan(plan, { dryRun });
    const appliedSkills = skillPlan ? applySkillInstallPlan(skillPlan, { dryRun }) : null;

    const payload = {
      ...appliedMcp,
      scopeLabel: scopeDisplay(scope),
      installSkills,
      ...(appliedSkills ? { skills: appliedSkills } : {}),
    };

    if (jsonOut) {
      console.log(JSON.stringify(payload, null, 2));
      markErrorExit(appliedMcp.results);
      markErrorExit(appliedSkills?.results);
    } else if (dryRun) {
      printSetupPreview(plan, skillPlan, fmt);
      fmt.blank();
      fmt.print('Dry-run complete. No files were modified.');
    } else {
      const lines = [];
      if (appliedMcp.launchCheck?.ok && !appliedMcp.launchCheck.skipped) {
        lines.push(`${fmt.ok(fmt.sym.ok)} Validated MCP server startup ("${appliedMcp.launchCheck.serverName}", ${appliedMcp.launchCheck.toolCount} tools) before writing config.`);
      }
      for (const r of appliedMcp.results) {
        if (r.status === 'created' || r.status === 'updated') {
          lines.push(`${fmt.ok(fmt.sym.ok)} ${r.clientName} MCP: ${r.status} ${r.configPath}${r.backupPath ? ` (backup: ${r.backupPath})` : ''}`);
          lines.push(`  Next: ${r.restartHint}`);
        } else if (r.status === 'unchanged') {
          lines.push(`• ${r.clientName} MCP: already configured at ${r.configPath}`);
        } else if (r.status === 'unsupported') {
          lines.push(`${fmt.warn(fmt.sym.warn)} ${r.clientName} MCP: unsupported at ${scopeDisplay(r.scope)} scope — ${r.reason}`);
        } else if (r.status === 'error') {
          console.error(`${fmt.fail(fmt.sym.fail)} ${r.clientName} MCP: ${r.error}`);
          process.exitCode = 1;
        }
      }
      if (appliedSkills) {
        for (const sr of appliedSkills.results) {
          if (sr.status === 'created' || sr.status === 'updated') {
            lines.push(`${fmt.ok(fmt.sym.ok)} ${sr.clientName} skill: ${sr.status} ${sr.targetPath}${sr.backupPath ? ` (backup: ${sr.backupPath})` : ''}`);
            if (sr.rulesNote) lines.push(`  Note: ${sr.rulesNote}`);
          } else if (sr.status === 'unchanged') {
            lines.push(`• ${sr.clientName} skill: already up to date at ${sr.targetPath}`);
          } else if (sr.status === 'unsupported') {
            lines.push(`${fmt.warn(fmt.sym.warn)} ${sr.clientName} skill: ${sr.reason}`);
          } else if (sr.status === 'error') {
            console.error(`${fmt.fail(fmt.sym.fail)} ${sr.clientName} skill: ${sr.error}`);
            process.exitCode = 1;
          }
        }
      }
      fmt.print(lines);
    }
    return payload;
  }

  if (action === 'remove') {
    if (!clientIds.length) {
      const detected = detectIntegrations({ projectRoot: root, platform, homeDir, env }).filter((c) => c.configured);
      if (!detected.length) {
        if (jsonOut) console.log(JSON.stringify({ projectRoot: root, dryRun, results: [] }, null, 2));
        else fmt.print('No Weavex MCP entries are currently configured.');
        return;
      }
      if (selectClientsFn) clientIds = await selectClientsFn(detected);
      else if (isTTY) clientIds = await promptSelectClients(detected, { header: 'Select coding agent(s) to remove Weavex MCP from:' });
      else throw new Error('--agent is required in non-interactive mode for "weavex mcp remove".');
    }
    const scope = rawScope ? normalizeScope(rawScope, { allowAll: true }) : 'all';
    const plan = planIntegrationRemoval({ clientIds, scope, projectRoot: root, platform, homeDir, env });
    const hasRemovals = plan.operations.some((op) => op.ok && op.changed);
    if (!dryRun && !jsonOut) {
      const lines = [fmt.bold('Planned Weavex MCP removal:')];
      for (const op of plan.operations) {
        lines.push(`  • ${op.clientName} [${scopeDisplay(op.scope)}]: ${op.configPath} — ${op.ok ? (op.changed ? 'remove only "weavex" entry (with backup)' : 'no change') : `ERROR: ${op.error}`}`);
      }
      fmt.print(lines);
    }
    if (!dryRun && hasRemovals && !yes) {
      if (!isTTY) {
        throw new Error('Non-interactive "weavex mcp remove" requires --yes to modify files (or pass --dry-run to preview).');
      }
      const ok = await (confirmFn ? confirmFn('Remove only the Weavex entry from these files?') : confirmInteractive('Remove only the Weavex entry from these files?'));
      if (!ok) {
        fmt.print('Aborted. No files were modified.');
        return { aborted: true, results: [] };
      }
    }
    const applied = applyRemovalPlan(plan, { dryRun });
    if (jsonOut) {
      console.log(JSON.stringify(applied, null, 2));
      markErrorExit(applied.results);
    } else if (dryRun) {
      fmt.print('Dry-run complete. No files were modified.');
    } else {
      const lines = [];
      for (const r of applied.results) {
        if (r.status === 'removed') lines.push(`${fmt.ok(fmt.sym.ok)} Removed Weavex from ${r.configPath} (backup: ${r.backupPath})`);
        else if (r.status === 'error') { console.error(`${fmt.fail(fmt.sym.fail)} ${r.clientName}: ${r.error}`); process.exitCode = 1; }
        else lines.push(`• ${r.clientName} [${scopeDisplay(r.scope)}]: ${r.status}`);
      }
      fmt.print(lines);
    }
    return applied;
  }
}

async function runMcpSkillsCommand({
  subcommand = 'list',
  args,
  root,
  platform = process.platform,
  homeDir = undefined,
  env = process.env,
  isTTY = Boolean(process.stdin.isTTY && process.stdout.isTTY),
  confirmFn = null,
  selectClientsFn = null,
  selectScopeFn = null,
  fmt = createFormatter(),
} = {}) {
  const jsonOut = args.includes('--json');
  const dryRun = args.includes('--dry-run');
  const yes = args.includes('--yes') || args.includes('-y');
  const action = ['list', 'print', 'install', 'remove'].includes(subcommand) ? subcommand : 'list';

  if (action === 'print') {
    const content = args.includes('--generic') ? renderGenericInstructionMarkdown() : renderWeavexSkillMarkdown();
    if (jsonOut) console.log(JSON.stringify({ content }, null, 2));
    else process.stdout.write(content.endsWith('\n') ? content : `${content}\n`);
    return;
  }

  if (action === 'list') {
    const detected = detectIntegrations({ projectRoot: root, platform, homeDir, env });
    if (jsonOut) {
      console.log(JSON.stringify({
        projectRoot: root,
        clients: detected.map((c) => ({ id: c.id, name: c.name, ...c.skills })),
      }, null, 2));
    } else {
      const lines = [fmt.heading(`${fmt.sym.diamond} Weavex Agent Skills (SKILL.md)`), ''];
      for (const c of detected) {
        lines.push(`  ${fmt.bold(c.id.padEnd(12))}  ${c.name}`);
        lines.push(`    global  : ${c.skills.userPath} [${c.skills.userInstalled ? fmt.ok('installed') : fmt.dim('not installed')}]`);
        lines.push(`    project : ${c.skills.projectPath} [${c.skills.projectInstalled ? fmt.ok('installed') : fmt.dim('not installed')}]`);
        if (c.skills.relio?.userInstalled || c.skills.relio?.projectInstalled) {
          lines.push(`    ${fmt.warn('legacy "relio" skill dir present')} (${c.skills.relio.userInstalled ? c.skills.relio.userPath : c.skills.relio.projectPath}) — report only, not auto-migrated.`);
        }
      }
      lines.push('');
      lines.push('Tip: Run "weavex mcp skills print" or "weavex mcp skills print --generic" to view instructions without writing files.');
      fmt.print(lines);
    }
    return;
  }

  let clientIds = parseAgentFlags(args);
  const rawScope = getFlagValue(args, '--scope');

  if (action === 'install') {
    const detected = detectIntegrations({ projectRoot: root, platform, homeDir, env });
    if (!clientIds.length) {
      if (selectClientsFn) clientIds = await selectClientsFn(detected);
      else if (isTTY) clientIds = await promptSelectClients(detected);
      else throw new Error(`--agent is required in non-interactive mode. Supported: ${SUPPORTED_CLIENT_IDS.join(', ')}`);
    }
    let scope;
    if (rawScope !== undefined) {
      scope = normalizeScope(rawScope, { allowAll: false });
    } else if (selectScopeFn) {
      scope = normalizeScope(await selectScopeFn('project'), { allowAll: false });
    } else if (isTTY) {
      scope = await promptScopeChoice('project');
    } else {
      throw new Error('--scope <global|project> is required in non-interactive mode.');
    }

    const plan = planSkillInstall({ clientIds, scope, projectRoot: root, platform, homeDir, env });
    if (!dryRun && !jsonOut) {
      const lines = [fmt.bold('Planned Weavex agent skill installation:')];
      for (const op of plan.operations) {
        if (!op.supported) lines.push(`  • ${op.clientName}: UNSUPPORTED — ${op.reason}`);
        else if (!op.ok) lines.push(`  ✖ ${op.clientName}: ${op.error}`);
        else lines.push(`  • ${op.clientName} [${scopeDisplay(op.scope)}]: ${op.targetPath} (${op.changed ? (op.fileExists ? 'update' : 'create') : 'unchanged'})${op.teamCommitted ? ' [git-committable]' : ''}`);
      }
      fmt.print(lines);
    }

    const hasWrites = plan.operations.some((op) => op.supported && op.ok && op.changed);
    if (!dryRun && hasWrites && !yes) {
      if (!isTTY) {
        throw new Error('Non-interactive skill install requires --yes to write files (or pass --dry-run to preview).');
      }
      const ok = await (confirmFn ? confirmFn('Install Weavex skill file(s)?') : confirmInteractive('Install Weavex skill file(s)?'));
      if (!ok) {
        fmt.print('Aborted. No files were modified.');
        return { aborted: true, results: [] };
      }
    }

    const applied = applySkillInstallPlan(plan, { dryRun });
    if (jsonOut) {
      console.log(JSON.stringify(applied, null, 2));
      markErrorExit(applied.results);
    } else if (dryRun) {
      const lines = ['Planned Weavex agent skill files (dry-run — no files written):'];
      for (const r of applied.results) lines.push(`  • ${r.clientName} [${scopeDisplay(r.scope)}]: ${r.targetPath ?? r.reason} (${r.status})`);
      fmt.print(lines);
    } else {
      const lines = [];
      for (const r of applied.results) {
        if (r.status === 'created' || r.status === 'updated') {
          lines.push(`${fmt.ok(fmt.sym.ok)} ${r.clientName}: ${r.status} ${r.targetPath}${r.backupPath ? ` (backup: ${r.backupPath})` : ''}`);
          if (r.rulesNote) lines.push(`  Note: ${r.rulesNote}`);
        } else if (r.status === 'unchanged') {
          lines.push(`• ${r.clientName}: already up to date at ${r.targetPath}`);
        } else if (r.status === 'error') {
          console.error(`${fmt.fail(fmt.sym.fail)} ${r.clientName}: ${r.error}`);
          process.exitCode = 1;
        }
      }
      fmt.print(lines);
    }
    return applied;
  }

  if (action === 'remove') {
    if (!clientIds.length) {
      const detected = detectIntegrations({ projectRoot: root, platform, homeDir, env }).filter((c) => c.skills.userInstalled || c.skills.projectInstalled);
      if (!detected.length) {
        if (jsonOut) console.log(JSON.stringify({ projectRoot: root, dryRun, results: [] }, null, 2));
        else fmt.print('No Weavex skill files are currently installed.');
        return;
      }
      if (selectClientsFn) clientIds = await selectClientsFn(detected);
      else if (isTTY) clientIds = await promptSelectClients(detected, { header: 'Select coding agent(s) to remove Weavex skill from:' });
      else throw new Error('--agent is required in non-interactive mode to remove skill files.');
    }
    const scope = rawScope ? normalizeScope(rawScope, { allowAll: true }) : 'all';
    const preview = removeSkill({ clientIds, scope, projectRoot: root, platform, homeDir, env, dryRun: true });
    const hasRemovable = preview.results.some((r) => r.status === 'dry-run');
    if (!dryRun && !jsonOut) {
      const lines = [fmt.bold('Planned Weavex skill removal:')];
      for (const r of preview.results) {
        lines.push(`  • ${r.clientName} [${scopeDisplay(r.scope)}]: ${r.targetPath} — ${r.status === 'dry-run' ? 'remove Weavex SKILL.md' : r.status}`);
      }
      fmt.print(lines);
    }
    if (!dryRun && hasRemovable && !yes) {
      if (!isTTY) {
        throw new Error('Non-interactive skill removal requires --yes (or pass --dry-run to preview).');
      }
      const ok = await (confirmFn ? confirmFn('Remove Weavex skill file(s)?') : confirmInteractive('Remove Weavex skill file(s)?'));
      if (!ok) {
        fmt.print('Aborted. No files were modified.');
        return { aborted: true, results: [] };
      }
    }
    const applied = dryRun ? preview : removeSkill({ clientIds, scope, projectRoot: root, platform, homeDir, env, dryRun: false });
    if (jsonOut) {
      console.log(JSON.stringify(applied, null, 2));
      markErrorExit(applied.results);
    } else if (dryRun) {
      fmt.print('Dry-run complete. No files were modified.');
    } else {
      const lines = [];
      for (const r of applied.results) {
        if (r.removed) lines.push(`${fmt.ok(fmt.sym.ok)} Removed ${r.targetPath}`);
        else if (r.status === 'error' || r.status === 'skipped-unmanaged') {
          lines.push(`! ${r.clientName} [${scopeDisplay(r.scope)}]: ${r.error}`);
          if (r.status === 'error') process.exitCode = 1;
        }
        else lines.push(`• ${r.clientName} [${scopeDisplay(r.scope)}]: ${r.status}`);
      }
      fmt.print(lines);
    }
    return applied;
  }
}

export async function runIntegrationsCommand(opts = {}) {
  return runMcpCommand({
    ...opts,
    subcommand: opts.subcommand === 'setup' ? 'install' : (opts.subcommand ?? 'list'),
  });
}

export async function runSkillsCommand(opts = {}) {
  return runMcpSkillsCommand(opts);
}
