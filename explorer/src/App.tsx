import { useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent } from 'react';
import { createPortal } from 'react-dom';
import {
  Search, Sun, Moon, Map as MapIcon, PanelRight, Cloud, Maximize2, ZoomIn, ZoomOut,
  RotateCcw, Focus, GitCompare, X, Layers,
  Eye, EyeOff, Crosshair, Filter, Palette, ChevronRight,
  AlertTriangle, History, ChevronLeft, FlaskConical, CheckCircle2, Activity, Info,
} from 'lucide-react';
import GraphView, { type ExplorerWorkerApi, type GraphStatsPayload } from './GraphView';
import { GROUP_COLORS, GROUP_SHAPE, groupForNode, serviceColors, type NodeShape } from './palette';
import { appRoleLabel, appTechLabel } from './services';
import { deriveLiveImpactModel, RISK_PALETTE } from './impactRisk';
import { RepositoryTree } from './components/RepositoryTree';
import { RevisionPicker } from './components/RevisionPicker';
import type { MembersResponse, ServiceDetailResponse, ServiceInfo } from './protocol';
import type {
  ChangeFinding, ChangeReport, ColorMode, DiffResponse, GraphDeltaPayload, GraphResponse,
  LodLevel, NodeContext, NodeDetailResponse, WeavexNode, RevisionMeta, ThemeMode,
} from './types';

function applyGraphDelta(prev: GraphResponse, delta: GraphDeltaPayload): GraphResponse {
  const nodeMap = new Map(prev.nodes.map(n => [n.id, n]));
  for (const id of delta.removedNodeIds) nodeMap.delete(id);
  for (const n of delta.addedNodes) nodeMap.set(n.id, n);
  for (const n of delta.updatedNodes) nodeMap.set(n.id, n);

  const edgeKey = (e: { source: string; target: string; label: string }) => `${e.source}\0${e.target}\0${e.label}`;
  const edgeMap = new Map(prev.edges.map(e => [edgeKey(e), e]));
  for (const e of delta.removedEdges) edgeMap.delete(edgeKey(e));
  for (const e of delta.addedEdges) edgeMap.set(edgeKey(e), e);

  return {
    ...prev,
    version: delta.version,
    phase: delta.phase,
    nodes: [...nodeMap.values()],
    edges: [...edgeMap.values()],
    stats: delta.stats ?? prev.stats,
    fileCount: delta.stats?.fileCount ?? prev.fileCount,
    unresolvedCount: delta.unresolvedCount ?? prev.unresolvedCount,
  };
}

