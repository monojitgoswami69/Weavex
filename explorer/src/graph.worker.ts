import type { LodLevel, WeavexEdge, WeavexNode } from './types';
import { LOD_MAX_TIER, groupForNode, lodForNode } from './palette';

export interface ClusterHalo {
  id: string;
  label: string;
  group: string;
  x: number;
  y: number;
  radius: number;
  count: number;
}

export interface BundledEdge {
  source: string;
  target: string;
  primaryLabel: string;
  labels: string[];
  count: number;
  provenances: string[];
  isAggregate?: boolean;
}

export interface WorkerViewResult {
  requestId: number;
  lod: LodLevel;
  nodes: WeavexNode[];
  edges: BundledEdge[];
  positions: Array<[string, { x: number; y: number }]>;
  clusters: ClusterHalo[];
  totalRawNodes: number;
  totalRawEdges: number;
}

const GROUP_ORDER = ['structure', 'frontend', 'backend', 'data', 'async', 'infra', 'language', 'testing', 'docs'];

function hash01(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 100000) / 100000;
}

function topRegionForFile(file?: string): string {
  if (!file) return 'core';
  const parts = file.split('/').filter(Boolean);
  if (parts.length <= 1) return 'root';
  if (parts[0] === 'src' || parts[0] === 'packages' || parts[0] === 'apps' || parts[0] === 'services') {
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : parts[0];
  }
  return parts[0];
}

function clusterKeyForNode(node: WeavexNode): { id: string; label: string; group: string } {
  const group = groupForNode(node);
  if (node.file) {
    const parts = node.file.split('/').filter(Boolean);
    const dir = parts.length > 2 ? `${parts[0]}/${parts[1]}` : parts.length > 1 ? parts[0] : 'root';
    return { id: `${group}:${dir}`, label: dir, group };
  }
  const t = node.type?.toLowerCase();
  if (t === 'external_package') return { id: 'structure:packages', label: 'External Packages', group: 'structure' };
  if (t === 'env_var') return { id: 'infra:env', label: 'Environment Vars', group: 'infra' };
  if (t === 'table' || t === 'collection' || t === 'database' || t === 'cache' || t === 'storage_bucket') {
    return { id: 'data:storage', label: 'Data & Storage', group: 'data' };
  }
  if (t === 'queue' || t === 'event' || t === 'topic' || t === 'scheduled_task') {
    return { id: 'async:bus', label: 'Async & Events', group: 'async' };
  }
  return { id: `${group}:core`, label: group.charAt(0).toUpperCase() + group.slice(1), group };
}

/**
 * Build deterministic hierarchical aggregate view for `overview` (Level 1) and
 * `architecture` (Level 2), or filtered-plus-bundled view for `modules`/`symbols`/`all`.
 */
