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

function parseClientFlags(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--client') {
      const val = args[i + 1];
      if (!val || val.startsWith('-')) {
        throw new Error(`--client requires one or more of: ${SUPPORTED_CLIENT_IDS.join(', ')}`);
      }
      for (const part of val.split(',')) {
        const trimmed = part.trim().toLowerCase();
        if (trimmed) out.push(trimmed);
      }
      i++;
    }
  }
  return [...new Set(out)];
}

function getFlagValue(args, name) {
  const idx = args.indexOf(name);
  if (idx < 0) return undefined;
  const val = args[idx + 1];
  if (!val || val.startsWith('-')) throw new Error(`${name} requires a value`);
  return val;
}

function printIntegrationsList(detected) {
  console.log('◆ WEAVEX MCP INTEGRATIONS');
  console.log('');
  for (const c of detected) {
    const badge = c.configured ? 'configured' : c.installed ? 'detected' : 'not detected';
    console.log(`  ${c.id.padEnd(12)}  ${c.name.padEnd(16)}  [${badge}]  (${c.transport}, ${c.format})`);
    if (c.user.supported) {
      const st = c.user.error
        ? `ERROR: ${c.user.error}`
        : c.user.configured
          ? 'Weavex configured'
          : c.user.exists
            ? 'exists (no Weavex entry)'
            : 'not created';
      console.log(`    user    : ${c.user.path} — ${st}`);
    } else {
      console.log(`    user    : unsupported (${c.user.reason})`);
    }
    if (c.project.supported) {
      const st = c.project.error
        ? `ERROR: ${c.project.error}`
        : c.project.configured
          ? 'Weavex configured'
          : c.project.exists
            ? 'exists (no Weavex entry)'
            : 'not created';
      console.log(`    project : ${c.project.path} — ${st}${c.project.teamCommitted ? ' [git-committable]' : ''}`);
    } else {
      console.log(`    project : unsupported (${c.project.reason})`);
    }
    console.log(`    skills  : user=${c.skills.userInstalled ? 'installed' : 'no'}, project=${c.skills.projectInstalled ? 'installed' : 'no'}`);
  }
}

function printSetupPreview(plan) {
  console.log('');
  console.log('Planned Weavex MCP configuration changes:');
  console.log(`  Repository directory : ${plan.projectRoot}`);
  console.log(`  Scope                : ${plan.scope}`);
  console.log(`  MCP command          : ${plan.command}`);
  console.log(`  MCP args             : ${JSON.stringify(plan.args)}`);
  console.log(`  Executable note      : ${plan.executable.note}`);
  console.log('');
  for (const op of plan.operations) {
    console.log(`  • ${op.clientName} (${op.clientId})${op.surfaceLabel ? ` — ${op.surfaceLabel}` : ''}`);
    if (!op.supported) {
      console.log(`    Status : UNSUPPORTED at ${op.scope} scope — ${op.reason}`);
      continue;
    }
    if (!op.ok) {
      console.log(`    Config : ${op.configPath}`);
      console.log(`    Error  : ${op.error}`);
      continue;
    }
    console.log(`    Config : ${op.configPath} (${op.format})`);
    console.log(`    Action : ${!op.changed ? 'unchanged (already configured identically)' : op.fileExists ? 'update existing file' : 'create new file'}`);
    console.log(`    Backup : ${op.willCreateBackup ? 'yes (timestamped .bak copy)' : 'no'}`);
    console.log(`    Git    : ${op.teamCommitted ? 'project config — may be committed & shared with team' : 'user-level config — local to your account'}`);
    console.log(`    Reload : ${op.restartHint}`);
  }
  console.log('');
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

async function promptSelectClients(detected) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error(`--client is required in non-interactive mode. Supported: ${SUPPORTED_CLIENT_IDS.join(', ')}`);
  }
  console.log('Select client(s) to configure (comma-separated numbers or client IDs):');
  detected.forEach((c, idx) => {
    const tag = c.configured ? 'configured' : c.installed ? 'detected' : 'not detected';
    console.log(`  [${idx + 1}] ${c.id.padEnd(12)} (${c.name} — ${tag})`);
  });
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const raw = (await rl.question('Clients: ')).trim();
    if (!raw) throw new Error('No clients selected.');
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

