import ts from 'typescript';
import { contextOf } from '../contexts.mjs';
import { applicationModel, ownerOf } from '../applications.mjs';
import { PROVENANCE } from '../schema.mjs';

const QDRANT_READ_OPS = new Set([
  'search', 'search_batch', 'query_points', 'query', 'scroll', 'retrieve', 'count', 'recommend',
  'get_collection', 'get_collections', 'getCollection', 'getCollections', 'queryPoints',
]);
const QDRANT_WRITE_OPS = new Set([
  'create_collection', 'recreate_collection', 'update_collection', 'upsert', 'upload_points',
  'set_payload', 'overwrite_payload', 'update_vectors',
  'createCollection', 'recreateCollection', 'updateCollection', 'setPayload', 'overwritePayload',
]);
const QDRANT_DELETE_OPS = new Set([
  'delete', 'delete_payload', 'delete_vectors', 'delete_collection',
  'deletePayload', 'deleteVectors', 'deleteCollection',
]);

function classifyQdrantOp(op) {
  if (QDRANT_READ_OPS.has(op)) return 'reads_from';
  if (QDRANT_WRITE_OPS.has(op)) return 'writes_to';
  if (QDRANT_DELETE_OPS.has(op)) return 'deletes_from';
  return null;
}

/**
 * Detect Qdrant vector databases, collections, and read/write/delete operations in Python & JS/TS.
 */
