import type { ChangeFinding, ChangeReport, GraphPathItem, ThemeMode } from './types';

export type LiveImpactStatus = 'breaking' | 'uncertain' | 'safe' | 'no-impact' | 'none';
export type NodeRiskTier = 'breaking' | 'uncertain' | 'safe-changed' | 'safe-connected';
export type EdgeRiskTier = 'breaking' | 'uncertain' | 'safe';

export const RISK_PALETTE: Record<ThemeMode, Record<NodeRiskTier | 'dim', string>> = {
  dark: {
    breaking: '#bf616a',
    uncertain: '#ebcb8b',
    'safe-changed': '#a3be8c',
    'safe-connected': '#88c0d0',
    dim: '#3b4252',
  },
  light: {
    breaking: '#c2414c',
    uncertain: '#c4831a',
    'safe-changed': '#4b8045',
    'safe-connected': '#2c7a90',
    dim: '#cbd5e1',
  },
};

export interface NodeImpactEvidence {
  risk: NodeRiskTier;
  role: 'changed' | 'consumer' | 'affected';
  summary: string;
  reasons: string[];
  staleFields: string[];
  findings: ChangeFinding[];
  paths: string[][];
}

export interface LiveImpactModel {
  status: LiveImpactStatus;
  headline: string;
  detail: string;
  blocksStrictGuard: boolean;
  hasVisibleImpact: boolean;
  filesChanged: number;
  symbolsChanged: number;
  breakingCount: number;
  uncertainCount: number;
  nodeRisk: Map<string, NodeRiskTier>;
  fileRisk: Map<string, EdgeRiskTier>;
  changedNodeIds: Set<string>;
  impactedNodeIds: Set<string>;
  impactEdgeKeys: Map<string, EdgeRiskTier>;
  nodeEvidence: Map<string, NodeImpactEvidence>;
  removedNodes: Array<{ id: string; name: string; type: string; file?: string | null; line?: number | null }>;
}

const NODE_PRIORITY: Record<NodeRiskTier, number> = {
  'safe-connected': 1,
  'safe-changed': 2,
  uncertain: 3,
  breaking: 4,
};

const EDGE_PRIORITY: Record<EdgeRiskTier, number> = {
  safe: 1,
  uncertain: 2,
  breaking: 3,
};

function edgePairKey(a: string, b: string): string {
  return `${a}\0${b}`;
}