function buildHierarchicalGraph(
  rawNodes: WeavexNode[],
  rawEdges: WeavexEdge[],
  lod: LodLevel,
  expandedClusters: Set<string>,
  selectedId: string | null,
): { nodes: WeavexNode[]; edges: BundledEdge[] } {
  // Overview & Architecture levels synthesize clean cluster/subsystem nodes + aggregated edges
  // so 70k-node repos render as clean, intelligible architectural maps without losing connectivity.
  if (lod === 'overview' || lod === 'architecture') {
    const repOf = new Map<string, string>();
    const aggNodes = new Map<string, WeavexNode & { _members: Set<string> }>();

    const keepDirect = (node: WeavexNode) => {
      const t = node.type?.toLowerCase();
      if (lod === 'overview') {
        return t === 'repository' || t === 'workspace' || t === 'service' || t === 'database' ||
          t === 'cache' || t === 'storage_bucket' || t === 'external_api' || t === 'container' || t === 'deployment';
      }
      return t === 'repository' || t === 'workspace' || t === 'service' || t === 'subsystem' ||
        t === 'internal_package' || t === 'database' || t === 'cache' || t === 'storage_bucket' ||
        t === 'external_api' || t === 'queue' || t === 'worker' || t === 'container' || t === 'deployment';
    };

    for (const node of rawNodes) {
      if (node.id === selectedId) {
        repOf.set(node.id, node.id);
        aggNodes.set(node.id, { ...node, _members: new Set([node.id]) });
        continue;
      }
      if (keepDirect(node)) {
        repOf.set(node.id, node.id);
        aggNodes.set(node.id, { ...node, _members: new Set([node.id]) });
        continue;
      }

      // Group remaining nodes into meaningful architectural clusters
      const g = groupForNode(node);
      let aggId: string;
      let aggName: string;
      if (node.type === 'external_package') {
        aggId = 'cluster:structure:external_packages';
        aggName = 'External Packages';
      } else if (node.type === 'env_var') {
        aggId = 'cluster:infra:env_vars';
        aggName = 'Environment Variables';
      } else if (node.file) {
        const region = lod === 'overview'
          ? (node.file.split('/')[0] || 'root')
          : topRegionForFile(node.file);
        aggId = `cluster:${g}:${region}`;
        aggName = `${region} (${g})`;
      } else {
        aggId = `cluster:${g}:core`;
        aggName = `${g} core`;
      }

      // Match the exact visible aggregate, including layer and overview region.
      if (expandedClusters.has(aggId)) {
        repOf.set(node.id, node.id);
        aggNodes.set(node.id, { ...node, _members: new Set([node.id]) });
        continue;
      }
      repOf.set(node.id, aggId);
      let bucket = aggNodes.get(aggId);
      if (!bucket) {
        bucket = {
          id: aggId,
          name: aggName,
          type: 'subsystem',
          metadata: {
            isAggregate: true,
            clusterGroup: g,
            memberCount: 0,
            sampleFiles: [],
          },
          _members: new Set(),
        };
        aggNodes.set(aggId, bucket);
      }
      bucket._members.add(node.id);
    }

    const finalNodes: WeavexNode[] = [];
    for (const n of aggNodes.values()) {
      const { _members, ...pub } = n;
      if (pub.metadata?.isAggregate) {
        pub.metadata = { ...pub.metadata, memberCount: _members.size };
        pub.name = `${pub.name} · ${_members.size}`;
      }
      finalNodes.push(pub);
    }

    // Aggregate underlying edges between representative nodes
    const bundled = new Map<string, { source: string; target: string; labels: Map<string, number>; provenances: Set<string>; count: number }>();
    for (const e of rawEdges) {
      const s = repOf.get(e.source);
      const t = repOf.get(e.target);
      if (!s || !t || s === t) continue;
      if (e.label === 'contains' && lod === 'overview') continue;
      const key = `${s}\0${t}`;
      let entry = bundled.get(key);
      if (!entry) {
        entry = { source: s, target: t, labels: new Map(), provenances: new Set(), count: 0 };
        bundled.set(key, entry);
      }
      entry.count += 1;
      entry.labels.set(e.label, (entry.labels.get(e.label) ?? 0) + 1);
      entry.provenances.add(e.provenance);
    }

    const finalEdges: BundledEdge[] = [];
    for (const b of bundled.values()) {
      const sortedLabels = [...b.labels.entries()].sort((a, c) => c[1] - a[1]).map(([l]) => l);
      finalEdges.push({
        source: b.source,
        target: b.target,
        primaryLabel: sortedLabels[0],
        labels: sortedLabels,
        count: b.count,
        provenances: [...b.provenances],
        isAggregate: b.count > 1,
      });
    }

    return { nodes: finalNodes, edges: finalEdges };
  }

  // Level 3 (modules), Level 4 (symbols), Level 5 (all): preserve concrete nodes up to LOD tier
  // while bundling ALL parallel edges between every (source, target) pair so zero labels are lost!
  const maxTier = LOD_MAX_TIER[lod];
  const includedIds = new Set<string>();
  const finalNodes: WeavexNode[] = [];
  for (const node of rawNodes) {
    if (lodForNode(node) <= maxTier || node.id === selectedId) {
      includedIds.add(node.id);
      finalNodes.push(node);
    }
  }

  const denseView = finalNodes.length > 1200;
  const bundled = new Map<string, { source: string; target: string; labels: Map<string, number>; provenances: Set<string>; count: number }>();
  for (const e of rawEdges) {
    if (!includedIds.has(e.source) || !includedIds.has(e.target) || e.source === e.target) continue;
    // In dense Module/Symbol views, omit structural containment lines to avoid center starburst;
    // they remain visible in Inspector and in Full Detail mode.
    if (denseView && lod !== 'all' && (e.label === 'contains' || e.label === 'belongs_to')) continue;
    const key = `${e.source}\0${e.target}`;
    let entry = bundled.get(key);
    if (!entry) {
      entry = { source: e.source, target: e.target, labels: new Map(), provenances: new Set(), count: 0 };
      bundled.set(key, entry);
    }
    entry.count += 1;
    entry.labels.set(e.label, (entry.labels.get(e.label) ?? 0) + 1);
    entry.provenances.add(e.provenance);
  }

  const finalEdges: BundledEdge[] = [];
  for (const b of bundled.values()) {
    const sortedLabels = [...b.labels.entries()].sort((a, c) => c[1] - a[1]).map(([l]) => l);
    finalEdges.push({
      source: b.source,
      target: b.target,
      primaryLabel: sortedLabels[0],
      labels: sortedLabels,
      count: b.count,
      provenances: [...b.provenances],
      isAggregate: false,
    });
  }

  return { nodes: finalNodes, edges: finalEdges };
}

/**
 * Deterministic organic clustered layout with bounded cluster collision relaxation
 * so architectural groups breathe naturally with zero overlapping rings.
 */