async function promptScope(defaultScope = 'user') {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return defaultScope;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const raw = (await rl.question(`Scope [user/project] (default: ${defaultScope}): `)).trim().toLowerCase();
    return raw || defaultScope;
  } finally {
    rl.close();
  }
}

export async function runIntegrationsCommand({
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
} = {}) {
  const jsonOut = args.includes('--json');
  const dryRun = args.includes('--dry-run');
  const yes = args.includes('--yes') || args.includes('-y');
  const action = ['list', 'setup', 'remove'].includes(subcommand) ? subcommand : 'list';

  if (action === 'list') {
    const detected = detectIntegrations({ projectRoot: root, platform, homeDir, env });
    if (jsonOut) console.log(JSON.stringify({ projectRoot: root, clients: detected }, null, 2));
    else printIntegrationsList(detected);
    return;
  }

  let clientIds = parseClientFlags(args);
  const rawScope = getFlagValue(args, '--scope');

  if (action === 'setup') {
    const detected = detectIntegrations({ projectRoot: root, platform, homeDir, env });
    if (!clientIds.length) {
      if (selectClientsFn) clientIds = await selectClientsFn(detected);
      else if (isTTY) clientIds = await promptSelectClients(detected);
      else throw new Error(`--client is required in non-interactive mode. Supported: ${SUPPORTED_CLIENT_IDS.join(', ')}`);
    }
    const scope = rawScope
      ? rawScope.toLowerCase()
      : (args.includes('--client') ? 'user' : (selectScopeFn ? await selectScopeFn('user') : (isTTY ? await promptScope('user') : 'user')));
    const plan = planIntegrationSetup({ clientIds, scope, projectRoot: root, platform, homeDir, env });

    if (!dryRun && !jsonOut) printSetupPreview(plan);

    const hasWritableChanges = plan.operations.some((op) => op.supported && op.ok && op.changed);
    if (!dryRun && hasWritableChanges) {
      if (!yes) {
        if (!isTTY) {
          throw new Error('Non-interactive setup requires --yes to write files (or pass --dry-run to preview).');
        }
        const ok = await (confirmFn ? confirmFn('Apply these configuration changes?') : confirmInteractive('Apply these configuration changes?'));
        if (!ok) {
          console.log('Aborted. No files were modified.');
          return { aborted: true, results: [] };
        }
      }
    }

    const applied = await applyIntegrationPlan(plan, { dryRun });
    if (jsonOut) {
      console.log(JSON.stringify(applied, null, 2));
    } else if (dryRun) {
      printSetupPreview(plan);
      console.log('Dry-run complete. No files were modified.');
    } else {
      if (applied.launchCheck?.ok && !applied.launchCheck.skipped) {
        console.log(`Validated MCP startup ("${applied.launchCheck.serverName}", ${applied.launchCheck.toolCount} tools) before writing.`);
      }
      for (const r of applied.results) {
        if (r.status === 'created' || r.status === 'updated') {
          console.log(`✔ ${r.clientName}: ${r.status} ${r.configPath}${r.backupPath ? ` (backup: ${r.backupPath})` : ''}`);
          console.log(`  Next: ${r.restartHint}`);
        } else if (r.status === 'unchanged') {
          console.log(`• ${r.clientName}: already configured at ${r.configPath}`);
        } else if (r.status === 'unsupported') {
          console.log(`! ${r.clientName}: ${r.reason}`);
        } else if (r.status === 'error') {
          console.error(`✖ ${r.clientName}: ${r.error}`);
          process.exitCode = 1;
        }
      }
      const okIds = applied.results.filter((r) => r.status === 'created' || r.status === 'updated' || r.status === 'unchanged').map((r) => r.clientId);
      if (okIds.length) {
        console.log('');
        console.log(`Optional agent skill setup (separate step — no skill files were modified):`);
        console.log(`  weavex skills install --client ${okIds[0]} --scope project`);
      }
    }
    return;
  }

  if (action === 'remove') {
    if (!clientIds.length) {
      const detected = detectIntegrations({ projectRoot: root, platform, homeDir, env }).filter((c) => c.configured);
      if (!detected.length) {
        console.log('No Weavex MCP entries are currently configured.');
        return;
      }
      if (selectClientsFn) clientIds = await selectClientsFn(detected);
      else if (isTTY) clientIds = await promptSelectClients(detected);
      else throw new Error('--client is required in non-interactive mode for remove.');
    }
    const scope = (rawScope ?? 'all').toLowerCase();
    if (!['user', 'project', 'all'].includes(scope)) {
      throw new Error('Invalid --scope for remove. Expected user, project, or all.');
    }
    const plan = planIntegrationRemoval({ clientIds, scope, projectRoot: root, platform, homeDir, env });
    const hasRemovals = plan.operations.some((op) => op.ok && op.changed);
    if (!dryRun && !jsonOut) {
      console.log('Planned Weavex MCP removal:');
      for (const op of plan.operations) {
        console.log(`  • ${op.clientName} [${op.scope}]: ${op.configPath} — ${op.ok ? (op.changed ? 'remove "weavex" entry (with backup)' : 'no change') : `ERROR: ${op.error}`}`);
      }
    }
    if (!dryRun && hasRemovals && !yes) {
      if (!isTTY) {
        throw new Error('Non-interactive remove requires --yes to modify files (or pass --dry-run to preview).');
      }
      const ok = await (confirmFn ? confirmFn('Remove only the Weavex entry from these files?') : confirmInteractive('Remove only the Weavex entry from these files?'));
      if (!ok) {
        console.log('Aborted. No files were modified.');
        return { aborted: true, results: [] };
      }
    }
    const applied = applyRemovalPlan(plan, { dryRun });
    if (jsonOut) {
      console.log(JSON.stringify(applied, null, 2));
    } else if (dryRun) {
      console.log('Dry-run complete. No files were modified.');
    } else {
      for (const r of applied.results) {
        if (r.status === 'removed') console.log(`✔ Removed Weavex from ${r.configPath} (backup: ${r.backupPath})`);
        else if (r.status === 'error') { console.error(`✖ ${r.clientName}: ${r.error}`); process.exitCode = 1; }
        else console.log(`• ${r.clientName} [${r.scope}]: ${r.status}`);
      }
    }
  }
}