export function deriveLiveImpactModel(report: ChangeReport | null | undefined): LiveImpactModel {
  const empty: LiveImpactModel = {
    status: 'none',
    headline: 'Working tree matches HEAD',
    detail: 'Edit files in the repository to inspect live graph impact.',
    blocksStrictGuard: false,
    hasVisibleImpact: false,
    filesChanged: 0,
    symbolsChanged: 0,
    breakingCount: 0,
    uncertainCount: 0,
    nodeRisk: new Map(),
    fileRisk: new Map(),
    changedNodeIds: new Set(),
    impactedNodeIds: new Set(),
    impactEdgeKeys: new Map(),
    nodeEvidence: new Map(),
    removedNodes: [],
  };

  if (!report) return empty;

  const s = report.summary;
  const filesChanged = s?.filesChanged ?? 0;
  const symbolsChanged = s?.symbolsChanged ?? 0;
  const breakingCount = s?.breakingChanges ?? 0;
  const potentialBreakages = s?.potentialBreakages ?? 0;
  const findings = report.findings ?? [];
  const fileChanges = report.fileChanges ?? [];
  const contractDiffs = report.contractDiffs ?? [];
  const changedItems = report.changes ?? [];
  const affectedNodes = report.affectedNodes ?? [];
  const formattingOnlyCount = fileChanges.filter((fc) => fc.formattingOnly).length;

  if (filesChanged === 0 && symbolsChanged === 0 && findings.length === 0) {
    return empty;
  }

  // Comment-only or formatting-only edits or changes with zero symbol/contract impact
  // MUST show "No graph impact detected" and MUST NEVER turn the graph green.
  const hasBreakingContract = contractDiffs.some((cd) => cd.breaking);
  if (
    symbolsChanged === 0 &&
    findings.length === 0 &&
    affectedNodes.length === 0 &&
    !hasBreakingContract
  ) {
    return {
      ...empty,
      status: 'no-impact',
      headline: 'No graph impact detected',
      detail: formattingOnlyCount > 0
        ? `${formattingOnlyCount} comment or formatting-only file edit(s); no graph symbols or edges affected.`
        : `${filesChanged} file edit(s) did not alter any indexed graph symbols or connections.`,
      filesChanged,
    };
  }

  const nodeRisk = new Map<string, NodeRiskTier>();
  const fileRisk = new Map<string, EdgeRiskTier>();
  const changedNodeIds = new Set<string>();
  const impactedNodeIds = new Set<string>();
  const impactEdgeKeys = new Map<string, EdgeRiskTier>();
  const nodeEvidence = new Map<string, NodeImpactEvidence>();

  const setNodeRisk = (id: string, tier: NodeRiskTier) => {
    const prev = nodeRisk.get(id);
    if (!prev || NODE_PRIORITY[tier] > NODE_PRIORITY[prev]) {
      nodeRisk.set(id, tier);
    }
    impactedNodeIds.add(id);
  };

  const setEdgeRisk = (a: string, b: string, tier: EdgeRiskTier) => {
    for (const k of [edgePairKey(a, b), edgePairKey(b, a)]) {
      const prev = impactEdgeKeys.get(k);
      if (!prev || EDGE_PRIORITY[tier] > EDGE_PRIORITY[prev]) {
        impactEdgeKeys.set(k, tier);
      }
    }
  };

  const setFileRisk = (file: string | null | undefined, tier: EdgeRiskTier) => {
    if (!file) return;
    const prev = fileRisk.get(file);
    if (!prev || EDGE_PRIORITY[tier] > EDGE_PRIORITY[prev]) {
      fileRisk.set(file, tier);
    }
  };

  const ensureEvidence = (id: string, role: 'changed' | 'consumer' | 'affected'): NodeImpactEvidence => {
    let ev = nodeEvidence.get(id);
    if (!ev) {
      ev = {
        risk: 'safe-connected',
        role,
        summary: '',
        reasons: [],
        staleFields: [],
        findings: [],
        paths: [],
      };
      nodeEvidence.set(id, ev);
    }
    if (role === 'changed' || (role === 'consumer' && ev.role === 'affected')) {
      ev.role = role;
    }
    return ev;
  };

  const uncertainFindings = findings.filter(
    (f) => f.severity === 'MEDIUM' || ((f.severity === 'HIGH' || f.severity === 'CRITICAL') ? false : f.confidence === 'possible'),
  );
  const overallHasBreaking = breakingCount > 0 || hasBreakingContract;
  const overallHasUncertain = !overallHasBreaking && (potentialBreakages > 0 || uncertainFindings.length > 0);
  const status: LiveImpactStatus = overallHasBreaking
    ? 'breaking'
    : overallHasUncertain
      ? 'uncertain'
      : symbolsChanged > 0
        ? 'safe'
        : 'no-impact';

  if (status === 'no-impact') {
    return {
      ...empty,
      status: 'no-impact',
      headline: 'No graph impact detected',
      detail: `${filesChanged} file edit(s) with no changed symbols or graph impact.`,
      filesChanged,
    };
  }

  const defaultChangedTier: NodeRiskTier = status === 'breaking'
    ? 'breaking'
    : status === 'uncertain'
      ? 'uncertain'
      : 'safe-changed';

  for (const ch of changedItems) {
    if (!ch.nodeId) continue;
    changedNodeIds.add(ch.nodeId);
    setNodeRisk(ch.nodeId, defaultChangedTier);
    setFileRisk(ch.file, status === 'breaking' ? 'breaking' : status === 'uncertain' ? 'uncertain' : 'safe');
    const ev = ensureEvidence(ch.nodeId, 'changed');
    ev.reasons.push(`${ch.status} ${ch.type ?? 'symbol'} in WORKTREE${ch.file ? ` (${ch.file})` : ''}`);
  }
  for (const nid of report.graphDiff?.addedNodeIds ?? []) {
    changedNodeIds.add(nid);
    setNodeRisk(nid, defaultChangedTier);
  }
  for (const nid of report.graphDiff?.modifiedNodeIds ?? []) {
    changedNodeIds.add(nid);
    setNodeRisk(nid, defaultChangedTier);
  }

  for (const f of findings) {
    const isBreaking = f.severity === 'CRITICAL' || f.severity === 'HIGH';
    const isUncertain = f.severity === 'MEDIUM' || f.confidence === 'possible';
    const nodeTier: NodeRiskTier = isBreaking ? 'breaking' : isUncertain ? 'uncertain' : 'safe-connected';
    const edgeTier: EdgeRiskTier = isBreaking ? 'breaking' : isUncertain ? 'uncertain' : 'safe';

    setFileRisk(f.location?.file, edgeTier);

    for (const nid of f.nodeIds ?? []) {
      changedNodeIds.add(nid);
      setNodeRisk(nid, isBreaking ? 'breaking' : isUncertain ? 'uncertain' : 'safe-changed');
      const ev = ensureEvidence(nid, 'changed');
      if (!ev.findings.some((x) => x.id === f.id)) ev.findings.push(f);
      if (f.explanation && !ev.reasons.includes(f.explanation)) ev.reasons.push(f.explanation);
    }

    for (const c of f.affectedConsumers ?? []) {
      if (!c.nodeId) continue;
      setNodeRisk(c.nodeId, nodeTier);
      setFileRisk(c.file, edgeTier);
      const ev = ensureEvidence(c.nodeId, 'consumer');
      if (!ev.findings.some((x) => x.id === f.id)) ev.findings.push(f);
      for (const sf of c.staleFields ?? []) {
        if (!ev.staleFields.includes(sf)) ev.staleFields.push(sf);
      }
      if (f.explanation && !ev.reasons.includes(f.explanation)) ev.reasons.push(f.explanation);
      for (const srcId of f.nodeIds ?? []) {
        setEdgeRisk(srcId, c.nodeId, edgeTier);
      }
    }

    for (const rawPath of f.paths ?? []) {
      const pathArr = Array.isArray(rawPath) ? rawPath : (rawPath as GraphPathItem).path ?? [];
      if (pathArr.length < 2) continue;
      for (let i = 0; i < pathArr.length; i++) {
        const pid = pathArr[i];
        setNodeRisk(pid, i === 0 && changedNodeIds.has(pid) ? (isBreaking ? 'breaking' : isUncertain ? 'uncertain' : 'safe-changed') : nodeTier);
        const ev = ensureEvidence(pid, changedNodeIds.has(pid) ? 'changed' : 'affected');
        if (!ev.paths.some((p) => p.join('\0') === pathArr.join('\0'))) ev.paths.push(pathArr);
        if (!ev.findings.some((x) => x.id === f.id)) ev.findings.push(f);
        if (i + 1 < pathArr.length) setEdgeRisk(pid, pathArr[i + 1], edgeTier);
      }
    }
  }

  for (const cd of contractDiffs) {
    if (!cd.breaking && cd.status === 'unchanged') continue;
    const edgeTier: EdgeRiskTier = cd.breaking ? 'breaking' : 'uncertain';
    const nodeTier: NodeRiskTier = cd.breaking ? 'breaking' : 'uncertain';
    if (cd.endpointId) {
      setNodeRisk(cd.endpointId, nodeTier);
      changedNodeIds.add(cd.endpointId);
    }
    for (const c of cd.consumers ?? []) {
      if (!c.consumerId) continue;
      const cTier: NodeRiskTier = cd.breaking && !c.safe ? 'breaking' : 'safe-connected';
      setNodeRisk(c.consumerId, cTier);
      setFileRisk(c.file, cd.breaking && !c.safe ? 'breaking' : 'safe');
      if (cd.endpointId) setEdgeRisk(cd.endpointId, c.consumerId, cd.breaking && !c.safe ? 'breaking' : edgeTier);
      const ev = ensureEvidence(c.consumerId, 'consumer');
      for (const sf of c.staleFields ?? []) {
        if (!ev.staleFields.includes(sf)) ev.staleFields.push(sf);
      }
    }
  }

  for (const rawPath of report.paths ?? []) {
    const pathArr = Array.isArray(rawPath) ? rawPath : rawPath.path ?? [];
    if (pathArr.length < 2) continue;
    const originRisk = nodeRisk.get(pathArr[0]);
    const pathEdgeTier: EdgeRiskTier = originRisk === 'breaking'
      ? 'breaking'
      : originRisk === 'uncertain'
        ? 'uncertain'
        : 'safe';
    const pathNodeTier: NodeRiskTier = originRisk === 'breaking'
      ? 'breaking'
      : originRisk === 'uncertain'
        ? 'uncertain'
        : 'safe-connected';

    for (let i = 0; i < pathArr.length; i++) {
      const pid = pathArr[i];
      if (!nodeRisk.has(pid)) setNodeRisk(pid, pathNodeTier);
      const ev = ensureEvidence(pid, changedNodeIds.has(pid) ? 'changed' : 'affected');
      if (!ev.paths.some((p) => p.join('\0') === pathArr.join('\0'))) ev.paths.push(pathArr);
      if (i + 1 < pathArr.length) setEdgeRisk(pid, pathArr[i + 1], pathEdgeTier);
    }
  }

  for (const an of affectedNodes) {
    if (!nodeRisk.has(an.id)) {
      setNodeRisk(an.id, status === 'breaking' ? 'uncertain' : status === 'uncertain' ? 'uncertain' : 'safe-connected');
    }
    setFileRisk(an.file, status === 'safe' ? 'safe' : 'uncertain');
    const ev = ensureEvidence(an.id, 'affected');
    if (ev.reasons.length === 0) {
      ev.reasons.push('Downstream symbol connected to the live change.');
    }
  }

  // Finalize per-node risk badge + human-readable summary
  for (const [id, ev] of nodeEvidence) {
    ev.risk = nodeRisk.get(id) ?? 'safe-connected';
    ev.summary = ev.risk === 'breaking'
      ? 'Breaking change (blocks strict guard)'
      : ev.risk === 'uncertain'
        ? 'Uncertain / potential impact'
        : ev.risk === 'safe-changed'
          ? 'Changed symbol (no breaking changes detected)'
          : 'Connected surface (no breaking changes detected)';
  }

  const uncertainCount = potentialBreakages || (status === 'uncertain' ? Math.max(1, uncertainFindings.length) : 0);
  const headline = status === 'breaking'
    ? `Breaking change detected (${breakingCount} finding${breakingCount === 1 ? '' : 's'})`
    : status === 'uncertain'
      ? `Potential impact or uncertain checks (${uncertainCount})`
      : 'No breaking changes detected';

  const detail = status === 'breaking'
    ? `Strict guard blocks this change. ${impactedNodeIds.size} node(s) in the affected path.`
    : status === 'uncertain'
      ? `${symbolsChanged} symbol(s) changed with unverified or uncertain downstream references.`
      : `${symbolsChanged} symbol change(s) checked against ${affectedNodes.length} downstream node(s); no breaking contracts found.`;

  return {
    status,
    headline,
    detail,
    blocksStrictGuard: status === 'breaking',
    hasVisibleImpact: true,
    filesChanged,
    symbolsChanged,
    breakingCount,
    uncertainCount,
    nodeRisk,
    fileRisk,
    changedNodeIds,
    impactedNodeIds,
    impactEdgeKeys,
    nodeEvidence,
    removedNodes: report.graphDiff?.removedNodes ?? [],
  };
}
