import type { WeavexNode } from './types';
import { groupForNode } from './palette';

export interface ClusterHalo {
  id: string;
  label: string;
  group: string;
  x: number;
  y: number;
  radius: number;
  count: number;
}

/** Stable deterministic hash in [0, 1). */
function hash01(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 100000) / 100000;
}

function clusterKeyForNode(node: WeavexNode): { id: string; label: string; group: string } {
  const group = groupForNode(node);
  if (node.file) {
    const parts = node.file.split('/');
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
 * Compute a deterministic, Graphify-inspired organic clustered layout.
 * Preserves existing node positions during incremental live updates so nothing jumps.
 * Zero infinite force simulation — runs in O(N log N) for 50k+ nodes.
 */
export function computeOrganicLayout(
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

  // Group-based angular sectors so architectural layers naturally separate
  const groupOrder = ['structure', 'frontend', 'backend', 'data', 'async', 'infra', 'language', 'testing', 'docs'];
  const sortedClusters = [...clusterMembers.entries()].sort((a, b) => {
    const ga = groupOrder.indexOf(a[1].group);
    const gb = groupOrder.indexOf(b[1].group);
    return (ga === -1 ? 99 : ga) - (gb === -1 ? 99 : gb) || b[1].nodes.length - a[1].nodes.length || a[0].localeCompare(b[0]);
  });

  const totalNodes = Math.max(1, nodes.length);
  const spread = Math.max(180, Math.sqrt(totalNodes) * 28);
  const clusters: ClusterHalo[] = [];

  // Place clusters along a golden-angle spiral weighted by architectural sector
  const goldenAngle = 2.399963229728653;
  sortedClusters.forEach(([clusterId, info], idx) => {
    const gIdx = Math.max(0, groupOrder.indexOf(info.group));
    const sectorAngle = (gIdx / groupOrder.length) * Math.PI * 2;
    const localJitter = (hash01(clusterId) - 0.5) * 0.7;
    const angle = idx === 0 ? 0 : sectorAngle + localJitter + Math.floor(idx / 3) * goldenAngle * 0.18;
    const dist = idx === 0 ? 0 : spread * (0.28 + 0.72 * Math.sqrt((idx + 0.5) / sortedClusters.length));
    const cx = Math.cos(angle) * dist;
    const cy = Math.sin(angle) * dist;
    const count = info.nodes.length;
    const radius = Math.max(26, Math.sqrt(count) * 14);

    // Arrange nodes inside the cluster using a deterministic Fermat (phyllotaxis) spiral
    let sumX = 0;
    let sumY = 0;
    info.nodes.sort((a, b) => a.id.localeCompare(b.id));
    info.nodes.forEach((node, nIdx) => {
      const prior = previousPositions.get(node.id);
      if (prior) {
        positions.set(node.id, prior);
        sumX += prior.x;
        sumY += prior.y;
        return;
      }
      const r = count === 1 ? 0 : radius * 0.85 * Math.sqrt((nIdx + 0.5) / count);
      const theta = nIdx * goldenAngle + hash01(node.id) * 0.25;
      const x = cx + Math.cos(theta) * r;
      const y = cy + Math.sin(theta) * r;
      positions.set(node.id, { x, y });
      sumX += x;
      sumY += y;
    });

    clusters.push({
      id: clusterId,
      label: info.label,
      group: info.group,
      x: sumX / Math.max(1, count),
      y: sumY / Math.max(1, count),
      radius: radius * 1.15,
      count,
    });
  });

  return { positions, clusters };
}
