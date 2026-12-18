/**
 * `weavex why <symbol> [--depth N] [--json]` — a one-command dossier.
 *
 * Composes identity + metrics + change-risk + top callers/callees + recommendations
 * from the MCP graph tools (get_node, assess_change, get_dependents, get_dependencies).
 * Reuses executeMcpTool so the CLI and MCP surfaces stay consistent; no graph logic
 * is reimplemented here.
 *
 * Command-module contract: export `run(ctx)`.
 * ctx = { root, args, positional, flagValue, fmt, asJson, executeMcpTool, openStore, resolve }.
 */

const fileLine = (n) => `${n?.file ?? '?'}:${n?.line ?? '?'}`;

const peerRow = (item) => ({
  id: item.node.id,
  name: item.node.name ?? item.node.id,
  type: item.node.type,
  file: item.node.file ?? null,
  line: item.node.line ?? null,
  label: item.label,
  confidence: item.confidence ?? null,
});

export async function run(ctx) {
  const { root, positional, flagValue, fmt, asJson, executeMcpTool } = ctx;
  const symbol = positional[0];
  if (!symbol) throw new Error('usage: weavex why <symbol> [--depth N] [--json]');

  const depthRaw = flagValue('--depth');
  let depth = 3;
  if (depthRaw !== undefined) {
    depth = Number(depthRaw);
    if (!Number.isInteger(depth) || depth < 1 || depth > 10) {
      throw new Error('--depth must be an integer between 1 and 10');
    }
  }

  const nodeRes = await executeMcpTool(root, 'get_node', { id: symbol });
  if (nodeRes.error) {
    // Graceful not-found / ambiguous: surface did-you-mean suggestions + hint.
    let msg = nodeRes.error;
    if (Array.isArray(nodeRes.suggestions) && nodeRes.suggestions.length) {
      msg += '\nDid you mean:\n' + nodeRes.suggestions.map((s) => `  ${fmt.sym.dot} ${s.name ?? s.id} (${s.id})`).join('\n');
    }
    if (Array.isArray(nodeRes.candidates) && nodeRes.candidates.length) {
      msg += '\nCandidates:\n' + nodeRes.candidates.map((c) => `  ${fmt.sym.dot} ${typeof c === 'string' ? c : `${c.name ?? c.id} (${c.id})`}`).join('\n');
    }
    if (nodeRes.hint) msg += `\n${nodeRes.hint}`;
    throw new Error(msg);
  }

  const node = nodeRes.node;
  // Use the resolved node ID for downstream calls so route/file/name lookups that
  // get_node disambiguated stay consistent across assess_change / dependents / dependencies.
  const id = node.id;
  const risk = await executeMcpTool(root, 'assess_change', { symbol: id, depth });
  if (risk.error) throw new Error(risk.error);
  const dependents = await executeMcpTool(root, 'get_dependents', { id, limit: 8 });
  if (dependents.error) throw new Error(dependents.error);
  const dependencies = await executeMcpTool(root, 'get_dependencies', { id, limit: 8 });
  if (dependencies.error) throw new Error(dependencies.error);

  const metrics = nodeRes.metrics ?? null;
  const callers = (dependents.items ?? []).map(peerRow);
  const callees = (dependencies.items ?? []).map(peerRow);
  const callersTotal = dependents.total ?? callers.length;
  const calleesTotal = dependencies.total ?? callees.length;

  const dossier = {
    identity: {
      id: node.id,
      name: node.name ?? node.id,
      type: node.type,
      file: node.file ?? null,
      line: node.line ?? null,
      ...(node.kind != null ? { kind: node.kind } : {}),
      ...(node.method != null ? { method: node.method } : {}),
      ...(node.path != null ? { path: node.path } : {}),
    },
    metrics,
    neighborhood: { incomingCount: nodeRes.incomingCount, outgoingCount: nodeRes.outgoingCount },
    risk: {
      riskScore: risk.riskScore,
      verdict: risk.verdict,
      reviewRequired: risk.reviewRequired,
      blastTotal: risk.blastTotal,
      crossService: risk.crossService,
      untestedAffected: risk.untestedAffected,
      possiblePaths: risk.possiblePaths,
      recommendations: risk.recommendations ?? [],
    },
    callers: { total: callersTotal, truncated: Boolean(dependents.truncated), items: callers },
    callees: { total: calleesTotal, truncated: Boolean(dependencies.truncated), items: callees },
  };

  if (asJson) { console.log(JSON.stringify(dossier, null, 2)); return; }

  const dot = fmt.sym.dot;
  const lines = [];
  lines.push(fmt.heading(`Why: ${dossier.identity.name}`));
  lines.push(`${node.type}  ${dot}  ${fileLine(node)}  ${dot}  in ${nodeRes.incomingCount} / out ${nodeRes.outgoingCount}`);
  if (metrics) {
    lines.push(`Metrics: fanIn ${metrics.fanIn ?? 0} ${dot} fanOut ${metrics.fanOut ?? 0} ${dot} centrality ${metrics.centrality ?? '?'} ${dot} complexity ${metrics.complexity ?? '?'} ${dot} tested ${metrics.tested ? 'yes' : 'no'} ${dot} confidence ${metrics.confidence ?? '?'}`);
  } else {
    lines.push(fmt.dim('No metrics recorded for this node.'));
  }
  lines.push(`Risk: ${risk.riskScore}/100  ${String(risk.verdict).toUpperCase()}${risk.reviewRequired ? '  (review required)' : ''}`);
  lines.push(`Blast ${risk.blastTotal} ${dot} cross-service ${risk.crossService} ${dot} untested ${risk.untestedAffected} ${dot} possible ${risk.possiblePaths}`);

  lines.push(`Top callers (${callers.length}${callersTotal > callers.length ? ` of ${callersTotal}` : ''}):`);
  if (callers.length) for (const c of callers) lines.push(`  ${dot} ${c.name} (${c.file ?? '?'}:${c.line ?? '?'}) ${fmt.dim(`[${c.label}]`)}`);
  else lines.push(`  ${fmt.dim('No incoming callers/consumers found.')}`);

  lines.push(`Top callees (${callees.length}${calleesTotal > callees.length ? ` of ${calleesTotal}` : ''}):`);
  if (callees.length) for (const c of callees) lines.push(`  ${dot} ${c.name} (${c.file ?? '?'}:${c.line ?? '?'}) ${fmt.dim(`[${c.label}]`)}`);
  else lines.push(`  ${fmt.dim('No outgoing dependencies found.')}`);

  lines.push('Recommendations:');
  for (const r of dossier.risk.recommendations) lines.push(`  ${dot} ${r}`);

  fmt.print(lines);
}