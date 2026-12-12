/** Find every transitive caller of a symbol, ordered by shortest call path. */
export function impact(graph, symbol) {
  const nodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
  const edges = Array.isArray(graph?.edges) ? graph.edges : [];
  let target = nodes.find((node) => node.id === symbol);
  if (!target) {
    const matches = nodes.filter((node) => node.name === symbol);
    if (matches.length > 1) {
      throw new Error(`Ambiguous symbol "${symbol}"; use an exact node ID. Matches: ${matches.map((node) => node.id).join(', ')}`);
    }
    target = matches[0];
  }
  if (!target) throw new Error(`Symbol "${symbol}" was not found by exact ID or unique name.`);

  const byId = new Map(nodes.map((node) => [node.id, node]));
  const callers = new Map();
  for (const edge of edges) {
    if (String(edge.label).toLowerCase() !== 'calls') continue;
    if (!byId.has(edge.source) || !byId.has(edge.target)) continue;
    const list = callers.get(edge.target) ?? [];
    list.push(edge.source);
    callers.set(edge.target, list);
  }
  for (const list of callers.values()) list.sort();

  const queue = [target.id];
  const paths = new Map([[target.id, [target.id]]]);
  for (let head = 0; head < queue.length; head++) {
    const callee = queue[head];
    for (const caller of callers.get(callee) ?? []) {
      if (paths.has(caller)) continue;
      paths.set(caller, [...paths.get(callee), caller]);
      queue.push(caller);
    }
  }
  return [...paths.entries()]
    .filter(([id]) => id !== target.id)
    .map(([id, path]) => ({ node: byId.get(id), path }))
    .sort((a, b) => a.path.length - b.path.length || a.node.id.localeCompare(b.node.id));
}