function computeLayout(
  nodes: WeavexNode[],
  previousPositions: Map<string, { x: number; y: number }>,
): { positions: Map<string, { x: number; y: number }>; clusters: ClusterHalo[] } {
  const positions = new Map<string, { x: number; y: number }>();
  const clusterMembers = new Map<string, { label: string; group: string; nodes: WeavexNode[] }>();

  for (const node of nodes) {
    const c = clusterKeyForNode(node);
    let bucket = clusterMembers.get(c.id);
    if (!bucket) {
      bucket = { label: c.label, group: c.group, nodes: [] };
      clusterMembers.set(c.id, bucket);
    }
    bucket.nodes.push(node);
  }

  const sortedClusters = [...clusterMembers.entries()].sort((a, b) => {
    const ga = GROUP_ORDER.indexOf(a[1].group);
    const gb = GROUP_ORDER.indexOf(b[1].group);
    return (ga === -1 ? 99 : ga) - (gb === -1 ? 99 : gb) || b[1].nodes.length - a[1].nodes.length || a[0].localeCompare(b[0]);
  });

  const totalNodes = Math.max(1, nodes.length);
  const spread = Math.max(360, Math.sqrt(totalNodes) * 58);
  const goldenAngle = 2.399963229728653;

  // Step 1: initial cluster center coordinates + collision radii
  const clusterPlacement = sortedClusters.map(([clusterId, info], idx) => {
    const gIdx = Math.max(0, GROUP_ORDER.indexOf(info.group));
    const sectorAngle = (gIdx / GROUP_ORDER.length) * Math.PI * 2;
    const jitter = (hash01(clusterId) - 0.5) * 0.65;
    const angle = idx === 0 ? 0 : sectorAngle + jitter + (idx * goldenAngle * 0.14);
    const dist = idx === 0 ? 0 : spread * (0.28 + 0.88 * Math.sqrt((idx + 0.5) / sortedClusters.length));
    const radius = Math.max(44, Math.sqrt(info.nodes.length) * 24);
    return {
      clusterId,
      info,
      x: Math.cos(angle) * dist,
      y: Math.sin(angle) * dist,
      radius,
    };
  });

  // Step 2: bounded collision relaxation on cluster centers (O(C^2) capped at <= 32 iterations)
  const C = clusterPlacement.length;
  if (C > 1 && C <= 600) {
    for (let iter = 0; iter < 24; iter++) {
      let moved = false;
      for (let i = 0; i < C; i++) {
        for (let j = i + 1; j < C; j++) {
          const a = clusterPlacement[i];
          const b = clusterPlacement[j];
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const dist = Math.hypot(dx, dy) || 0.01;
          const minDist = (a.radius + b.radius) * 1.18;
          if (dist < minDist) {
            const push = (minDist - dist) * 0.35;
            const ux = dx / dist;
            const uy = dy / dist;
            a.x -= ux * push;
            a.y -= uy * push;
            b.x += ux * push;
            b.y += uy * push;
            moved = true;
          }
        }
      }
      if (!moved) break;
    }
  }

  // Step 3: deterministic phyllotaxis placement inside each cluster (preserving prior coordinates!)
  const clusters: ClusterHalo[] = [];
  for (const c of clusterPlacement) {
    const list = c.info.nodes.sort((a, b) => a.id.localeCompare(b.id));
    const count = list.length;
    let sumX = 0;
    let sumY = 0;

    list.forEach((node, nIdx) => {
      const prior = previousPositions.get(node.id);
      if (prior) {
        positions.set(node.id, prior);
        sumX += prior.x;
        sumY += prior.y;
        return;
      }
      const r = count === 1 ? 0 : c.radius * 0.84 * Math.sqrt((nIdx + 0.45) / count);
      const theta = nIdx * goldenAngle + hash01(node.id) * 0.25;
      const x = c.x + Math.cos(theta) * r;
      const y = c.y + Math.sin(theta) * r;
      positions.set(node.id, { x, y });
      sumX += x;
      sumY += y;
    });

    clusters.push({
      id: c.clusterId,
      label: c.info.label,
      group: c.info.group,
      x: sumX / Math.max(1, count),
      y: sumY / Math.max(1, count),
      radius: c.radius * 1.12,
      count,
    });
  }

  return { positions, clusters };
}

self.onmessage = (ev: MessageEvent<{
  requestId: number;
  nodes: WeavexNode[];
  edges: WeavexEdge[];
  lod: LodLevel;
  previousPositions: Array<[string, { x: number; y: number }]>;
  expandedClusters: string[];
  selectedId: string | null;
}>) => {
  const { requestId, nodes, edges, lod, previousPositions, expandedClusters, selectedId } = ev.data;
  const prevMap = new Map(previousPositions);
  const expandedSet = new Set(expandedClusters);
  const view = buildHierarchicalGraph(nodes, edges, lod, expandedSet, selectedId);
  const { positions, clusters } = computeLayout(view.nodes, prevMap);
  const payload: WorkerViewResult = {
    requestId,
    lod,
    nodes: view.nodes,
    edges: view.edges,
    positions: [...positions.entries()],
    clusters,
    totalRawNodes: nodes.length,
    totalRawEdges: edges.length,
  };
  self.postMessage(payload);
};
