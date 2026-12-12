import { addFrameworks } from './frameworks.mjs';
import { structural } from './structural.mjs';
import { resolveTypeScript } from './typescript.mjs';
import { analyzePython } from './python.mjs';

const ranks = new Map([['INFERRED', 1], ['EXTRACTED', 2], ['RESOLVED', 3]]);

function verify(graph) {
  const ids = new Set();
  for (const node of graph.nodes) {
    if (!node.id || ids.has(node.id) || !Object.hasOwn(graph.files, node.file)) {
      throw new Error(`Invalid graph node: ${node.id}`);
    }
    ids.add(node.id);
  }
  const unique = new Map();
  for (const edge of graph.edges) {
    if (edge.label === 'imports' && edge.source === edge.target) continue;
    if (!ids.has(edge.source) || !ids.has(edge.target)) {
      graph.diagnostics.push({ message: 'Dropped edge with missing endpoint', edge });
      continue;
    }
    if (!ranks.has(edge.provenance)) throw new Error('Missing relationship provenance');
    const key = JSON.stringify([edge.source, edge.target, edge.label]);
    const prior = unique.get(key);
    if (!prior || ranks.get(edge.provenance) > ranks.get(prior.provenance)) unique.set(key, edge);
  }
  graph.edges = [...unique.values()];
  graph.unresolved = graph.unresolved.map(item => ({ ...item, provenance: 'UNRESOLVED' }));
  graph.phase = 'complete';
  graph.pipelineVersion = analyze.pipelineVersion;
  return graph;
}

export async function analyze(files, previous, onStructure) {
  const configs = Object.create(null);
  const sources = Object.create(null);
  for (const [file, text] of Object.entries(files)) {
    if (/(^|\/)[jt]sconfig\.json$/.test(file)) configs[file] = text;
    else sources[file] = text;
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
      previous._python && Object.keys(py).length === Object.keys(previous.files).filter(path => /\.py$/i.test(path)).length &&
      Object.keys(py).every(path => previous.files[path] === graph.files[path]);
    const python = unchanged ? previous._python : await analyzePython(py);
    if (!python.diagnostics.length) Object.defineProperty(graph, '_python', { value: python });
    const nodes = new Map(graph.nodes.map(node => [node.id, node]));
    for (const node of python.nodes) nodes.set(node.id, node);
    graph.nodes = [...nodes.values()];
    graph.edges = graph.edges.concat(python.edges);
    graph.unresolved = graph.unresolved.concat(python.unresolved);
    graph.diagnostics = graph.diagnostics.concat(python.diagnostics);
  }
  return verify(graph);
}

analyze.pipelineVersion = 3;
