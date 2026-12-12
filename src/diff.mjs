import { canonicalLabel } from './schema.mjs';

const compareStrings = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function dirOf(file) {
  if (!file) return '';
  const clean = String(file).replace(/\\/g, '/');
  const idx = clean.lastIndexOf('/');
  return idx >= 0 ? clean.slice(0, idx) : '';
}

function nodeLineSpan(node) {
  if (typeof node?.line !== 'number' || !Number.isFinite(node.line)) return null;
  const end = typeof node.endLine === 'number' && Number.isFinite(node.endLine) ? node.endLine : node.line;
  return end - node.line;
}

function buildEdgeSignatures(graph) {
  const out = new Map();
  const inc = new Map();
  for (const edge of graph?.edges ?? []) {
    const label = canonicalLabel(edge.label);
    if (label === 'contains') continue;
    let outList = out.get(edge.source);
    if (!outList) out.set(edge.source, (outList = []));
    outList.push(`out:${label}->${edge.target}`);
    let inList = inc.get(edge.target);
    if (!inList) inc.set(edge.target, (inList = []));
    inList.push(`in:${label}<-${edge.source}`);
  }
  for (const list of out.values()) list.sort(compareStrings);
  for (const list of inc.values()) list.sort(compareStrings);
  return { out, inc };
}

function nodeFingerprint(node, edgeSigs) {
  return JSON.stringify([
    node.type ?? null,
    node.kind ?? null,
    node.name ?? null,
    nodeLineSpan(node),
    node.method ?? null,
    node.path ?? null,
    node.className ?? null,
    edgeSigs.out.get(node.id) ?? [],
    edgeSigs.inc.get(node.id) ?? [],
  ]);
}

function neighborSignatureSet(nodeId, edgeSigs) {
  const set = new Set();
  for (const sig of edgeSigs.out.get(nodeId) ?? []) set.add(sig);
  for (const sig of edgeSigs.inc.get(nodeId) ?? []) set.add(sig);
  return set;
}

