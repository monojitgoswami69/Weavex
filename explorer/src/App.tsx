import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Search, Sun, Moon, Map as MapIcon, PanelRight, Bot, ChevronDown, Cloud, Maximize2, ZoomIn, ZoomOut,
  RotateCcw, Focus, Zap, GitCompare, X, Send, Layers,
  Eye, EyeOff, Crosshair, Filter, Palette, ChevronRight, Sparkles, LoaderCircle,
  AlertTriangle, History, Play, Pause, ChevronLeft, FlaskConical, CheckCircle2,
} from 'lucide-react';
import GraphView, { type ExplorerWorkerApi, type GraphStatsPayload } from './GraphView';
import { GROUP_COLORS, groupForNode, impactStyle, serviceColors } from './palette';
import { appRoleLabel, appTechLabel } from './services';
import type { MembersResponse, RegionView, ServiceDetailResponse, ServiceInfo } from './protocol';
import type {
  AssistantResponse, ChangeFinding, ChangeReport, ColorMode, DiffResponse, GraphDeltaPayload, GraphResponse,
  ImpactResult, ImpactScope, LodLevel, NodeContext, NodeDetailResponse, WeavexEdge, WeavexNode,
  RevisionMeta, ThemeMode,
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
  const [radarOpen, setRadarOpen] = useState(true);
  const [radarTestsOpen, setRadarTestsOpen] = useState(false);
  const [radarDismissedKey, setRadarDismissedKey] = useState<string | null>(null);
  const [timelineOpen, setTimelineOpen] = useState(false);
  const [timelinePlaying, setTimelinePlaying] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [syncState, setSyncState] = useState<'connected' | 'updating' | 'offline'>('offline');

  const [lod, setLod] = useState<LodLevel>('architecture');
  const [colorMode, setColorMode] = useState<ColorMode>('service');
  const autoDefaultsPicked = useRef(false);
  const [expandedClusters, setExpandedClusters] = useState<string[]>([]);
  const [services, setServices] = useState<ServiceInfo[]>([]);
  const [regions, setRegions] = useState<RegionView[]>([]);
  const [isolatedService, setIsolatedService] = useState<string | null>(null);
  const [collapsedServices, setCollapsedServices] = useState<string[]>([]);
  const [hiddenServices, setHiddenServices] = useState<string[]>([]);
  const [viewStats, setViewStats] = useState<GraphStatsPayload | null>(null);

  const [enabledGroups, setEnabledGroups] = useState<Set<string>>(
    () => new Set(Object.keys(GROUP_COLORS)));
  const [enabledEdgeLabels, setEnabledEdgeLabels] = useState<Set<string> | null>(null);

  const [leftOpen, setLeftOpen] = useState(false);
  const [rightOpen, setRightOpen] = useState(false);
  const [assistantOpen, setAssistantOpen] = useState(false);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [nodeDetail, setNodeDetail] = useState<NodeDetailResponse | null>(null);
  const [selectedRemovedNotice, setSelectedRemovedNotice] = useState(false);
  const [selectedServiceId, setSelectedServiceId] = useState<string | null>(null);
  const [serviceDetail, setServiceDetail] = useState<ServiceDetailResponse | null>(null);
  const [selectedEdge, setSelectedEdge] = useState<{ source: string; target: string; count: number; labels: string[] } | null>(null);
  const [edgeMembers, setEdgeMembers] = useState<MembersResponse | null>(null);

  const [focusMode, setFocusMode] = useState(false);
  const [impactScope, setImpactScope] = useState<ImpactScope>('production');
  const [impactFilter, setImpactFilter] = useState<'all' | 'cross' | 'tests'>('all');
  const [impactDepth, setImpactDepth] = useState<number>(6);
  const [impactResults, setImpactResults] = useState<ImpactResult[] | null>(null);
  const [highlightIds, setHighlightIds] = useState<string[]>([]);
  const [highlightPath, setHighlightPath] = useState<string[]>([]);

  const [search, setSearch] = useState('');
  const [searchFocused, setSearchFocused] = useState(false);

  const [chatInput, setChatInput] = useState('');
  const [chatMessages, setChatMessages] = useState<Array<{
    role: 'user' | 'assistant';
    text: string;
    nodes?: Array<{ id: string; name: string; type: string; file?: string | null; line?: number | null }>;
    highlightIds?: string[];
    highlightPath?: string[];
    mode?: string;
    toolCalls?: Array<{ name: string; args: Record<string, unknown>; resultCount?: number | null; error?: string }>;
  }>>([]);
  const [chatLoading, setChatLoading] = useState(false);
  const [chatMode, setChatMode] = useState<string | null>(null);
  const [aiConfigured, setAiConfigured] = useState(false);
  const chatAbortRef = useRef<AbortController | null>(null);
  const messagesRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const box = messagesRef.current;
    if (box) box.scrollTop = box.lastElementChild instanceof HTMLElement
      ? box.lastElementChild.offsetTop - box.offsetTop : box.scrollHeight;
  }, [chatMessages, chatLoading]);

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
        if (empty) {
          setRadarDismissedKey(null);
          setRadarTestsOpen(false);
        } else {
          setRadarOpen(true);
        }
      } catch {}
    });

    es.onerror = () => setSyncState('offline');
    return () => es.close();
  }, []);

  useEffect(() => {
    let alive = true;
    fetch('/api/health')
      .then(r => (r.ok ? r.json() : null))
      .then((h) => {
        if (alive && h && typeof h.aiConfigured === 'boolean') setAiConfigured(h.aiConfigured);
      })
      .catch(() => {});
    return () => { alive = false; };
  }, []);

  // Load selected node detail and refresh automatically on live sync (`graph?.version`)
  useEffect(() => {
    setSelectedRemovedNotice(false);
    if (!selectedId) {
      setNodeDetail(null);
      setImpactResults(null);
      return;
    }
    setSelectedEdge(null);
    setEdgeMembers(null);
    if (selectedId.startsWith('sec:') || selectedId.startsWith('agg:') || selectedId.startsWith('hub:')) {
      return;
    }
    if (graph && !graph.nodes.some(n => n.id === selectedId)) {
      setNodeDetail(null);
      setImpactResults(null);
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
    setAssistantOpen(false);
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
          setRadarDismissedKey(null);
          setRadarTestsOpen(false);
        }
      })
      .catch(() => {});
  }, [compareRevision, activeRevision, graph?.version]);

  const timelineRevisions = useMemo(() => {
    const commits = revisions
      .filter(r => r.revision !== 'WORKTREE')
      .slice()
      .sort((a, b) => String(a.timestamp ?? a.createdAt ?? '').localeCompare(String(b.timestamp ?? b.createdAt ?? '')));
    const wt = revisions.find(r => r.revision === 'WORKTREE');
    return wt ? [...commits, wt] : commits;
  }, [revisions]);

  useEffect(() => {
    if (!timelinePlaying || timelineRevisions.length < 2) return;
    const timer = window.setInterval(() => {
      setActiveRevision((curr) => {
        const idx = timelineRevisions.findIndex(r => r.revision === curr);
        const nextIdx = idx < 0 ? 0 : idx + 1;
        if (nextIdx >= timelineRevisions.length) {
          setTimelinePlaying(false);
          return 'WORKTREE';
        }
        return timelineRevisions[nextIdx].revision;
      });
    }, 1800);
    return () => window.clearInterval(timer);
  }, [timelinePlaying, timelineRevisions]);

  const nodeNameById = useMemo(() => {
    const m = new Map<string, string>();
    if (graph) for (const n of graph.nodes) m.set(n.id, n.name || n.id);
    return m;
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

  const topFiles = useMemo(() => {
    if (!graph) return [];
    return graph.nodes.filter(n => n.type === 'file').sort((a, b) => (a.file ?? a.name).localeCompare(b.file ?? b.name)).slice(0, 150);
  }, [graph]);

  const runImpact = async (scopeOverride?: ImpactScope, depthOverride?: number) => {
    if (!selectedId) return;
    const scope = scopeOverride ?? impactScope;
    const depth = depthOverride ?? impactDepth;
    try {
      const resp = await fetch(`/api/impact?symbol=${encodeURIComponent(selectedId)}&revision=${encodeURIComponent(activeRevision)}&depth=${depth}&scope=${scope}`);
      if (resp.ok) {
        const data = await resp.json();
        setImpactResults(data.results ?? []);
      }
    } catch {}
  };

  const filteredImpact = useMemo(() => {
    if (!impactResults) return [];
    if (impactFilter === 'cross') return impactResults.filter(r => r.crossService);
    if (impactFilter === 'tests') return impactResults.filter(r => r.isTest);
    return impactResults;
  }, [impactResults, impactFilter]);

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

  const jumpToNode = (id: string, inspect = true) => {
    setSelectedEdge(null);
    setSelectedId(id);
    if (inspect) {
      setRightOpen(true);
      setAssistantOpen(false);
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
  };

  const sendChat = async (customQuestion?: string) => {
    const q = (customQuestion ?? chatInput).trim();
    if (!q || chatLoading) return;
    if (!customQuestion) setChatInput('');
    setHighlightIds([]);
    setHighlightPath([]);
    const historyTurns = chatMessages.slice(-6).map(m => ({ role: m.role, content: m.text }));
    setChatMessages(m => [...m, { role: 'user', text: q }]);
    setChatLoading(true);
    const controller = new AbortController();
    chatAbortRef.current = controller;
    try {
      const resp = await fetch('/api/assistant', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({ question: q, revision: activeRevision, selectedId, history: historyTurns }),
      });
      const data: AssistantResponse & { error?: string } = await resp.json();
      if (controller.signal.aborted || activeRevisionRef.current !== activeRevision) return;
      setChatMode(data.mode ?? null);
      const validIds = new Set(graph?.nodes.map(n => n.id) ?? []);
      const ids = (data.highlightIds ?? []).filter(id => validIds.has(id));
      const path = (data.highlightPath ?? []).filter(id => validIds.has(id));
      setHighlightIds(ids);
      setHighlightPath(path);
      if (ids.length || path.length) setLod('symbols');
      if (path.length > 1) {
        showAllServices();
        setSelectedEdge(null);
        setFocusMode(false);
        setImpactResults(null);
        setSelectedId(data.focusNodeId && validIds.has(data.focusNodeId) ? data.focusNodeId : path[0]);
        graphApiRef.current?.fitPath(path);
      } else if (data.focusNodeId && validIds.has(data.focusNodeId)) jumpToNode(data.focusNodeId, false);
      setChatMessages(m => [...m, {
        role: 'assistant',
        text: data.answer ?? data.error ?? 'No response.',
        nodes: data.nodes,
        highlightIds: ids,
        highlightPath: path,
        mode: data.mode,
        toolCalls: data.toolCalls,
      }]);
    } catch (e) {
      if (!(e instanceof DOMException && e.name === 'AbortError')) {
        setChatMessages(m => [...m, { role: 'assistant', text: 'Failed to reach assistant endpoint.' }]);
      }
    } finally {
      if (chatAbortRef.current === controller) {
        chatAbortRef.current = null;
        setChatLoading(false);
      }
    }
  };

  const radarSummaryKey = useMemo(() => {
    if (!changeReport) return '';
    return `${changeReport.base}:${changeReport.target}:${changeReport.summary.filesChanged}:${changeReport.summary.symbolsChanged}:${changeReport.summary.breakingChanges}:${changeReport.findings.map(f => f.id).join(',')}`;
  }, [changeReport]);

  const hasRadarChanges = Boolean(
    changeReport && (
      (changeReport.summary?.filesChanged ?? 0) > 0 ||
      (changeReport.summary?.symbolsChanged ?? 0) > 0 ||
      (changeReport.findings?.length ?? 0) > 0
    ),
  );

  const viewFindingImpact = (finding: ChangeFinding) => {
    const validIds = new Set(graph?.nodes.map(n => n.id) ?? []);
    const consumerIds = (finding.affectedConsumers ?? []).map(c => c.nodeId).filter((id): id is string => Boolean(id && validIds.has(id)));
    const sourceIds = (finding.nodeIds ?? []).filter(id => validIds.has(id));
    const allIds = [...new Set([...sourceIds, ...consumerIds])];
    const path = (finding.paths?.[0] ?? []).filter(id => validIds.has(id));
    setLod('symbols');
    setFocusMode(false);
    setImpactResults(null);
    setHighlightIds(allIds);
    setHighlightPath(path);
    const targetId = consumerIds[0] ?? sourceIds[0] ?? path[0] ?? null;
    if (targetId) {
      setSelectedId(targetId);
      setAssistantOpen(false);
      setRightOpen(true);
    }
    setTimeout(() => {
      if (allIds.length >= 2) graphApiRef.current?.fitPath(allIds);
      else if (path.length >= 2) graphApiRef.current?.fitPath(path);
      else if (targetId) graphApiRef.current?.focusNode(targetId);
    }, 140);
  };

  const explainFindingWithAI = (finding?: ChangeFinding) => {
    setAssistantOpen(true);
    setRightOpen(false);
    const prompt = finding
      ? `What did I just break with ${finding.title}? Which consumers and tests are affected?`
      : 'What did I just break?';
    void sendChat(prompt);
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

  const cancelChat = () => { chatAbortRef.current?.abort(); chatAbortRef.current = null; setChatLoading(false); };

  const askAboutNode = () => {
    if (!nodeDetail) return;
    setRightOpen(false);
    setAssistantOpen(true);
    setChatInput(`Explain ${nodeDetail.node.name}, its dependencies, and what impacts it.`);
  };

  const anyServiceFilter = isolatedService !== null || collapsedServices.length > 0 || hiddenServices.length > 0;

  return (
    <div className="app-shell">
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
          impactResults={impactResults}
          diff={diff}
          changeReport={activeRevision === 'WORKTREE' && !diff ? changeReport : null}
          highlightIds={highlightIds}
          highlightPath={highlightPath}
          expandedClusters={expandedClusters}
          onSelectNode={(id) => {
            setSelectedId(id);
            if (id) {
              setRightOpen(true);
              setAssistantOpen(false);
            }
            if (id && services.some(s => s.id === id)) setSelectedServiceId(id);
          }}
          onSelectEdge={setSelectedEdge}
          onExpandCluster={(c) => setExpandedClusters(prev => (prev.includes(c) ? prev : [...prev, c]))}
          onServicesUpdate={(svcs, regs) => { setServices(svcs); setRegions(regs); }}
          onViewStats={setViewStats}
          onReady={(api) => { graphApiRef.current = api; }}
        />
      )}

      {loading && !graph && <div className="empty-state">Loading architecture graph…</div>}
      {error && <div className="empty-state">Error: {error}</div>}

      <header className="topbar">
        <div className="discovery">
          <button className="outline-trigger" title="Toggle outline & filters" aria-expanded={leftOpen}
            onClick={() => setLeftOpen(o => !o)}>
            <MapIcon size={17} /> Repository outline <ChevronDown size={14} />
          </button>
          <div className="search-wrap">
            <span className="wordmark"><img src="/weavex-logo.png" alt="" />Weavex</span>
            <Search size={18} />
            <input
              placeholder="Search graph…" aria-label="Search files, symbols, routes and tables"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onFocus={() => setSearchFocused(true)}
              onBlur={() => setTimeout(() => setSearchFocused(false), 180)}
            />
            {search && (
              <button className="icon-btn" style={{ padding: 2 }} onClick={() => setSearch('')}>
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

        </div>
        <div className="quick-actions">
          {revisions.length > 1 && (
            <div className="revision-menu">
              <button
                className={`icon-btn ${timelineOpen || activeRevision !== 'WORKTREE' ? 'active' : ''}`}
                title="Toggle Time Machine revision bar"
                onClick={() => setTimelineOpen(o => !o)}
                aria-label="Time Machine"
              >
                <History size={14} />
              </button>
            </div>
          )}

          <div className="change-controls">
            {hasRadarChanges && changeReport && (
              <button
                className={`diff-pill radar-pill ${(changeReport.summary?.breakingChanges ?? 0) > 0 ? 'breaking' : ''}`}
                onClick={() => {
                  setRadarDismissedKey(null);
                  const covered = (leftOpen && window.innerWidth <= 1040) || ((rightOpen || assistantOpen) && window.innerWidth <= 850);
                  if (covered) {
                    setLeftOpen(false);
                    setRightOpen(false);
                    setAssistantOpen(false);
                  }
                  setRadarOpen(o => covered || radarDismissedKey === radarSummaryKey || !o);
                }}
                title="Toggle Live Change Radar"
              >
                {(changeReport.summary?.breakingChanges ?? 0) > 0
                  ? <AlertTriangle size={12} color="var(--danger)" />
                  : <CheckCircle2 size={12} color="var(--success)" />}
                <span>
                  {(changeReport.summary?.breakingChanges ?? 0) > 0
                    ? `${changeReport.summary.breakingChanges} breaking`
                    : `${changeReport.summary.filesChanged} changed`}
                </span>
              </button>
            )}

            {isolatedService && (
              <div className="diff-pill">
                <span>Isolated: {services.find(s => s.id === isolatedService)?.name ?? isolatedService}</span>
                <button className="icon-btn" style={{ padding: 1 }} onClick={() => setIsolatedService(null)}><X size={12} /></button>
              </div>
            )}

            {impactResults && (
              <div className="diff-pill">
                <Zap size={12} color="var(--warning)" />
                <span>{impactResults.length} impacted</span>
                <button className="icon-btn" style={{ padding: 1 }} onClick={() => setImpactResults(null)}><X size={12} /></button>
              </div>
            )}

            {diff && (
              <div className="diff-pill">
                <span style={{ color: 'var(--success)' }}>+{diff.summary.addedNodes}</span>
                <span style={{ color: 'var(--danger)' }}>-{diff.summary.removedNodes}</span>
                <span style={{ color: 'var(--warning)' }}>~{diff.summary.changedNodes}</span>
                <button className="icon-btn" style={{ padding: 1 }} onClick={() => setCompareRevision('')}><X size={12} /></button>
              </div>
            )}

          </div>
          <div className="action-tools">
            <button
              className={`icon-btn ${assistantOpen ? 'active' : ''}`}
              title="Graph assistant"
              onClick={() => { setAssistantOpen(o => !o); setRightOpen(false); }}
            >
              <Bot size={19} />
            </button>
            <button
              className="icon-btn sky-switch"
              title="Toggle theme" aria-label="Toggle theme" aria-pressed={theme === 'dark'}
              onClick={() => setTheme(t => (t === 'dark' ? 'light' : 'dark'))}
            >
              <span>{theme === 'dark' ? <Moon size={15} /> : <Sun size={15} />}</span><Cloud size={18} />
            </button>
            <button className="icon-btn" title="Toggle inspector" onClick={() => { setRightOpen(o => !o); setAssistantOpen(false); }}>
              <PanelRight size={15} />
            </button>
          </div>
        </div>
      </header>

      {leftOpen && (
        <aside className="drawer drawer-left">
          <div className="drawer-header">
            <span>Service & Layer Navigator</span>
            <button className="icon-btn" style={{ padding: 2 }} onClick={() => setLeftOpen(false)}><X size={13} /></button>
          </div>
          <div className="drawer-body">
            {services.length > 0 && (
              <>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                  <div className="section-title">Applications & Services ({services.length})</div>
                  {anyServiceFilter && (
                    <button className="filter-chip on" style={{ padding: '1px 6px', fontSize: 10 }} onClick={showAllServices}>
                      Show all
                    </button>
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
                          <div style={{ fontWeight: 600, fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {svc.name}
                          </div>
                          <div style={{ fontSize: 10, color: 'var(--muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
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
              </>
            )}

            <div className="section-title">Node Groups</div>
            <div className="chip-row">
              {Object.entries(GROUP_COLORS).map(([key, info]) => (
                <button
                  key={key}
                  className={`filter-chip ${enabledGroups.has(key) ? 'on' : ''}`}
                  onClick={() => toggleGroup(key)}
                >
                  <span className="dot" style={{ background: info[theme] }} />
                  {info.label}
                </button>
              ))}
            </div>

            {availableEdgeLabels.length > 0 && (
              <>
                <div className="section-title">Relationships</div>
                <div className="chip-row">
                  {availableEdgeLabels.slice(0, 18).map(([label, count]) => {
                    const on = !enabledEdgeLabels || enabledEdgeLabels.has(label);
                    return (
                      <button
                        key={label}
                        className={`filter-chip ${on ? 'on' : ''}`}
                        onClick={() => toggleEdgeLabel(label)}
                      >
                        {label} <span style={{ opacity: 0.6 }}>{count}</span>
                      </button>
                    );
                  })}
                </div>
              </>
            )}

            <div className="section-title">Repository Files ({topFiles.length})</div>
            {topFiles.map(f => (
              <button
                key={f.id}
                className="list-item"
                style={selectedId === f.id ? { background: 'var(--accent-bg)', color: 'var(--accent)' } : undefined}
                onClick={() => jumpToNode(f.id)}
              >
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {f.file ?? f.name}
                </span>
              </button>
            ))}
          </div>
        </aside>
      )}

      {rightOpen && !assistantOpen && (
        <aside className="drawer drawer-right">
          <div className="drawer-header">
            <span>
              {edgeMembers
                ? `Connection (${edgeMembers.total})`
                : nodeDetail
                  ? nodeDetail.node.name
                  : serviceDetail
                    ? `Service: ${services.find(s => s.id === serviceDetail.service)?.name ?? serviceDetail.service}`
                    : 'Inspector'}
            </span>
            <button className="icon-btn" style={{ padding: 2 }} onClick={() => setRightOpen(false)}><X size={13} /></button>
          </div>
          <div className="drawer-body">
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
                  Click any node, service, or connection in the graph to inspect dependencies, dependents, relationship evidence, and blast radius.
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
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 6 }}>
                  <span className="badge">{nodeDetail.node.type}</span>
                  {nodeDetail.node.kind && <span className="badge">{nodeDetail.node.kind}</span>}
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
                <div className="mono">{nodeDetail.node.id}</div>
                {nodeDetail.node.file && !nodeDetail.node.file.endsWith('/') && (
                  <div className="mono" style={{ marginTop: 4 }}>
                    {nodeDetail.node.file}
                    {nodeDetail.node.line
                      ? `:${nodeDetail.node.line}${nodeDetail.node.endLine && nodeDetail.node.endLine > nodeDetail.node.line ? `–${nodeDetail.node.endLine}` : ''}`
                      : ''}
                  </div>
                )}
                {(() => {
                  const n = nodeDetail.node;
                  const meta = n.metadata ?? {};
                  const params = Array.isArray(n.params) ? n.params : Array.isArray(meta.params) ? meta.params as string[] : [];
                  const returnType = typeof n.returnType === 'string' ? n.returnType : typeof meta.returnType === 'string' ? meta.returnType : '';
                  const signature = typeof n.signature === 'string' ? n.signature : (n.method && n.path ? `${n.method} ${n.path}` : typeof n.path === 'string' ? n.path : '');
                  const docstring = typeof n.docstring === 'string' ? n.docstring : typeof meta.docstring === 'string' ? meta.docstring : typeof meta.jsdoc === 'string' ? meta.jsdoc : '';
                  const nodeFindings = (changeReport?.findings ?? []).filter(f =>
                    f.nodeIds?.includes(n.id) || (n.file && f.location?.file === n.file),
                  );
                  if (!signature && !params.length && !returnType && !docstring && !nodeFindings.length) return null;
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
                      {docstring && (
                        <div className="inspector-field">
                          <div className="inspector-field-label">Documentation</div>
                          <div>{docstring}</div>
                        </div>
                      )}
                      {nodeFindings.length > 0 && (
                        <div className="inspector-field">
                          <div className="inspector-field-label">Active Findings ({nodeFindings.length})</div>
                          {nodeFindings.slice(0, 3).map(f => (
                            <div key={f.id} style={{ marginTop: 3 }}>
                              <span className={`badge ${f.severity === 'CRITICAL' || f.severity === 'HIGH' ? 'danger' : ''}`}>{f.severity}</span>{' '}
                              <span>{f.title}</span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })()}

                <div className="btn-row">
                  <button className="action-btn primary" onClick={() => void runImpact()}>
                    <Zap size={13} /> Blast Radius
                  </button>
                  <button
                    className={`action-btn ${focusMode ? 'primary' : ''}`}
                    onClick={() => setFocusMode(f => !f)}
                  >
                    <Focus size={13} /> {focusMode ? 'Exit Focus' : 'Focus'}
                  </button>
                  <button className="action-btn" onClick={askAboutNode}>
                    <Bot size={13} /> Ask about this node
                  </button>
                </div>
                <div style={{ display: 'flex', gap: 6, marginTop: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                  <span style={{ fontSize: 11, color: 'var(--muted)' }}>Scope:</span>
                  {(['production', 'all'] as ImpactScope[]).map(sc => (
                    <button
                      key={sc}
                      className={`filter-chip ${impactScope === sc ? 'on' : ''}`}
                      onClick={() => { setImpactScope(sc); if (impactResults) void runImpact(sc, impactDepth); }}
                    >
                      {sc === 'production' ? 'Production' : 'All'}
                    </button>
                  ))}
                  <span style={{ fontSize: 11, color: 'var(--muted)', marginLeft: 4 }}>Depth:</span>
                  <select
                    className="compact-select"
                    value={impactDepth}
                    onChange={(e) => { const d = Number(e.target.value); setImpactDepth(d); if (impactResults) void runImpact(impactScope, d); }}
                  >
                    {[2, 4, 6, 8].map(d => <option key={d} value={d}>{d}</option>)}
                  </select>
                </div>

                {impactResults && (
                  <>
                    <div className="section-title">
                      Impacted ({impactResults.length})
                      {' · '}{impactResults.filter(r => r.direct).length} direct
                      {' · '}{impactResults.filter(r => r.crossService).length} cross-app
                      {' · '}{impactResults.filter(r => r.isTest).length} tests
                    </div>
                    <div className="chip-row" style={{ marginBottom: 6 }}>
                      {([['all', 'All'], ['cross', 'Cross-service'], ['tests', 'Tests only']] as const).map(([k, lbl]) => (
                        <button key={k} className={`filter-chip ${impactFilter === k ? 'on' : ''}`} onClick={() => setImpactFilter(k)}>
                          {lbl}
                        </button>
                      ))}
                    </div>
                    {filteredImpact.slice(0, 40).map(r => (
                      <div key={r.id} className="summary-box" style={{ marginTop: 5, cursor: 'pointer' }} onClick={() => {
                        setHighlightPath(r.path);
                        jumpToNode(r.id);
                      }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                          <strong style={{ fontSize: 11.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.name}</strong>
                          <span style={{ display: 'flex', gap: 4 }}>
                            {r.crossService && <span className="badge extracted">cross-app</span>}
                            {r.isTest && <span className="badge">test</span>}
                            <span className="badge danger">{r.hops} hop{r.hops === 1 ? '' : 's'}</span>
                          </span>
                        </div>
                        {r.path.length > 1 && (
                          <div className="path-chain">
                            {r.path.slice(0, 4).map((pid, idx) => (
                              <span key={pid} style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
                                {idx > 0 && <ChevronRight size={10} />}
                                <span>{nodeNameById.get(pid) ?? pid.split(':').at(-1)}</span>
                              </span>
                            ))}
                            {r.path.length > 4 && <span>…</span>}
                          </div>
                        )}
                      </div>
                    ))}
                  </>
                )}

                <div className="section-title">Dependencies ({nodeDetail.dependencies.length})</div>
                {nodeDetail.dependencies.slice(0, 50).map(({ edge, node }, i) => (
                  <button key={`${edge.label}-${node.id}-${i}`} className="list-item" onClick={() => jumpToNode(node.id)}>
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {node.name}
                    </span>
                    <span className={`badge ${edge.provenance.toLowerCase()}`}>{edge.label}</span>
                  </button>
                ))}

                <div className="section-title">Dependents ({nodeDetail.dependents.length})</div>
                {nodeDetail.dependents.slice(0, 50).map(({ edge, node }, i) => (
                  <button key={`${edge.label}-${node.id}-${i}`} className="list-item" onClick={() => jumpToNode(node.id)}>
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {node.name}
                    </span>
                    <span className={`badge ${edge.provenance.toLowerCase()}`}>{edge.label}</span>
                  </button>
                ))}

                {(nodeDetail.dependencies.length > 0 || nodeDetail.dependents.length > 0) && (
                  <>
                    <div className="section-title">Evidence</div>
                    {[...nodeDetail.dependencies, ...nodeDetail.dependents].slice(0, 8).map((item, idx) => {
                      const ev = item.edge.evidence?.[0];
                      const evFile = ev?.file ?? item.edge.file;
                      const showFile = evFile && !evFile.endsWith('/');
                      return (
                        <div key={idx} className="summary-box" style={{ fontSize: 11 }}>
                          <div>
                            <strong>{item.edge.label}</strong> ·{' '}
                            <span className={`badge ${item.edge.provenance.toLowerCase()}`}>{item.edge.provenance}</span>
                          </div>
                          <div className="mono" style={{ marginTop: 3 }}>
                            {ev?.detector ?? item.edge.detector ?? 'core'}
                            {showFile ? ` · ${evFile}${ev?.line ?? item.edge.line ? `:${ev?.line ?? item.edge.line}` : ''}` : ''}
                          </div>
                        </div>
                      );
                    })}
                  </>
                )}
              </>
            )}
          </div>
        </aside>
      )}

      {assistantOpen && (
        <aside className="drawer drawer-right assistant-drawer">
          <div className="drawer-header assistant-header">
            <span className="assistant-title"><span className="assistant-mark"><Sparkles size={14} /></span>Weavex AI</span>
            <span className="assistant-mode">{chatMode ?? (aiConfigured ? 'ai chat ready' : 'local deterministic search')}</span>
            <button className="icon-btn" style={{ padding: 2 }} onClick={() => setAssistantOpen(false)} aria-label="Close assistant"><X size={13} /></button>
          </div>
          <div ref={messagesRef} className="drawer-body assistant-messages">
            {chatMessages.length === 0 && (
              <div className="assistant-welcome">
                <div className="welcome-icon"><Sparkles size={18} /></div>
                <strong>Understand your codebase</strong>
                <p>Ask about architecture, dependencies, routes, data stores, or change impact.</p>
                <button className="suggestion-card" onClick={() => setChatInput('What did I just change and what could break?')}><span>WORKTREE</span>What did I just change and what could break?<ChevronRight size={14} /></button>
                <button className="suggestion-card" style={{ marginTop: 6 }} onClick={() => setChatInput('What did I just break?')}><span>CONTRACT</span>What did I just break?<ChevronRight size={14} /></button>
                <button className="suggestion-card" style={{ marginTop: 6 }} onClick={() => setChatInput('Which tests should I run?')}><span>TESTS</span>Which tests should I run?<ChevronRight size={14} /></button>
              </div>
            )}
            {chatMessages.map((msg, i) => (
              <div key={i} className={`chat-turn ${msg.role}`}>
                {msg.role === 'assistant' && <div className="chat-avatar"><Sparkles size={12} /></div>}
                <div className={`chat-bubble ${msg.role === 'user' ? 'user-bubble' : ''}`}>
                  {msg.role === 'assistant' && msg.mode && <div className="mode-label">{msg.mode}</div>}
                  <div style={{ whiteSpace: 'pre-wrap' }}>{msg.text}</div>
                  {msg.nodes && msg.nodes.length > 0 && (
                    <div className="citation-list">
                      <div className="citation-label">Evidence</div>
                      {msg.nodes.map(n => (
                        <button key={n.id} className="citation" onClick={() => { setLod('symbols'); jumpToNode(n.id); }} title={`Focus ${n.name} in graph`}>
                          <span className="citation-file"><strong>{n.name}</strong>{n.file && n.file !== n.name ? ' · ' + n.file : ''}</span>
                          {n.line ? <span className="citation-line">:{n.line}</span> : null}
                          <span className="citation-kind">{n.type}</span><Crosshair size={12} />
                        </button>
                      ))}
                    </div>
                  )}
                  {msg.toolCalls && msg.toolCalls.length > 0 && (
                    <details className="tool-calls">
                      <summary>Used {msg.toolCalls.length} graph tool{msg.toolCalls.length === 1 ? '' : 's'}</summary>
                      {msg.toolCalls.map((call, j) => (
                        <div key={`${call.name}-${j}`} className="tool-call">
                          <strong>{call.name}</strong>
                          {call.resultCount != null && <span className="badge">{call.resultCount} results</span>}
                          <code>{JSON.stringify(call.args)}</code>
                        </div>
                      ))}
                    </details>
                  )}
                </div>
              </div>
            ))}
            {chatLoading && <div className="chat-turn assistant"><div className="chat-avatar"><LoaderCircle size={13} className="spin" /></div><div className="chat-bubble thinking">Tracing graph evidence…</div></div>}
          </div>
          <form className="assistant-composer" onSubmit={e => { e.preventDefault(); void sendChat(); }}>
            <div className="composer-context">
              <span className="context-dot" />{activeRevision === 'WORKTREE' ? 'WORKTREE' : activeRevision.slice(0, 8)}
              {selectedId && <span className="context-selection" title={selectedId}>{graph?.nodes.find(n => n.id === selectedId)?.name ?? selectedId}</span>}
            </div>
            <div className="composer-row">
              <input
                value={chatInput}
                onChange={(e) => setChatInput(e.target.value)}
                placeholder="Ask about your architecture…"
                aria-label="Ask Weavex AI"
              />
              {chatLoading ? (
                <button type="button" className="cancel-btn" onClick={cancelChat} title="Cancel response"><X size={15} /></button>
              ) : (
                <button type="submit" className="send-btn" disabled={!chatInput.trim()} title="Send question"><Send size={14} /></button>
              )}
            </div>
            <div className="composer-footnote">Answers include clickable graph evidence</div>
          </form>
        </aside>
      )}

      {hasRadarChanges && changeReport && radarOpen && radarDismissedKey !== radarSummaryKey && (
        <section
          className="radar-panel"

          aria-label="Live Change Radar"
        >
          <div className="radar-header">
            <span className={`radar-dot ${(changeReport.summary?.breakingChanges ?? 0) > 0 ? 'breaking' : 'safe'}`} />
            <strong>LIVE CHANGES</strong>
            <span className="badge">
              {changeReport.base === 'UNBORN' ? 'NEW' : changeReport.base.slice(0, 7)} → {changeReport.target}
            </span>
            <div className="radar-header-actions">
              {(highlightIds.length > 0 || highlightPath.length > 0) && (
                <button className="icon-btn" title="Clear radar highlights" onClick={() => { setHighlightIds([]); setHighlightPath([]); }}>
                  <RotateCcw size={12} />
                </button>
              )}
              <button className="icon-btn" title="Collapse" onClick={() => setRadarOpen(false)} aria-label="Collapse Live Change Radar">
                <span style={{ fontSize: 12, fontWeight: 700, lineHeight: 1 }}>−</span>
              </button>
              <button className="icon-btn" title="Dismiss" onClick={() => setRadarDismissedKey(radarSummaryKey)} aria-label="Dismiss Live Change Radar">
                <X size={12} />
              </button>
            </div>
          </div>

          <div className="radar-metrics">
            <span><strong>{changeReport.summary.filesChanged}</strong> files</span>
            <span><strong>{changeReport.summary.symbolsChanged}</strong> symbols</span>
            <span><strong>{changeReport.summary.affectedNodes}</strong> affected</span>
            <span style={{ color: (changeReport.summary.breakingChanges ?? 0) > 0 ? 'var(--danger)' : 'var(--success)' }}>
              <strong>{changeReport.summary.breakingChanges ?? 0}</strong> breaking
            </span>
          </div>

          <div className="radar-body">
            {(['CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'INFO'] as const).map((sev) => {
              const group = (changeReport.findings ?? []).filter(f => f.severity === sev);
              if (!group.length) return null;
              return (
                <div key={sev} className="radar-group">
                  <div className={`radar-sev sev-${sev.toLowerCase()}`}>{sev} ({group.length})</div>
                  {group.slice(0, 4).map((f) => {
                    const targetJumpId = f.affectedConsumers?.[0]?.nodeId ?? f.nodeIds?.[0] ?? null;
                    return (
                      <div key={f.id} className="radar-card">
                        <div className="radar-card-title">{f.title}</div>
                        {f.location?.file && (
                          <button
                            className="radar-loc"
                            disabled={!targetJumpId}
                            onClick={() => targetJumpId && jumpToNode(targetJumpId)}
                          >
                            {f.location.file}{f.location.line ? `:${f.location.line}` : ''}
                            {(f.affectedConsumers?.length ?? 0) > 0 ? ` · ${f.affectedConsumers!.length} consumer(s)` : ''}
                          </button>
                        )}
                        <div className="radar-card-desc">{f.explanation}</div>
                        <div className="radar-actions">
                          <button className="filter-chip on" onClick={() => viewFindingImpact(f)}>View impact</button>
                          <button className="filter-chip" onClick={() => explainFindingWithAI(f)}>{aiConfigured ? 'Explain with AI' : 'Explain finding'}</button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              );
            })}

            {radarTestsOpen && (
              <div className="radar-tests">
                <div className="radar-sev" style={{ color: 'var(--accent)' }}>
                  <FlaskConical size={11} style={{ marginRight: 4, verticalAlign: 'middle' }} />
                  Suggested Tests ({changeReport.affectedTests?.totalFiles ?? 0})
                </div>
                {changeReport.affectedTests?.tests?.length ? (
                  <>
                    {changeReport.affectedTests.tests.slice(0, 5).map((t) => (
                      <div key={t.file} className="radar-test-item">
                        <code>{t.file}</code>
                        <span className="badge">{t.runner}</span>
                      </div>
                    ))}
                    {changeReport.affectedTests.commands?.length ? (
                      <div className="radar-test-cmd">
                        <code>
                          {typeof changeReport.affectedTests.commands[0] === 'string'
                            ? changeReport.affectedTests.commands[0]
                            : changeReport.affectedTests.commands[0].command}
                        </code>
                      </div>
                    ) : null}
                  </>
                ) : (
                  <div className="radar-card-desc">No statically linked tests identified.</div>
                )}
              </div>
            )}
          </div>

          <div className="radar-footer">
            <button className="filter-chip" onClick={toggleSuggestedTestsOverlay}>
              <FlaskConical size={11} style={{ marginRight: 4, verticalAlign: 'middle' }} />
              {radarTestsOpen ? 'Hide tests' : `Show suggested tests (${changeReport.affectedTests?.totalFiles ?? 0})`}
            </button>
            <button className="filter-chip" onClick={() => explainFindingWithAI()}>
              <Sparkles size={11} style={{ marginRight: 4, verticalAlign: 'middle' }} />
              {aiConfigured ? 'Explain with AI' : 'Explain finding'}
            </button>
          </div>
        </section>
      )}

      {(timelineOpen || activeRevision !== 'WORKTREE') && timelineRevisions.length > 0 && (
        <section className="timeline-strip" aria-label="Weavex Time Machine">
          <div className="timeline-controls">
            <GitCompare size={13} color="var(--muted)" />
            <select className="compact-select" value={activeRevision} onChange={(e) => setActiveRevision(e.target.value)} title="Active revision">
              {revisions.map(r => (
                <option key={r.revision} value={r.revision}>
                  {r.revision === 'WORKTREE' ? 'WORKTREE' : (r.shortSha || r.revision.slice(0, 8))}
                </option>
              ))}
            </select>
            <select className="compact-select" value={compareRevision} onChange={(e) => setCompareRevision(e.target.value)} title="Compare against revision">
              <option value="">Diff…</option>
              {revisions.filter(r => r.revision !== activeRevision).map(r => (
                <option key={r.revision} value={r.revision}>
                  vs {r.revision === 'WORKTREE' ? 'WORKTREE' : (r.shortSha || r.revision.slice(0, 8))}
                </option>
              ))}
            </select>

            <button
              className="icon-btn"
              title="Previous revision"
              onClick={() => {
                setTimelinePlaying(false);
                const idx = timelineRevisions.findIndex(r => r.revision === activeRevision);
                if (idx > 0) setActiveRevision(timelineRevisions[idx - 1].revision);
              }}
              disabled={timelineRevisions.findIndex(r => r.revision === activeRevision) <= 0}
            >
              <ChevronLeft size={14} />
            </button>
            <button
              className="icon-btn"
              title={timelinePlaying ? 'Pause playback' : 'Play evolution'}
              onClick={() => {
                if (!timelinePlaying && activeRevision === 'WORKTREE' && timelineRevisions.length > 1) {
                  setActiveRevision(timelineRevisions[0].revision);
                }
                setTimelinePlaying(p => !p);
              }}
            >
              {timelinePlaying ? <Pause size={13} /> : <Play size={13} />}
            </button>
            <button
              className="icon-btn"
              title="Next revision"
              onClick={() => {
                setTimelinePlaying(false);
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

          <div className="timeline-nodes">
            {timelineRevisions.slice(-10).map((r) => {
              const isActive = r.revision === activeRevision;
              const isWt = r.revision === 'WORKTREE';
              const label = isWt ? 'LIVE' : (r.shortSha || r.revision.slice(0, 7));
              return (
                <button
                  key={r.revision}
                  className={`timeline-node ${isActive ? 'active' : ''}`}
                  onClick={() => { setTimelinePlaying(false); setActiveRevision(r.revision); }}
                  title={isWt ? 'Live working tree' : `${label}${r.message ? ' — ' + r.message : ''}${r.author ? ' (' + r.author + ')' : ''}`}
                >
                  {label}
                </button>
              );
            })}
          </div>

          {(() => {
            const curMeta = timelineRevisions.find(r => r.revision === activeRevision);
            if (!curMeta || curMeta.revision === 'WORKTREE') return null;
            return (
              <div className="timeline-meta" title={curMeta.message || curMeta.revision}>
                <strong>{curMeta.shortSha || curMeta.revision.slice(0, 7)}</strong>
                {curMeta.message && <span>{curMeta.message}</span>}
              </div>
            );
          })()}

          {activeRevision !== 'WORKTREE' && (
            <button
              className="filter-chip on"
              onClick={() => {
                setTimelinePlaying(false);
                setCompareRevision('');
                setActiveRevision('WORKTREE');
              }}
            >
              Return to Live
            </button>
          )}
          <button className="icon-btn" title="Close timeline" onClick={() => { setTimelinePlaying(false); setTimelineOpen(false); }}>
            <X size={13} />
          </button>
        </section>
      )}

      <footer className="bottombar">
        <div className="stats-pill">
          {viewStats && <span>showing <strong>{viewStats.visibleNodes}</strong>/{graph?.nodes.length ?? 0} nodes</span>}
          {!viewStats && <span><strong>{graph?.nodes.length ?? 0}</strong> nodes</span>}
          <span><strong>{viewStats?.visibleEdges ?? graph?.edges.length ?? 0}</strong> edges</span>
          <span><strong>{graph?.fileCount ?? 0}</strong> files</span>
          <span><strong>{graph?.unresolvedCount ?? 0}</strong> unresolved</span>
          {graph?.analysis?.mode && (
            <span
              className="badge"
              style={{ marginLeft: 4 }}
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
          <span style={{ opacity: 0.75 }}>
            {syncState === 'connected' ? 'Live' : syncState === 'updating' ? 'Syncing…' : 'Offline'}
          </span>
        </div>

        <details className="legend">
          <summary>Legend <ChevronDown size={15} /></summary>
          <div className="legend-content">
              {colorMode === 'type' && !impactResults && <>
              <div className="section-title">Node groups</div>
              <div className="legend-groups">
                {Object.entries(GROUP_COLORS).map(([key, info]) => (
                  <span className="legend-item" key={key}>
                    <span className="dot" style={{background:info[theme]}} />{info.label}
                  </span>
                ))}
              </div>
            </>}
            {!impactResults && colorMode === 'service' && <div className="section-title">Services</div>}
            {!impactResults && colorMode === 'subsystem' && <div>Each color groups nodes from the same subsystem.</div>}
            <div className="legend-hint">Select a node to trace its connections.</div>
            {!impactResults && colorMode === 'service' && services.length > 0 && (
              <div className="legend-pill">
                {services.map(s => (
                  <span key={s.id} className="legend-item">
                    <span className="dot" style={{ background: serviceColors(s.hue, theme).accent }} />
                    {s.name}
                  </span>
                ))}
                <span className="legend-item">
                  <span className="dot" style={{ background: theme === 'dark' ? '#2dd4bf' : '#0d9488' }} />
                  Shared
                </span>
              </div>
            )}
            {!impactResults && colorMode === 'impact' && (
              <div className="legend-pill">
                <span className="legend-item"><span className="dot" style={{ background: theme === 'dark' ? '#38bdf8' : '#0284c7' }} />Service-local</span>
                <span className="legend-item"><span className="dot" style={{ background: theme === 'dark' ? '#34d399' : '#059669' }} />Shared DB/Queue</span>
                <span className="legend-item"><span className="dot" style={{ background: theme === 'dark' ? '#f472b6' : '#db2777' }} />Cross-service</span>
                <span className="legend-item"><span className="dot" style={{ background: theme === 'dark' ? '#a78bfa' : '#7c3aed' }} />Tests</span>
              </div>
            )}
            {impactResults && (
              <div className="legend-pill">
                <span className="legend-item"><span className="dot" style={{ background: impactStyle('selected', theme).color }} />Target</span>
                <span className="legend-item"><span className="dot" style={{ background: impactStyle('direct', theme).color }} />1 hop</span>
                <span className="legend-item"><span className="dot" style={{ background: impactStyle('near', theme).color }} />2 hops</span>
                <span className="legend-item"><span className="dot" style={{ background: impactStyle('far', theme).color }} />3+ hops</span>
                <span className="legend-item"><span className="dot" style={{ background: impactStyle('test', theme).color }} />Tests</span>
              </div>
            )}

          </div>
        </details>
        <div className="toolbar-group zoom-rail">
          <button className="icon-btn" title="Zoom in" onClick={() => graphApiRef.current?.zoomIn()}><ZoomIn size={14} /></button>
          <button className="icon-btn" title="Zoom out" onClick={() => graphApiRef.current?.zoomOut()}><ZoomOut size={14} /></button>
          <button className="icon-btn" title="Fit to view" onClick={() => graphApiRef.current?.fit()}><Maximize2 size={14} /></button>
          <button className="icon-btn" title="Reset layout" onClick={() => graphApiRef.current?.resetPositions()}><RotateCcw size={14} /></button>
        </div>
      </footer>
    </div>
  );
}
