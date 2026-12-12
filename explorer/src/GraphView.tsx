import { useEffect, useMemo, useRef } from 'react';
import Graph from 'graphology';
import Sigma from 'sigma';
import { drawDiscNodeHover } from 'sigma/rendering';
import type { DiffResponse, ImpactResult, LodLevel, WeavexEdge, WeavexNode, ThemeMode } from './types';
import { GROUP_COLORS, colorForNode, edgeColor, groupForNode, sizeForNode } from './palette';
import type { BundledEdge, ClusterHalo, WorkerViewResult } from './graph.worker';

interface GraphViewProps {
  nodes: WeavexNode[];
  edges: WeavexEdge[];
  theme: ThemeMode;
  lod: LodLevel;
  enabledGroups: Set<string>;
  enabledEdgeLabels: Set<string> | null;
  selectedId: string | null;
  focusMode: boolean;
  impactResults: ImpactResult[] | null;
  diff: DiffResponse | null;
  highlightIds: string[];
  highlightPath: string[];
  expandedClusters: string[];
  onSelectNode: (id: string | null) => void;
  onExpandCluster?: (clusterId: string) => void;
  onViewStats?: (stats: { visibleNodes: number; visibleEdges: number }) => void;
  onReady?: (api: {
    fit: () => void;
    zoomIn: () => void;
    zoomOut: () => void;
    focusNode: (id: string) => void;
    resetPositions: () => void;
  }) => void;
}

