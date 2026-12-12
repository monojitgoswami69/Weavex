import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Search, Sun, Moon, PanelLeft, PanelRight, Maximize2, ZoomIn, ZoomOut,
  RotateCcw, Focus, Zap, GitCompare, MessageSquare, X, Send, Layers,
} from 'lucide-react';
import GraphView from './GraphView';
import { GROUP_COLORS, groupForNode } from './palette';
import type {
  AssistantResponse, DiffResponse, GraphDeltaPayload, GraphResponse,
  ImpactResult, LodLevel, NodeDetailResponse, WeavexEdge, WeavexNode,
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
    (localStorage.getItem('weavex-theme') as ThemeMode) || 'dark');
  const [graph, setGraph] = useState<GraphResponse | null>(null);
  const [revisions, setRevisions] = useState<RevisionMeta[]>([]);
  const [activeRevision, setActiveRevision] = useState('WORKTREE');
  const [compareRevision, setCompareRevision] = useState<string>('');
  const [diff, setDiff] = useState<DiffResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [syncState, setSyncState] = useState<'connected' | 'updating' | 'offline'>('offline');

  const [lod, setLod] = useState<LodLevel>('architecture');
  const autoLodPicked = useRef(false);
  const [expandedClusters, setExpandedClusters] = useState<string[]>([]);
  const [viewStats, setViewStats] = useState<{ visibleNodes: number; visibleEdges: number } | null>(null);

  const [enabledGroups, setEnabledGroups] = useState<Set<string>>(
    () => new Set(Object.keys(GROUP_COLORS)));
  const [enabledEdgeLabels, setEnabledEdgeLabels] = useState<Set<string> | null>(null);

  const [leftOpen, setLeftOpen] = useState(true);
  const [rightOpen, setRightOpen] = useState(true);
  const [assistantOpen, setAssistantOpen] = useState(false);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [nodeDetail, setNodeDetail] = useState<NodeDetailResponse | null>(null);
  const [focusMode, setFocusMode] = useState(false);
  const [impactResults, setImpactResults] = useState<ImpactResult[] | null>(null);
  const [highlightIds, setHighlightIds] = useState<string[]>([]);
  const [highlightPath, setHighlightPath] = useState<string[]>([]);

  const [search, setSearch] = useState('');
  const [searchFocused, setSearchFocused] = useState(false);

  const [chatInput, setChatInput] = useState('');
  const [chatMessages, setChatMessages] = useState<Array<{
    role: 'user' | 'assistant';
    text: string;
    nodes?: Array<{ id: string; name: string; type: string }>;
    highlightIds?: string[];
    highlightPath?: string[];
  }>>([]);
  const [chatLoading, setChatLoading] = useState(false);

  const graphRef = useRef<GraphResponse | null>(null);
  const activeRevisionRef = useRef(activeRevision);
  // Publish synchronously so consecutive SSE events see the same version as React.
  const requestId = useRef(0);
  const publish = (next: GraphResponse) => {
    graphRef.current = next;
    setGraph(next);
  };
  activeRevisionRef.current = activeRevision;

  const graphApiRef = useRef<{
    fit: () => void; zoomIn: () => void; zoomOut: () => void;
    focusNode: (id: string) => void; resetPositions: () => void;
  } | null>(null);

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
      publish(data);
      if (!autoLodPicked.current) {
        setLod(data.nodes.length > 2500 ? 'architecture' : 'modules');
        autoLodPicked.current = true;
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

  // Live SSE synchronization with versioned graph deltas & missed-update recovery
  useEffect(() => {
    const es = new EventSource('/api/events');
    es.addEventListener('connected', async (ev) => {
      setSyncState('connected');
      try {
        const payload = JSON.parse((ev as MessageEvent).data);
        const cur = graphRef.current;
        if (activeRevisionRef.current !== 'WORKTREE' || cur?.revision !== 'WORKTREE') return;
        if (payload.version < (cur.version ?? 0)) {
          // A restarted local server may have reset its sequence.
          await loadGraph('WORKTREE');
        } else if (payload.version > (cur.version ?? 0)) {
          const generation = requestId.current;
          const resp = await fetch(`/api/graph?revision=WORKTREE&sinceVersion=${cur.version ?? 0}`);
          if (!resp.ok) throw new Error('Could not recover graph');
          const patch = await resp.json();
          if (generation !== requestId.current || graphRef.current !== cur ||
              activeRevisionRef.current !== 'WORKTREE' || patch.version <= (cur.version ?? 0)) return;
          if (patch.mode !== 'delta') publish(patch);
          else if (patch.baseVersion === cur.version) publish(applyGraphDelta(cur, patch));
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
        // Never overwrite an active historical revision view!
        if (activeRevisionRef.current !== 'WORKTREE') return;
        const prev = graphRef.current;
        if (!prev || prev.revision !== 'WORKTREE') return;
        if (delta.version <= (prev.version ?? 0)) return;
        if (delta.baseVersion !== prev.version) {
          void loadGraph('WORKTREE');
          return;
        }
        publish(applyGraphDelta(prev, delta));
        loadRevisions();
      } catch {}
    });

    // Backward-compatible fallback for generic graph-update events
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

    es.onerror = () => setSyncState('offline');
    return () => es.close();
  }, []);

  // Load selected node detail (skip server fetch for synthesized aggregate cluster nodes)
  useEffect(() => {
    if (!selectedId) {
      setNodeDetail(null);
      setImpactResults(null);
      return;
    }
    setRightOpen(true);
    setAssistantOpen(false);
    if (selectedId.startsWith('cluster:')) {
      const agg = graph?.nodes.find(n => n.id === selectedId);
      if (agg) {
        setNodeDetail({
          node: agg,
          nodeMeta: { group: groupForNode(agg), lod: 0, label: 'Architectural Cluster' },
          dependencies: [],
          dependents: [],
        });
      }
      return;
    }
    fetch(`/api/node?id=${encodeURIComponent(selectedId)}&revision=${encodeURIComponent(activeRevision)}`)
      .then(r => (r.ok ? r.json() : null))
      .then(data => setNodeDetail(data))
      .catch(() => setNodeDetail(null));
  }, [selectedId, activeRevision]);

  useEffect(() => {
    if (!compareRevision || compareRevision === activeRevision) {
      setDiff(null);
      return;
    }
    fetch(`/api/diff?from=${encodeURIComponent(compareRevision)}&to=${encodeURIComponent(activeRevision)}&limit=5000`)
      .then(r => (r.ok ? r.json() : null))
      .then(data => setDiff(data))
      .catch(() => setDiff(null));
  }, [compareRevision, activeRevision]);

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
    return graph.nodes.filter(n => n.type === 'file').sort((a, b) => (a.file ?? a.name).localeCompare(b.file ?? b.name)).slice(0, 200);
  }, [graph]);

  const runImpact = async () => {
    if (!selectedId || selectedId.startsWith('cluster:')) return;
    try {
      const resp = await fetch(`/api/impact?symbol=${encodeURIComponent(selectedId)}&revision=${encodeURIComponent(activeRevision)}&depth=6`);
      if (resp.ok) {
        const data = await resp.json();
        setImpactResults(data.results ?? []);
      }
    } catch {}
  };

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
      if (!prev) {
        return new Set(availableEdgeLabels.map(([l]) => l).filter(l => l !== label));
      }
      const next = new Set(prev);
      if (next.has(label)) next.delete(label);
      else next.add(label);
      return next.size === availableEdgeLabels.length ? null : next;
    });
  };

  const jumpToNode = (id: string) => {
    setSelectedId(id);
    setSearchFocused(false);
    const targetNode = graph?.nodes.find(n => n.id === id);
    const needsSymbols = targetNode && ['function', 'class', 'method', 'interface', 'enum', 'hook', 'validation_schema', 'test_case'].includes(targetNode.type);
    const needsAll = targetNode && ['column', 'type_alias', 'exported_constant', 'decorator', 'env_var'].includes(targetNode.type);
    setLod(prev => {
      if (needsAll) return 'all';
      if (needsSymbols && (prev === 'overview' || prev === 'architecture' || prev === 'modules')) return 'symbols';
      if (prev === 'overview' || prev === 'architecture') return 'modules';
      return prev;
    });
    setTimeout(() => graphApiRef.current?.focusNode(id), 180);
  };

  const sendChat = async () => {
    const q = chatInput.trim();
    if (!q || chatLoading) return;
    setChatInput('');
    const historyTurns = chatMessages.slice(-6).map(m => ({ role: m.role, content: m.text }));
    setChatMessages(m => [...m, { role: 'user', text: q }]);
    setChatLoading(true);
    try {
      const resp = await fetch('/api/assistant', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ question: q, revision: activeRevision, history: historyTurns }),
      });
      const data: AssistantResponse & { error?: string } = await resp.json();
      if (data.highlightIds?.length) setHighlightIds(data.highlightIds);
      if (data.highlightPath?.length) setHighlightPath(data.highlightPath);
      if (data.focusNodeId) jumpToNode(data.focusNodeId);
      setChatMessages(m => [...m, {
        role: 'assistant',
        text: data.answer ?? data.error ?? 'No response.',
        nodes: data.nodes,
        highlightIds: data.highlightIds,
        highlightPath: data.highlightPath,
      }]);
    } catch {
      setChatMessages(m => [...m, { role: 'assistant', text: 'Failed to reach assistant endpoint.' }]);
    } finally {
      setChatLoading(false);
    }
  };

  return (
    <div className="app-shell">
      {graph && graph.nodes.length > 0 && (
        <GraphView
          nodes={graph.nodes}
          edges={graph.edges}
          theme={theme}
          lod={lod}
          enabledGroups={enabledGroups}
          enabledEdgeLabels={enabledEdgeLabels}
          selectedId={selectedId}
          focusMode={focusMode}
          impactResults={impactResults}
          diff={diff}
          highlightIds={highlightIds}
          highlightPath={highlightPath}
          expandedClusters={expandedClusters}
          onSelectNode={setSelectedId}
          onExpandCluster={(c) => setExpandedClusters(prev => (prev.includes(c) ? prev : [...prev, c]))}
          onViewStats={setViewStats}
          onReady={(api) => { graphApiRef.current = api; }}
        />
      )}

      {loading && !graph && <div className="empty-state">Loading architecture graph…</div>}
      {error && <div className="empty-state">Error: {error}</div>}

      <header className="topbar">
        <div className="brand-pill">
          <span className={`status-dot ${syncState === 'updating' ? 'updating' : syncState === 'offline' ? 'offline' : ''}`} />
          <strong>Weavex</strong>
          <button className="icon-btn" title="Toggle outline & filters" onClick={() => setLeftOpen(o => !o)}>
            <PanelLeft size={15} />
          </button>
        </div>

        <div className="search-wrap">
          <Search size={14} color="var(--muted)" />
          <input
            placeholder="Search files, symbols, routes, tables…"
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
                <button key={n.id} className="search-item" onMouseDown={() => jumpToNode(n.id)}>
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

        {revisions.length > 1 && (
          <div className="toolbar-group">
            <GitCompare size={13} color="var(--muted)" />
            <select className="compact-select" value={activeRevision} onChange={(e) => setActiveRevision(e.target.value)} title="Active revision">
              {revisions.map(r => (
                <option key={r.revision} value={r.revision}>
                  {r.revision === 'WORKTREE' ? 'WORKTREE' : r.revision.slice(0, 8)}
                </option>
              ))}
            </select>
            <select className="compact-select" value={compareRevision} onChange={(e) => setCompareRevision(e.target.value)} title="Compare against revision">
              <option value="">Diff…</option>
              {revisions.filter(r => r.revision !== activeRevision).map(r => (
                <option key={r.revision} value={r.revision}>
                  vs {r.revision === 'WORKTREE' ? 'WORKTREE' : r.revision.slice(0, 8)}
                </option>
              ))}
            </select>
          </div>
        )}

        <div className="spacer" />

        {highlightIds.length > 0 && (
          <div className="diff-pill">
            <span>{highlightIds.length} highlighted</span>
            <button className="icon-btn" style={{ padding: 1 }} onClick={() => { setHighlightIds([]); setHighlightPath([]); }}><X size={12} /></button>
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
            {diff.summary.renamedNodes ? <span title="Detected renames">⇄{diff.summary.renamedNodes}</span> : null}
            {diff.summary.truncated && <span className="badge">partial</span>}
            <button className="icon-btn" style={{ padding: 1 }} onClick={() => setCompareRevision('')}><X size={12} /></button>
          </div>
        )}

        <div className="toolbar-group">
          <button
            className={`icon-btn ${assistantOpen ? 'active' : ''}`}
            title="Graph assistant"
            onClick={() => { setAssistantOpen(o => !o); setRightOpen(false); }}
          >
            <MessageSquare size={15} />
          </button>
          <button
            className="icon-btn"
            title="Toggle theme"
            onClick={() => setTheme(t => (t === 'dark' ? 'light' : 'dark'))}
          >
            {theme === 'dark' ? <Sun size={15} /> : <Moon size={15} />}
          </button>
          <button className="icon-btn" title="Toggle inspector" onClick={() => { setRightOpen(o => !o); setAssistantOpen(false); }}>
            <PanelRight size={15} />
          </button>
        </div>
      </header>

      {leftOpen && (
        <aside className="drawer drawer-left">
          <div className="drawer-header">
            <span>Architecture Layers</span>
            <button className="icon-btn" style={{ padding: 2 }} onClick={() => setLeftOpen(false)}><X size={13} /></button>
          </div>
          <div className="drawer-body">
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
                  {availableEdgeLabels.slice(0, 20).map(([label, count]) => {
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
            <span>{nodeDetail ? nodeDetail.node.name : 'Inspector'}</span>
            <button className="icon-btn" style={{ padding: 2 }} onClick={() => setRightOpen(false)}><X size={13} /></button>
          </div>
          <div className="drawer-body">
            {!nodeDetail ? (
              <div style={{ color: 'var(--muted)', lineHeight: 1.55 }}>
                Click any node or cluster in the graph to inspect dependencies, dependents, relationship evidence, and blast radius.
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
            ) : (
              <>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 6 }}>
                  <span className="badge">{nodeDetail.node.type}</span>
                  {nodeDetail.node.kind && <span className="badge">{nodeDetail.node.kind}</span>}
                  {nodeDetail.node.method && <span className="badge extracted">{nodeDetail.node.method}</span>}
                </div>
                <div className="mono">{nodeDetail.node.id}</div>
                {nodeDetail.node.file && (
                  <div className="mono" style={{ marginTop: 4 }}>
                    {nodeDetail.node.file}{nodeDetail.node.line ? `:${nodeDetail.node.line}` : ''}
                  </div>
                )}
                {nodeDetail.node.summary && (
                  <div className="summary-box">{nodeDetail.node.summary}</div>
                )}

                {!nodeDetail.node.id.startsWith('cluster:') && (
                  <div className="btn-row">
                    <button className="action-btn primary" onClick={runImpact}>
                      <Zap size={13} /> Blast Radius
                    </button>
                    <button
                      className={`action-btn ${focusMode ? 'primary' : ''}`}
                      onClick={() => setFocusMode(f => !f)}
                    >
                      <Focus size={13} /> {focusMode ? 'Exit Focus' : 'Focus'}
                    </button>
                  </div>
                )}

                {impactResults && (
                  <>
                    <div className="section-title">Impacted ({impactResults.length})</div>
                    {impactResults.slice(0, 40).map(r => (
                      <button key={r.id} className="list-item" onClick={() => jumpToNode(r.id)}>
                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.name}</span>
                        <span className="badge danger">{r.hops} hop{r.hops === 1 ? '' : 's'}</span>
                      </button>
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
                      return (
                        <div key={idx} className="summary-box" style={{ fontSize: 11 }}>
                          <div>
                            <strong>{item.edge.label}</strong> ·{' '}
                            <span className={`badge ${item.edge.provenance.toLowerCase()}`}>{item.edge.provenance}</span>
                          </div>
                          <div className="mono" style={{ marginTop: 3 }}>
                            {ev?.detector ?? item.edge.detector ?? 'core'}
                            {ev?.file || item.edge.file ? ` · ${ev?.file ?? item.edge.file}${ev?.line ?? item.edge.line ? `:${ev?.line ?? item.edge.line}` : ''}` : ''}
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
        <aside className="drawer drawer-right">
          <div className="drawer-header">
            <span>Graph Assistant</span>
            <button className="icon-btn" style={{ padding: 2 }} onClick={() => setAssistantOpen(false)}><X size={13} /></button>
          </div>
          <div className="drawer-body" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {chatMessages.length === 0 && (
              <div style={{ color: 'var(--muted)', fontSize: 12, lineHeight: 1.5 }}>
                Ask about routes, database tables, impact of a symbol, packages, or tests. Uses graph-grounded tools offline, and optionally <code>WEAVEX_AI_URL</code> for natural-language synthesis.
              </div>
            )}
            {chatMessages.map((msg, i) => (
              <div key={i} className="summary-box" style={msg.role === 'user' ? { background: 'var(--accent-bg)', borderColor: 'var(--accent)' } : undefined}>
                <div style={{ fontSize: 10, textTransform: 'uppercase', color: 'var(--muted)', marginBottom: 3 }}>{msg.role}</div>
                <div style={{ whiteSpace: 'pre-wrap' }}>{msg.text}</div>
                {msg.nodes && msg.nodes.length > 0 && (
                  <div className="chip-row" style={{ marginTop: 6 }}>
                    {msg.nodes.map(n => (
                      <button key={n.id} className="filter-chip on" onClick={() => jumpToNode(n.id)}>
                        {n.name}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
          <div style={{ padding: 10, borderTop: '1px solid var(--border)', display: 'flex', gap: 6 }}>
            <input
              value={chatInput}
              onChange={(e) => setChatInput(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && sendChat()}
              placeholder="e.g. routes, impact of X, tables…"
              style={{ flex: 1, background: 'var(--chip)', border: '1px solid var(--border)', borderRadius: 7, padding: '6px 8px', color: 'var(--text)', outline: 'none' }}
            />
            <button className="action-btn primary" style={{ flex: 'none', padding: '6px 10px' }} onClick={sendChat} disabled={chatLoading}>
              <Send size={13} />
            </button>
          </div>
        </aside>
      )}

      <footer className="bottombar">
        <div className="stats-pill">
          {viewStats && <span>showing <strong>{viewStats.visibleNodes}</strong>/{graph?.nodes.length ?? 0} nodes</span>}
          {!viewStats && <span><strong>{graph?.nodes.length ?? 0}</strong> nodes</span>}
          <span><strong>{viewStats?.visibleEdges ?? graph?.edges.length ?? 0}</strong> edges</span>
          <span><strong>{graph?.fileCount ?? 0}</strong> files</span>
          <span><strong>{graph?.unresolvedCount ?? 0}</strong> unresolved</span>
          <span style={{ opacity: 0.75 }}>
            {syncState === 'connected' ? 'Live' : syncState === 'updating' ? 'Syncing…' : 'Offline'}
          </span>
        </div>

        <div className="toolbar-group">
          <button className="icon-btn" title="Zoom in" onClick={() => graphApiRef.current?.zoomIn()}><ZoomIn size={14} /></button>
          <button className="icon-btn" title="Zoom out" onClick={() => graphApiRef.current?.zoomOut()}><ZoomOut size={14} /></button>
          <button className="icon-btn" title="Fit to view" onClick={() => graphApiRef.current?.fit()}><Maximize2 size={14} /></button>
          <button className="icon-btn" title="Reset layout" onClick={() => graphApiRef.current?.resetPositions()}><RotateCcw size={14} /></button>
        </div>
      </footer>
    </div>
  );
}
