/**
 * `weavex tests [--staged] [--run] [--json]` — the exact affected tests for the
 * current diff. Lists affected test files + runnable commands via the
 * `get_affected_tests` MCP tool. With --run, executes them through
 * `verify_change` (runTests=true) and gates process.exitCode on the per-command
 * results (1 if any command failed or timed out, 0 otherwise).
 * Command-module contract: export `run(ctx)` (see owners.mjs).
 */
export async function run(ctx) {
  const { root, args, fmt, asJson, executeMcpTool } = ctx;
  const staged = args.includes('--staged');
  const runTests = args.includes('--run');

  const res = await executeMcpTool(root, 'get_affected_tests', { staged });
  if (res.error) throw new Error(res.error);

  let verify = null;
  if (runTests) {
    verify = await executeMcpTool(root, 'verify_change', { staged, runTests: true });
    if (verify.error) throw new Error(verify.error);
  }
  const results = verify?.testResults ?? [];
  const anyFailed = results.some((r) => r.exitCode !== 0);
  process.exitCode = runTests && anyFailed ? 1 : 0;

  if (asJson) {
    console.log(JSON.stringify(runTests ? { ...res, testResults: results } : res, null, 2));
    return;
  }

  const lines = [];
  lines.push(fmt.heading(`Affected tests: ${res.base ?? 'HEAD'} ${fmt.sym.arrow} ${res.target ?? 'WORKTREE'}${staged ? ' (staged)' : ''}`));
  const tests = res.tests ?? [];
  const commands = res.commands ?? [];
  if (!tests.length) {
    lines.push(`${fmt.dim(fmt.sym.info)} ${res.message ?? 'No statically linked tests identified.'}`);
  } else {
    lines.push(fmt.bold(`Test files (${res.totalFiles ?? tests.length}):`));
    for (const t of tests) {
      const reasons = (t.reasons ?? []).join('; ');
      const runner = t.runner ? ` ${fmt.dim(`[${t.runner}]`)}` : '';
      lines.push(`  ${fmt.sym.check} ${t.file}${runner}${reasons ? `  ${fmt.sym.dot}  ${reasons}` : ''}`);
    }
  }
  if (commands.length) {
    lines.push(fmt.bold('Commands:'));
    for (const c of commands) lines.push(`  ${fmt.cmd(typeof c === 'string' ? c : c.command)}`);
  } else if (tests.length) {
    lines.push(fmt.dim('No runnable commands could be determined for these files.'));
  }
  if (res.truncated) lines.push(`${fmt.sym.warn} ${fmt.dim('Results truncated; not all affected tests are shown.')}`);

  if (runTests) {
    if (!results.length) {
      lines.push(`${fmt.dim(fmt.sym.info)} No test commands were executed.`);
    } else {
      lines.push(fmt.bold('Test results:'));
      for (const r of results) {
        const status = r.timedOut
          ? `${fmt.sym.warn} timed out`
          : r.exitCode === 0
            ? `${fmt.sym.ok} exit 0`
            : `${fmt.sym.fail} exit ${r.exitCode ?? '?'}`;
        lines.push(`  ${status}  ${fmt.sym.dot}  ${fmt.cmd(r.command)}`);
        if (r.error) lines.push(`      ${fmt.dim(r.error)}`);
      }
      lines.push(anyFailed
        ? `${fmt.sym.fail} One or more test commands failed.`
        : `${fmt.sym.ok} All executed test commands passed.`);
    }
  }
  fmt.print(lines);
}