export default function GraphView({
  nodes,
  edges,
  theme,
  lod,
  enabledGroups,
  enabledEdgeLabels,
  selectedId,
  focusMode,
  impactResults,
  diff,
  highlightIds,
  highlightPath,
  expandedClusters,
  onSelectNode,
  onExpandCluster,
  onViewStats,
  onReady,
}: GraphViewProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const haloRef = useRef<HTMLCanvasElement>(null);
  const sigmaRef = useRef<Sigma | null>(null);
  const graphRef = useRef<Graph | null>(null);
  const workerRef = useRef<Worker | null>(null);
  const requestSeqRef = useRef(0);
  const positionsRef = useRef<Map<string, { x: number; y: number }>>(new Map());
  const clustersRef = useRef<ClusterHalo[]>([]);
  const hoveredRef = useRef<string | null>(null);
  const activeNeighborsRef = useRef<Set<string>>(new Set());

  // Constant-time O(1) lookup structures for reducers
  const impactMap = useMemo(() => {
    const m = new Map<string, ImpactResult>();
    if (impactResults) {
      for (const r of impactResults) m.set(r.id, r);
    }
    return m;
  }, [impactResults]);

  const diffSets = useMemo(() => {
    if (!diff) return null;
    return {
      added: new Set(diff.addedNodes.map(n => n.id)),
      changed: new Set(diff.changedNodes.map(c => c.id)),
    };
  }, [diff]);

  const highlightSet = useMemo(() => new Set(highlightIds), [highlightIds]);

  const pathEdgeSet = useMemo(() => {
    const s = new Set<string>();
    for (let i = 0; i < highlightPath.length - 1; i++) {
      s.add(`${highlightPath[i]}\0${highlightPath[i + 1]}`);
      s.add(`${highlightPath[i + 1]}\0${highlightPath[i]}`);
    }
    return s;
  }, [highlightPath]);

  const stateRef = useRef({
    theme,
    lod,
    enabledGroups,
    enabledEdgeLabels,
    selectedId,
    focusMode,
    impactMap,
    diffSets,
    highlightSet,
    pathEdgeSet,
    hasImpact: Boolean(impactResults),
  });

  stateRef.current = {
    theme,
    lod,
    enabledGroups,
    enabledEdgeLabels,
    selectedId,
    focusMode,
    impactMap,
    diffSets,
    highlightSet,
    pathEdgeSet,
    hasImpact: Boolean(impactResults),
  };

  const recomputeNeighbors = (activeId: string | null) => {
    const graph = graphRef.current;
    const next = new Set<string>();
    if (activeId && graph && graph.hasNode(activeId)) {
      next.add(activeId);
      for (const n of graph.neighbors(activeId)) next.add(n);
    }
    activeNeighborsRef.current = next;
  };

  // Draw subtle borderless cluster halos synced to Sigma's camera transform
  const drawHalos = () => {
    const canvas = haloRef.current;
    const sigma = sigmaRef.current;
    if (!canvas || !sigma) return;
    const rect = canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(1, Math.floor(rect.width * dpr));
    const h = Math.max(1, Math.floor(rect.height * dpr));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, rect.width, rect.height);

    const { enabledGroups: groups, theme: currentTheme, focusMode: isFocus } = stateRef.current;
    if (isFocus) return;

    const cameraRatio = sigma.getCamera().ratio;
    for (const cluster of clustersRef.current) {
      if (cluster.count < 2 || !groups.has(cluster.group)) continue;
      const vp = sigma.graphToViewport({ x: cluster.x, y: cluster.y });
      const edgeVp = sigma.graphToViewport({ x: cluster.x + cluster.radius, y: cluster.y });
      const r = Math.max(20, Math.abs(edgeVp.x - vp.x));
      if (vp.x + r < 0 || vp.x - r > rect.width || vp.y + r < 0 || vp.y - r > rect.height) continue;

      const info = GROUP_COLORS[cluster.group] ?? GROUP_COLORS.structure;
      const grad = ctx.createRadialGradient(vp.x, vp.y, r * 0.08, vp.x, vp.y, r);
      const baseAlpha = currentTheme === 'dark' ? 0.11 : 0.08;
      grad.addColorStop(0, info.glow.replace(/[\d.]+\)$/, `${baseAlpha})`));
      grad.addColorStop(0.65, info.glow.replace(/[\d.]+\)$/, `${baseAlpha * 0.4})`));
      grad.addColorStop(1, info.glow.replace(/[\d.]+\)$/, '0)'));
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(vp.x, vp.y, r, 0, Math.PI * 2);
      ctx.fill();

      if (cameraRatio > 0.25 && r > 42 && r < 460) {
        ctx.font = '600 10.5px -apple-system, BlinkMacSystemFont, "Inter", sans-serif';
        ctx.textAlign = 'center';
        ctx.fillStyle = currentTheme === 'dark' ? 'rgba(226, 232, 240, 0.34)' : 'rgba(15, 23, 42, 0.34)';
        ctx.fillText(cluster.label, vp.x, vp.y - r * 0.68);
      }
    }
  };

  // Initialize Sigma + Graphology + Web Worker ONCE
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const graph = new Graph({ multi: false, allowSelfLoops: false, type: 'directed' });
    graphRef.current = graph;

    const sigma = new Sigma(graph, container, {
      // Sigma paints hover labels on a white background in both themes.
      defaultDrawNodeHover: (ctx, data, settings) =>
        drawDiscNodeHover(ctx, data, { ...settings, labelColor: { color: '#0f172a' } }),
      renderLabels: true,
      renderEdgeLabels: false,
      allowInvalidContainer: true,
      labelDensity: 0.12,
      labelGridCellSize: 130,
      labelRenderedSizeThreshold: 4.5,
      labelColor: { color: stateRef.current.theme === 'dark' ? '#e2e8f0' : '#0f172a' },
      labelFont: '-apple-system, BlinkMacSystemFont, "Inter", sans-serif',
      labelSize: 11.5,
      zIndex: true,
      defaultEdgeType: 'line',
      nodeReducer: (id, data) => {
        const res = { ...data };
        const st = stateRef.current;
        if (!st.enabledGroups.has(data.nodeGroup)) {
          res.hidden = true;
          return res;
        }

        // Diff overlay (O(1) Set lookup)
        if (st.diffSets) {
          if (st.diffSets.added.has(id)) {
            res.color = '#10b981';
            res.size = data.size * 1.3;
            res.zIndex = 2;
          } else if (st.diffSets.changed.has(id)) {
            res.color = '#f59e0b';
            res.size = data.size * 1.2;
            res.zIndex = 2;
          } else {
            res.color = st.theme === 'dark' ? '#243044' : '#cbd5e1';
            res.label = '';
          }
          return res;
        }

        // Assistant highlight overlay
        if (st.highlightSet.size > 0 && st.highlightSet.has(id)) {
          res.color = '#38bdf8';
          res.size = data.size * 1.35;
          res.highlighted = true;
          res.forceLabel = true;
          res.zIndex = 3;
          return res;
        }

        // Impact blast radius overlay (O(1) Map lookup)
        if (st.hasImpact && st.selectedId) {
          if (id === st.selectedId) {
            res.color = '#ef4444';
            res.size = data.size * 1.5;
            res.highlighted = true;
            res.forceLabel = true;
            res.zIndex = 3;
            return res;
          }
          const hit = st.impactMap.get(id);
          if (hit) {
            res.color = hit.hops === 1 ? '#f97316' : hit.hops === 2 ? '#f59e0b' : '#eab308';
            res.size = data.size * 1.22;
            res.forceLabel = hit.hops <= 2;
            res.zIndex = 2;
            return res;
          }
          res.color = st.theme === 'dark' ? '#1e293b' : '#cbd5e1';
          res.label = '';
          return res;
        }

        // Selection / focus / hover highlighting (O(1) Set lookup)
        const activeId = st.selectedId ?? hoveredRef.current;
        if (activeId && activeNeighborsRef.current.size > 0) {
          const isNeighbor = activeNeighborsRef.current.has(id);
          if (st.focusMode && !isNeighbor) {
            res.hidden = true;
            return res;
          }
          if (!isNeighbor) {
            res.color = st.theme === 'dark' ? '#243044' : '#cbd5e1';
            res.label = '';
          } else if (id === activeId) {
            res.highlighted = true;
            res.forceLabel = true;
            res.size = data.size * 1.35;
            res.zIndex = 3;
          } else {
            res.zIndex = 2;
          }
        }
        return res;
      },
      edgeReducer: (edge, data) => {
        const res = { ...data };
        const st = stateRef.current;
        if (st.enabledEdgeLabels) {
          const labels: string[] = data.labels ?? [data.edgeLabel];
          if (!labels.some(l => st.enabledEdgeLabels!.has(l))) {
            res.hidden = true;
            return res;
          }
        }

        const [src, tgt] = graph.extremities(edge);
        if (st.pathEdgeSet.size > 0 && st.pathEdgeSet.has(`${src}\0${tgt}`)) {
          res.color = '#38bdf8';
          res.size = 2.0;
          res.zIndex = 3;
          return res;
        }

        // In impact mode, highlight edges connecting impacted nodes and subdue unrelated background
        if (st.hasImpact && st.selectedId) {
          const sHit = src === st.selectedId || st.impactMap.has(src);
          const tHit = tgt === st.selectedId || st.impactMap.has(tgt);
          if (sHit && tHit) {
            res.color = '#f97316';
            res.size = 1.6;
            res.zIndex = 2;
          } else if (graph.size > 1500) {
            res.hidden = true;
          } else {
            res.color = st.theme === 'dark' ? '#131a26' : '#e2e8f0';
          }
          return res;
        }

        const activeId = st.selectedId ?? hoveredRef.current;
        if (activeId && activeNeighborsRef.current.size > 0) {
          if (src === activeId || tgt === activeId) {
            res.color = st.theme === 'dark' ? '#38bdf8' : '#0284c7';
            res.size = 1.5;
            res.zIndex = 2;
          } else if (st.focusMode || graph.size > 2000) {
            res.hidden = true;
          } else {
            res.color = st.theme === 'dark' ? '#131a26' : '#e2e8f0';
          }
        }
        return res;
      },
    });
    sigmaRef.current = sigma;

    // Node dragging (connected edges follow in real time; position preserved!)
    let draggedNode: string | null = null;
    let isDragging = false;
    let didDrag = false;

    sigma.on('downNode', (e) => {
      isDragging = true;
      didDrag = false;
      draggedNode = e.node;
      sigma.getCamera().disable();
    });

    sigma.getMouseCaptor().on('mousemovebody', (e) => {
      if (!isDragging || !draggedNode) return;
      didDrag = true;
      const pos = sigma.viewportToGraph(e);
      graph.setNodeAttribute(draggedNode, 'x', pos.x);
      graph.setNodeAttribute(draggedNode, 'y', pos.y);
      positionsRef.current.set(draggedNode, { x: pos.x, y: pos.y });
      e.preventSigmaDefault();
      e.original.preventDefault();
      e.original.stopPropagation();
    });

    sigma.getMouseCaptor().on('mouseup', () => {
      if (isDragging) {
        isDragging = false;
        draggedNode = null;
        sigma.getCamera().enable();
      }
    });

    sigma.on('clickNode', ({ node }) => {
      if (didDrag) return;
      if (node.startsWith('cluster:') && onExpandCluster) {
        onExpandCluster(node);
        onSelectNode(null);
        return;
      }
      onSelectNode(node);
    });

    sigma.on('clickStage', () => {
      if (!didDrag) onSelectNode(null);
    });

    sigma.on('enterNode', ({ node }) => {
      hoveredRef.current = node;
      if (!stateRef.current.selectedId) recomputeNeighbors(node);
      container.style.cursor = 'pointer';
      sigma.refresh();
    });

    sigma.on('leaveNode', () => {
      hoveredRef.current = null;
      recomputeNeighbors(stateRef.current.selectedId);
      container.style.cursor = 'grab';
      sigma.refresh();
    });

    sigma.on('afterRender', drawHalos);
    const onResize = () => drawHalos();
    window.addEventListener('resize', onResize);

    // Create dedicated Web Worker for layout + hierarchical LOD aggregation
    const worker = new Worker(new URL('./graph.worker.ts', import.meta.url), { type: 'module' });
    workerRef.current = worker;
    worker.onmessage = (ev: MessageEvent<WorkerViewResult>) => {
      const msg = ev.data;
      if (msg.requestId !== requestSeqRef.current) return;

      const currentGraph = graphRef.current;
      const currentSigma = sigmaRef.current;
      if (!currentGraph || !currentSigma) return;

      const nextPos = new Map(msg.positions);
      positionsRef.current = nextPos;
      clustersRef.current = msg.clusters;

      const currentTheme = stateRef.current.theme;
      const degree = new Map<string, number>();
      for (const e of msg.edges) {
        degree.set(e.source, (degree.get(e.source) ?? 0) + e.count);
        degree.set(e.target, (degree.get(e.target) ?? 0) + e.count);
      }

      // Incremental Graphology reconciliation (keeps camera + unchanged nodes smooth!)
      const nextNodeIds = new Set(msg.nodes.map(n => n.id));
      for (const oldId of currentGraph.nodes()) {
        if (!nextNodeIds.has(oldId)) currentGraph.dropNode(oldId);
      }
      const visibleCount = msg.nodes.length;
      for (const node of msg.nodes) {
        const pos = nextPos.get(node.id) ?? { x: 0, y: 0 };
        const attrs = {
          x: pos.x,
          y: pos.y,
          size: sizeForNode(node, degree.get(node.id) ?? 0, visibleCount),
          label: node.name || node.id,
          color: colorForNode(node, currentTheme),
          nodeType: node.type,
          nodeGroup: groupForNode(node),
        };
        if (currentGraph.hasNode(node.id)) {
          currentGraph.mergeNodeAttributes(node.id, attrs);
        } else {
          currentGraph.addNode(node.id, attrs);
        }
      }

      currentGraph.clearEdges();
      const totalEdges = msg.edges.length;
      for (const e of msg.edges as BundledEdge[]) {
        if (!currentGraph.hasNode(e.source) || !currentGraph.hasNode(e.target)) continue;
        currentGraph.addEdge(e.source, e.target, {
          label: e.count > 1 ? `${e.labels.slice(0, 2).join(', ')} (${e.count})` : e.primaryLabel,
          edgeLabel: e.primaryLabel,
          labels: e.labels,
          count: e.count,
          color: edgeColor(e.primaryLabel, currentTheme, totalEdges),
          size: e.isAggregate
            ? Math.min(2.2, 0.5 + Math.log2(e.count + 1) * 0.32)
            : (e.primaryLabel === 'contains' || e.primaryLabel === 'belongs_to' ? 0.45 : 0.75),
        });
      }

      recomputeNeighbors(stateRef.current.selectedId ?? hoveredRef.current);
      onViewStats?.({ visibleNodes: msg.nodes.length, visibleEdges: msg.edges.length });
      currentSigma.refresh();
      drawHalos();
    };

    onReady?.({
      fit: () => sigma.getCamera().animatedReset({ duration: 280 }),
      zoomIn: () => sigma.getCamera().animatedZoom({ duration: 180 }),
      zoomOut: () => sigma.getCamera().animatedUnzoom({ duration: 180 }),
      focusNode: (id: string) => {
        if (!graph.hasNode(id)) return;
        const pos = sigma.getNodeDisplayData(id);
        if (pos) sigma.getCamera().animate({ x: pos.x, y: pos.y, ratio: 0.28 }, { duration: 300 });
      },
      resetPositions: () => {
        positionsRef.current.clear();
        requestSeqRef.current += 1;
        worker.postMessage({
          requestId: requestSeqRef.current,
          nodes,
          edges,
          lod: stateRef.current.lod,
          previousPositions: [],
          expandedClusters,
          selectedId: stateRef.current.selectedId,
        });
        sigma.getCamera().animatedReset({ duration: 280 });
      },
    });

    return () => {
      window.removeEventListener('resize', onResize);
      worker.terminate();
      workerRef.current = null;
      sigma.kill();
      sigmaRef.current = null;
      graphRef.current = null;
    };
  }, []);

  // Dispatch layout + aggregation to Web Worker whenever graph data / LOD / expanded clusters change
  useEffect(() => {
    const worker = workerRef.current;
    if (!worker) return;
    const reqId = ++requestSeqRef.current;
    worker.postMessage({
      requestId: reqId,
      nodes,
      edges,
      lod,
      previousPositions: [...positionsRef.current.entries()],
      expandedClusters,
      selectedId,
    });
  }, [nodes, edges, lod, expandedClusters]);

  // Fast theme recolor without recomputing layout!
  useEffect(() => {
    const graph = graphRef.current;
    const sigma = sigmaRef.current;
    if (!graph || !sigma) return;
    sigma.setSetting('labelColor', { color: theme === 'dark' ? '#e2e8f0' : '#0f172a' });
    const nodeById = new Map(nodes.map(n => [n.id, n]));
    for (const id of graph.nodes()) {
      const n = nodeById.get(id);
      if (n) graph.setNodeAttribute(id, 'color', colorForNode(n, theme));
    }
    const edgeTotal = graph.size;
    for (const eid of graph.edges()) {
      const lbl = graph.getEdgeAttribute(eid, 'edgeLabel') || 'calls';
      graph.setEdgeAttribute(eid, 'color', edgeColor(lbl, theme, edgeTotal));
    }
    sigma.refresh();
    drawHalos();
  }, [theme]);

  // O(1) reducer refresh when selection, filters, impact, diff, or highlights change
  useEffect(() => {
    recomputeNeighbors(selectedId ?? hoveredRef.current);
    sigmaRef.current?.refresh();
    drawHalos();
  }, [enabledGroups, enabledEdgeLabels, selectedId, focusMode, impactMap, diffSets, highlightSet, pathEdgeSet]);

  return (
    <div className="graph-stage">
      <canvas ref={haloRef} className="halo-canvas" />
      <div ref={containerRef} className="sigma-container" />
    </div>
  );
}
