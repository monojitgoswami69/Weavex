export interface EvidenceItem {
  detector?: string;
  provenance?: string;
  file?: string;
  line?: number;
  column?: number;
  method?: string;
  confidence?: string;
  detail?: string;
}

/** Execution context of a file (CONTRACT §3). Missing means "unknown — treat as production". */
export interface NodeContext {
  category: string;
  runtime?: string;
}

export interface WeavexNode {
  id: string;
  name: string;
  type: string;
  kind?: string;
  role?: string;
  file?: string;
  line?: number;
  endLine?: number;
  className?: string;
  method?: string;
  path?: string;
  signature?: string;
  params?: string[];
  returnType?: string;
  docstring?: string;
  tags?: string[];
  metadata?: Record<string, unknown>;
}

export interface WeavexEdge {
  source: string;
  target: string;
  label: string;
  provenance: string;
  detector?: string;
  file?: string;
  line?: number;
  confidence?: string;
  metadata?: Record<string, unknown>;
  evidence?: EvidenceItem[];
}

export interface GraphStats {
  nodeCount: number;
  edgeCount: number;
  fileCount: number;
  unresolvedCount: number;
  nodesByType: Record<string, number>;
  edgesByLabel: Record<string, number>;
  edgesByProvenance: Record<string, number>;
}

export interface GraphResponse {
  revision: string;
  version?: number;
  mode?: 'full' | 'delta';
  schemaVersion: number;
  pipelineVersion: number | null;
  phase: string;
  nodes: WeavexNode[];
  edges: WeavexEdge[];
  stats: GraphStats | null;
  unresolvedCount: number;
  unresolved: Array<Record<string, unknown>>;
  diagnostics: Array<Record<string, unknown> | string>;
  detectors: Record<string, unknown> | null;
  analysis?: {
    mode?: string;
    semanticSkipped?: boolean;
    engines?: Record<string, string>;
    fallbackReasons?: string[];
  } | null;
  fileCount: number;
}

export interface GraphDeltaPayload {
  version: number;
  baseVersion: number;
  revision: string;
  phase: string;
  updatedAt: string;
  stats: GraphStats | null;
  unresolvedCount: number;
  addedNodes: WeavexNode[];
  updatedNodes: WeavexNode[];
  removedNodeIds: string[];
  addedEdges: WeavexEdge[];
  removedEdges: Array<{ source: string; target: string; label: string }>;
}

export interface RevisionMeta {
  revision: string;
  sha?: string;
  shortSha?: string;
  message?: string;
  author?: string;
  timestamp?: string;
  createdAt?: string;
  updatedAt?: string;
  nodeCount?: number | null;
  edgeCount?: number | null;
  fileCount?: number | null;
  unresolvedCount?: number | null;
  schemaVersion?: number;
}

export interface ChangeFinding {
  id: string;
  category: string;
  severity: 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW' | 'INFO';
  confidence: string;
  title: string;
  explanation: string;
  location?: { file?: string | null; line?: number | null } | null;
  nodeIds?: string[];
  affectedConsumers?: Array<{
    nodeId?: string;
    name?: string;
    file?: string | null;
    line?: number | null;
    relation?: string;
    crossService?: boolean;
    application?: string | null;
    staleFields?: string[];
  }>;
  paths?: string[][];
  suggestedRemediation?: string;
  before?: unknown;
  after?: unknown;
}

export interface ContractDiff {
  endpointId?: string;
  method?: string;
  path?: string;
  status: string;
  breaking: boolean;
  removedFields?: string[];
  addedFields?: string[];
  renamedHints?: Array<{ from: string; to: string }>;
  consumers?: Array<{
    consumerId?: string;
    consumerName?: string;
    file?: string | null;
    line?: number | null;
    readsFields?: string[];
    staleFields?: string[];
    safe?: boolean;
  }>;
}

export interface AffectedTestItem {
  file: string;
  runner: string;
  reasons: string[];
  nodeIds?: string[];
  direct?: boolean;
  command?: string;
}

