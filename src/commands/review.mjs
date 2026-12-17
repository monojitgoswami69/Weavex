/**
 * `weavex review [--base REV] [--target REV] [--staged] [--run] [--json]` —
 * PR/diff review: deterministic breaking-change gate + affected tests + owners.
 * Command-module contract: export `run(ctx)` (see owners.mjs).
 * ctx = { root, args, positional, flagValue, fmt, asJson, executeMcpTool, openStore, resolve }.
 *
 * All graph/diff logic is delegated to the `verify_change` MCP tool. The top
 * finding files are optionally enriched with `get_owners` (bounded to 3 calls).
 * Sets process.exitCode = 1 on a `fail` verdict so CI can gate on it.
 */

const USAGE = 'usage: weavex review [--base REV] [--target REV] [--staged] [--run] [--json]';
const MAX_OWNER_LOOKUPS = 3;

export async function run(ctx) {
  const { root, args, flagValue, fmt, asJson, executeMcpTool } = ctx;
  const base = flagValue('--base');
  const target = flagValue('--target');
  if (args.includes('--base') && (!base || base.startsWith('-'))) throw new Error(`${USAGE} — --base requires a Git revision`);
  if (args.includes('--target') && (!target || target.startsWith('-'))) throw new Error(`${USAGE} — --target requires a Git revision`);
  const staged = args.includes('--staged');
  const runTests = args.includes('--run');

  const res = await executeMcpTool(root, 'verify_change', {
    base: base ?? 'HEAD',
    target,
    staged,
    runTests,
  });
  if (res.error) throw new Error(res.error);

  // Bounded owner enrichment: unique finding files, at most 3 get_owners calls.
  const owners = {};
  const findingFiles = [...new Set((res.findings ?? [])
    .map((f) => f.file ?? f.location?.file)
    .filter(Boolean))].slice(0, MAX_OWNER_LOOKUPS);
  for (const file of findingFiles) {
    const owner = await executeMcpTool(root, 'get_owners', { file });
    if (!owner.error) owners[file] = owner;
  }

  process.exitCode = res.verdict === 'fail' ? 1 : 0;

  if (asJson) {
    console.log(JSON.stringify(Object.keys(owners).length ? { ...res, owners } : res, null, 2));
    return;
  }

  const lines = [];
  const verdict = String(res.verdict ?? 'warn').toUpperCase();
  const verdictSym = res.verdict === 'fail' ? fmt.sym.fail : res.verdict === 'warn' ? fmt.sym.warn : fmt.sym.ok;
  lines.push(fmt.heading(`Review: ${res.base ?? 'HEAD'} ${fmt.sym.arrow} ${res.target ?? 'WORKTREE'}${staged ? ' (staged)' : ''}`));
  lines.push(`${fmt.bold(`Verdict: ${verdict}`)} ${verdictSym}  ${fmt.sym.dot}  safe to commit: ${res.safeToCommit ? 'yes' : 'no'}  ${fmt.sym.dot}  breaking changes: ${res.breakingCount ?? 0}${res.reviewRequired ? `  ${fmt.sym.dot}  review required` : ''}`);

  const findings = res.findings ?? [];
  if (findings.length) {
    lines.push(fmt.bold(`Findings (${findings.length}):`));
    for (const f of findings) {
      const kind = f.category ?? f.kind ?? 'finding';
      const message = f.title ?? f.message ?? '';
      const file = f.file ?? f.location?.file;
      const line = f.line ?? f.location?.line;
      const loc = file ? ` (${file}${line != null ? `:${line}` : ''})` : '';
      const sevSym = ['CRITICAL', 'HIGH'].includes(f.severity) ? fmt.sym.fail : f.severity === 'MEDIUM' ? fmt.sym.warn : fmt.sym.info;
      lines.push(`  ${sevSym} [${f.severity ?? '?'}] ${kind} — ${message}${loc}`);
      if (f.explanation) lines.push(`      ${fmt.dim(f.explanation)}`);
      const owner = file ? owners[file] : null;
      if (owner?.owners?.length) {
        const top = owner.owners[0];
        lines.push(`      ${fmt.dim(`owner: ${top.name ?? '?'} <${top.email ?? '?'}> ${fmt.sym.dot} ${owner.commits} commit(s) ${fmt.sym.dot} churn: ${owner.churn ?? '?'}`)}`);
      }
    }
  } else {
    lines.push(`${fmt.sym.ok} No breaking-change findings.`);
  }

  const affected = res.affectedTests ?? {};
  const count = affected.count ?? affected.tests?.length ?? 0;
  lines.push(`${fmt.bold(`Affected tests: ${count}`)}  ${fmt.sym.dot}  executed: ${affected.executed ? 'yes' : 'no'}`);
  for (const cmd of affected.commands ?? []) {
    lines.push(`  ${fmt.cmd(typeof cmd === 'string' ? cmd : cmd.command)}`);
  }

  if (res.testResults?.length) {
    lines.push(fmt.bold('Test results:'));
    for (const r of res.testResults) {
      const status = r.timedOut
        ? `${fmt.sym.warn} timed out`
        : r.exitCode === 0
          ? `${fmt.sym.ok} exit 0`
          : `${fmt.sym.fail} exit ${r.exitCode ?? '?'}`;
      lines.push(`  ${status}  ${fmt.sym.dot}  ${fmt.cmd(r.command)}`);
      if (r.error) lines.push(`      ${fmt.dim(r.error)}`);
    }
  }

  if (res.recommendations?.length) {
    lines.push(fmt.bold('Recommendations:'));
    for (const rec of res.recommendations) lines.push(`  ${fmt.sym.dot} ${rec}`);
  }
  fmt.print(lines);
}