function detectRenames(removedList, addedList, beforeSigs, afterSigs) {
  const candidates = [];

  for (const rem of removedList) {
    const remType = canonicalLabel(rem.type);
    if (remType === 'file') continue;
    const remFile = rem.file ? String(rem.file).replace(/\\/g, '/') : '';
    const remDir = dirOf(remFile);
    const remSpan = nodeLineSpan(rem);
    const remNeighbors = neighborSignatureSet(rem.id, beforeSigs);

    for (const add of addedList) {
      if (canonicalLabel(add.type) !== remType) continue;
      const addFile = add.file ? String(add.file).replace(/\\/g, '/') : '';
      if (Boolean(remFile) !== Boolean(addFile)) continue;

      const sameFile = remFile === addFile;
      const sameDir = !sameFile && remDir === dirOf(addFile);
      if (!sameFile && !sameDir) continue;

      const addSpan = nodeLineSpan(add);
      const spanMatch = remSpan !== null && addSpan !== null && remSpan === addSpan;

      const addNeighbors = neighborSignatureSet(add.id, afterSigs);
      let shared = 0;
      for (const sig of remNeighbors) {
        if (addNeighbors.has(sig)) shared += 1;
      }
      const union = remNeighbors.size + addNeighbors.size - shared;
      const edgeOverlap = union > 0 ? shared / union : null;
      const hasEdgeMatch = edgeOverlap !== null && edgeOverlap >= 0.5 && shared >= 1;

      if (!hasEdgeMatch && !spanMatch) continue;

      // Reject unrelated pairs that both have substantial edges with zero overlap,
      // unless they occupy the exact same line and span in the same file.
      const sameLine = rem.line != null && add.line != null && rem.line === add.line;
      if (remNeighbors.size >= 2 && addNeighbors.size >= 2 && shared === 0 && !(sameFile && sameLine && spanMatch)) {
        continue;
      }

      const sameName = Boolean(rem.name && rem.name === add.name);
      const sameClass = (rem.className ?? null) === (add.className ?? null);

      let score = 0;
      const evidence = [];
      evidence.push(sameFile ? (remFile ? `same-file:${remFile}` : 'same-scope') : `same-dir:${remDir || '.'}`);

      if (hasEdgeMatch) {
        evidence.push(`edge-overlap:${edgeOverlap.toFixed(2)} (${shared}/${union})`);
      }
      if (spanMatch) {
        evidence.push(`line-span:${remSpan}`);
      }
      if (sameLine) {
        evidence.push(`same-line:${rem.line}`);
      }
      if (sameName) {
        evidence.push(`same-name:${rem.name}`);
      }
      if (rem.className && sameClass) {
        evidence.push(`same-class:${rem.className}`);
      }

      if (hasEdgeMatch && spanMatch && sameFile) {
        score = 0.95;
      } else if (hasEdgeMatch && spanMatch) {
        score = 0.9;
      } else if (hasEdgeMatch && sameFile) {
        score = 0.75 + 0.2 * edgeOverlap;
      } else if (hasEdgeMatch) {
        score = 0.65 + 0.2 * edgeOverlap;
      } else if (spanMatch && sameFile) {
        if (sameLine && remSpan > 0) score = 0.85;
        else if (sameLine) score = 0.75;
        else if (remSpan > 0 && sameClass) score = 0.7;
        else if (remSpan > 0) score = 0.65;
        else if (sameClass) score = 0.6;
        else score = 0.55;
      } else if (spanMatch && sameDir) {
        if (sameName) score = 0.75;
        else if (remSpan > 0) score = 0.55;
        else score = 0.4;
      }

      const confidence = Math.round(score * 100) / 100;
      if (confidence < 0.6) continue;

      candidates.push({
        from: rem,
        to: add,
        confidence,
        evidence,
      });
    }
  }

  // Deterministic greedy 1-to-1 matching by highest confidence, then IDs.
  candidates.sort((a, b) => (
    b.confidence - a.confidence ||
    compareStrings(a.from.id, b.from.id) ||
    compareStrings(a.to.id, b.to.id)
  ));

  const matchedRemoved = new Set();
  const matchedAdded = new Set();
  const renamedNodes = [];

  for (const cand of candidates) {
    if (matchedRemoved.has(cand.from.id) || matchedAdded.has(cand.to.id)) continue;
    matchedRemoved.add(cand.from.id);
    matchedAdded.add(cand.to.id);
    renamedNodes.push({
      fromId: cand.from.id,
      toId: cand.to.id,
      fromName: cand.from.name ?? cand.from.id,
      toName: cand.to.name ?? cand.to.id,
      file: cand.to.file ?? cand.from.file ?? null,
      confidence: cand.confidence,
      evidence: cand.evidence,
    });
  }

  renamedNodes.sort((a, b) => compareStrings(a.fromId, b.fromId) || compareStrings(a.toId, b.toId));
  return { renamedNodes, matchedRemoved, matchedAdded };
}

/**
 * Compute a deterministic architectural diff between two Weavex graph snapshots.
 * Uses symbol-level structural fingerprints to avoid blaming unchanged symbols
 * when other parts of the same file are edited, detects confident symbol renames,
 * and avoids silent truncation by defaulting `limit` to `Infinity`.
 */