export function detectVectorStorage({
  graph, builder, input, paths, program, findScope, emitEdge, stats, addedDatabases, addedCollections,
}) {
  const appModel = applicationModel(input, graph);
  const pythonMeta = graph._pythonMeta ?? {};

  const ensureVectorDb = (file, line) => {
    const ownerApp = ownerOf(appModel, file);
    const dbKey = `database:qdrant@${ownerApp ?? 'root'}`;
    if (!builder.hasNode(dbKey) && !addedDatabases.has(dbKey)) {
      addedDatabases.add(dbKey);
      stats.databases += 1;
    }
    builder.addNode({
      id: dbKey,
      name: 'qdrant',
      type: 'database',
      file,
      line,
      metadata: { provider: 'qdrant', engine: 'vector' },
    });
    return dbKey;
  };

  const ensureVectorCollection = (dbId, rawColl, file, line) => {
    const coll = String(rawColl ?? '').trim();
    if (!coll || !/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(coll)) return null;
    const ownerSlug = dbId.replace(/^database:qdrant@?/, '').replace(/^app:/, '') || 'root';
    const collId = `collection:qdrant:${ownerSlug}:${coll}`;
    if (!builder.hasNode(collId) && !addedCollections.has(collId)) {
      addedCollections.add(collId);
      stats.collections += 1;
    }
    builder.addNode({
      id: collId,
      name: coll,
      type: 'collection',
      file,
      line,
      metadata: { provider: 'qdrant', kind: 'vector_collection' },
    });
    emitEdge({
      source: dbId,
      target: collId,
      label: 'contains',
      provenance: PROVENANCE.EXTRACTED,
      file,
      line,
      method: 'qdrant_collection',
      detail: `qdrant/${coll}`,
    });
    return collId;
  };

  // --- Python (`qdrant_client`) ---
  for (const [file, meta] of Object.entries(pythonMeta)) {
    const hasQdrantImport = (meta.imports ?? []).some((imp) =>
      /^qdrant_client(?:\.|$)/.test(String(imp.module ?? '')) ||
      (imp.names ?? []).some((n) => /^Async?QdrantClient$/.test(String(n.name ?? '')))
    );
    if (!hasQdrantImport) continue;

    const ctx = contextOf(graph, file);
    const source = input[file] ?? '';
    const clientExprs = new Set(['self.client', 'client', 'qdrant_client']);
    const collNameBindings = new Map(); // attr/var -> literal string

    // Default `collection: str = "documents"` in class __init__ parameters when referenced as `self.collection_name`
    const initDefaultMatch = /\bcollection\s*:\s*[^=,\n]+=\s*['"]([A-Za-z_][A-Za-z0-9_.-]*)['"]/.exec(source);
    if (initDefaultMatch) collNameBindings.set('collection', initDefaultMatch[1]);

    for (const aa of meta.attributeAssignments ?? []) {
      const valChain = aa.value?.chain ?? [];
      if (/Async?QdrantClient/.test(valChain.join('.'))) clientExprs.add(aa.target);
      if (aa.targetChain?.at(-1)?.includes('collection') && valChain.length === 1 && collNameBindings.has(valChain[0])) {
        collNameBindings.set(aa.target, collNameBindings.get(valChain[0]));
      }
    }
    for (const assign of meta.assignments ?? []) {
      if (/Async?QdrantClient$/.test(String(assign.callName ?? '').split('.').at(-1))) {
        clientExprs.add(assign.target);
      }
    }

    for (const mc of meta.memberCalls ?? []) {
      const chain = mc.chain ?? [];
      if (chain.length < 2) continue;
      const op = chain.at(-1);
      const edgeLabel = classifyQdrantOp(op);
      if (!edgeLabel) continue;
      const recv = chain.slice(0, -1).join('.');
      if (!clientExprs.has(recv) && !/qdrant/i.test(recv)) continue;

      let rawArg = typeof mc.kwargs?.collection_name === 'string'
        ? mc.kwargs.collection_name
        : (typeof mc.args?.[0] === 'string' && !['local', 'server', 'cloud'].includes(mc.args[0]) ? mc.args[0] : null);
      let collName = rawArg && collNameBindings.has(rawArg)
        ? collNameBindings.get(rawArg)
        : (rawArg && !rawArg.includes('.') ? rawArg : null);
      if (!collName) {
        for (const [k, v] of collNameBindings) {
          if (k.includes('collection')) { collName = v; break; }
        }
      }

      const dbId = ensureVectorDb(file, mc.line);
      const targetId = collName ? ensureVectorCollection(dbId, collName, file, mc.line) : dbId;
      if (!targetId) continue;

      emitEdge({
        source: mc.scopeId || findScope(file, mc.line),
        target: targetId,
        label: edgeLabel,
        provenance: collName ? PROVENANCE.RESOLVED : PROVENANCE.EXTRACTED,
        file,
        line: mc.line,
        method: `qdrant_${op}`,
        detail: `${recv}.${op}(${collName ?? ''})`,
        metadata: { provider: 'qdrant', ...(ctx ? { context: ctx } : {}) },
      });
      stats.operations += 1;
    }
  }

  // --- JS/TS (`@qdrant/js-client-rest`) ---
  if (program) {
    const cwd = process.cwd();
    for (const file of paths) {
      if (!/\.(?:[cm]?[jt]s|[jt]sx)$/i.test(file)) continue;
      const text = input[file];
      if (!text || !text.includes('qdrant')) continue;
      const sf = program.getSourceFile(`${cwd}/${file}`);
      if (!sf) continue;
      const hasQdrant = sf.statements.some((s) =>
        ts.isImportDeclaration(s) && ts.isStringLiteral(s.moduleSpecifier) && s.moduleSpecifier.text.includes('qdrant')
      );
      if (!hasQdrant && !/@qdrant\/js-client-rest/.test(text)) continue;
      const ctx = contextOf(graph, file);

      const clientVars = new Set(['qdrant', 'qdrantClient', 'client']);
      const walk = (node) => {
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer &&
            ts.isNewExpression(node.initializer) && ts.isIdentifier(node.initializer.expression) &&
            /QdrantClient/.test(node.initializer.expression.text)) {
          clientVars.add(node.name.text);
        }
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
            ts.isIdentifier(node.expression.expression) && clientVars.has(node.expression.expression.text)) {
          const op = node.expression.name.text;
          const edgeLabel = classifyQdrantOp(op);
          if (edgeLabel) {
            const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
            const arg0 = node.arguments[0];
            const collName = arg0 && (ts.isStringLiteral(arg0) || ts.isNoSubstitutionTemplateLiteral(arg0)) ? arg0.text : null;
            const dbId = ensureVectorDb(file, line);
            const targetId = collName ? ensureVectorCollection(dbId, collName, file, line) : dbId;
            if (targetId) {
              emitEdge({
                source: findScope(file, line),
                target: targetId,
                label: edgeLabel,
                provenance: collName ? PROVENANCE.RESOLVED : PROVENANCE.EXTRACTED,
                file,
                line,
                method: `qdrant_${op}`,
                detail: `${node.expression.expression.text}.${op}(${collName ?? ''})`,
                metadata: { provider: 'qdrant', ...(ctx ? { context: ctx } : {}) },
              });
              stats.operations += 1;
            }
          }
        }
        ts.forEachChild(node, walk);
      };
      walk(sf);
    }
  }
}
