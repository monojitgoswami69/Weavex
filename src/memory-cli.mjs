// `weavex memory` subcommands — opt-in Geniffy engineering memory.
// Mirrors the runMcpCommand delegation pattern. All commands degrade safely to offline/local
// when memory is disabled/unconfigured or GENIFFY_API_KEY is absent. The key is never printed.
import { existsSync, readFileSync } from 'node:fs';

const MEMORY_USAGE = `Weavex memory (Geniffy, opt-in) — shared engineering memory for coding agents.

  weavex memory setup [--space NAME] [--project NAME] [--yes] [--dry-run] [--dir DIR]
      Explain what leaves the device and enable memory. Requires --yes (opt-in) and
      GENIFFY_API_KEY in the environment. --dry-run previews without enabling.
  weavex memory status [--probe] [--dir DIR] [--json]
      Show configuration, space, key presence, synced record count, last sync; --probe checks connectivity.
  weavex memory sync [--dry-run] [--wait N] [--dir DIR] [--json]
      Incrementally sync evidence-based graph representations to Geniffy (new/changed only).
  weavex memory search "<query>" [--limit N] [--budget N] [--dir DIR] [--json]
      Retrieve task context: Geniffy recall resolved + validated against the current local graph.
  weavex memory briefing [--cue "task"] [--dir DIR] [--json]
      Session briefing: goal, open items, decisions, and prior failed attempts.
  weavex memory record --kind <decision|failed_approach|fix|risk> --text "..." [--refs id1,id2] [--verified] [--why "..."] [--instead "..."] [--session S] [--dir DIR] [--json]
      Record an engineering memory (failed approach with reason + remedy, verified fix, decision, risk).
  weavex memory handover [--done "a|b"] [--next "a|b"] [--blocked "a|b"] [--session S] [--note "..."] [--dir DIR] [--json]
      Save a session handover (done / next / blocked) for the next agent to resume.
  weavex memory forget [--space] [--yes] [--dir DIR] [--json]
      Delete this project's synced memories (by label), or the whole space with --space. Requires --yes.
  weavex memory match "<error text>" [--command CMD] [--project NAME] [--dir DIR] [--json]
      On a failed tool/command: proven fix (skill card) + prior failed attempts, graph-validated.
  weavex memory session --transcript <file.json> [--session-id S] [--tool T] [--branch B] [--commits C] [--title T] [--project NAME] [--json]
      Save a whole session WITH tool calls so Geniffy learns proven skills + failed attempts.
  weavex memory skills [--check] [--state active|retired] [--project NAME] [--dir DIR] [--json]
      List learned skills; --check validates each skill's mentions against the current graph.
  weavex memory outcome --id <skill id> (--helped|--failed) [--json]
      Report whether a matched skill helped or failed again (3 fails without help retires it).
  weavex memory correct --id <memory id> --text "what is actually true" [--json]
      Mark a recalled memory wrong (never used again) and save the correction.
  weavex memory blocks [--limit N] [--dir DIR] [--json]
      List Git Guard blocks remembered locally (what kinds of change get blocked, newest first).
      Strict-mode commit/push blocks are auto-recorded when memory is enabled; agents see them in briefings.

Local analysis, Explorer and Git Guard work fully without Geniffy. The API key stays in the
environment (GENIFFY_API_KEY) and is never written to disk, logs, or results.`;

function out(json, result, humanLines) {
  if (json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    for (const line of humanLines) console.log(line);
  }
}