function clampWidth(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

function ShapeMark({ shape, color }: { shape: NodeShape; color: string }) {
  return (
    <svg width="11" height="11" viewBox="0 0 12 12" aria-hidden="true" style={{ flexShrink: 0 }}>
      {shape === 'square' && <rect x="2" y="2" width="8" height="8" rx="1.2" fill={color} />}
      {shape === 'diamond' && <polygon points="6,1 11,6 6,11 1,6" fill={color} />}
      {shape === 'hexagon' && <polygon points="6,1 10.5,3.5 10.5,8.5 6,11 1.5,8.5 1.5,3.5" fill={color} />}
      {shape === 'triangle' && <polygon points="6,1.5 11,10.5 1,10.5" fill={color} />}
      {shape === 'pentagon' && <polygon points="6,1 11,4.8 9,10.5 3,10.5 1,4.8" fill={color} />}
      {shape === 'ring' && <circle cx="6" cy="6" r="4" fill="none" stroke={color} strokeWidth="2.2" />}
      {shape === 'wedge' && <rect x="1.2" y="3" width="9.6" height="6" rx="3" fill={color} />}
      {shape === 'octagon' && <polygon points="4,1.2 8,1.2 10.8,4 10.8,8 8,10.8 4,10.8 1.2,8 1.2,4" fill={color} />}
      {(shape === 'circle' || !['square', 'diamond', 'hexagon', 'triangle', 'pentagon', 'ring', 'wedge', 'octagon'].includes(shape)) && (
        <circle cx="6" cy="6" r="4.4" fill={color} />
      )}
    </svg>
  );
}

function extractNodeAttributes(node: WeavexNode): Array<{ label: string; value: string }> {
  const attrs: Array<{ label: string; value: string }> = [];
  const meta = node.metadata ?? {};
  const add = (label: string, val: unknown) => {
    if (val === undefined || val === null || val === '') return;
    if (typeof val === 'boolean') {
      if (val) attrs.push({ label, value: 'yes' });
      return;
    }
    if (typeof val === 'number') {
      attrs.push({ label, value: String(val) });
      return;
    }
    if (typeof val === 'string') {
      attrs.push({ label, value: val });
      return;
    }
    if (Array.isArray(val) && val.length > 0 && val.length <= 6 && val.every((v) => typeof v === 'string' || typeof v === 'number')) {
      attrs.push({ label, value: val.join(', ') });
    }
  };

  if (node.role && node.role !== node.type && node.role !== node.kind) add('Role', node.role);
  if (node.className) add('Class', node.className);
  add('Visibility', meta.visibility ?? meta.access);
  if (meta.exported === true) attrs.push({ label: 'Exported', value: 'yes' });
  if (meta.isAsync === true || meta.async === true) attrs.push({ label: 'Async', value: 'yes' });
  add('Complexity', meta.complexity ?? meta.cyclomaticComplexity);
  add('Lines', meta.loc ?? meta.lineCount ?? (node.line && node.endLine && node.endLine >= node.line ? node.endLine - node.line + 1 : undefined));
  add('Framework', meta.framework);
  add('Language', meta.language);
  add('Table', meta.table ?? meta.collection ?? meta.model);
  add('Tags', node.tags);
  return attrs;
}

export default function App() {
  const [theme, setTheme] = useState<ThemeMode>(() =>
    (localStorage.getItem('weavex-theme') as ThemeMode) || 'light');
  const [graph, setGraph] = useState<GraphResponse | null>(null);
  const [deltaSignal, setDeltaSignal] = useState(0);
  const [lastDelta, setLastDelta] = useState<GraphDeltaPayload | null>(null);
  const [revisions, setRevisions] = useState<RevisionMeta[]>([]);
  const [activeRevision, setActiveRevision] = useState('WORKTREE');
  const [compareRevision, setCompareRevision] = useState<string>('');
  const [diff, setDiff] = useState<DiffResponse | null>(null);
  const [changeReport, setChangeReport] = useState<ChangeReport | null>(null);
  const [liveImpactMode, setLiveImpactMode] = useState(false);
  const [radarTestsOpen, setRadarTestsOpen] = useState(false);
  const [timelineOpen, setTimelineOpen] = useState(false);
  const [hoveredRevPill, setHoveredRevPill] = useState<{ rev: RevisionMeta; x: number; top: number } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [syncState, setSyncState] = useState<'connected' | 'updating' | 'offline'>('offline');

  const [lod, setLod] = useState<LodLevel>('architecture');
  const [colorMode, setColorMode] = useState<ColorMode>('service');
  const autoDefaultsPicked = useRef(false);
  const [expandedClusters, setExpandedClusters] = useState<string[]>([]);
  const [services, setServices] = useState<ServiceInfo[]>([]);
  const [isolatedService, setIsolatedService] = useState<string | null>(null);
  const [collapsedServices, setCollapsedServices] = useState<string[]>([]);
  const [hiddenServices, setHiddenServices] = useState<string[]>([]);
  const [viewStats, setViewStats] = useState<GraphStatsPayload | null>(null);

  const [enabledGroups, setEnabledGroups] = useState<Set<string>>(
    () => new Set(Object.keys(GROUP_COLORS)));
  const [enabledEdgeLabels, setEnabledEdgeLabels] = useState<Set<string> | null>(null);

  const [leftOpen, setLeftOpen] = useState<boolean>(() =>
    (typeof window !== 'undefined' ? window.innerWidth > 900 : true));
  const [rightOpen, setRightOpen] = useState(false);
  const [leftWidth, setLeftWidth] = useState<number>(() => {
    const saved = Number(localStorage.getItem('weavex-left-w'));
    return Number.isFinite(saved) && saved >= 230 && saved <= 480 ? saved : 296;
  });
  const [rightWidth, setRightWidth] = useState<number>(() => {
    const saved = Number(localStorage.getItem('weavex-right-w'));
    return Number.isFinite(saved) && saved >= 280 && saved <= 520 ? saved : 348;
  });
  const [resizingSide, setResizingSide] = useState<'left' | 'right' | null>(null);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [nodeDetail, setNodeDetail] = useState<NodeDetailResponse | null>(null);
  const [selectedRemovedNotice, setSelectedRemovedNotice] = useState(false);
  const [selectedServiceId, setSelectedServiceId] = useState<string | null>(null);
  const [serviceDetail, setServiceDetail] = useState<ServiceDetailResponse | null>(null);
  const [selectedEdge, setSelectedEdge] = useState<{ source: string; target: string; count: number; labels: string[] } | null>(null);
  const [edgeMembers, setEdgeMembers] = useState<MembersResponse | null>(null);

  const [focusMode, setFocusMode] = useState(false);
  const [highlightIds, setHighlightIds] = useState<string[]>([]);
  const [highlightPath, setHighlightPath] = useState<string[]>([]);

  const [search, setSearch] = useState('');
  const [searchFocused, setSearchFocused] = useState(false);

  const graphRef = useRef<GraphResponse | null>(null);
  const activeRevisionRef = useRef(activeRevision);
  const requestId = useRef(0);
  const publish = (next: GraphResponse, delta: GraphDeltaPayload | null = null) => {
    graphRef.current = next;
    if (delta) {
      setLastDelta(delta);
      setDeltaSignal(s => s + 1);
    } else {
      setLastDelta(null);
    }
    setGraph(next);
  };
  activeRevisionRef.current = activeRevision;

  const graphApiRef = useRef<ExplorerWorkerApi | null>(null);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem('weavex-theme', theme);
  }, [theme]);

  useEffect(() => {
    localStorage.setItem('weavex-left-w', String(leftWidth));
  }, [leftWidth]);

  useEffect(() => {
    localStorage.setItem('weavex-right-w', String(rightWidth));
  }, [rightWidth]);

  const startResize = (side: 'left' | 'right') => (e: ReactMouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = side === 'left' ? leftWidth : rightWidth;
    setResizingSide(side);
    const onMove = (ev: MouseEvent) => {
      const dx = ev.clientX - startX;
      if (side === 'left') setLeftWidth(clampWidth(startWidth + dx, 230, 480));
      else setRightWidth(clampWidth(startWidth - dx, 280, 520));
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      document.body.style.cursor = '';
      setResizingSide(null);
    };
    document.body.style.cursor = 'col-resize';
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const loadGraph = async (rev: string) => {
    const id = ++requestId.current;
    const startingGraph = graphRef.current;
    setLoading(true);
    setError(null);
    try {
      const resp = await fetch(`/api/graph?revision=${encodeURIComponent(rev)}`);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data: GraphResponse = await resp.json();
      if (id !== requestId.current || activeRevisionRef.current !== rev) return;
      const current = graphRef.current;
      if (current !== startingGraph && current?.revision === rev && (current.version ?? 0) >= (data.version ?? 0)) return;
      publish(data, null);
      if (!autoDefaultsPicked.current) {
        const appCount = data.nodes.filter(n => n.type === 'application').length;
        setColorMode(appCount > 1 ? 'service' : 'type');
        setLod(data.nodes.length > 15000 ? 'overview' : data.nodes.length > 900 ? 'architecture' : 'all');
        autoDefaultsPicked.current = true;
      }
    } catch (e) {
      if (id === requestId.current) setError(e instanceof Error ? e.message : 'Failed to load graph');
    } finally {
      if (id === requestId.current) setLoading(false);
    }
  };

  const loadRevisions = async () => {
    try {
      const resp = await fetch('/api/revisions');
      if (resp.ok) {
        const data = await resp.json();
        setRevisions(data.revisions ?? []);
      }
    } catch {}
  };

  useEffect(() => {
    loadRevisions();
    loadGraph(activeRevision);
  }, [activeRevision]);

  // Live SSE synchronization with versioned incremental graph deltas
  useEffect(() => {
    const es = new EventSource('/api/events');
    es.addEventListener('connected', async (ev) => {
      setSyncState('connected');
      try {
        const payload = JSON.parse((ev as MessageEvent).data);
        if (payload.changeReport && activeRevisionRef.current === 'WORKTREE') {
          setChangeReport(payload.changeReport as ChangeReport);
        }
        const cur = graphRef.current;
        if (activeRevisionRef.current !== 'WORKTREE' || cur?.revision !== 'WORKTREE') return;
        if (payload.version < (cur.version ?? 0)) {
          await loadGraph('WORKTREE');
        } else if (payload.version > (cur.version ?? 0)) {
          const generation = requestId.current;
          const resp = await fetch(`/api/graph?revision=WORKTREE&sinceVersion=${cur.version ?? 0}`);
          if (!resp.ok) throw new Error('Could not recover graph');
          const patch = await resp.json();
          if (generation !== requestId.current || graphRef.current !== cur ||
              activeRevisionRef.current !== 'WORKTREE' || patch.version <= (cur.version ?? 0)) return;
          if (patch.mode !== 'delta') publish(patch, null);
          else if (patch.baseVersion === cur.version) publish(applyGraphDelta(cur, patch), patch);
          else await loadGraph('WORKTREE');
        }
      } catch {}
    });

    es.addEventListener('graph-status', (ev) => {
      try {
        const payload = JSON.parse((ev as MessageEvent).data);
        setSyncState(payload.phase === 'structural' ? 'updating' : 'connected');
      } catch {}
    });

    es.addEventListener('graph-delta', (ev) => {
      try {
        const delta: GraphDeltaPayload = JSON.parse((ev as MessageEvent).data);
        setSyncState('connected');
        if (activeRevisionRef.current !== 'WORKTREE') return;
        const prev = graphRef.current;
        if (!prev || prev.revision !== 'WORKTREE') return;
        if (delta.version <= (prev.version ?? 0)) return;
        if (delta.baseVersion !== prev.version) {
          void loadGraph('WORKTREE');
          return;
        }
        publish(applyGraphDelta(prev, delta), delta);
        loadRevisions();
      } catch {}
    });

    es.addEventListener('graph-update', (ev) => {
      try {
        const payload = JSON.parse((ev as MessageEvent).data);
        setSyncState(payload.phase === 'structural' ? 'updating' : 'connected');
        if (activeRevisionRef.current === 'WORKTREE' && payload.phase !== 'structural') {
          const curVer = graphRef.current?.version;
          if (graphRef.current?.revision === 'WORKTREE' && (!curVer || payload.version > curVer)) {
            loadGraph('WORKTREE');
            loadRevisions();
          }
        }
      } catch {}
    });

    es.addEventListener('change-report', (ev) => {
      try {
        const payload = JSON.parse((ev as MessageEvent).data);
        if (activeRevisionRef.current !== 'WORKTREE') return;
        const rep = payload?.report as ChangeReport | undefined;
        if (!rep) return;
        setChangeReport(rep);
        const empty = (rep.summary?.filesChanged ?? 0) === 0 && (rep.summary?.symbolsChanged ?? 0) === 0 && (rep.findings?.length ?? 0) === 0;
        if (empty) setRadarTestsOpen(false);
      } catch {}
    });

    es.onerror = () => setSyncState('offline');
    return () => es.close();
  }, []);

  // Load selected node detail and refresh automatically on live sync (`graph?.version`)
  useEffect(() => {
    setSelectedRemovedNotice(false);
    if (!selectedId) {
      setNodeDetail(null);
      return;
    }
    setSelectedEdge(null);
    setEdgeMembers(null);
    if (selectedId.startsWith('sec:') || selectedId.startsWith('agg:') || selectedId.startsWith('hub:')) {
      return;
    }
    if (graph && !graph.nodes.some(n => n.id === selectedId)) {
      setNodeDetail(null);
      setSelectedRemovedNotice(true);
      return;
    }
    fetch(`/api/node?id=${encodeURIComponent(selectedId)}&revision=${encodeURIComponent(activeRevision)}`)
      .then(r => (r.ok ? r.json() : null))
      .then(data => {
        setNodeDetail(data);
        if (!data) setSelectedRemovedNotice(true);
      })
      .catch(() => setNodeDetail(null));
  }, [selectedId, activeRevision, graph?.version]);

  // Fetch service details when an application is selected in navigator
  useEffect(() => {
    if (!selectedServiceId || !graphApiRef.current) {
      setServiceDetail(null);
      return;
    }
    graphApiRef.current.requestServiceDetail(selectedServiceId)
      .then(setServiceDetail)
      .catch(() => setServiceDetail(null));
  }, [selectedServiceId, graph?.version]);

  // Fetch edge bundle members when a canvas edge is clicked
  useEffect(() => {
    if (!selectedEdge || !graphApiRef.current) {
      setEdgeMembers(null);
      return;
    }
    setRightOpen(true);
    graphApiRef.current.requestMembers(selectedEdge.source, selectedEdge.target, 120)
      .then(setEdgeMembers)
      .catch(() => setEdgeMembers(null));
  }, [selectedEdge]);

  useEffect(() => {
    if (!compareRevision || compareRevision === activeRevision) {
      setDiff(null);
    } else {
      fetch(`/api/diff?from=${encodeURIComponent(compareRevision)}&to=${encodeURIComponent(activeRevision)}&limit=5000`)
        .then(r => (r.ok ? r.json() : null))
        .then(data => setDiff(data))
        .catch(() => setDiff(null));
    }
    const baseRev = compareRevision && compareRevision !== activeRevision ? compareRevision : (activeRevision === 'WORKTREE' ? 'HEAD' : '');
    if (!baseRev) {
      setChangeReport(null);
      return;
    }
    fetch(`/api/changes?base=${encodeURIComponent(baseRev)}&target=${encodeURIComponent(activeRevision)}`)
      .then(r => (r.ok ? r.json() : null))
      .then((data: ChangeReport | null) => {
        setChangeReport(data);
        if (data && ((data.summary?.filesChanged ?? 0) === 0 && (data.summary?.symbolsChanged ?? 0) === 0 && (data.findings?.length ?? 0) === 0)) {
          setRadarTestsOpen(false);
        }
      })
      .catch(() => {});
  }, [compareRevision, activeRevision, graph?.version]);

  const liveImpact = useMemo(
    () => deriveLiveImpactModel(activeRevision === 'WORKTREE' && !diff ? changeReport : null),
    [changeReport, activeRevision, diff],
  );

  const timelineRevisions = useMemo(() => {
    const commits = revisions
      .filter(r => r.revision !== 'WORKTREE')
      .slice()
      .sort((a, b) => String(a.timestamp ?? a.createdAt ?? '').localeCompare(String(b.timestamp ?? b.createdAt ?? '')));
    const wt = revisions.find(r => r.revision === 'WORKTREE');
    return wt ? [...commits, wt] : commits;
  }, [revisions]);

  const nodeNameById = useMemo(() => {
    const m = new Map<string, string>();
    if (graph) for (const n of graph.nodes) m.set(n.id, n.name || n.id);
    return m;
  }, [graph]);

  const groupCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    if (!graph) return counts;
    for (const n of graph.nodes) {
      const g = groupForNode(n);
      counts[g] = (counts[g] ?? 0) + 1;
    }
    return counts;
  }, [graph]);

  const searchMatches = useMemo<WeavexNode[]>(() => {
    const q = search.trim().toLowerCase();
    if (!q || !graph) return [];
    const out: WeavexNode[] = [];
    for (const n of graph.nodes) {
      const hay = `${n.name ?? ''} ${n.id ?? ''} ${n.file ?? ''} ${n.path ?? ''} ${n.type ?? ''}`.toLowerCase();
      if (hay.includes(q)) out.push(n);
      if (out.length >= 25) break;
    }
    return out;
  }, [search, graph]);

  const availableEdgeLabels = useMemo(() => {
    if (!graph?.stats?.edgesByLabel) return [];
    return Object.entries(graph.stats.edgesByLabel).sort((a, b) => b[1] - a[1]);
  }, [graph]);

  // Reconcile the explicit edge-label filter when a live sync introduces new
  // labels: newly-seen labels default to enabled instead of being silently
  // hidden by a stale Set. Labels the user toggled off stay off.
  const prevEdgeLabelsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const current = new Set(availableEdgeLabels.map(([l]) => l));
    const prev = prevEdgeLabelsRef.current;
    const added = [...current].filter(l => !prev.has(l));
    prevEdgeLabelsRef.current = current;
    if (!added.length) return;
    setEnabledEdgeLabels(prevSet => {
      if (prevSet === null) return null;
      const next = new Set(prevSet);
      for (const l of added) next.add(l);
      return next.size === current.size ? null : next;
    });
  }, [availableEdgeLabels]);

  const toggleGroup = (g: string) => {
    setEnabledGroups(prev => {
      const next = new Set(prev);
      if (next.has(g)) next.delete(g);
      else next.add(g);
      return next;
    });
  };

  const toggleEdgeLabel = (label: string) => {
    setEnabledEdgeLabels(prev => {
      if (!prev) return new Set(availableEdgeLabels.map(([l]) => l).filter(l => l !== label));
      const next = new Set(prev);
      if (next.has(label)) next.delete(label);
      else next.add(label);
      return next.size === availableEdgeLabels.length ? null : next;
    });
  };

  const anyServiceFilter = isolatedService !== null || collapsedServices.length > 0 || hiddenServices.length > 0;
  const anyGraphFilter = anyServiceFilter || enabledGroups.size < Object.keys(GROUP_COLORS).length || enabledEdgeLabels !== null;

  const resetAllFilters = () => {
    setEnabledGroups(new Set(Object.keys(GROUP_COLORS)));
    setEnabledEdgeLabels(null);
    setIsolatedService(null);
    setCollapsedServices([]);
    setHiddenServices([]);
    setSelectedServiceId(null);
  };

  const clearNodeSelection = () => {
    setSelectedId(null);
    setSelectedEdge(null);
    setSelectedServiceId(null);
    setFocusMode(false);
    setHighlightIds([]);
    setHighlightPath([]);
  };

  const jumpToNode = (id: string, inspect = true) => {
    setSelectedEdge(null);
    setSelectedId(id);
    if (inspect) {
      setRightOpen(true);
    }
    setSearchFocused(false);
    const targetNode = graph?.nodes.find(n => n.id === id);
    const needsSymbols = targetNode && ['function', 'class', 'method', 'interface', 'enum', 'hook', 'validation_schema', 'test_case', 'cache_key'].includes(targetNode.type);
    const needsAll = targetNode && ['column', 'type_alias', 'exported_constant', 'decorator', 'env_var', 'index'].includes(targetNode.type);
    setLod(prev => {
      if (needsAll) return 'all';
      if (needsSymbols && (prev === 'overview' || prev === 'architecture' || prev === 'modules')) return 'symbols';
      if (prev === 'overview' || prev === 'architecture') return 'modules';
      return prev;
    });
    setTimeout(() => graphApiRef.current?.focusNode(id), 140);
  };

  const toggleCollapseService = (id: string) => {
    setCollapsedServices(prev => (prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]));
  };
  const toggleHideService = (id: string) => {
    setHiddenServices(prev => (prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]));
  };
  const focusService = (svc: ServiceInfo, expand = false) => {
    if (!expand && selectedServiceId === svc.id) {
      setSelectedServiceId(null);
      if (selectedId === svc.id) setSelectedId(null);
      setTimeout(() => graphApiRef.current?.fit(), 120);
      return;
    }
    setSelectedServiceId(svc.id);
    if (expand) {
      setCollapsedServices(prev => prev.filter(x => x !== svc.id));
      setHiddenServices(prev => prev.filter(x => x !== svc.id));
      if (lod === 'overview') setLod('architecture');
    }
    setTimeout(() => graphApiRef.current?.focusRegion(svc.id), 120);
  };
  const showAllServices = () => {
    setIsolatedService(null);
    setCollapsedServices([]);
    setHiddenServices([]);
    setSelectedServiceId(null);
  };

  const toggleLiveImpactView = () => {
    setLiveImpactMode(prev => {
      const next = !prev;
      if (next) {
        if (activeRevision !== 'WORKTREE') setActiveRevision('WORKTREE');
        if (compareRevision) setCompareRevision('');
        if (liveImpact.symbolsChanged > 0 && (lod === 'overview' || lod === 'architecture' || lod === 'modules')) {
          setLod('symbols');
        }
      } else {
        setHighlightIds([]);
        setHighlightPath([]);
      }
      return next;
    });
  };

  const viewFindingImpact = (finding: ChangeFinding) => {
    const validIds = new Set(graph?.nodes.map(n => n.id) ?? []);
    const consumerIds = (finding.affectedConsumers ?? []).map(c => c.nodeId).filter((id): id is string => Boolean(id && validIds.has(id)));
    const sourceIds = (finding.nodeIds ?? []).filter(id => validIds.has(id));
    const allIds = [...new Set([...sourceIds, ...consumerIds])];
    const path = (finding.paths?.[0] ?? []).filter(id => validIds.has(id));
    setLiveImpactMode(true);
    setLod('symbols');
    setFocusMode(false);
    setHighlightIds(allIds);
    setHighlightPath(path);
    const targetId = consumerIds[0] ?? sourceIds[0] ?? path[0] ?? null;
    if (targetId) {
      setSelectedId(targetId);
      setRightOpen(true);
    }
    setTimeout(() => {
      if (allIds.length >= 2) graphApiRef.current?.fitPath(allIds);
      else if (path.length >= 2) graphApiRef.current?.fitPath(path);
      else if (targetId) graphApiRef.current?.focusNode(targetId);
    }, 140);
  };

  const toggleSuggestedTestsOverlay = () => {
    const next = !radarTestsOpen;
    setRadarTestsOpen(next);
    if (next && changeReport?.affectedTests?.tests?.length) {
      const validIds = new Set(graph?.nodes.map(n => n.id) ?? []);
      const testNodeIds = changeReport.affectedTests.tests
        .flatMap(t => t.nodeIds ?? [])
        .filter(id => validIds.has(id));
      if (testNodeIds.length) {
        setLod('symbols');
        setHighlightIds([...new Set(testNodeIds)]);
      }
    }
  };

  const selectedUnresolved = useMemo(() => {
    if (!nodeDetail || !graph?.unresolved?.length) return [];
    const n = nodeDetail.node;
    const isFileNode = n.type === 'file' || (typeof n.id === 'string' && n.id.startsWith('file:'));
    return graph.unresolved.filter((u) => {
      const src = typeof u.source === 'string' ? u.source : '';
      // Match the exact source node; only file nodes additionally surface
      // unresolved references scoped to that file. The previous name/file-only
      // fallbacks attached unrelated references to the selected symbol.
      if (src && src === n.id) return true;
      if (isFileNode && n.file && typeof u.file === 'string' && u.file === n.file) return true;
      return false;
    });
  }, [nodeDetail, graph]);

  const selectedLiveEvidence = useMemo(() => {
    if (!nodeDetail) return null;
    return liveImpact.nodeEvidence.get(nodeDetail.node.id) ?? null;
  }, [nodeDetail, liveImpact]);

  const liveButtonBadge = useMemo(() => {
    if (liveImpact.status === 'breaking') return `${liveImpact.breakingCount} breaking`;
    if (liveImpact.status === 'uncertain') return `${liveImpact.uncertainCount || 1} risky`;
    if (liveImpact.status === 'safe') return `${liveImpact.symbolsChanged} safe`;
    if (liveImpact.status === 'no-impact') return 'no graph impact';
    return 'clean';
  }, [liveImpact]);

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="discovery">
          <button
            className={`outline-trigger ${leftOpen ? 'is-open' : ''}`}
            title={leftOpen ? 'Collapse outline sidebar' : 'Open outline & filters sidebar'}
            aria-expanded={leftOpen}
            onClick={() => setLeftOpen(o => !o)}
          >
            <MapIcon size={16} />
            <span>Outline</span>
            <ChevronRight size={13} />
          </button>

          <div className="search-wrap">
            <span className="wordmark"><img src="/weavex-logo.png" alt="" />Weavex</span>
            <Search size={16} />
            <input
              placeholder="Search files & symbols…"
              aria-label="Search files, symbols, routes and tables"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onFocus={() => setSearchFocused(true)}
              onBlur={() => setTimeout(() => setSearchFocused(false), 180)}
            />
            {search && (
              <button className="icon-btn" style={{ padding: 2 }} onClick={() => setSearch('')} aria-label="Clear search">
                <X size={13} />
              </button>
            )}
            {searchFocused && searchMatches.length > 0 && (
              <div className="search-dropdown">
                {searchMatches.map(n => (
                  <button key={n.id} className="search-item" onClick={() => jumpToNode(n.id)}>
                    <span style={{ display: 'flex', alignItems: 'center', gap: 6, overflow: 'hidden' }}>
                      <span className="dot" style={{ background: GROUP_COLORS[groupForNode(n)]?.[theme] }} />
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{n.name}</span>
                    </span>
                    <span className="badge">{n.type}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>

        <div className="view-controls">
          <div className="toolbar-group">
            <Layers size={13} color="var(--muted)" />
            <select className="compact-select" value={lod} onChange={(e) => setLod(e.target.value as LodLevel)} title="Semantic zoom level">
              <option value="overview">1 · Overview</option>
              <option value="architecture">2 · Subsystems</option>
              <option value="modules">3 · Modules</option>
              <option value="symbols">4 · Symbols</option>
              <option value="all">5 · Full Detail</option>
            </select>
            {expandedClusters.length > 0 && (
              <button className="icon-btn" title="Collapse expanded clusters" onClick={() => setExpandedClusters([])}>
                <X size={12} /> {expandedClusters.length}
              </button>
            )}
          </div>

          <div className="toolbar-group">
            <Palette size={13} color="var(--muted)" />
            <select className="compact-select" value={colorMode} onChange={(e) => setColorMode(e.target.value as ColorMode)} title="Node color encoding">
              <option value="service">By Service</option>
              <option value="type">By Type</option>
              <option value="subsystem">By Subsystem</option>
              <option value="impact">Impact Surface</option>
            </select>
          </div>

          <button
            type="button"
            className={`live-impact-btn status-${liveImpact.status} ${liveImpactMode ? 'active' : ''}`}
            aria-pressed={liveImpactMode}
            onClick={toggleLiveImpactView}
            title="Compare HEAD against worktree to inspect graph impact"
          >
            <Activity size={13} />
            <span>Live Impact</span>
            <span className="live-badge">{liveButtonBadge}</span>
          </button>
        </div>

        <div className="quick-actions">
          <div className="action-tools">
            {revisions.length > 1 && (
              <button
                className={`icon-btn ${timelineOpen || activeRevision !== 'WORKTREE' ? 'active' : ''}`}
                title="Toggle Time Machine revision bar"
                onClick={() => setTimelineOpen(o => !o)}
                aria-label="Time Machine"
              >
                <History size={16} />
              </button>
            )}
            <button
              className="icon-btn sky-switch"
              title="Toggle theme"
              aria-label="Toggle theme"
              aria-pressed={theme === 'dark'}
              onClick={() => setTheme(t => (t === 'dark' ? 'light' : 'dark'))}
            >
              <span>{theme === 'dark' ? <Moon size={14} /> : <Sun size={14} />}</span><Cloud size={16} />
            </button>
            <button
              className={`icon-btn ${rightOpen ? 'active' : ''}`}
              title={rightOpen ? 'Close Node Explorer' : 'Open Node Explorer'}
              aria-expanded={rightOpen}
              onClick={() => setRightOpen(o => !o)}
              aria-label="Node Explorer"
            >
              <PanelRight size={16} />
            </button>
          </div>
        </div>
      </header>

      <div className={`workspace-main ${resizingSide ? 'resizing' : ''}`}>
        <div
          className={`sidebar-slot sidebar-slot-left ${leftOpen ? 'is-open' : 'is-closed'}`}
          style={{ '--slot-w': `${leftWidth}px` } as CSSProperties}
          aria-hidden={!leftOpen}
        >
          <aside className="sidebar sidebar-left" style={{ width: `${leftWidth}px` }} aria-label="Repository Outline">
              <div className="sidebar-header">
                <span>Repository Outline</span>
                <button className="icon-btn sidebar-close" title="Collapse outline" onClick={() => setLeftOpen(false)} aria-label="Collapse outline">
                  <X size={13} />
                </button>
              </div>
              <div className="sidebar-body">
                {services.length > 0 && (
                  <div className="sidebar-block">
                    <div className="block-head">
                      <span className="section-title">Services ({services.length})</span>
                      {anyServiceFilter && (
                        <button type="button" className="heading-action" onClick={showAllServices}>Show all</button>
                      )}
                    </div>
                    {services.map(svc => {
                      const accent = serviceColors(svc.hue, theme).accent;
                      const isIso = isolatedService === svc.id;
                      const isCol = collapsedServices.includes(svc.id);
                      const isHid = hiddenServices.includes(svc.id);
                      const isSel = selectedServiceId === svc.id;
                      const tech = appTechLabel(svc);
                      return (
                        <div
                          key={svc.id}
                          className={`service-row ${isSel ? 'active' : ''} ${isHid ? 'dimmed' : ''}`}
                          onClick={() => focusService(svc, false)}
                          onDoubleClick={() => focusService(svc, true)}
                        >
                          <div className="service-meta">
                            <span className="dot" style={{ background: accent, width: 9, height: 9 }} />
                            <div style={{ minWidth: 0, flex: 1 }}>
                              <div className="service-name">{svc.name}</div>
                              <div className="service-sub">
                                {appRoleLabel(svc)}{tech ? ` · ${tech}` : ''} · {svc.nodeCount}
                              </div>
                            </div>
                          </div>
                          <div className="service-actions" onClick={(e) => e.stopPropagation()}>
                            <button className="mini-btn" title="Focus service" onClick={() => focusService(svc, false)}>
                              <Crosshair size={12} />
                            </button>
                            <button
                              className={`mini-btn ${isIso ? 'on' : ''}`}
                              title={isIso ? 'Exit isolation' : 'Isolate service'}
                              onClick={() => setIsolatedService(prev => (prev === svc.id ? null : svc.id))}
                            >
                              <Filter size={12} />
                            </button>
                            <button
                              className={`mini-btn ${isCol ? 'on' : ''}`}
                              title={isCol ? 'Expand service' : 'Collapse service'}
                              onClick={() => toggleCollapseService(svc.id)}
                            >
                              <Layers size={12} />
                            </button>
                            <button
                              className={`mini-btn ${isHid ? 'on' : ''}`}
                              title={isHid ? 'Show service' : 'Hide service'}
                              onClick={() => toggleHideService(svc.id)}
                            >
                              {isHid ? <EyeOff size={12} /> : <Eye size={12} />}
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}

                <div className="sidebar-block">
                  <div className="block-head">
                    <span className="section-title">Node Types & Key</span>
                    {anyGraphFilter && (
                      <button type="button" className="heading-action" onClick={resetAllFilters}>
                        <RotateCcw size={11} /> Reset
                      </button>
                    )}
                  </div>
                  <div className="chip-row">
                    {Object.entries(GROUP_COLORS).map(([key, info]) => {
                      const count = groupCounts[key] ?? 0;
                      if (count === 0 && enabledGroups.has(key)) return null;
                      const on = enabledGroups.has(key);
                      return (
                        <button
                          key={key}
                          className={`filter-chip ${on ? 'on' : ''}`}
                          aria-pressed={on}
                          onClick={() => toggleGroup(key)}
                          title={`${on ? 'Hide' : 'Show'} ${info.label} nodes`}
                        >
                          <ShapeMark shape={GROUP_SHAPE[key] ?? 'circle'} color={info[theme]} />
                          <span>{info.label}</span>
                          <span className="chip-count">{count}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                {availableEdgeLabels.length > 0 && (
                  <div className="sidebar-block">
                    <div className="block-head">
                      <span className="section-title">Relationships</span>
                      {enabledEdgeLabels !== null && (
                        <button type="button" className="heading-action" onClick={() => setEnabledEdgeLabels(null)}>All</button>
                      )}
                    </div>
                    <div className="chip-row">
                      {availableEdgeLabels.slice(0, 18).map(([label, count]) => {
                        const on = !enabledEdgeLabels || enabledEdgeLabels.has(label);
                        return (
                          <button
                            key={label}
                            className={`filter-chip ${on ? 'on' : ''}`}
                            aria-pressed={on}
                            onClick={() => toggleEdgeLabel(label)}
                            title={`${on ? 'Hide' : 'Show'} ${label} edges`}
                          >
                            <span>{label}</span>
                            <span className="chip-count">{count}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                {(liveImpactMode || colorMode === 'impact') && (
                  <div className="sidebar-block">
                    <div className="section-title">Impact Risk Key</div>
                    <div className="chip-row">
                      <span className="filter-chip on"><span className="dot" style={{ background: RISK_PALETTE[theme].breaking }} />Breaking</span>
                      <span className="filter-chip on"><span className="dot" style={{ background: RISK_PALETTE[theme].uncertain }} />Uncertain</span>
                      <span className="filter-chip on"><span className="dot" style={{ background: RISK_PALETTE[theme]['safe-changed'] }} />Verified safe</span>
                      <span className="filter-chip on"><span className="dot" style={{ background: RISK_PALETTE[theme]['safe-connected'] }} />Affected surface</span>
                    </div>
                  </div>
                )}

                <div className="sidebar-block sidebar-tree-block">
                  <div className="section-title">Repository Files ({graph?.fileCount ?? 0})</div>
                  {graph && (
                    <RepositoryTree
                      nodes={graph.nodes}
                      selectedId={selectedId}
                      theme={theme}
                      fileRisk={liveImpact.fileRisk}
                      onSelectNode={(id) => (id ? jumpToNode(id) : clearNodeSelection())}
                    />
                  )}
                </div>
              </div>
            </aside>
        </div>
        {leftOpen && (
          <div
            className="resize-handle resize-handle-left"
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize left sidebar"
            onMouseDown={startResize('left')}
          />
        )}

        <main className="canvas-pane">
          {graph && graph.nodes.length > 0 && (
            <GraphView
              nodes={graph.nodes}
              edges={graph.edges}
              deltaSignal={deltaSignal}
              lastDelta={lastDelta}
              theme={theme}
              lod={lod}
              colorMode={colorMode}
              enabledGroups={enabledGroups}
              enabledEdgeLabels={enabledEdgeLabels}
              selectedId={selectedId}
              selectedEdge={selectedEdge}
              focusMode={focusMode}
              isolatedService={isolatedService}
              collapsedServices={collapsedServices}
              hiddenServices={hiddenServices}
              impactResults={null}
              diff={diff}
              changeReport={activeRevision === 'WORKTREE' && !diff ? changeReport : null}
              liveImpactMode={liveImpactMode}
              liveImpact={liveImpact}
              highlightIds={highlightIds}
              highlightPath={highlightPath}
              expandedClusters={expandedClusters}
              onSelectNode={(id) => {
                setSelectedId(id);
                if (id) {
                  setRightOpen(true);
                  if (services.some(s => s.id === id)) setSelectedServiceId(id);
                } else {
                  setSelectedServiceId(null);
                }
              }}
              onSelectEdge={setSelectedEdge}
              onExpandCluster={(c) => setExpandedClusters(prev => (prev.includes(c) ? prev : [...prev, c]))}
              onServicesUpdate={(svcs) => setServices(svcs)}
              onViewStats={setViewStats}
              onReady={(api) => { graphApiRef.current = api; }}
            />
          )}

          {loading && !graph && <div className="empty-state">Loading architecture graph…</div>}
          {error && <div className="empty-state">Error: {error}</div>}

          {isolatedService && (
            <div className="canvas-chips">
              <div className="diff-pill">
                <span>Isolated: {services.find(s => s.id === isolatedService)?.name ?? isolatedService}</span>
                <button className="icon-btn" style={{ padding: 1 }} onClick={() => setIsolatedService(null)}><X size={12} /></button>
              </div>
            </div>
          )}

          {liveImpactMode && (
            <section className={`live-impact-banner status-${liveImpact.status}`} aria-label="Live Impact Analysis">
              <div className="live-banner-top">
                <div className="live-banner-title">
                  {liveImpact.status === 'breaking' && <AlertTriangle size={15} />}
                  {liveImpact.status === 'uncertain' && <AlertTriangle size={15} />}
                  {liveImpact.status === 'safe' && <CheckCircle2 size={15} />}
                  {(liveImpact.status === 'no-impact' || liveImpact.status === 'none') && <Info size={15} />}
                  <strong>{liveImpact.headline}</strong>
                  {liveImpact.blocksStrictGuard && (
                    <span className="badge danger">Strict guard blocks</span>
                  )}
                </div>
                <div className="live-banner-actions">
                  {(highlightIds.length > 0 || highlightPath.length > 0) && (
                    <button className="icon-btn" title="Clear highlighted path" onClick={() => { setHighlightIds([]); setHighlightPath([]); }}>
                      <RotateCcw size={12} />
                    </button>
                  )}
                  <button className="icon-btn" title="Exit Live Impact view" onClick={() => setLiveImpactMode(false)} aria-label="Close Live Impact">
                    <X size={13} />
                  </button>
                </div>
              </div>

              <div className="live-banner-detail">{liveImpact.detail}</div>

              {liveImpact.hasVisibleImpact && (
                <div className="live-banner-meta">
                  <span><strong>{liveImpact.filesChanged}</strong> files</span>
                  <span><strong>{liveImpact.symbolsChanged}</strong> symbols</span>
                  <span><strong>{liveImpact.changedNodeIds.size}</strong> changed</span>
                  <span><strong>{Math.max(0, liveImpact.impactedNodeIds.size - liveImpact.changedNodeIds.size)}</strong> connected</span>
                  {changeReport?.affectedTests?.totalFiles ? (
                    <button className="filter-chip" onClick={toggleSuggestedTestsOverlay}>
                      <FlaskConical size={11} />
                      {radarTestsOpen ? 'Hide tests' : `Tests (${changeReport.affectedTests.totalFiles})`}
                    </button>
                  ) : null}
                </div>
              )}

              {(changeReport?.findings?.length ?? 0) > 0 && (
                <div className="live-findings-row">
                  {changeReport!.findings.slice(0, 4).map((f) => (
                    <button key={f.id} className={`finding-pill sev-${f.severity.toLowerCase()}`} onClick={() => viewFindingImpact(f)}>
                      <span>{f.severity}: {f.title}</span>
                      {(f.affectedConsumers?.length ?? 0) > 0 && (
                        <span className="chip-count">{f.affectedConsumers!.length} consumer{f.affectedConsumers!.length === 1 ? '' : 's'}</span>
                      )}
                    </button>
                  ))}
                </div>
              )}

              {radarTestsOpen && changeReport?.affectedTests?.tests?.length ? (
                <div className="live-tests-row">
                  {changeReport.affectedTests.tests.slice(0, 4).map((t) => (
                    <code key={t.file} className="badge">{t.file} ({t.runner})</code>
                  ))}
                </div>
              ) : null}
            </section>
          )}

          {(timelineOpen || activeRevision !== 'WORKTREE') && timelineRevisions.length > 0 && (() => {
            const isComparing = Boolean(compareRevision && compareRevision !== activeRevision);
            return (
              <section className={`timeline-strip ${isComparing ? 'is-comparing' : ''}`} aria-label="Weavex Time Machine">
                <div className="timeline-controls">
                  <GitCompare size={13} color="var(--muted)" />
                  <RevisionPicker
                    title="Active revision"
                    value={activeRevision}
                    revisions={timelineRevisions}
                    onChange={(rev) => setActiveRevision(rev)}
                  />
                  <RevisionPicker
                    title="Compare revision"
                    value={compareRevision}
                    revisions={timelineRevisions.filter(r => r.revision !== activeRevision)}
                    includeNoneLabel="No diff comparison"
                    prefix="vs "
                    onChange={(rev) => setCompareRevision(rev)}
                  />
                  {!isComparing && (
                    <div className="timeline-scrubber-group">
                      <button
                        className="icon-btn"
                        title="Previous revision"
                        onClick={() => {
                          const idx = timelineRevisions.findIndex(r => r.revision === activeRevision);
                          if (idx > 0) setActiveRevision(timelineRevisions[idx - 1].revision);
                        }}
                        disabled={timelineRevisions.findIndex(r => r.revision === activeRevision) <= 0}
                      >
                        <ChevronLeft size={14} />
                      </button>
                      <button
                        className="icon-btn"
                        title="Next revision"
                        onClick={() => {
                          const idx = timelineRevisions.findIndex(r => r.revision === activeRevision);
                          if (idx >= 0 && idx + 1 < timelineRevisions.length) {
                            setActiveRevision(timelineRevisions[idx + 1].revision);
                          }
                        }}
                        disabled={timelineRevisions.findIndex(r => r.revision === activeRevision) >= timelineRevisions.length - 1}
                      >
                        <ChevronRight size={14} />
                      </button>
                    </div>
                  )}
                </div>

                {isComparing ? (
                  <div className="timeline-diff-sig" aria-live="polite" title="Graph changes between selected revisions">
                    {diff ? (
                      <>
                        <span style={{ color: 'var(--success)' }}>+{diff.summary.addedNodes}</span>
                        <span style={{ color: 'var(--danger)' }}>-{diff.summary.removedNodes}</span>
                        <span style={{ color: 'var(--warning)' }}>~{diff.summary.changedNodes}</span>
                      </>
                    ) : (
                      <span style={{ color: 'var(--muted)' }}>Comparing…</span>
                    )}
                  </div>
                ) : (
                  <div className="timeline-nodes">
                    {timelineRevisions.slice(-10).map((r) => {
                      const isActive = r.revision === activeRevision;
                      const isWt = r.revision === 'WORKTREE';
                      const label = isWt ? 'LIVE' : (r.shortSha || r.revision.slice(0, 7));
                      return (
                        <button
                          key={r.revision}
                          className={`timeline-node ${isActive ? 'active' : ''}`}
                          onClick={() => setActiveRevision(r.revision)}
                          onMouseEnter={(e) => {
                            const rect = e.currentTarget.getBoundingClientRect();
                            setHoveredRevPill({ rev: r, x: rect.left + rect.width * 0.5, top: rect.top });
                          }}
                          onMouseLeave={() => setHoveredRevPill((cur) => (cur?.rev.revision === r.revision ? null : cur))}
                          onFocus={(e) => {
                            const rect = e.currentTarget.getBoundingClientRect();
                            setHoveredRevPill({ rev: r, x: rect.left + rect.width * 0.5, top: rect.top });
                          }}
                          onBlur={() => setHoveredRevPill((cur) => (cur?.rev.revision === r.revision ? null : cur))}
                          aria-label={isWt ? 'Live working tree' : `${label}${r.message ? ' — ' + r.message : ''}`}
                        >
                          {label}
                        </button>
                      );
                    })}
                  </div>
                )}

                {!isComparing && hoveredRevPill && createPortal(
                  <div
                    className="timeline-hover-card"
                    role="tooltip"
                    style={{
                      left: `${Math.max(160, Math.min(hoveredRevPill.x, (typeof window !== 'undefined' ? window.innerWidth : 1200) - 160))}px`,
                      bottom: `${(typeof window !== 'undefined' ? window.innerHeight : 800) - hoveredRevPill.top + 10}px`,
                    }}
                  >
                    <div className="timeline-hover-head">
                      <span className="rev-opt-badge">
                        {hoveredRevPill.rev.revision === 'WORKTREE'
                          ? 'LIVE'
                          : (hoveredRevPill.rev.shortSha || hoveredRevPill.rev.revision.slice(0, 7))}
                      </span>
                      {(hoveredRevPill.rev.timestamp || hoveredRevPill.rev.updatedAt) && (
                        <span className="timeline-hover-date">
                          {String(hoveredRevPill.rev.timestamp ?? hoveredRevPill.rev.updatedAt).slice(0, 10)}
                        </span>
                      )}
                    </div>
                    <div className="timeline-hover-msg">
                      {hoveredRevPill.rev.revision === 'WORKTREE'
                        ? 'WORKTREE (Live working tree)'
                        : (hoveredRevPill.rev.message || hoveredRevPill.rev.revision)}
                    </div>
                    <div className="timeline-hover-meta">
                      {hoveredRevPill.rev.author && <span>{hoveredRevPill.rev.author}</span>}
                      {typeof hoveredRevPill.rev.nodeCount === 'number' && (
                        <span>{hoveredRevPill.rev.nodeCount.toLocaleString()} nodes</span>
                      )}
                      {typeof hoveredRevPill.rev.edgeCount === 'number' && (
                        <span>{hoveredRevPill.rev.edgeCount.toLocaleString()} edges</span>
                      )}
                    </div>
                  </div>,
                  document.body,
                )}

                <button
                  className="icon-btn"
                  title={isComparing ? 'Exit comparison & commit view' : 'Exit commit view'}
                  aria-label={isComparing ? 'Exit comparison & commit view' : 'Close timeline'}
                  onClick={() => {
                    setCompareRevision('');
                    setActiveRevision('WORKTREE');
                    setTimelineOpen(false);
                    setHoveredRevPill(null);
                  }}
                >
                  <X size={13} />
                </button>
              </section>
            );
          })()}

          <footer className="bottombar">
            <div className="toolbar-group zoom-rail">
              <button className="icon-btn" title="Zoom in" onClick={() => graphApiRef.current?.zoomIn()}><ZoomIn size={14} /></button>
              <button className="icon-btn" title="Zoom out" onClick={() => graphApiRef.current?.zoomOut()}><ZoomOut size={14} /></button>
              <button className="icon-btn" title="Fit to view" onClick={() => graphApiRef.current?.fit()}><Maximize2 size={14} /></button>
              <button className="icon-btn" title="Reset layout" onClick={() => graphApiRef.current?.resetPositions()}><RotateCcw size={14} /></button>
            </div>

            <div className="stats-pill">
              {viewStats && <span>showing <strong>{viewStats.visibleNodes}</strong>/{graph?.nodes.length ?? 0} nodes</span>}
              {!viewStats && <span><strong>{graph?.nodes.length ?? 0}</strong> nodes</span>}
              <span><strong>{viewStats?.visibleEdges ?? graph?.edges.length ?? 0}</strong> edges</span>
              <span><strong>{graph?.fileCount ?? 0}</strong> files</span>
              <span><strong>{graph?.unresolvedCount ?? 0}</strong> unresolved</span>
              {graph?.analysis?.mode && (
                <span
                  className="badge"
                  title={[
                    `Mode: ${graph.analysis.mode}`,
                    ...Object.entries(graph.analysis.engines ?? {}).map(([k, v]) => `${k}: ${v}`),
                    ...(graph.analysis.fallbackReasons ?? []),
                  ].join('\n')}
                >
                  {graph.analysis.mode === 'structural'
                    ? 'Structural'
                    : (graph.analysis.engines?.python === 'unavailable' ||
                       graph.analysis.engines?.python === 'failed' ||
                       graph.analysis.engines?.typescript === 'failed' ||
                       graph.analysis.engines?.pyright === 'failed' ||
                       graph.analysis.engines?.pyright === 'unavailable')
                      ? 'Fallback'
                      : 'Hybrid'}
                </span>
              )}
              <span style={{ opacity: 0.78 }}>
                {syncState === 'connected' ? 'Live' : syncState === 'updating' ? 'Syncing…' : 'Offline'}
              </span>
            </div>
          </footer>
        </main>

        {rightOpen && (
          <div
            className="resize-handle resize-handle-right"
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize right sidebar"
            onMouseDown={startResize('right')}
          />
        )}
        <div
          className={`sidebar-slot sidebar-slot-right ${rightOpen ? 'is-open' : 'is-closed'}`}
          style={{ '--slot-w': `${rightWidth}px` } as CSSProperties}
          aria-hidden={!rightOpen}
        >
          <aside className="sidebar sidebar-right" style={{ width: `${rightWidth}px` }} aria-label="Node Explorer">
                <div className="sidebar-header">
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {edgeMembers
                      ? `Connection (${edgeMembers.total})`
                      : nodeDetail
                        ? nodeDetail.node.name
                        : serviceDetail
                          ? `Service: ${services.find(s => s.id === serviceDetail.service)?.name ?? serviceDetail.service}`
                          : 'Node Explorer'}
                  </span>
                  <button className="icon-btn sidebar-close" onClick={() => setRightOpen(false)} aria-label="Close Node Explorer"><X size={13} /></button>
                </div>
                <div className="sidebar-body">
                  {edgeMembers ? (
                    <>
                      <div className="mono">{nodeNameById.get(edgeMembers.source) ?? edgeMembers.source} → {nodeNameById.get(edgeMembers.target) ?? edgeMembers.target}</div>
                      <div className="chip-row" style={{ marginTop: 8 }}>
                        {edgeMembers.labels.map(l => <span key={l.label} className="badge">{l.label}: {l.count}</span>)}
                        {edgeMembers.crossService > 0 && <span className="badge extracted">{edgeMembers.crossService} cross-service</span>}
                      </div>
                      <div className="section-title">Underlying Relationships ({edgeMembers.total})</div>
                      {edgeMembers.items.map((item, idx) => (
                        <div key={idx} className="summary-box" style={{ fontSize: 11.5 }}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 6 }}>
                            <strong>{item.label}</strong>
                            <span className={`badge ${item.provenance.toLowerCase()}`}>{item.provenance}</span>
                          </div>
                          <div style={{ marginTop: 3 }}>
                            <span className="filter-chip" style={{ padding: '1px 5px' }} onClick={() => jumpToNode(item.source)}>{item.sourceName}</span>
                            {' → '}
                            <span className="filter-chip" style={{ padding: '1px 5px' }} onClick={() => jumpToNode(item.target)}>{item.targetName}</span>
                          </div>
                          {item.method && item.url && <div className="mono" style={{ marginTop: 3 }}>{item.method} {item.url}</div>}
                          {item.file && (
                            <div className="mono" style={{ marginTop: 2 }}>
                              {item.file}{item.line ? `:${item.line}` : ''}
                            </div>
                          )}
                          {item.detail && <div style={{ color: 'var(--muted)', marginTop: 2 }}>{item.detail}</div>}
                        </div>
                      ))}
                    </>
                  ) : !nodeDetail ? (
                    serviceDetail ? (
                      <>
                        <div className="section-title">Outgoing Dependencies ({serviceDetail.out.length})</div>
                        {serviceDetail.out.map(link => (
                          <div key={link.other} className="list-item" onClick={() => {
                            graphApiRef.current?.requestPairEdges(serviceDetail.service, link.other, 80).then(res => {
                              setEdgeMembers({
                                kind: 'members',
                                seq: res.seq,
                                source: res.a,
                                target: res.b,
                                total: res.total,
                                labels: res.labels,
                                provenances: [],
                                crossService: link.crossService ? res.total : 0,
                                items: res.items,
                              });
                            }).catch(() => {});
                          }}>
                            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              → {services.find(s => s.id === link.other)?.name ?? link.other.replace(/^region:/, 'Shared: ')}
                            </span>
                            <span className="badge">{link.total}</span>
                          </div>
                        ))}
                        <div className="section-title">Incoming Consumers ({serviceDetail.in.length})</div>
                        {serviceDetail.in.map(link => (
                          <div key={link.other} className="list-item">
                            <span>← {services.find(s => s.id === link.other)?.name ?? link.other}</span>
                            <span className="badge">{link.total}</span>
                          </div>
                        ))}
                        <div className="section-title">Shared Resources ({serviceDetail.shared.length})</div>
                        {serviceDetail.shared.slice(0, 20).map(r => (
                          <button key={r.id} className="list-item" onClick={() => jumpToNode(r.id)}>
                            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.name}</span>
                            <span className="badge">{r.type} · {r.total}</span>
                          </button>
                        ))}
                      </>
                    ) : (
                      <div style={{ color: 'var(--muted)', lineHeight: 1.55 }}>
                        {selectedRemovedNotice && (
                          <div className="summary-box" style={{ borderColor: 'var(--warning)', marginBottom: 8 }}>
                            Selected symbol was removed in the latest sync.
                          </div>
                        )}
                        Select any file, symbol, service, or edge in the tree or graph to inspect its dependencies, dependents, evidence, and blast radius.
                        {graph?.stats && (
                          <>
                            <div className="section-title">Graph Breakdown</div>
                            <div className="chip-row">
                              {Object.entries(graph.stats.nodesByType).sort((a, b) => b[1] - a[1]).slice(0, 18).map(([t, c]) => (
                                <span key={t} className="badge">{t}: {c}</span>
                              ))}
                            </div>
                          </>
                        )}
                      </div>
                    )
                  ) : (
                    <>
                      <div className="chip-row" style={{ marginBottom: 6 }}>
                        <span className="badge">{nodeDetail.node.type}</span>
                        {nodeDetail.node.kind && nodeDetail.node.kind !== nodeDetail.node.type && <span className="badge">{nodeDetail.node.kind}</span>}
                        {nodeDetail.node.method && <span className="badge extracted">{nodeDetail.node.method}</span>}
                        {(() => {
                          const svcEdge = nodeDetail.dependents.find(d => d.edge.label === 'belongs_to' && d.node.type === 'application')
                            ?? nodeDetail.dependencies.find(d => d.edge.label === 'belongs_to' && d.node.type === 'application');
                          const svcName = svcEdge?.node.name ?? (typeof nodeDetail.node.metadata?.service === 'string' ? nodeDetail.node.metadata.service : null);
                          return svcName ? <span className="badge">{svcName}</span> : null;
                        })()}
                        {(nodeDetail.node.metadata?.context as NodeContext | undefined)?.category && (
                          <span className="badge">
                            {(nodeDetail.node.metadata?.context as NodeContext).category}
                            {(nodeDetail.node.metadata?.context as NodeContext).runtime ? `/${(nodeDetail.node.metadata?.context as NodeContext).runtime}` : ''}
                          </span>
                        )}
                      </div>

                      {nodeDetail.node.file && !nodeDetail.node.file.endsWith('/') && (
                        <div className="inspector-location mono">
                          {nodeDetail.node.file}
                          {nodeDetail.node.line
                            ? `:${nodeDetail.node.line}${nodeDetail.node.endLine && nodeDetail.node.endLine > nodeDetail.node.line ? `–${nodeDetail.node.endLine}` : ''}`
                            : ''}
                        </div>
                      )}

                      {selectedLiveEvidence && (
                        <div className={`inspector-impact-card risk-${selectedLiveEvidence.risk}`}>
                          <div className="inspector-impact-head">
                            <strong>
                              {selectedLiveEvidence.risk === 'breaking'
                                ? 'Breaking change risk'
                                : selectedLiveEvidence.risk === 'uncertain'
                                  ? 'Uncertain impact risk'
                                  : selectedLiveEvidence.risk === 'safe-changed'
                                    ? 'Changed (no breaking findings)'
                                    : 'Connected affected surface'}
                            </strong>
                            <span className="badge">{selectedLiveEvidence.role}</span>
                          </div>
                          <div style={{ fontSize: 11.5 }}>{selectedLiveEvidence.summary}</div>
                          {selectedLiveEvidence.reasons.length > 0 && (
                            <ul className="impact-reasons">
                              {selectedLiveEvidence.reasons.map((reason, idx) => (
                                <li key={idx}>{reason}</li>
                              ))}
                            </ul>
                          )}
                          {selectedLiveEvidence.staleFields.length > 0 && (
                            <div className="mono" style={{ marginTop: 4, color: 'var(--danger)' }}>
                              Removed/stale fields: {selectedLiveEvidence.staleFields.join(', ')}
                            </div>
                          )}
                          {selectedLiveEvidence.paths.length > 0 && (
                            <div className="inspector-paths">
                              <div className="inspector-field-label">Affected Paths ({selectedLiveEvidence.paths.length})</div>
                              {selectedLiveEvidence.paths.slice(0, 4).map((p, idx) => (
                                <div key={idx} className="path-chain clickable-path" onClick={() => setHighlightPath(p)}>
                                  {p.map((pid, pIdx) => (
                                    <span key={`${pid}-${pIdx}`} style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
                                      {pIdx > 0 && <ChevronRight size={10} />}
                                      <button
                                        type="button"
                                        className="path-node-link"
                                        onClick={(ev) => { ev.stopPropagation(); jumpToNode(pid); }}
                                      >
                                        {nodeNameById.get(pid) ?? pid.split(':').at(-1)}
                                      </button>
                                    </span>
                                  ))}
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      )}

                      {!selectedLiveEvidence && liveImpact.status === 'no-impact' && nodeDetail.node.file && changeReport?.fileChanges?.some((fc) => fc.file === nodeDetail.node.file && fc.formattingOnly) && (
                        <div className="inspector-impact-card risk-neutral">
                          <div className="inspector-impact-head">
                            <strong>No graph impact detected</strong>
                            <span className="badge">formatting/comments only</span>
                          </div>
                          <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                            {nodeDetail.node.file} has only comment or whitespace edits relative to HEAD.
                          </div>
                        </div>
                      )}

                      {(() => {
                        const n = nodeDetail.node;
                        const meta = n.metadata ?? {};
                        const params = Array.isArray(n.params) ? n.params : Array.isArray(meta.params) ? meta.params as string[] : [];
                        const returnType = typeof n.returnType === 'string' ? n.returnType : typeof meta.returnType === 'string' ? meta.returnType : '';
                        const signature = typeof n.signature === 'string' ? n.signature : (n.method && n.path ? `${n.method} ${n.path}` : typeof n.path === 'string' ? n.path : '');
                        const docstring = typeof n.docstring === 'string' ? n.docstring : typeof meta.docstring === 'string' ? meta.docstring : typeof meta.jsdoc === 'string' ? meta.jsdoc : '';
                        const attrs = extractNodeAttributes(n);
                        if (!signature && !params.length && !returnType && !docstring && !attrs.length) return null;
                        return (
                          <div className="inspector-meta">
                            {signature && (
                              <div className="inspector-field">
                                <div className="inspector-field-label">{n.path ? 'Route' : 'Signature'}</div>
                                <div className="mono">{signature}</div>
                              </div>
                            )}
                            {(params.length > 0 || returnType) && (
                              <div className="inspector-field">
                                <div className="inspector-field-label">Interface</div>
                                {params.length > 0 && <div className="mono">params: ({params.join(', ')})</div>}
                                {returnType && <div className="mono">returns: {returnType}</div>}
                              </div>
                            )}
                            {attrs.length > 0 && (
                              <div className="inspector-field">
                                <div className="inspector-field-label">Details</div>
                                <div className="attr-grid">
                                  {attrs.map((a) => (
                                    <div key={a.label} className="attr-item">
                                      <span className="attr-k">{a.label}</span>
                                      <span className="attr-v">{a.value}</span>
                                    </div>
                                  ))}
                                </div>
                              </div>
                            )}
                            {docstring && (
                              <div className="inspector-field">
                                <div className="inspector-field-label">Source Documentation</div>
                                <div>{docstring}</div>
                              </div>
                            )}
                          </div>
                        );
                      })()}

                      <div className="btn-row">
                        <button
                          type="button"
                          className={`action-btn ${focusMode ? 'primary' : ''}`}
                          aria-pressed={focusMode}
                          onClick={() => setFocusMode(f => !f)}
                        >
                          <Focus size={13} /> {focusMode ? 'Exit Focus' : 'Focus'}
                        </button>
                      </div>

                      <div className="section-title">Dependencies ({nodeDetail.dependencies.length})</div>
                      {nodeDetail.dependencies.slice(0, 50).map(({ edge, node, edgeMeta }, i) => {
                        const ev = edge.evidence?.[0];
                        const loc = (ev?.file ?? edge.file) && !(ev?.file ?? edge.file)?.endsWith('/')
                          ? `${ev?.file ?? edge.file}${ev?.line ?? edge.line ? `:${ev?.line ?? edge.line}` : ''}`
                          : null;
                        return (
                          <button key={`${edge.label}-${node.id}-${i}`} className="list-item relation-row" onClick={() => jumpToNode(node.id)} title={edgeMeta?.description || ev?.detail || edge.label}>
                            <span className="relation-main">
                              <span className="relation-name">{node.name}</span>
                              {(loc || ev?.detail) && <span className="relation-sub mono">{loc ?? ev?.detail}</span>}
                            </span>
                            <span className={`badge ${edge.provenance.toLowerCase()}`}>{edge.label}</span>
                          </button>
                        );
                      })}

                      <div className="section-title">Dependents ({nodeDetail.dependents.length})</div>
                      {nodeDetail.dependents.slice(0, 50).map(({ edge, node, edgeMeta }, i) => {
                        const ev = edge.evidence?.[0];
                        const loc = (ev?.file ?? edge.file) && !(ev?.file ?? edge.file)?.endsWith('/')
                          ? `${ev?.file ?? edge.file}${ev?.line ?? edge.line ? `:${ev?.line ?? edge.line}` : ''}`
                          : null;
                        return (
                          <button key={`${edge.label}-${node.id}-${i}`} className="list-item relation-row" onClick={() => jumpToNode(node.id)} title={edgeMeta?.description || ev?.detail || edge.label}>
                            <span className="relation-main">
                              <span className="relation-name">{node.name}</span>
                              {(loc || ev?.detail) && <span className="relation-sub mono">{loc ?? ev?.detail}</span>}
                            </span>
                            <span className={`badge ${edge.provenance.toLowerCase()}`}>{edge.label}</span>
                          </button>
                        );
                      })}

                      {(nodeDetail.dependencies.length > 0 || nodeDetail.dependents.length > 0 || selectedUnresolved.length > 0) && (
                        <>
                          <div className="section-title">Resolution &amp; Evidence</div>
                          {selectedUnresolved.length > 0 && (
                            <div className="summary-box" style={{ borderColor: 'var(--warning)', marginBottom: 6 }}>
                              <strong style={{ color: 'var(--warning)' }}>Unresolved references ({selectedUnresolved.length})</strong>
                              {selectedUnresolved.slice(0, 4).map((u, idx) => (
                                <div key={idx} className="mono" style={{ marginTop: 2 }}>
                                  {String(u.target ?? u.specifier ?? u.reason ?? 'unresolved reference')}
                                  {u.line ? ` (L${u.line})` : ''}
                                </div>
                              ))}
                            </div>
                          )}
                          {[...nodeDetail.dependencies, ...nodeDetail.dependents].slice(0, 8).map((item, idx) => {
                            const ev = item.edge.evidence?.[0];
                            const evFile = ev?.file ?? item.edge.file;
                            const showFile = evFile && !evFile.endsWith('/');
                            return (
                              <div key={idx} className="summary-box" style={{ fontSize: 11 }}>
                                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 6 }}>
                                  <strong>{item.edge.label}</strong>
                                  <span className={`badge ${item.edge.provenance.toLowerCase()}`}>{item.edge.provenance}</span>
                                </div>
                                <div className="mono" style={{ marginTop: 3 }}>
                                  {ev?.detector ?? item.edge.detector ?? 'core'}
                                  {showFile ? ` · ${evFile}${ev?.line ?? item.edge.line ? `:${ev?.line ?? item.edge.line}` : ''}` : ''}
                                </div>
                                {(ev?.detail || item.edgeMeta?.description) && (
                                  <div style={{ color: 'var(--muted)', marginTop: 2 }}>
                                    {ev?.detail ?? item.edgeMeta?.description}
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </>
                      )}
                    </>
                  )}
                </div>
              </aside>
        </div>
      </div>
    </div>
  );
}
