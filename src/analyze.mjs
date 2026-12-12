import { createHash } from 'node:crypto';
import { addFrameworks } from './frameworks.mjs';
import { structural } from './structural.mjs';
import { resolveTypeScript } from './typescript.mjs';
import { analyzePython } from './python.mjs';
import { GraphBuilder, validateAndReconcile } from './schema.mjs';
import { detectWorkspace } from './detectors/workspace.mjs';
import { detectSemantics } from './detectors/semantics.mjs';
import { detectFrontend } from './detectors/frontend.mjs';
import { detectBackend } from './detectors/backend.mjs';
import { detectHttpTraces } from './detectors/http-trace.mjs';
import { detectDatabase } from './detectors/database.mjs';
import { detectAsync } from './detectors/async.mjs';
import { detectInfra } from './detectors/infra.mjs';
import { detectTesting } from './detectors/testing.mjs';

const SOURCE_EXT = /\.(?:[cm]?[jt]sx?|py)$/i;
const sha256 = (text) => createHash('sha256').update(String(text)).digest('hex');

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

  const js = Object.create(null);
  const py = Object.create(null);
  for (const [file, text] of Object.entries(sources)) {
    if (/\.py$/i.test(file)) py[file] = text;
    else js[file] = text;
  }

  if (Object.keys(js).length) {
    resolveTypeScript(js, graph, previous, configs);
    addFrameworks(js, graph);
  }

  if (Object.keys(py).length) {
    const unchanged = previous?.pipelineVersion === analyze.pipelineVersion &&
      previous._python?.meta && Object.keys(py).length === Object.keys(previous.files).filter(path => /\.py$/i.test(path)).length &&
      Object.keys(py).every(path => previous.files[path] === graph.files[path]);
    const python = unchanged ? previous._python : await analyzePython(py);
    if (!python.diagnostics.length) Object.defineProperty(graph, '_python', { value: python });
    if (python.meta) Object.defineProperty(graph, '_pythonMeta', { value: python.meta });
    const nodes = new Map(graph.nodes.map(node => [node.id, node]));
    for (const node of python.nodes) nodes.set(node.id, node);
    graph.nodes = [...nodes.values()];
    graph.edges = graph.edges.concat(python.edges);
    graph.unresolved = graph.unresolved.concat(python.unresolved);
    graph.diagnostics = graph.diagnostics.concat(python.diagnostics);
  }

  // Record content hashes for non-source manifests/configs/docs so incremental sync stays accurate.
  for (const [file, content] of Object.entries(allFiles)) {
    if (!Object.hasOwn(graph.files, file)) graph.files[file] = sha256(content);
  }

  // Run modular architectural detectors using a single shared GraphBuilder.
  const builder = new GraphBuilder(graph);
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

  validateAndReconcile(graph);
  graph.phase = 'complete';
  graph.pipelineVersion = analyze.pipelineVersion;
  return graph;
}

analyze.pipelineVersion = 4;
