import { createHash } from 'node:crypto';
import { computeAnalysisCapability, resolveAnalysisMode } from './analysis-mode.mjs';
import { addFrameworks } from './frameworks.mjs';
import { structural } from './structural.mjs';
import { reconcilePythonSemantic, resolveStructuralPython } from './structural-python.mjs';
import { resolveStructuralJs } from './structural-js.mjs';
import { attachProgram, programFor, resolveTypeScript } from './typescript.mjs';
import { analyzePython } from './python.mjs';
import { GraphBuilder, mergeEdge, validateAndReconcile } from './schema.mjs';
import { enrichGraph } from './metrics.mjs';
import { extraLanguageFor } from './multilang.mjs';
import { discoverApplications } from './applications.mjs';
import { applyContexts, computeContexts } from './contexts.mjs';
import { detectApplicationLinks, detectWorkspace } from './detectors/workspace.mjs';
import { detectSemantics } from './detectors/semantics.mjs';
import { detectFrontend } from './detectors/frontend.mjs';
import { detectBackend } from './detectors/backend.mjs';
import { detectPythonBackend } from './detectors/backend-python.mjs';
import { detectHttpTraces } from './detectors/http-trace.mjs';
import { detectDatabase } from './detectors/database.mjs';
import { detectAsync } from './detectors/async.mjs';
import { detectInfra } from './detectors/infra.mjs';
import { detectTesting } from './detectors/testing.mjs';
import { detectExternalServices } from './detectors/external.mjs';

const SOURCE_EXT = /\.(?:[cm]?[jt]sx?|py|go|java|rs|c|h|cpp|cc|cxx|hpp|hh)$/i;
const sha256 = (text) => createHash('sha256').update(String(text)).digest('hex');
const compareStrings = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function sortGraphDeterministically(graph) {
  graph.nodes.sort((a, b) => compareStrings(a.id, b.id));
  graph.edges.sort((a, b) => (
    compareStrings(a.source, b.source) ||
    compareStrings(a.target, b.target) ||
    compareStrings(a.label, b.label)
  ));
}

const DETECTORS = [
  ['workspace', detectWorkspace],
  ['semantics', detectSemantics],
  ['frontend', detectFrontend],
  ['backend', detectBackend],
  ['http-trace', detectHttpTraces],
  ['database', detectDatabase],
  ['async', detectAsync],
  ['infra', detectInfra],
  ['testing', detectTesting],
  ['external', detectExternalServices],
  // Last: links applications to the routes, configuration and deployments above.
  ['applications', detectApplicationLinks],
];

function cloneBaseSnapshot(graph) {
  return {
    ...graph,
    nodes: structuredClone(graph.nodes),
    edges: structuredClone(graph.edges),
    unresolved: structuredClone(graph.unresolved ?? []),
    diagnostics: structuredClone(graph.diagnostics ?? []),
    analysis: structuredClone(graph.analysis),
  };
}