export interface ChangeReport {
  version: number;
  base: string;
  target: string;
  summary: {
    filesChanged: number;
    filesAdded?: number;
    filesRemoved?: number;
    filesModified?: number;
    filesRenamed?: number;
    symbolsChanged: number;
    symbolsAdded?: number;
    symbolsRemoved?: number;
    symbolsModified?: number;
    symbolsRenamed?: number;
    affectedNodes: number;
    affectedServices: number;
    breakingChanges: number;
    potentialBreakages?: number;
    affectedTests: number;
  };
  fileChanges?: Array<{ status: string; file: string; previousFile?: string; formattingOnly?: boolean }>;
  changes?: Array<{ status: string; nodeId?: string; name?: string; type?: string; file?: string; line?: number | null }>;
  contractDiffs?: ContractDiff[];
  findings: ChangeFinding[];
  affectedNodes?: Array<{ id: string; name: string; type: string; file?: string | null; line?: number | null }>;
  affectedServices?: Array<{ id: string; name: string }>;
  affectedTests?: {
    totalFiles: number;
    tests: AffectedTestItem[];
    commands: Array<string | { runner: string; command: string; files?: string[] }>;
    summary?: string;
  };
  paths?: string[][];
  graphDiff?: {
    addedNodeIds?: string[];
    removedNodeIds?: string[];
    modifiedNodeIds?: string[];
    removedNodes?: Array<{ id: string; name: string; type: string; file?: string | null; line?: number | null }>;
  };
}

export interface ImpactResult {
  id: string;
  name: string;
  type: string;
  file: string | null;
  line: number | null;
  hops: number;
  direct?: boolean;
  confidence?: 'definite' | 'possible';
  isTest: boolean;
  path: string[];
  relations: Array<{ from: string; to: string; label: string; provenance: string; evidence?: EvidenceItem | null }>;
  // Added by the Phase 9 server change (CONTRACT §5). Older servers omit them:
  // missing `context` means production and missing `application` means unknown owner.
  context?: NodeContext | null;
  application?: string | null;
  crossService?: boolean;
}

export interface NodeDetailResponse {
  node: WeavexNode;
  nodeMeta: { group: string; lod: number; label: string };
  dependencies: Array<{ edge: WeavexEdge; node: WeavexNode; edgeMeta: { group: string; impactDirection: string; description: string } }>;
  dependents: Array<{ edge: WeavexEdge; node: WeavexNode; edgeMeta: { group: string; impactDirection: string; description: string } }>;
}

export interface DiffResponse {
  from: string;
  to: string;
  summary: {
    addedNodes: number;
    removedNodes: number;
    changedNodes: number;
    renamedNodes?: number;
    addedEdges: number;
    removedEdges: number;
    truncated?: boolean;
  };
  addedNodes: WeavexNode[];
  removedNodes: WeavexNode[];
  changedNodes: Array<{ id: string; node: WeavexNode; changes: string[] }>;
  renamedNodes?: Array<{ fromId: string; toId: string; fromName: string; toName: string; file?: string; confidence?: string }>;
  addedEdges: WeavexEdge[];
  removedEdges: WeavexEdge[];
}

export interface AssistantResponse {
  configured: boolean;
  mode: string;
  answer: string;
  providerError?: string;
  nodes?: Array<{ id: string; name: string; type: string; file?: string | null; line?: number | null }>;
  highlightIds?: string[];
  highlightPath?: string[];
  focusNodeId?: string | null;
  toolCalls?: Array<{ name: string; args: Record<string, unknown>; resultCount?: number | null; error?: string }>;
}

export type ThemeMode = 'dark' | 'light';
export type LodLevel = 'overview' | 'architecture' | 'modules' | 'symbols' | 'all';

/** What node fill colour encodes. Zone glow always encodes the service regardless of this mode. */
export type ColorMode = 'type' | 'service' | 'subsystem' | 'impact';

/** Blast-radius scope: `production` excludes test, fixture, mock, script, build, CI, migration and config code. */
export type ImpactScope = 'production' | 'all';
