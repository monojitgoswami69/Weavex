import { useEffect, useRef } from 'react';
import Graph from 'graphology';
import Sigma from 'sigma';
import type { DiffResponse, ImpactResult, LodLevel, WeavexEdge, WeavexNode, ThemeMode } from './types';
import { GROUP_COLORS, LOD_MAX_TIER, colorForNode, edgeColor, groupForNode, lodForNode, sizeForNode } from './palette';
import { computeOrganicLayout, type ClusterHalo } from './layout';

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
  onSelectNode: (id: string | null) => void;
  onReady?: (api: { fit: () => void; zoomIn: () => void; zoomOut: () => void; focusNode: (id: string) => void; resetPositions: () => void }) => void;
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
  onSelectNode,
  onReady,
}: GraphViewProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const haloRef = useRef<HTMLCanvasElement>(null);
  const sigmaRef = useRef<Sigma | null>(null);
  const graphRef = useRef<Graph | null>(null);
  const positionsRef = useRef<Map<string, { x: number; y: number }>>(new Map());
  const clustersRef = useRef<ClusterHalo[]>([]);
  const hoveredRef = useRef<string | null>(null);
  const stateRef = useRef({
    theme, lod, enabledGroups, enabledEdgeLabels, selectedId, focusMode, impactResults, diff,
  });

  stateRef.current = {
    theme, lod, enabledGroups, enabledEdgeLabels, selectedId, focusMode, impactResults, diff,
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
      const r = Math.max(18, Math.abs(edgeVp.x - vp.x));
      if (vp.x + r < 0 || vp.x - r > rect.width || vp.y + r < 0 || vp.y - r > rect.height) continue;

      const info = GROUP_COLORS[cluster.group] ?? GROUP_COLORS.structure;
      const grad = ctx.createRadialGradient(vp.x, vp.y, r * 0.08, vp.x, vp.y, r);
      const baseAlpha = currentTheme === 'dark' ? 0.14 : 0.1;
      grad.addColorStop(0, info.glow.replace(/[\d.]+\)$/, `${baseAlpha})`));
      grad.addColorStop(0.65, info.glow.replace(/[\d.]+\)$/, `${baseAlpha * 0.45})`));
      grad.addColorStop(1, info.glow.replace(/[\d.]+\)$/, '0)'));
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(vp.x, vp.y, r, 0, Math.PI * 2);
      ctx.fill();

      // Cluster label at overview/architecture zoom
      if (cameraRatio > 0.35 && r > 36 && r < 420) {
        ctx.font = '600 11px -apple-system, BlinkMacSystemFont, "Inter", sans-serif';
        ctx.textAlign = 'center';
        ctx.fillStyle = currentTheme === 'dark' ? 'rgba(226, 232, 240, 0.38)' : 'rgba(15, 23, 42, 0.35)';
        ctx.fillText(cluster.label, vp.x, vp.y - r * 0.68);
      }
    }
  };

  // Rebuild Graphology instance when nodes/edges/theme change (preserving positions!)
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const { positions, clusters } = computeOrganicLayout(nodes, positionsRef.current);
    positionsRef.current = positions;
    clustersRef.current = clusters;

    const graph = new Graph({ multi: false, allowSelfLoops: false, type: 'directed' });
    const degree = new Map<string, number>();
    for (const e of edges) {
      degree.set(e.source, (degree.get(e.source) ?? 0) + 1);
      degree.set(e.target, (degree.get(e.target) ?? 0) + 1);
    }

    for (const node of nodes) {
      const pos = positions.get(node.id) ?? { x: 0, y: 0 };
      const deg = degree.get(node.id) ?? 0;
      graph.addNode(node.id, {
        x: pos.x,
        y: pos.y,
        size: sizeForNode(node, deg),
        label: node.name || node.id,
        color: colorForNode(node, theme),
        nodeType: node.type,
        nodeGroup: groupForNode(node),
        lod: lodForNode(node),
      });
    }

    const addedEdges = new Set<string>();
    for (const edge of edges) {
      if (!graph.hasNode(edge.source) || !graph.hasNode(edge.target)) continue;
      if (edge.source === edge.target) continue;
      const pairKey = `${edge.source}\0${edge.target}`;
      if (addedEdges.has(pairKey)) continue;
      addedEdges.add(pairKey);
      graph.addEdge(edge.source, edge.target, {
        label: edge.label,
        edgeLabel: edge.label,
        provenance: edge.provenance,
        color: edgeColor(edge.label, theme),
        size: edge.label === 'contains' || edge.label === 'belongs_to' ? 0.6 : 1.05,
      });
    }

    graphRef.current = graph;

    // Destroy prior instance cleanly or reuse camera state
    const priorCamera = sigmaRef.current?.getCamera().getState();
    sigmaRef.current?.kill();

    const sigma = new Sigma(graph, container, {
      renderLabels: true,
      renderEdgeLabels: false,
      allowInvalidContainer: true,
      labelDensity: 0.18,
      labelGridCellSize: 110,
      labelRenderedSizeThreshold: 6,
      labelColor: { color: theme === 'dark' ? '#e2e8f0' : '#0f172a' },
      labelFont: '-apple-system, BlinkMacSystemFont, "Inter", sans-serif',
      labelSize: 12,
      zIndex: true,
      defaultEdgeType: 'line',
      nodeReducer: (id, data) => {
        const res = { ...data };
        const st = stateRef.current;
        const maxLod = LOD_MAX_TIER[st.lod];
        const visibleByGroup = st.enabledGroups.has(data.nodeGroup);
        const visibleByLod = data.lod <= maxLod || id === st.selectedId;

        if (!visibleByGroup || !visibleByLod) {
          res.hidden = true;
          return res;
        }

        // Diff overlay coloring
        if (st.diff) {
          const addedSet = new Set(st.diff.addedNodes.map(n => n.id));
          const changedSet = new Set(st.diff.changedNodes.map(c => c.id));
          if (addedSet.has(id)) {
            res.color = '#10b981';
            res.size = data.size * 1.3;
          } else if (changedSet.has(id)) {
            res.color = '#f59e0b';
            res.size = data.size * 1.2;
          } else {
            res.color = st.theme === 'dark' ? 'rgba(100,116,139,0.28)' : 'rgba(148,163,184,0.35)';
          }
          return res;
        }

        // Impact blast radius overlay
        if (st.impactResults && st.selectedId) {
          if (id === st.selectedId) {
            res.color = '#ef4444';
            res.size = data.size * 1.5;
            res.highlighted = true;
            return res;
          }
          const hit = st.impactResults.find(r => r.id === id);
          if (hit) {
            res.color = hit.hops === 1 ? '#f97316' : hit.hops === 2 ? '#f59e0b' : '#eab308';
            res.size = data.size * 1.25;
            res.forceLabel = hit.hops <= 2;
            return res;
          }
          res.color = st.theme === 'dark' ? 'rgba(71,85,105,0.22)' : 'rgba(148,163,184,0.28)';
          res.label = '';
          return res;
        }

        // Selection / focus / hover highlighting
        const activeId = st.selectedId ?? hoveredRef.current;
        if (activeId && graph.hasNode(activeId)) {
          const isNeighbor = id === activeId || graph.areNeighbors(activeId, id);
          if (st.focusMode && !isNeighbor) {
            res.hidden = true;
            return res;
          }
          if (!isNeighbor) {
            res.color = st.theme === 'dark' ? 'rgba(100,116,139,0.25)' : 'rgba(148,163,184,0.32)';
            res.label = '';
          } else if (id === activeId) {
            res.highlighted = true;
            res.forceLabel = true;
            res.size = data.size * 1.35;
          }
        }
        return res;
      },
      edgeReducer: (edge, data) => {
        const res = { ...data };
        const st = stateRef.current;
        if (st.enabledEdgeLabels && !st.enabledEdgeLabels.has(data.edgeLabel)) {
          res.hidden = true;
          return res;
        }
        const [src, tgt] = graph.extremities(edge);
        const activeId = st.selectedId ?? hoveredRef.current;
        if (activeId && graph.hasNode(activeId)) {
          if (src === activeId || tgt === activeId) {
            res.color = st.theme === 'dark' ? 'rgba(56, 189, 248, 0.85)' : 'rgba(2, 132, 199, 0.85)';
            res.size = 1.9;
          } else if (st.focusMode) {
            res.hidden = true;
          } else {
            res.color = st.theme === 'dark' ? 'rgba(148,163,184,0.06)' : 'rgba(100,116,139,0.08)';
          }
        }
        return res;
      },
    });

    sigmaRef.current = sigma;

    if (priorCamera) {
      sigma.getCamera().setState(priorCamera);
    }

    // Node dragging support (connected edges automatically follow!)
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
      if (!didDrag) onSelectNode(node);
    });

    sigma.on('clickStage', () => {
      if (!didDrag) onSelectNode(null);
    });

    sigma.on('enterNode', ({ node }) => {
      hoveredRef.current = node;
      container.style.cursor = 'pointer';
      sigma.refresh();
    });

    sigma.on('leaveNode', () => {
      hoveredRef.current = null;
      container.style.cursor = 'grab';
      sigma.refresh();
    });

    sigma.on('afterRender', drawHalos);
    drawHalos();

    onReady?.({
      fit: () => sigma.getCamera().animatedReset({ duration: 300 }),
      zoomIn: () => sigma.getCamera().animatedZoom({ duration: 200 }),
      zoomOut: () => sigma.getCamera().animatedUnzoom({ duration: 200 }),
      focusNode: (id: string) => {
        if (!graph.hasNode(id)) return;
        const pos = sigma.getNodeDisplayData(id);
        if (pos) {
          sigma.getCamera().animate({ x: pos.x, y: pos.y, ratio: 0.25 }, { duration: 350 });
        }
      },
      resetPositions: () => {
        positionsRef.current.clear();
        const fresh = computeOrganicLayout(nodes, new Map());
        positionsRef.current = fresh.positions;
        clustersRef.current = fresh.clusters;
        for (const [id, p] of fresh.positions) {
          if (graph.hasNode(id)) {
            graph.setNodeAttribute(id, 'x', p.x);
            graph.setNodeAttribute(id, 'y', p.y);
          }
        }
        sigma.getCamera().animatedReset({ duration: 300 });
        sigma.refresh();
      },
    });

    const onResize = () => drawHalos();
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      sigma.kill();
      sigmaRef.current = null;
    };
  }, [nodes, edges, theme]);

  // Fast reducer refresh on filter/selection/impact/diff/LOD changes (no rebuild!)
  useEffect(() => {
    sigmaRef.current?.refresh();
    drawHalos();
  }, [lod, enabledGroups, enabledEdgeLabels, selectedId, focusMode, impactResults, diff]);

  return (
    <div className="graph-stage">
      <canvas ref={haloRef} className="halo-canvas" />
      <div ref={containerRef} className="sigma-container" />
    </div>
  );
}
