import { canonicalLabel } from './schema.mjs';

/**
 * Compute a deterministic architectural diff between two Weavex graph snapshots.
 * Returns added, removed and changed nodes, plus added and removed edges.
 */
export function diffGraphs(before, after, options = {}) {
  const { includeFiles = true, limit = 500 } = options;
  const nodesA = new Map((before?.nodes ?? []).map(n => [n.id, n]));
  const nodesB = new Map((after?.nodes ?? []).map(n => [n.id, n]));

  const addedNodes = [];
  const removedNodes = [];
  const changedNodes = [];

  for (const [id, node] of nodesB) {
    if (!nodesA.has(id)) {
      addedNodes.push(node);
    } else {
      const prev = nodesA.get(id);
      const changes = [];
      if (prev.name !== node.name) changes.push('name');
      if (prev.type !== node.type) changes.push('type');
      if (prev.line !== node.line || prev.endLine !== node.endLine) changes.push('location');
      if (includeFiles && prev.file && before?.files?.[prev.file] !== after?.files?.[node.file]) changes.push('content');
      if (changes.length) changedNodes.push({ id, node, changes });
    }
  }
  for (const [id, node] of nodesA) {
    if (!nodesB.has(id)) removedNodes.push(node);
  }

  const edgeKey = (e) => `${e.source}\0${e.target}\0${canonicalLabel(e.label)}`;
  const edgesA = new Map((before?.edges ?? []).map(e => [edgeKey(e), e]));
  const edgesB = new Map((after?.edges ?? []).map(e => [edgeKey(e), e]));

  const addedEdges = [];
  const removedEdges = [];
  for (const [k, e] of edgesB) if (!edgesA.has(k)) addedEdges.push(e);
  for (const [k, e] of edgesA) if (!edgesB.has(k)) removedEdges.push(e);

  return {
    summary: {
      addedNodes: addedNodes.length,
      removedNodes: removedNodes.length,
      changedNodes: changedNodes.length,
      addedEdges: addedEdges.length,
      removedEdges: removedEdges.length,
      beforeTotal: { nodes: nodesA.size, edges: edgesA.size },
      afterTotal: { nodes: nodesB.size, edges: edgesB.size },
    },
    addedNodes: addedNodes.slice(0, limit),
    removedNodes: removedNodes.slice(0, limit),
    changedNodes: changedNodes.slice(0, limit),
    addedEdges: addedEdges.slice(0, limit),
    removedEdges: removedEdges.slice(0, limit),
  };
}