export async function runSkillsCommand({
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
      console.log('◆ WEAVEX AGENT SKILLS (SKILL.md)');
      console.log('');
      for (const c of detected) {
        console.log(`  ${c.id.padEnd(12)}  ${c.name}`);
        console.log(`    user    : ${c.skills.userPath} [${c.skills.userInstalled ? 'installed' : 'not installed'}]`);
        console.log(`    project : ${c.skills.projectPath} [${c.skills.projectInstalled ? 'installed' : 'not installed'}]`);
      }
      console.log('');
      console.log('Tip: Run "weavex skills print" or "weavex skills print --generic" to view instructions without writing files.');
    }
    return;
  }

  let clientIds = parseClientFlags(args);
  const rawScope = getFlagValue(args, '--scope');

  if (action === 'install') {
    const detected = detectIntegrations({ projectRoot: root, platform, homeDir, env });
    if (!clientIds.length) {
      if (selectClientsFn) clientIds = await selectClientsFn(detected);
      else if (isTTY) clientIds = await promptSelectClients(detected);
      else throw new Error(`--client is required in non-interactive mode. Supported: ${SUPPORTED_CLIENT_IDS.join(', ')}`);
    }
    const scope = rawScope
      ? rawScope.toLowerCase()
      : (args.includes('--client') ? 'project' : (selectScopeFn ? await selectScopeFn('project') : (isTTY ? await promptScope('project') : 'project')));
    const plan = planSkillInstall({ clientIds, scope, projectRoot: root, platform, homeDir, env });

    if (!dryRun && !jsonOut) {
      console.log('');
      console.log('Planned Weavex agent skill installation:');
      for (const op of plan.operations) {
        if (!op.supported) console.log(`  • ${op.clientName}: UNSUPPORTED — ${op.reason}`);
        else if (!op.ok) console.log(`  ✖ ${op.clientName}: ${op.error}`);
        else console.log(`  • ${op.clientName} [${op.scope}]: ${op.targetPath} (${op.changed ? (op.fileExists ? 'update' : 'create') : 'unchanged'})${op.teamCommitted ? ' [git-committable]' : ''}`);
      }
      console.log('');
    }

    const hasWrites = plan.operations.some((op) => op.supported && op.ok && op.changed);
    if (!dryRun && hasWrites && !yes) {
      if (!isTTY) {
        throw new Error('Non-interactive skill install requires --yes to write files (or pass --dry-run to preview).');
      }
      const ok = await (confirmFn ? confirmFn('Install Weavex skill file(s)?') : confirmInteractive('Install Weavex skill file(s)?'));
      if (!ok) {
        console.log('Aborted. No files were modified.');
        return { aborted: true, results: [] };
      }
    }

    const applied = applySkillInstallPlan(plan, { dryRun });
    if (jsonOut) {
      console.log(JSON.stringify(applied, null, 2));
    } else if (dryRun) {
      console.log('Planned Weavex agent skill files (dry-run — no files written):');
      for (const r of applied.results) console.log(`  • ${r.clientName} [${r.scope}]: ${r.targetPath ?? r.reason} (${r.status})`);
    } else {
      for (const r of applied.results) {
        if (r.status === 'created' || r.status === 'updated') {
          console.log(`✔ ${r.clientName}: ${r.status} ${r.targetPath}${r.backupPath ? ` (backup: ${r.backupPath})` : ''}`);
          if (r.rulesNote) console.log(`  Note: ${r.rulesNote}`);
        } else if (r.status === 'unchanged') {
          console.log(`• ${r.clientName}: already up to date at ${r.targetPath}`);
        } else if (r.status === 'error') {
          console.error(`✖ ${r.clientName}: ${r.error}`);
          process.exitCode = 1;
        }
      }
    }
    return;
  }

  if (action === 'remove') {
    if (!clientIds.length) {
      const detected = detectIntegrations({ projectRoot: root, platform, homeDir, env }).filter((c) => c.skills.userInstalled || c.skills.projectInstalled);
      if (!detected.length) {
        console.log('No Weavex skill files are currently installed.');
        return;
      }
      if (selectClientsFn) clientIds = await selectClientsFn(detected);
      else if (isTTY) clientIds = await promptSelectClients(detected);
      else throw new Error('--client is required in non-interactive mode to remove skill files.');
    }
    const scope = (rawScope ?? 'all').toLowerCase();
    if (!['user', 'project', 'all'].includes(scope)) {
      throw new Error('Invalid --scope for skills remove. Expected user, project, or all.');
    }
    const preview = removeSkill({ clientIds, scope, projectRoot: root, platform, homeDir, env, dryRun: true });
    const hasRemovable = preview.results.some((r) => r.status === 'dry-run');
    if (!dryRun && !jsonOut) {
      for (const r of preview.results) {
        console.log(`  • ${r.clientName} [${r.scope}]: ${r.targetPath} — ${r.status === 'dry-run' ? 'remove Weavex SKILL.md' : r.status}`);
      }
    }
    if (!dryRun && hasRemovable && !yes) {
      if (!isTTY) {
        throw new Error('Non-interactive skill removal requires --yes (or pass --dry-run to preview).');
      }
      const ok = await (confirmFn ? confirmFn('Remove Weavex skill file(s)?') : confirmInteractive('Remove Weavex skill file(s)?'));
      if (!ok) {
        console.log('Aborted. No files were modified.');
        return { aborted: true, results: [] };
      }
    }
    const applied = dryRun ? preview : removeSkill({ clientIds, scope, projectRoot: root, platform, homeDir, env, dryRun: false });
    if (jsonOut) {
      console.log(JSON.stringify(applied, null, 2));
    } else if (dryRun) {
      console.log('Dry-run complete. No files were modified.');
    } else {
      for (const r of applied.results) {
        if (r.removed) console.log(`✔ Removed ${r.targetPath}`);
        else if (r.status === 'error' || r.status === 'skipped-unmanaged') {
          console.log(`! ${r.clientName} [${r.scope}]: ${r.error}`);
          if (r.status === 'error') process.exitCode = 1;
        }
        else console.log(`• ${r.clientName} [${r.scope}]: ${r.status}`);
      }
    }
  }
}