export function diffGraphs(before, after, options = {}) {
  const { includeFiles = true, offset: rawOffset = 0, limit: rawLimit = Infinity } = options;
  const nodesA = new Map((before?.nodes ?? []).map(n => [n.id, n]));
  const nodesB = new Map((after?.nodes ?? []).map(n => [n.id, n]));

  const beforeSigs = buildEdgeSignatures(before);
  const afterSigs = buildEdgeSignatures(after);

  const rawAddedNodes = [];
  const rawRemovedNodes = [];
  const changedNodes = [];

  for (const [id, node] of nodesB) {
    if (!nodesA.has(id)) {
      rawAddedNodes.push(node);
    } else {
      const prev = nodesA.get(id);
      const changes = [];
      if (prev.name !== node.name) changes.push('name');
      if (prev.type !== node.type) changes.push('type');
      if (prev.kind !== node.kind) changes.push('kind');
      if (prev.path !== node.path) changes.push('path');
      if (prev.method !== node.method) changes.push('method');
      if (prev.signature !== node.signature) changes.push('signature');
      if (prev.summary !== node.summary) changes.push('summary');
      if (prev.className !== node.className) changes.push('className');

      const isFileNode = canonicalLabel(node.type) === 'file';
      if (includeFiles && isFileNode && prev.file && before?.files?.[prev.file] !== after?.files?.[node.file]) {
        changes.push('content');
      }

      const prevFp = nodeFingerprint(prev, beforeSigs);
      const nextFp = nodeFingerprint(node, afterSigs);
      if (prevFp !== nextFp) {
        if (nodeLineSpan(prev) !== nodeLineSpan(node)) changes.push('lineSpan');
        const prevOut = JSON.stringify(beforeSigs.out.get(id) ?? []);
        const nextOut = JSON.stringify(afterSigs.out.get(id) ?? []);
        const prevInc = JSON.stringify(beforeSigs.inc.get(id) ?? []);
        const nextInc = JSON.stringify(afterSigs.inc.get(id) ?? []);
        if (prevOut !== nextOut || prevInc !== nextInc) changes.push('edges');
        if (!changes.length) changes.push('fingerprint');
      }

      if (changes.length) changedNodes.push({ id, node, changes });
    }
  }

  for (const [id, node] of nodesA) {
    if (!nodesB.has(id)) rawRemovedNodes.push(node);
  }

  const { renamedNodes, matchedRemoved, matchedAdded } = detectRenames(
    rawRemovedNodes,
    rawAddedNodes,
    beforeSigs,
    afterSigs,
  );

  const addedNodes = rawAddedNodes
    .filter(n => !matchedAdded.has(n.id))
    .sort((a, b) => compareStrings(a.id, b.id));
  const removedNodes = rawRemovedNodes
    .filter(n => !matchedRemoved.has(n.id))
    .sort((a, b) => compareStrings(a.id, b.id));
  changedNodes.sort((a, b) => compareStrings(a.id, b.id));

  const edgeKey = (e) => `${e.source}\0${e.target}\0${canonicalLabel(e.label)}`;
  const edgesA = new Map((before?.edges ?? []).map(e => [edgeKey(e), e]));
  const edgesB = new Map((after?.edges ?? []).map(e => [edgeKey(e), e]));

  const addedEdges = [];
  const removedEdges = [];
  for (const [k, e] of edgesB) if (!edgesA.has(k)) addedEdges.push([k, e]);
  for (const [k, e] of edgesA) if (!edgesB.has(k)) removedEdges.push([k, e]);
  addedEdges.sort((a, b) => compareStrings(a[0], b[0]));
  removedEdges.sort((a, b) => compareStrings(a[0], b[0]));

  const finalAddedEdges = addedEdges.map(([, e]) => e);
  const finalRemovedEdges = removedEdges.map(([, e]) => e);

  const totalCounts = {
    addedNodes: addedNodes.length,
    removedNodes: removedNodes.length,
    changedNodes: changedNodes.length,
    renamedNodes: renamedNodes.length,
    addedEdges: finalAddedEdges.length,
    removedEdges: finalRemovedEdges.length,
  };

  const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 0;
  const limit = rawLimit === undefined || rawLimit === null || rawLimit === Infinity
    ? Infinity
    : Math.max(0, Math.floor(Number(rawLimit)));

  const paginate = (arr) => {
    if (offset === 0 && limit === Infinity) return arr;
    return Number.isFinite(limit) ? arr.slice(offset, offset + limit) : arr.slice(offset);
  };

  const pagedAddedNodes = paginate(addedNodes);
  const pagedRemovedNodes = paginate(removedNodes);
  const pagedChangedNodes = paginate(changedNodes);
  const pagedRenamedNodes = paginate(renamedNodes);
  const pagedAddedEdges = paginate(finalAddedEdges);
  const pagedRemovedEdges = paginate(finalRemovedEdges);

  const truncated =
    pagedAddedNodes.length < totalCounts.addedNodes ||
    pagedRemovedNodes.length < totalCounts.removedNodes ||
    pagedChangedNodes.length < totalCounts.changedNodes ||
    pagedRenamedNodes.length < totalCounts.renamedNodes ||
    pagedAddedEdges.length < totalCounts.addedEdges ||
    pagedRemovedEdges.length < totalCounts.removedEdges;

  return {
    summary: {
      ...totalCounts,
      totalCounts,
      truncated,
      beforeTotal: { nodes: nodesA.size, edges: edgesA.size },
      afterTotal: { nodes: nodesB.size, edges: edgesB.size },
    },
    addedNodes: pagedAddedNodes,
    removedNodes: pagedRemovedNodes,
    changedNodes: pagedChangedNodes,
    renamedNodes: pagedRenamedNodes,
    addedEdges: pagedAddedEdges,
    removedEdges: pagedRemovedEdges,
  };
}
