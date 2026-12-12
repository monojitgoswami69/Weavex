import { canonicalLabel, edgeMeta, buildAdjacencyIndex } from './schema.mjs';

/**
 * Relationship-aware blast radius engine.
 *
 * Uses propagation semantics from `src/schema.mjs`:
 *   - 'reverse': changing `target` impacts `source` (imports, calls, reads_from, fetches, etc.)
 *   - 'forward': changing `source` impacts `target` (intercepts, protects, handles, migrates, etc.)
 *   - 'both': tight bidirectional coupling
 *   - 'none': containment / metadata edges (contains, belongs_to, exports, modified_by, etc.)
 *             are NEVER traversed, preventing entire-repository blast radius explosion.
 *
 * Backward compatible:
 *   `impact(graph, symbol)` returns an array of `{ node, path, hops, relations, evidence, isTest }`.
 *   Each item still has `.node` and `.path` (array of node IDs from target to impacted node).
 */
export function impact(graph, symbol, options = {}) {
  const {
    maxDepth = Infinity,
    edgeTypes = null,      // optional Set/Array of allowed edge labels (lowercase)
    onlyTests = false,     // if true, return only test_suite / test_case nodes
    includeAllDirections = false,
  } = options;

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

  const allowedLabels = edgeTypes
    ? new Set([...edgeTypes].map(canonicalLabel))
    : null;

  const { byId } = buildAdjacencyIndex({ nodes, edges });

  // Build propagation adjacency: nodeId -> Array<{ neighbor, edge, direction }>
  const propagate = new Map();
  const pushNeighbor = (from, to, edge, direction) => {
    let list = propagate.get(from);
    if (!list) propagate.set(from, list = []);
    list.push({ neighbor: to, edge, direction });
  };

  for (const edge of edges) {
    const label = canonicalLabel(edge.label);
    if (allowedLabels && !allowedLabels.has(label)) continue;
    if (!byId.has(edge.source) || !byId.has(edge.target)) continue;
    const meta = edgeMeta(label);
    const dir = includeAllDirections && meta.impactDirection !== 'none'
      ? 'both'
      : meta.impactDirection;
    if (dir === 'none') continue;
    if (dir === 'reverse' || dir === 'both') {
      // Changing target impacts source
      pushNeighbor(edge.target, edge.source, edge, 'reverse');
    }
    if (dir === 'forward' || dir === 'both') {
      // Changing source impacts target
      pushNeighbor(edge.source, edge.target, edge, 'forward');
    }
  }

  for (const list of propagate.values()) {
    list.sort((a, b) => a.neighbor.localeCompare(b.neighbor) || a.edge.label.localeCompare(b.edge.label));
  }

  const queue = [{ id: target.id, depth: 0 }];
  const visited = new Map([[target.id, { path: [target.id], relations: [], evidence: [] }]]);

  for (let head = 0; head < queue.length; head++) {
    const { id: current, depth } = queue[head];
    if (depth >= maxDepth) continue;
    const currentState = visited.get(current);
    for (const { neighbor, edge } of propagate.get(current) ?? []) {
      if (visited.has(neighbor)) continue;
      const ev = Array.isArray(edge.evidence) && edge.evidence.length
        ? edge.evidence[0]
        : (edge.file || edge.detector ? { file: edge.file ?? null, line: edge.line ?? null, detector: edge.detector ?? 'core', provenance: edge.provenance } : null);
      visited.set(neighbor, {
        path: [...currentState.path, neighbor],
        relations: [...currentState.relations, {
          from: current,
          to: neighbor,
          label: canonicalLabel(edge.label),
          provenance: edge.provenance,
          evidence: ev,
        }],
        evidence: ev ? [...currentState.evidence, ev] : currentState.evidence,
      });
      queue.push({ id: neighbor, depth: depth + 1 });
    }
  }

  const isTestNode = (node) => {
    const t = canonicalLabel(node.type);
    if (t === 'test_suite' || t === 'test_case') return true;
    const f = String(node.file ?? '');
    return /(?:^|\/)(?:__tests__|tests?)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|_test\.py$|^test_.*\.py$/i.test(f);
  };

  let results = [...visited.entries()]
    .filter(([id]) => id !== target.id)
    .map(([id, state]) => {
      const node = byId.get(id);
      return {
        node,
        path: state.path,
        hops: state.path.length - 1,
        relations: state.relations,
        evidence: state.evidence,
        isTest: isTestNode(node),
      };
    });

  if (onlyTests) results = results.filter(r => r.isTest);

  return results.sort((a, b) => a.path.length - b.path.length || a.node.id.localeCompare(b.node.id));
}

/** Return direct outgoing dependencies and incoming dependents for a node ID. */
export function neighborhood(graph, nodeId) {
  const { byId, outgoing, incoming } = buildAdjacencyIndex(graph);
  const node = byId.get(nodeId);
  if (!node) return null;
  return {
    node,
    dependencies: (outgoing.get(nodeId) ?? []).map(edge => ({ edge, node: byId.get(edge.target) })).filter(x => x.node),
    dependents: (incoming.get(nodeId) ?? []).map(edge => ({ edge, node: byId.get(edge.source) })).filter(x => x.node),
  };
}
