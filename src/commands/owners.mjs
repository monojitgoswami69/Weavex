/**
 * `weavex owners <symbol> [--file PATH]` — git ownership + churn.
 * Reference implementation of the command-module contract: export `run(ctx)`.
 * ctx = { root, args, positional, flagValue, fmt, asJson, executeMcpTool, openStore, resolve }.
 */
export async function run(ctx) {
  const { root, positional, flagValue, fmt, asJson, executeMcpTool } = ctx;
  const file = flagValue('--file');
  const symbol = positional[0];
  if (!file && !symbol) throw new Error('usage: weavex owners <symbol> [--file PATH] [--json]');
  const res = await executeMcpTool(root, 'get_owners', file ? { file } : { symbol });
  if (res.error) throw new Error(res.error);
  if (asJson) { console.log(JSON.stringify(res, null, 2)); return; }
  const lines = [];
  lines.push(fmt.heading(`Ownership: ${res.name ?? res.file ?? symbol}`));
  lines.push(`File: ${res.file ?? '?'}  ${fmt.sym.dot}  commits: ${res.commits}  ${fmt.sym.dot}  authors: ${res.authors}  ${fmt.sym.dot}  churn: ${res.churn}`);
  if (res.lastModified) lines.push(`Last modified: ${res.lastModified}`);
  if (res.owners?.length) {
    lines.push('Top authors:');
    for (const o of res.owners) lines.push(`  ${fmt.sym.dot} ${o.name ?? '?'} <${o.email ?? '?'}> — ${o.commits} commit(s)`);
  } else {
    lines.push(fmt.dim('No commit history found for this file.'));
  }
  fmt.print(lines);
}