export async function runMemoryCommand({ subcommand, args, root, fmt, flagValue, positional }) {
  const json = args.includes('--json');
  const sub = subcommand || 'status';
  if (sub === 'help' || args.includes('--help') || args.includes('-h')) {
    console.log(MEMORY_USAGE);
    return;
  }
  const { initStore, openStore, databasePath } = await import('./store.mjs');
  const memory = await import('./memory.mjs');
  const { clientFromEnv, loadMemoryEnv } = await import('./geniffy.mjs');
  loadMemoryEnv(root);

  const initialized = existsSync(databasePath(root));
  if (!initialized && sub !== 'setup') {
    throw new Error(`Weavex is not initialized in ${root}. Run "weavex init" first (memory builds on the local graph).`);
  }
  if (!initialized && sub === 'setup') initStore(root);
  const store = openStore(root);
  try {
    const config = memory.loadMemoryConfig(store);
    const client = clientFromEnv(config);
    const graph = store.load('WORKTREE');

    if (sub === 'setup') {
      const res = memory.setupMemory({
        root, store,
        space: flagValue('--space'),
        project: flagValue('--project'),
        yes: args.includes('--yes') || args.includes('-y'),
        dryRun: args.includes('--dry-run'),
      });
      if (!res.ok) {
        out(json, res, [res.egress || '', '', `${fmt.sym.fail} ${res.error}`]);
        process.exitCode = 1;
        return;
      }
      const lines = [res.egress, ''];
      if (res.dryRun) lines.push(`${fmt.sym.diamond} Dry run — space ${res.space}, project ${res.project}, key present: ${res.keyPresent}. Nothing enabled.`);
      else lines.push(`${fmt.sym.ok} Memory enabled. Space: ${res.config.space}  Project: ${res.config.project}`, `Next: ${fmt.cmd('weavex memory sync')} to upload graph representations.`);
      out(json, res, lines);
      return;
    }

    if (sub === 'status') {
      const res = await memory.memoryStatus({ root, store, client, probe: args.includes('--probe') });
      const lines = [
        `${fmt.bold('Weavex memory status')}`,
        `  enabled:      ${res.enabled}`,
        `  configured:   ${res.configured}`,
        `  space:        ${res.space ?? '(none)'}`,
        `  project:      ${res.project ?? '(none)'}`,
        `  key present:  ${res.keyPresent} (GENIFFY_API_KEY; value never shown)`,
        `  synced records: ${res.recordCount}`,
        `  last sync:    ${res.lastSyncAt ?? '(never)'}`,
      ];
      if (res.connectivity) lines.push(`  connectivity: ${res.connectivity.ok ? `ok (${res.connectivity.latencyMs}ms, plan ${res.connectivity.plan ?? '?'})` : `unavailable — ${res.connectivity.code ?? ''} ${res.connectivity.message ?? ''}`}`);
      out(json, res, lines);
      return;
    }

    if (sub === 'sync') {
      if (!graph) throw new Error('No graph found. Run "weavex sync" to analyze the repository first.');
      const waitRaw = flagValue('--wait');
      const wait = waitRaw !== undefined ? Number(waitRaw) : 0;
      if (waitRaw !== undefined && (!Number.isFinite(wait) || wait < 0 || wait > 120)) throw new Error('--wait must be a number of seconds between 0 and 120.');
      const res = await memory.syncMemory({
        root, store, graph, client,
        dryRun: args.includes('--dry-run'),
        wait,
        onProgress: json ? undefined : (p) => {
          if (p.phase === 'upload') process.stderr.write(`\r  uploading ${p.done}/${p.total} (failed ${p.failed})   `);
          else if (p.phase === 'learn') process.stderr.write(`\r  learning: ${p.learned} learned, ${p.pending} pending   `);
        },
      });
      if (!json) process.stderr.write('\n');
      if (res.error) { out(json, res, [`${fmt.sym.fail} ${res.error}`]); process.exitCode = 1; return; }
      const lines = res.dryRun
        ? [`${fmt.sym.diamond} Dry run: ${res.total} records — ${res.added} new, ${res.updated} changed, ${res.deleted} removed, ${res.unchanged} unchanged.`, ...(res.preview ?? []).slice(0, 10).map((p) => `  • ${p.title} [${p.labels.category}] ${p.chars} chars`)]
        : [`${fmt.sym.ok} Synced: ${res.added} added, ${res.updated} updated, ${res.deleted} deleted, ${res.unchanged} unchanged (${res.total} total).`, `  learned: ${res.learned}, pending: ${res.pending}, failed: ${res.failed.length}`, ...(res.failed.length ? res.failed.slice(0, 5).map((f) => `  ${fmt.sym.fail} ${f.external_id}: ${f.error}`) : [])];
      out(json, res, lines);
      if (res.failed?.length) process.exitCode = 1;
      return;
    }

    if (sub === 'search' || sub === 'briefing') {
      if (!graph) throw new Error('No graph found. Run "weavex sync" to analyze the repository first.');
      const query = sub === 'search' ? (flagValue('--query') || positional[1]) : (flagValue('--cue') || positional[1] || 'current work');
      if (sub === 'search' && !query) throw new Error('A search query is required: weavex memory search "<query>".');
      const limitRaw = flagValue('--limit');
      const limit = limitRaw !== undefined ? Number(limitRaw) : 8;
      if (!Number.isInteger(limit) || limit < 1 || limit > 25) throw new Error('--limit must be an integer between 1 and 25.');
      const budgetRaw = flagValue('--budget');
      const budgetChars = budgetRaw !== undefined ? Number(budgetRaw) : 6000;
      if (!Number.isInteger(budgetChars) || budgetChars < 500 || budgetChars > 40000) throw new Error('--budget must be an integer between 500 and 40000.');
      const res = await memory.taskContext({ root, store, graph, client, task: String(query), limit, budgetChars });
      const lines = [
        `${fmt.bold('Task context')} — ${res.task}`,
        `  semantic memory: ${res.semantic.available ? 'Geniffy' : `unavailable (${res.semantic.source})${res.semantic.error ? ' — ' + res.semantic.error : ''}`}`,
      ];
      if (res.briefing) lines.push(`  briefing: ${res.briefing.slice(0, 300)}`);
      if (res.attempts?.length) { lines.push('  prior attempts:'); for (const a of res.attempts) lines.push(`    ✗ ${a.text}${a.why ? ` (why: ${a.why})` : ''}${a.instead ? ` → instead: ${a.instead}` : ''}`); }
      lines.push(`  matches (${res.memories.length}${res.truncated ? ', truncated' : ''} of ${res.total}):`);
      for (const m of res.memories) {
        const loc = m.file ? `${m.file}${m.line ? ':' + m.line : ''}` : '';
        lines.push(`    • [${m.currency}] ${m.name ?? m.entity ?? '(memory)'} ${loc ? `(${loc})` : ''} ${m.type ? `<${m.type}>` : ''}`);
        if (m.text) lines.push(`        ${m.text.slice(0, 160)}`);
        for (const rel of (m.relationships ?? []).slice(0, 4)) lines.push(`        ${rel.direction === 'out' ? '→' : '←'} ${rel.label} ${rel.target}${rel.provenance === 'INFERRED' ? ' (inferred)' : ''}`);
      }
      out(json, res, lines);
      return;
    }

    if (sub === 'record') {
      const kind = flagValue('--kind') || 'decision';
      const text = flagValue('--text') || positional[1];
      if (!text) throw new Error('Memory text is required: --text "..."');
      const refs = (flagValue('--refs') || '').split(',').map((s) => s.trim()).filter(Boolean);
      const res = await memory.recordMemory({ root, store, client, kind, text, refs, verified: args.includes('--verified'), session: flagValue('--session') || null, meta: { why: flagValue('--why') || undefined, instead: flagValue('--instead') || undefined } });
      if (!res.ok) { out(json, res, [`${fmt.sym.fail} ${res.error}`]); process.exitCode = 1; return; }
      out(json, res, [`${fmt.sym.ok} Recorded ${res.category}${res.verified ? ' (verified)' : ''}: ${res.external_id}`, `  source: ${res.sourceId ?? '(pending)'} status: ${res.status}`]);
      return;
    }

    if (sub === 'handover') {
      const splitList = (v) => (v || '').split('|').map((s) => s.trim()).filter(Boolean);
      const res = await memory.recordHandover({
        root, store, client,
        done: splitList(flagValue('--done')),
        next: splitList(flagValue('--next')),
        blocked: splitList(flagValue('--blocked')),
        session: flagValue('--session') || null,
        note: flagValue('--note') || '',
      });
      if (!res.ok) { out(json, res, [`${fmt.sym.fail} ${res.error}`]); process.exitCode = 1; return; }
      out(json, res, [`${fmt.sym.ok} Handover saved: ${res.external_id}`, `  source: ${res.sourceId ?? '(pending)'} status: ${res.status}`]);
      return;
    }

    if (sub === 'forget') {
      if (!(args.includes('--yes') || args.includes('-y'))) throw new Error('forget is destructive; re-run with --yes to confirm.');
      const res = await memory.forgetMemory({ root, store, client, wholeSpace: args.includes('--space') });
      if (!res.ok) { out(json, res, [`${fmt.sym.fail} ${res.error}`]); process.exitCode = 1; return; }
      out(json, res, [`${fmt.sym.ok} Forgot ${res.mode === 'space' ? `whole space ${res.space}` : 'project memories'} (deleted: ${res.deleted ?? '?'}).`]);
      return;
    }

    if (sub === 'match') {
      if (!graph) throw new Error('No graph found. Run "weavex sync" to analyze the repository first.');
      const error = flagValue('--error') || positional[1];
      if (!error) throw new Error('An error/command is required: weavex memory match "<error text>".');
      const res = await memory.matchSkills({ root, store, graph, client, error: String(error), command: flagValue('--command') || null, project: flagValue('--project') || null });
      const lines = [`${fmt.bold('Skill match')} — ${res.error.slice(0, 120)}`, `  semantic: ${res.semantic.available ? 'Geniffy' : `unavailable (${res.semantic.source})`}`];
      if (res.attempts?.length) { lines.push('  ✗ prior failed attempts (do not repeat):'); for (const a of res.attempts) lines.push(`    ${a.line ?? a.result ?? ''}${a.instead ? ` → instead: ${a.instead}` : ''}`); }
      if (res.skills?.length) { lines.push('  ✓ proven fixes:'); for (const s of res.skills) { lines.push(`    [${s.currency}] ${s.title ?? s.id}${s.mentionsMissing?.length ? ` (missing: ${s.mentionsMissing.join(', ')})` : ''}`); if (s.card) lines.push(`        ${String(s.card).slice(0, 300)}`); } }
      else lines.push('  no proven skill matched yet.');
      out(json, res, lines);
      return;
    }

    if (sub === 'session') {
      const transcript = flagValue('--transcript');
      const messagesRaw = flagValue('--messages');
      let messages = null;
      if (transcript) messages = JSON.parse(readFileSync(transcript, 'utf8'));
      else if (messagesRaw) messages = JSON.parse(messagesRaw);
      else throw new Error('Session turns are required: --transcript <file.json> or --messages <json array>.');
      if (messages && !Array.isArray(messages) && Array.isArray(messages.messages)) messages = messages.messages;
      const session = { id: flagValue('--session-id') || flagValue('--session') || undefined, tool: flagValue('--tool') || undefined, branch: flagValue('--branch') || undefined, commits: flagValue('--commits') || undefined };
      const res = await memory.recordSession({ root, store, client, messages, session, title: flagValue('--title') || null, project: flagValue('--project') || null });
      if (!res.ok) { out(json, res, [`${fmt.sym.fail} ${res.error}`]); process.exitCode = 1; return; }
      out(json, res, [`${fmt.sym.ok} Session saved: ${res.sessionRef} (Geniffy learns skills/attempts from the tool calls).`, `  source: ${res.sourceId ?? '(pending)'} status: ${res.status}`]);
      return;
    }

    if (sub === 'skills') {
      if (args.includes('--check')) {
        if (!graph) throw new Error('No graph found. Run "weavex sync" first.');
        const res = await memory.checkSkills({ root, store, graph, client, project: flagValue('--project') || null });
        if (!res.ok) { out(json, res, [`${fmt.sym.fail} ${res.error}`]); process.exitCode = 1; return; }
        const lines = [`${fmt.bold('Skill check')} — ${res.total} skill(s) validated against the current graph:`];
        for (const c of res.checked) lines.push(`  • ${c.title ?? c.id}: ${c.skillState ?? c.error ?? '?'}${c.mentionsMissing?.length ? ` (missing: ${c.mentionsMissing.join(', ')})` : ''}`);
        out(json, res, lines);
        return;
      }
      if (!client) { const res = { ok: false, error: 'Geniffy not configured/enabled or GENIFFY_API_KEY missing.' }; out(json, res, [`${fmt.sym.fail} ${res.error}`]); process.exitCode = 1; return; }
      const proj = flagValue('--project') || memory.loadMemoryConfig(store).project;
      const res = (flagValue('--state') === 'retired') ? await client.listRetiredSkills({ project: proj, limit: 50 }) : await client.listSkills({ project: proj, limit: 50 });
      const skills = res?.skills ?? [];
      const lines = [`${fmt.bold('Skills')} (${skills.length}):`];
      for (const s of skills) lines.push(`  • [${s.review ?? 'live'}] ${s.title ?? s.statement ?? s.id} (helped ${s.helped ?? 0}, failed ${s.failed ?? 0})`);
      out(json, { ok: true, skills }, lines);
      return;
    }

    if (sub === 'outcome') {
      const id = flagValue('--id');
      if (!id) throw new Error('A skill id is required: --id <skill id>.');
      const helped = args.includes('--helped') ? true : (args.includes('--failed') ? false : null);
      if (helped === null) throw new Error('Specify --helped or --failed.');
      const res = await memory.skillOutcome({ client, id, helped });
      if (!res.ok) { out(json, res, [`${fmt.sym.fail} ${res.error}`]); process.exitCode = 1; return; }
      out(json, res, [`${fmt.sym.ok} Outcome recorded for ${res.id}: ${res.helped ? 'helped' : 'failed'} (failed count: ${res.failed ?? '?'}).`]);
      return;
    }

    if (sub === 'correct') {
      const id = flagValue('--id');
      const text = flagValue('--text') || positional[1];
      if (!id) throw new Error('A memory id is required: --id <numeric memory id from search>.');
      if (!text) throw new Error('Correction text is required: --text "what is actually true".');
      const res = await memory.correctMemory({ root, store, client, id, text });
      if (!res.ok) { out(json, res, [`${fmt.sym.fail} ${res.error}`]); process.exitCode = 1; return; }
      out(json, res, [`${fmt.sym.ok} Corrected memory ${res.id}: marked wrong (never used again); correction saved.`]);
      return;
    }

    if (sub === 'blocks') {
      const res = memory.listGuardBlocks({ store, limit: Number(flagValue('--limit')) || 50 });
      const lines = [`${fmt.bold('Remembered Git Guard blocks')} (${res.total}) — changes that get blocked in this repo:`];
      if (!res.blocks.length) lines.push('  (none yet — a strict-mode block is remembered automatically when memory is enabled)');
      for (const b of res.blocks) lines.push(`  • [${b.guard}] ${b.summary ?? '(breaking change)'}${b.refs?.length ? ` — ${b.refs.slice(0, 4).join(', ')}` : ''} ${fmt.dim(`(${b.updatedAt ?? '?'})`)}`);
      out(json, res, lines);
      return;
    }

    throw new Error(`Unknown memory subcommand "${sub}". Run "weavex memory help".`);
  } finally {
    store.close();
  }
}