export async function analyze(files, previous, onStructure, options = {}) {
  const mode = resolveAnalysisMode(options?.analysisMode ?? analyze.analysisMode);
  const configs = Object.create(null);
  const sources = Object.create(null);
  const allFiles = Object.create(null);

  for (const [file, text] of Object.entries(files ?? {})) {
    const cleanFile = String(file).replace(/\\/g, '/').replace(/^\.\//, '');
    const content = String(text ?? '');
    allFiles[cleanFile] = content;
    if (/(^|\/)[jt]sconfig(?:\.[^/]+)?\.json$/i.test(cleanFile)) {
      configs[cleanFile] = content;
    } else if (SOURCE_EXT.test(cleanFile) || /(^|\/)(go\.mod|Cargo\.toml)$/.test(cleanFile)) {
      sources[cleanFile] = content;
    }
  }

  // 1. Tree-sitter WASM structural parsing & fact extraction
  const graph = await structural(sources, previous);
  graph.phase = 'structural';
  graph.unresolved = [...(graph.unresolved ?? [])];

  // Record content hashes for non-source manifests/configs/docs so incremental sync stays accurate.
  for (const [file, content] of Object.entries(allFiles)) {
    if (!Object.hasOwn(graph.files, file)) graph.files[file] = sha256(content);
  }

  // 2. Discover applications, services, workers and libraries BEFORE resolution so
  // structural import roots and framework conventions obey service boundaries.
  const appModel = discoverApplications(allFiles, { facts: graph._fileFacts, hashes: graph.files, previous: previous?._apps });
  Object.defineProperty(graph, '_apps', { value: appModel, configurable: true, writable: true });

  const js = Object.create(null);
  const py = Object.create(null);
  for (const [file, text] of Object.entries(sources)) {
    if (extraLanguageFor(file)) continue; // handled by the structural multi-language engines
    if (/(^|\/)(go\.mod|Cargo\.toml)$/.test(file)) continue; // extra-language manifests are not JS/Py source
    if (/\.py$/i.test(file)) py[file] = text;
    else js[file] = text;
  }

  const jsFiles = Object.keys(js).sort();
  const pyFiles = Object.keys(py).sort();

  // 3. Structural relationship resolution & framework extraction (zero Python / ts.Program)
  if (pyFiles.length) resolveStructuralPython(py, graph, appModel.pythonModel);
  if (jsFiles.length) resolveStructuralJs(js, graph, appModel, configs);

  let contexts = computeContexts(allFiles, graph);
  Object.defineProperty(graph, '_contexts', { value: contexts, configurable: true, writable: true });

  // Populate usable Base Graph (services, files, routes, Python/JS handlers) before publishing preview
  {
    const baseBuilder = new GraphBuilder(graph);
    applyContexts(baseBuilder, contexts);
    detectWorkspace(allFiles, graph, baseBuilder);
    if (pyFiles.length) {
      detectPythonBackend(allFiles, graph, baseBuilder, {
        routes: 0, routers: 0, handlers: 0, dependencies: 0, middleware: 0,
        proxies: 0, rewrites: 0, providers: 0, websocketEvents: 0, graphqlOperations: 0, webhooks: 0,
      });
    }
    baseBuilder.commit();
  }
  if (jsFiles.length) addFrameworks(js, graph);

  const fallbackReasons = [];
  const cap = computeAnalysisCapability(allFiles, {
    analysisMode: mode,
    pythonBin: options?.pythonBin,
    pipelineVersion: analyze.pipelineVersion,
    bypassCache: true,
  });
  const engines = {
    structural: 'tree-sitter',
    typescript: !jsFiles.length ? 'not-needed' : mode === 'structural' ? 'skipped' : 'pending',
    python: !pyFiles.length ? 'not-needed' : mode === 'structural' ? 'skipped' : 'pending',
    pyright: !pyFiles.length ? 'not-needed' : mode === 'structural' ? 'skipped' : 'pending',
  };
  if (mode === 'structural') {
    if (jsFiles.length) fallbackReasons.push('TypeScript Compiler skipped (--analysis structural)');
    if (pyFiles.length) fallbackReasons.push('Python interpreter and Pyright skipped (--analysis structural)');
  }
  graph.analysis = {
    mode,
    capabilityKey: cap.capabilityKey,
    semanticSkipped: mode === 'structural',
    engines: { ...engines },
    fallbackReasons: [...fallbackReasons],
  };

  if (onStructure) {
    onStructure(cloneBaseSnapshot(graph));
    await new Promise(resolve => setImmediate(resolve));
  }

  // 4. Optional supplementary semantic engines (TypeScript Compiler + Python AST + Pyright)
  if (mode !== 'structural' && jsFiles.length) {
    const configFiles = Object.keys(configs).sort();
    const jsKey = sha256(JSON.stringify({
      v: analyze.pipelineVersion,
      mode,
      js: jsFiles.map(file => [file, graph.files[file]]),
      configs: configFiles.map(file => [file, sha256(configs[file])]),
      applications: appModel.key,
    }));

    const canReuseJs = (
      previous?.pipelineVersion === analyze.pipelineVersion &&
      previous._jsKey === jsKey &&
      previous._jsSnapshot?.program
    );

    if (canReuseJs) {
      const snap = previous._jsSnapshot;
      attachProgram(graph, snap.program);
      const overrideSet = new Set(snap.overrideTargetIds ?? []);
      const nodeMap = new Map(graph.nodes.map(n => [n.id, n]));
      for (const n of snap.nodes) nodeMap.set(n.id, structuredClone(n));
      graph.nodes = [...nodeMap.values()];
      const edgeMap = new Map();
      const putEdge = (e) => {
        const k = `${e.source}\0${e.target}\0${e.label}`;
        const prev = edgeMap.get(k);
        edgeMap.set(k, prev ? mergeEdge(prev, e) : e);
      };
      for (const e of graph.edges) {
        if (e.label === 'calls' && overrideSet.has(e.target)) continue;
        putEdge(e);
      }
      for (const e of snap.edges) putEdge(structuredClone(e));
      graph.edges = [...edgeMap.values()];
      const nonJsUnresolved = (graph.unresolved ?? []).filter((u) => !u.file || !Object.hasOwn(js, u.file));
      graph.unresolved = [...structuredClone(snap.unresolved), ...nonJsUnresolved];
      if (snap.diagnostics.length) graph.diagnostics.push(...structuredClone(snap.diagnostics));
      if (snap.configKey !== undefined) {
        Object.defineProperty(graph, '_configKey', { value: snap.configKey });
      }
      engines.typescript = snap.engineStatus ?? 'active';
      Object.defineProperty(graph, '_jsKey', { value: jsKey });
      Object.defineProperty(graph, '_jsSnapshot', { value: snap });
    } else {
      const beforeNodeIds = new Set(graph.nodes.map(n => n.id));
      const beforeEdgeKeys = new Set(graph.edges.map(e => `${e.source}\0${e.target}\0${e.label}\0${e.provenance}`));
      const beforeDiagLen = graph.diagnostics.length;

      try {
        resolveTypeScript(js, graph, previous, configs);
        addFrameworks(js, graph);
        engines.typescript = 'active';
      } catch (err) {
        engines.typescript = 'failed';
        const reason = `TypeScript semantic fallback (${err?.message ?? 'compiler error'}); using structural JS/TS graph`;
        fallbackReasons.push(reason);
        graph.diagnostics.push({ kind: 'engine-fallback', engine: 'typescript', level: mode === 'full' ? 'warning' : 'info', message: reason });
      }

      const jsUnresolved = (graph.unresolved ?? []).filter((u) => !u.file || Object.hasOwn(js, u.file));
      const overrideTargetIds = (graph.unresolved ?? [])
        .filter((u) => u.kind === 'test-override' && typeof u.override !== 'string')
        .map((u) => u.source);
      const jsSnapshot = {
        nodes: structuredClone(graph.nodes.filter(n => !beforeNodeIds.has(n.id))),
        edges: structuredClone(graph.edges.filter(e => !beforeEdgeKeys.has(`${e.source}\0${e.target}\0${e.label}\0${e.provenance}`))),
        unresolved: structuredClone(jsUnresolved),
        overrideTargetIds,
        diagnostics: structuredClone(graph.diagnostics.slice(beforeDiagLen)),
        configKey: graph._configKey,
        program: programFor(graph),
        engineStatus: engines.typescript,
      };
      Object.defineProperty(graph, '_jsKey', { value: jsKey });
      Object.defineProperty(graph, '_jsSnapshot', { value: jsSnapshot });
    }
  }

  if (mode !== 'structural' && pyFiles.length) {
    const structuralMeta = graph._pythonMeta ?? null;
    const unchanged = previous?.pipelineVersion === analyze.pipelineVersion &&
      previous?.analysis?.mode === mode &&
      previous?.analysis?.capabilityKey === cap.capabilityKey &&
      previous._python?.meta && !previous._python?.unavailable && previous._python?.pythonStatus === 'active' &&
      previous._apps?.key === appModel.key &&
      pyFiles.length === Object.keys(previous.files).filter(p => /\.py$/i.test(p)).length &&
      pyFiles.every(p => previous.files[p] === graph.files[p]);
    const python = unchanged ? previous._python : await analyzePython(py, { applications: appModel.pythonModel, mode, pythonBin: options?.pythonBin });
    if (!python.diagnostics?.length && !python.unavailable && python.pythonStatus === 'active') {
      Object.defineProperty(graph, '_python', { value: python });
    }
    reconcilePythonSemantic(graph, py, python, structuralMeta);
    engines.python = python.pythonStatus ?? (python.unavailable ? 'unavailable' : 'active');
    engines.pyright = python.pyrightStatus ?? (python.pyrightUsed ? 'active' : 'not-needed');
    if (engines.python === 'unavailable' || engines.python === 'failed') {
      fallbackReasons.push(python.unavailableReason ?? 'Python interpreter unavailable; using Tree-sitter structural analysis');
    } else if (engines.pyright === 'unavailable' || engines.pyright === 'failed') {
      if (python.pyrightFallbackReason) fallbackReasons.push(python.pyrightFallbackReason);
    }
  }

  sortGraphDeterministically(graph);

  // Recompute contexts so semantic imports also refine execution ownership
  contexts = computeContexts(allFiles, graph);
  Object.defineProperty(graph, '_contexts', { value: contexts, configurable: true, writable: true });

  // Run modular architectural detectors using a single shared GraphBuilder.
  const builder = new GraphBuilder(graph);
  applyContexts(builder, contexts);
  const detectorSummary = {};
  for (const [name, run] of DETECTORS) {
    try {
      detectorSummary[name] = run(allFiles, graph, builder);
    } catch (error) {
      builder.addDiagnostic({ detector: name, message: `Detector ${name} error: ${error.message}` });
    }
  }
  builder.commit();
  graph.detectors = detectorSummary;

  // Surface dynamic handlers in CLI status even when the framework could only
  // resolve the registration. Keep more specific detector diagnostics intact.
  const accountedFor = new Set(graph.unresolved.map(entry => entry.source));
  for (const edge of graph.edges) {
    if (edge.label === 'handles' || edge.label === 'mounts') accountedFor.add(edge.source);
  }
  for (const node of graph.nodes) {
    if (node.type !== 'route' || accountedFor.has(node.id)) continue;
    builder.addUnresolved({ kind: 'route-handler', source: node.id, file: node.file, line: node.line });
  }

  // A body-only change can leave names and edges identical. Fingerprint the
  // declaration range in both historical and working copies, never its contents.
  const linesByFile = new Map();
  for (const node of graph.nodes) {
    if (node.type === 'file' || !sources[node.file] || !Number.isInteger(node.line) ||
        !Number.isInteger(node.endLine) || node.line < 1 || node.endLine < node.line) continue;
    if (!linesByFile.has(node.file)) linesByFile.set(node.file, sources[node.file].split(/\r?\n/));
    const lines = linesByFile.get(node.file);
    if (node.endLine <= lines.length) node.symbolHash = sha256(lines.slice(node.line - 1, node.endLine).join('\n'));
  }
  validateAndReconcile(graph);
  sortGraphDeterministically(graph);
  // Quantitative trust layer: per-edge confidence + per-node metrics (fan-in/out,
  // centrality, complexity, test linkage, provenance profile). Pure + deterministic.
  enrichGraph(graph, { sources });
  graph.analysis = {
    mode,
    capabilityKey: cap.capabilityKey,
    semanticSkipped: mode === 'structural',
    engines,
    fallbackReasons: [...new Set(fallbackReasons)],
  };
  graph.phase = 'complete';
  graph.pipelineVersion = analyze.pipelineVersion;
  return graph;
}

analyze.pipelineVersion = 15;
analyze.supportsAnalysisCapability = true;
