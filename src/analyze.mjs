import { createHash } from 'node:crypto';
import { addFrameworks } from './frameworks.mjs';
import { structural } from './structural.mjs';
import { attachProgram, programFor, resolveTypeScript } from './typescript.mjs';
import { analyzePython } from './python.mjs';
import { GraphBuilder, validateAndReconcile } from './schema.mjs';
import { discoverApplications } from './applications.mjs';
import { applyContexts, computeContexts } from './contexts.mjs';
import { detectApplicationLinks, detectWorkspace } from './detectors/workspace.mjs';
import { detectSemantics } from './detectors/semantics.mjs';
import { detectFrontend } from './detectors/frontend.mjs';
import { detectBackend } from './detectors/backend.mjs';
import { detectHttpTraces } from './detectors/http-trace.mjs';
import { detectDatabase } from './detectors/database.mjs';
import { detectAsync } from './detectors/async.mjs';
import { detectInfra } from './detectors/infra.mjs';
import { detectTesting } from './detectors/testing.mjs';
import { detectExternalServices } from './detectors/external.mjs';

const SOURCE_EXT = /\.(?:[cm]?[jt]sx?|py)$/i;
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

export async function analyze(files, previous, onStructure) {
  const configs = Object.create(null);
  const sources = Object.create(null);
  const allFiles = Object.create(null);

  for (const [file, text] of Object.entries(files ?? {})) {
    const cleanFile = String(file).replace(/\\/g, '/').replace(/^\.\//, '');
    const content = String(text);
    allFiles[cleanFile] = content;
    if (/(^|\/)[jt]sconfig(?:\.[^/]+)?\.json$/i.test(cleanFile)) {
      configs[cleanFile] = content;
    } else if (SOURCE_EXT.test(cleanFile)) {
      sources[cleanFile] = content;
    }
  }

  const graph = await structural(sources, previous);
  graph.phase = 'structural';
  graph.unresolved = [];
  if (onStructure) {
    onStructure({ ...graph });
    await new Promise(resolve => setImmediate(resolve));
  }

  // Discover which applications, services, workers and libraries the repository
  // holds before resolving anything: import roots and framework conventions
  // depend on the unit that owns a file.
  const appModel = discoverApplications(allFiles, { facts: graph._fileFacts, hashes: graph.files, previous: previous?._apps });
  Object.defineProperty(graph, '_apps', { value: appModel, configurable: true, writable: true });

  const js = Object.create(null);
  const py = Object.create(null);
  for (const [file, text] of Object.entries(sources)) {
    if (/\.py$/i.test(file)) py[file] = text;
    else js[file] = text;
  }

  const jsFiles = Object.keys(js).sort();
  if (jsFiles.length) {
    const configFiles = Object.keys(configs).sort();
    const jsKey = sha256(JSON.stringify({
      v: analyze.pipelineVersion,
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
      if (snap.nodes.length) graph.nodes.push(...structuredClone(snap.nodes));
      if (snap.edges.length) graph.edges.push(...structuredClone(snap.edges));
      if (snap.unresolved.length) graph.unresolved.push(...structuredClone(snap.unresolved));
      if (snap.diagnostics.length) graph.diagnostics.push(...structuredClone(snap.diagnostics));
      if (snap.configKey !== undefined) {
        Object.defineProperty(graph, '_configKey', { value: snap.configKey });
      }
      Object.defineProperty(graph, '_jsKey', { value: jsKey });
      Object.defineProperty(graph, '_jsSnapshot', { value: snap });
    } else {
      const beforeNodeIds = new Set(graph.nodes.map(n => n.id));
      const beforeEdgeKeys = new Set(graph.edges.map(e => JSON.stringify(e)));
      const beforeDiagLen = graph.diagnostics.length;

      resolveTypeScript(js, graph, previous, configs);
      addFrameworks(js, graph);

      const jsSnapshot = {
        nodes: structuredClone(graph.nodes.filter(n => !beforeNodeIds.has(n.id))),
        edges: structuredClone(graph.edges.filter(e => !beforeEdgeKeys.has(JSON.stringify(e)))),
        unresolved: structuredClone(graph.unresolved),
        diagnostics: structuredClone(graph.diagnostics.slice(beforeDiagLen)),
        configKey: graph._configKey,
        program: programFor(graph),
      };
      Object.defineProperty(graph, '_jsKey', { value: jsKey });
      Object.defineProperty(graph, '_jsSnapshot', { value: jsSnapshot });
    }
  }

  if (Object.keys(py).length) {
    // Python import resolution follows the application model, so a changed model
    // invalidates the cached result as well.
    const unchanged = previous?.pipelineVersion === analyze.pipelineVersion &&
      previous._python?.meta && previous._apps?.key === appModel.key &&
      Object.keys(py).length === Object.keys(previous.files).filter(path => /\.py$/i.test(path)).length &&
      Object.keys(py).every(path => previous.files[path] === graph.files[path]);
    const python = unchanged ? previous._python : await analyzePython(py, { applications: appModel.pythonModel });
    if (!python.diagnostics.length) Object.defineProperty(graph, '_python', { value: python });
    if (python.meta) Object.defineProperty(graph, '_pythonMeta', { value: python.meta });
    const nodes = new Map(graph.nodes.map(node => [node.id, node]));
    for (const node of python.nodes) nodes.set(node.id, structuredClone(node));
    graph.nodes = [...nodes.values()];
    if (python.nodes.length) {
      graph.edges = graph.edges.filter((edge) => !(edge.label === 'imports' && edge.source.endsWith('.py')));
    }
    graph.edges = graph.edges.concat(structuredClone(python.edges));
    graph.unresolved = graph.unresolved.concat(structuredClone(python.unresolved));
    graph.diagnostics = graph.diagnostics.concat(structuredClone(python.diagnostics));
  }

  // Record content hashes for non-source manifests/configs/docs so incremental sync stays accurate.
  for (const [file, content] of Object.entries(allFiles)) {
    if (!Object.hasOwn(graph.files, file)) graph.files[file] = sha256(content);
  }

  sortGraphDeterministically(graph);

  // Execution context of every source file, so that relationships which only exist
  // because of a test, fixture, mock or script are kept apart from production ones.
  const contexts = computeContexts(allFiles, graph);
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

  validateAndReconcile(graph);
  sortGraphDeterministically(graph);
  graph.phase = 'complete';
  graph.pipelineVersion = analyze.pipelineVersion;
  return graph;
}

analyze.pipelineVersion = 10;
