/**
 * `weavex trace <route-or-symbol> [--json]` — request trace.
 *
 * frontend callers -> endpoint -> handlers -> downstream services/tables, via the
 * trace_request MCP tool. Reuses executeMcpTool; no graph logic reimplemented.
 *
 * Command-module contract: export `run(ctx)`.
 * ctx = { root, args, positional, flagValue, fmt, asJson, executeMcpTool, openStore, resolve }.
 */

const fileLine = (n) => `${n?.file ?? '?'}:${n?.line ?? '?'}`;
const routeLabel = (r) => `${r.method ? `${r.method} ` : ''}${r.path ?? r.name ?? r.id}`;

export async function run(ctx) {
  const { root, positional, fmt, asJson, executeMcpTool } = ctx;
  const target = positional[0];
  if (!target) throw new Error('usage: weavex trace <route-or-symbol> [--json]');

  const res = await executeMcpTool(root, 'trace_request', { routeOrSymbol: target });
  if (res.error) throw new Error(res.error);
  if (asJson) { console.log(JSON.stringify(res, null, 2)); return; }

  const dot = fmt.sym.dot;
  const traces = res.traces ?? [];
  const lines = [];
  lines.push(fmt.heading(`Request trace: ${target}`));
  if (!traces.length) {
    lines.push(fmt.dim('No request traces found.'));
    fmt.print(lines);
    return;
  }

  for (const t of traces) {
    const r = t.route ?? {};
    lines.push(`${fmt.bold(routeLabel(r))}  ${dot}  ${fileLine(r)}`);

    lines.push('  Frontend callers:');
    if (t.callers?.length) for (const c of t.callers) lines.push(`    ${dot} ${c.name ?? c.id} (${fileLine(c)})`);
    else lines.push(`    ${fmt.dim('none found')}`);

    lines.push('  Handlers:');
    if (t.handlers?.length) for (const h of t.handlers) lines.push(`    ${dot} ${h.name ?? h.id} (${fileLine(h)})`);
    else lines.push(`    ${fmt.dim('none found')}`);

    lines.push('  Downstream:');
    if (t.downstream?.length) for (const d of t.downstream) lines.push(`    ${dot} ${d.name ?? d.id} ${fmt.dim(`[${d.type}]`)} via ${d.via} (${fileLine(d)})`);
    else lines.push(`    ${fmt.dim('none found')}`);
  }

  fmt.print(lines);
}