import ts from 'typescript';
import { contextOf } from '../contexts.mjs';
import { applicationModel, ownerOf } from '../applications.mjs';
import { PROVENANCE } from '../schema.mjs';

const MONGO_PY_IMPORT_RE = /^(?:motor(?:\.|$)|pymongo(?:\.|$)|mongomock(?:\.|$))/;
const MONGO_READ_OPS = new Set([
  'find', 'find_one', 'find_raw_batches', 'count_documents', 'estimated_document_count',
  'aggregate', 'distinct', 'list_indexes', 'index_information',
  // JS driver camelCase
  'findOne', 'countDocuments', 'estimatedDocumentCount', 'listIndexes',
]);
const MONGO_WRITE_OPS = new Set([
  'insert_one', 'insert_many', 'update_one', 'update_many', 'replace_one',
  'find_one_and_update', 'find_one_and_replace', 'create_index', 'create_indexes', 'bulk_write',
  // JS driver camelCase
  'insertOne', 'insertMany', 'updateOne', 'updateMany', 'replaceOne',
  'findOneAndUpdate', 'findOneAndReplace', 'createIndex', 'createIndexes', 'bulkWrite',
]);
const MONGO_DELETE_OPS = new Set([
  'delete_one', 'delete_many', 'find_one_and_delete', 'drop', 'drop_index', 'drop_indexes',
  // JS driver camelCase
  'deleteOne', 'deleteMany', 'findOneAndDelete', 'dropIndex', 'dropIndexes',
]);

function bracketKey(part) {
  if (!part || !part.startsWith('[') || !part.endsWith(']')) return null;
  const inner = part.slice(1, -1);
  return inner && inner !== '?' ? inner : null;
}

function classifyMongoOp(op) {
  if (MONGO_READ_OPS.has(op)) return 'reads_from';
  if (MONGO_WRITE_OPS.has(op)) return 'writes_to';
  if (MONGO_DELETE_OPS.has(op)) return 'deletes_from';
  return null;
}

function unwrapTsExpr(node) {
  let cur = node;
  while (cur) {
    if (ts.isParenthesizedExpression(cur) || ts.isAsExpression(cur) ||
        ts.isTypeAssertionExpression(cur) || ts.isNonNullExpression(cur) ||
        ts.isAwaitExpression(cur) ||
        (ts.isSatisfiesExpression && ts.isSatisfiesExpression(cur))) {
      cur = cur.expression;
    } else {
      break;
    }
  }
  return cur;
}

function stringLiteralText(node) {
  const u = unwrapTsExpr(node);
  if (!u) return null;
  if (ts.isStringLiteral(u) || ts.isNoSubstitutionTemplateLiteral(u)) return u.text;
  return null;
}

/**
 * Detect Python (Motor / PyMongo) and JS/TS (mongodb) databases, collections,
 * indexes, and CRUD operations with scope- and receiver-aware identity tracking.
 */
export function detectMongoStorage({
  graph, builder, input, paths, program, findScope, emitEdge, stats, addedDatabases, addedCollections,
}) {
  const appModel = applicationModel(input, graph);
  const pythonMeta = graph._pythonMeta ?? {};

  const ensureScopedMongoDb = (dbName, file, line) => {
    const ownerApp = ownerOf(appModel, file);
    const dbKey = dbName
      ? `database:mongodb:${dbName}`
      : `database:mongodb@${ownerApp ?? 'root'}`;
    const existed = builder.hasNode(dbKey) || addedDatabases.has(dbKey);
    if (!existed) {
      addedDatabases.add(dbKey);
      stats.databases += 1;
    }
    builder.addNode({
      id: dbKey,
      name: dbName || 'mongodb',
      type: 'database',
      file,
      line,
      metadata: { provider: 'mongodb', ...(dbName ? { database: dbName } : { uncertainDb: true }) },
    });
    return dbKey;
  };

  const ensureScopedCollection = (dbId, dbName, rawColl, file, line) => {
    const coll = String(rawColl ?? '').trim();
    if (!coll || !/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(coll)) return null;
    const dbSlug = dbName || dbId.replace(/^database:mongodb[:@]?/, '').replace(/^app:/, '') || 'default';
    const collId = `collection:mongodb:${dbSlug}:${coll}`;
    const existed = builder.hasNode(collId) || addedCollections.has(collId);
    if (!existed) {
      addedCollections.add(collId);
      stats.collections += 1;
    }
    builder.addNode({
      id: collId,
      name: coll,
      type: 'collection',
      file,
      line,
      metadata: { provider: 'mongodb', ...(dbName ? { database: dbName } : { uncertainDb: true }) },
    });
    emitEdge({
      source: dbId,
      target: collId,
      label: 'contains',
      provenance: PROVENANCE.EXTRACTED,
      file,
      line,
      method: 'mongodb_collection',
      detail: `${dbSlug}.${coll}`,
    });
    return collId;
  };

  const ensureCollectionIndex = (collId, indexFields, file, line) => {
    const label = Array.isArray(indexFields) ? indexFields.join(',') : String(indexFields ?? '');
    if (!label) return null;
    const idxId = `index:${collId}:${label}`;
    builder.addNode({
      id: idxId,
      name: label,
      type: 'index',
      file,
      line,
      metadata: { provider: 'mongodb', fields: Array.isArray(indexFields) ? indexFields : [label] },
    });
    emitEdge({
      source: collId,
      target: idxId,
      label: 'contains',
      provenance: PROVENANCE.EXTRACTED,
      file,
      line,
      method: 'mongodb_create_index',
      detail: `index(${label})`,
    });
    return idxId;
  };

  // --- Python (Motor / PyMongo): scope- & receiver-aware tracking ---
  for (const [file, meta] of Object.entries(pythonMeta)) {
    const hasMongoImport = (meta.imports ?? []).some((imp) =>
      MONGO_PY_IMPORT_RE.test(String(imp.module ?? '')) ||
      (imp.names ?? []).some((n) => /Motor|MongoClient/i.test(String(n.name ?? '')))
    );
    const hasMongoAssign = (meta.attributeAssignments ?? []).some((aa) =>
      /MotorClient|MongoClient|AsyncIOMotorDatabase/i.test((aa.value?.chain ?? []).join('.'))
    ) || (meta.assignments ?? []).some((a) =>
      /MotorClient|MongoClient/i.test(String(a.callName ?? ''))
    );
    const hasDbAnnotation = (meta.functions ?? []).some((fn) =>
      Object.values(fn.paramTypes ?? {}).flat().some((t) => /AsyncIOMotorDatabase|AsyncIOMotorClient|MongoClient/i.test(t))
    );
    if (!hasMongoImport && !hasMongoAssign && !hasDbAnnotation) continue;

    const ctx = contextOf(graph, file);
    const moduleScope = `file:${file}`;
    const classNames = new Set((meta.classes ?? []).map((c) => c.name));
    const classScopeFor = (scopeStr) => {
      const parts = String(scopeStr ?? '').split('.').filter(Boolean);
      return parts.length && classNames.has(parts[0]) ? parts[0] : '';
    };
    const keyFor = (scopeId, expr) => {
      if (expr.startsWith('self.')) {
        const cls = classScopeFor(
          (meta.functions ?? []).find((f) => f.id === scopeId)?.scope ??
          (meta.attributeAssignments ?? []).find((a) => a.scopeId === scopeId)?.scope ?? ''
        );
        return `self:${cls}:${expr}`;
      }
      return `${scopeId ?? moduleScope}\0${expr}`;
    };

    const clientKeys = new Set([keyFor(moduleScope, 'client'), keyFor(moduleScope, 'mongo_client')]);
    const dbBindings = new Map(); // scopedKey -> { dbName: string | null }
    const collBindings = new Map(); // scopedKey -> { collName: string, dbName: string | null }

    const lookupDb = (scopeId, expr) => {
      if (expr.startsWith('self.')) {
        const k = keyFor(scopeId, expr);
        if (dbBindings.has(k)) return dbBindings.get(k);
      }
      return dbBindings.get(keyFor(scopeId, expr)) ?? dbBindings.get(keyFor(moduleScope, expr)) ?? null;
    };
    const lookupColl = (scopeId, expr) => {
      if (expr.startsWith('self.')) {
        const k = keyFor(scopeId, expr);
        if (collBindings.has(k)) return collBindings.get(k);
      }
      return collBindings.get(keyFor(scopeId, expr)) ?? collBindings.get(keyFor(moduleScope, expr)) ?? null;
    };
    const isClientExpr = (scopeId, expr) =>
      clientKeys.has(keyFor(scopeId, expr)) ||
      clientKeys.has(keyFor(moduleScope, expr)) ||
      /(?:^|\.)(?:client|mongo_client)$/.test(expr);

    for (const assign of meta.assignments ?? []) {
      const cn = String(assign.callName ?? '').split('.').at(-1);
      if (cn === 'AsyncIOMotorClient' || cn === 'MongoClient') {
        clientKeys.add(keyFor(assign.scopeId ?? moduleScope, assign.target));
      }
    }

    const processValueAssignment = (scopeId, targetKey, val) => {
      if (!val) return;
      const valChain = val.chain ?? [];
      const joined = valChain.join('.');
      if (/AsyncIOMotorClient|MongoClient/.test(joined)) {
        clientKeys.add(targetKey);
        return;
      }
      if (val.kind === 'subscript' && valChain.length >= 2) {
        const baseExpr = valChain.slice(0, -1).join('.');
        const bk = bracketKey(valChain.at(-1));
        if (isClientExpr(scopeId, baseExpr)) {
          dbBindings.set(targetKey, { dbName: bk ?? null });
          return;
        }
        const knownDb = lookupDb(scopeId, baseExpr);
        if (knownDb && bk) {
          collBindings.set(targetKey, { collName: bk, dbName: knownDb.dbName });
          return;
        }
      }
      if ((val.kind === 'attribute' || val.kind === 'name') && valChain.length >= 1) {
        if (valChain.length === 1) {
          const aliasedColl = lookupColl(scopeId, valChain[0]);
          if (aliasedColl) { collBindings.set(targetKey, { ...aliasedColl }); return; }
          const aliasedDb = lookupDb(scopeId, valChain[0]);
          if (aliasedDb) { dbBindings.set(targetKey, { ...aliasedDb }); return; }
        } else {
          const baseExpr = valChain.slice(0, -1).join('.');
          const attr = valChain.at(-1);
          const knownDb = lookupDb(scopeId, baseExpr);
          if (knownDb) {
            collBindings.set(targetKey, { collName: attr, dbName: knownDb.dbName });
            return;
          }
          if (isClientExpr(scopeId, baseExpr)) {
            dbBindings.set(targetKey, { dbName: attr });
            return;
          }
        }
      }
      if ((val.kind === 'call' || val.kind === 'await') && valChain.length >= 2) {
        const fnName = valChain.at(-1);
        const recvExpr = valChain.slice(0, -1).join('.');
        if (fnName === 'get_database') {
          const name = typeof val.args?.[0] === 'string' ? val.args[0] : null;
          dbBindings.set(targetKey, { dbName: name });
        } else if (fnName === 'get_collection' && typeof val.args?.[0] === 'string') {
          const knownDb = lookupDb(scopeId, recvExpr);
          collBindings.set(targetKey, { collName: val.args[0], dbName: knownDb ? knownDb.dbName : null });
        }
      }
    };

    const allAssigns = [
      ...(meta.attributeAssignments ?? []).map((aa) => ({ scopeId: aa.scopeId ?? moduleScope, line: aa.line, target: aa.target, value: aa.value })),
      ...(meta.varAssignments ?? []).map((va) => ({ scopeId: va.scopeId ?? moduleScope, line: va.line, target: va.target, value: va.value })),
    ].sort((a, b) => (a.line ?? 0) - (b.line ?? 0));

    for (const a of allAssigns) {
      processValueAssignment(a.scopeId, keyFor(a.scopeId, a.target), a.value);
    }
    for (const sa of meta.scopedAssignments ?? []) {
      const cn = String(sa.callName ?? '').split('.').at(-1);
      if (cn === 'get_collection' && typeof sa.args?.[0] === 'string') {
        const recvExpr = String(sa.callName).split('.').slice(0, -1).join('.');
        const knownDb = recvExpr ? lookupDb(sa.scopeId ?? moduleScope, recvExpr) : null;
        collBindings.set(keyFor(sa.scopeId ?? moduleScope, sa.target), {
          collName: sa.args[0],
          dbName: knownDb ? knownDb.dbName : null,
        });
      }
    }

    for (const mc of meta.memberCalls ?? []) {
      const scopeId = mc.scopeId ?? moduleScope;
      const chain = mc.chain ?? [];
      if (chain.length < 2) continue;
      const op = chain.at(-1);
      const edgeLabel = classifyMongoOp(op);
      if (!edgeLabel && op !== 'get_collection') continue;

      let matchedColl = null;
      let matchedDbName = null;
      let matchedAnyBinding = false;

      if (mc.receiverCalls?.length) {
        // Resolve chained receiver hops such as client.get_database('alpha').get_collection('users').find_one(...)
        let curKind = null;
        let curDb = null;
        let curColl = null;
        const base = (mc.baseChain ?? []).join('.');
        if (isClientExpr(scopeId, base)) curKind = 'client';
        else if (lookupDb(scopeId, base)) { curKind = 'db'; curDb = lookupDb(scopeId, base).dbName; }
        else if (lookupColl(scopeId, base)) { const c = lookupColl(scopeId, base); curKind = 'coll'; curDb = c.dbName; curColl = c.collName; }

        for (const hop of mc.receiverCalls) {
          if (hop.attr === 'get_database') {
            curKind = 'db';
            curDb = typeof hop.args?.[0] === 'string' ? hop.args[0] : null;
          } else if (hop.attr === 'get_collection' && typeof hop.args?.[0] === 'string') {
            curKind = 'coll';
            curColl = hop.args[0];
          } else if (hop.subscript && hop.subscript !== '?') {
            if (curKind === 'client') { curKind = 'db'; curDb = hop.subscript; }
            else if (curKind === 'db') { curKind = 'coll'; curColl = hop.subscript; }
          } else if (hop.prop) {
            if (curKind === 'client') { curKind = 'db'; curDb = hop.prop; }
            else if (curKind === 'db') { curKind = 'coll'; curColl = hop.prop; }
          }
        }
        if (curKind === 'coll' && curColl) {
          matchedColl = curColl;
          matchedDbName = curDb;
          matchedAnyBinding = true;
        }
      }

      if (!matchedAnyBinding) {
        if (op === 'get_collection' && typeof mc.args?.[0] === 'string') {
          const prefixExpr = chain.slice(0, -1).join('.');
          const knownDb = lookupDb(scopeId, prefixExpr);
          if (knownDb || /(?:^|\.)db$/.test(prefixExpr)) {
            matchedColl = mc.args[0];
            matchedDbName = knownDb ? knownDb.dbName : null;
          }
        } else if (chain.length >= 3) {
          const twoPrefix = chain.slice(0, -2).join('.');
          const collSeg = chain.at(-2);
          const knownDb = lookupDb(scopeId, twoPrefix);
          const knownClient = isClientExpr(scopeId, chain[0]) ? bracketKey(chain[1]) ?? chain[1] : null;
          if (knownDb || /(?:^|\.)db$/.test(twoPrefix)) {
            matchedColl = bracketKey(collSeg) ?? (!collSeg.startsWith('[') ? collSeg : null);
            matchedDbName = knownDb ? knownDb.dbName : null;
          } else if (chain.length === 4 && knownClient) {
            matchedColl = bracketKey(collSeg) ?? (!collSeg.startsWith('[') ? collSeg : null);
            matchedDbName = knownClient;
          }
        }
        if (!matchedColl) {
          const collPrefix = chain.slice(0, -1).join('.');
          const knownColl = lookupColl(scopeId, collPrefix);
          if (knownColl) {
            matchedColl = knownColl.collName;
            matchedDbName = knownColl.dbName;
          }
        }
      }

      if (!matchedColl) continue;
      const dbId = ensureScopedMongoDb(matchedDbName, file, mc.line);
      const collId = ensureScopedCollection(dbId, matchedDbName, matchedColl, file, mc.line);
      if (!collId) continue;

      if (op === 'create_index' || op === 'create_indexes') {
        const idxArg = mc.args?.[0];
        const fields = typeof idxArg === 'string'
          ? [idxArg]
          : Array.isArray(idxArg)
            ? idxArg.map((pair) => (Array.isArray(pair) ? String(pair[0]) : String(pair))).filter(Boolean)
            : [];
        ensureCollectionIndex(collId, fields, file, mc.line);
      }

      if (edgeLabel) {
        emitEdge({
          source: mc.scopeId || findScope(file, mc.line),
          target: collId,
          label: edgeLabel,
          provenance: matchedDbName ? PROVENANCE.RESOLVED : PROVENANCE.INFERRED,
          file,
          line: mc.line,
          method: `mongodb_${op}`,
          detail: `${matchedDbName ? `${matchedDbName}.` : ''}${matchedColl}.${op}()`,
          metadata: { provider: 'mongodb', ...(ctx ? { context: ctx } : {}) },
        });
        stats.operations += 1;
      }
    }
  }

  // --- JS/TS (`mongodb` native driver): TS symbol & scope-aware resource tracking ---
  if (program) {
    const cwd = process.cwd();
    const checker = program.getTypeChecker?.() ?? null;
    const dbBySym = new Map(); // ts.Symbol -> { dbName: string | null }
    const collBySym = new Map(); // ts.Symbol -> { collName: string, dbName: string | null }
    const mongoFiles = [];

    const resolvedSym = (node) => {
      if (!node || !checker) return null;
      const u = unwrapTsExpr(node);
      let sym = checker.getSymbolAtLocation(u);
      if (sym && (sym.flags & ts.SymbolFlags.Alias)) {
        try { sym = checker.getAliasedSymbol(sym); } catch { /* ignore */ }
      }
      return sym ?? null;
    };

    const classPropKey = (expr, sf) => {
      const u = unwrapTsExpr(expr);
      if (!u || !ts.isPropertyAccessExpression(u)) return null;
      const sym = resolvedSym(u);
      if (sym) return sym;
      const recv = unwrapTsExpr(u.expression);
      if (recv.kind === ts.SyntaxKind.ThisKeyword) {
        let cur = u.parent;
        while (cur && !ts.isClassLike(cur)) cur = cur.parent;
        return `${sf.fileName}#this#${cur?.name?.text ?? 'anon'}.${u.name.text}`;
      }
      return null;
    };

    const resolveDbExpr = (expr, sf, localDbs, visited = new Set()) => {
      const u = unwrapTsExpr(expr);
      if (!u) return null;
      if (ts.isCallExpression(u) && ts.isPropertyAccessExpression(u.expression) && u.expression.name.text === 'db') {
        const dbArg = stringLiteralText(u.arguments[0]);
        return { dbName: dbArg ?? null };
      }
      const sym = resolvedSym(u);
      if (sym && !visited.has(sym)) {
        visited.add(sym);
        if (localDbs.has(sym)) return localDbs.get(sym);
        if (dbBySym.has(sym)) return dbBySym.get(sym);
      }
      const pKey = classPropKey(u, sf);
      if (pKey && localDbs.has(pKey)) return localDbs.get(pKey);
      if (ts.isIdentifier(u) && localDbs.has(`name:${u.text}`)) return localDbs.get(`name:${u.text}`);
      return null;
    };

    const resolveCollExpr = (expr, sf, localDbs, localColls, visited = new Set()) => {
      const u = unwrapTsExpr(expr);
      if (!u) return null;
      if (ts.isCallExpression(u) && ts.isPropertyAccessExpression(u.expression) &&
          u.expression.name.text === 'collection') {
        const collName = stringLiteralText(u.arguments[0]);
        if (!collName) return null;
        const dbInfo = resolveDbExpr(u.expression.expression, sf, localDbs, new Set());
        return { collName, dbName: dbInfo ? dbInfo.dbName : null };
      }
      const sym = resolvedSym(u);
      if (sym && !visited.has(sym)) {
        visited.add(sym);
        if (localColls.has(sym)) return localColls.get(sym);
        if (collBySym.has(sym)) return collBySym.get(sym);
      }
      const pKey = classPropKey(u, sf);
      if (pKey && localColls.has(pKey)) return localColls.get(pKey);
      if (ts.isIdentifier(u) && localColls.has(`name:${u.text}`)) return localColls.get(`name:${u.text}`);
      return null;
    };

    for (const file of paths) {
      if (!/\.(?:[cm]?[jt]s|[jt]sx)$/i.test(file)) continue;
      const text = input[file];
      if (!text) continue;
      const sf = program.getSourceFile(`${cwd}/${file}`);
      if (!sf) continue;
      const hasMongoPkg = sf.statements.some((s) =>
        ts.isImportDeclaration(s) && ts.isStringLiteral(s.moduleSpecifier) && s.moduleSpecifier.text === 'mongodb'
      );
      if (!hasMongoPkg && !/\brequire\s*\(\s*['"]mongodb['"]\s*\)/.test(text)) continue;
      mongoFiles.push({ file, sf });
    }

    // Pass 1 across mongo files to bind module-level & cross-file exported db/collection symbols
    const recordBindingsInNode = (node, sf, localDbs, localColls, recordGlobal) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        const sym = resolvedSym(node.name);
        const dbRes = resolveDbExpr(node.initializer, sf, localDbs, new Set());
        if (dbRes) {
          localDbs.set(`name:${node.name.text}`, dbRes);
          if (sym) {
            localDbs.set(sym, dbRes);
            if (recordGlobal) dbBySym.set(sym, dbRes);
          }
        }
        const collRes = resolveCollExpr(node.initializer, sf, localDbs, localColls, new Set());
        if (collRes) {
          localColls.set(`name:${node.name.text}`, collRes);
          if (sym) {
            localColls.set(sym, collRes);
            if (recordGlobal) collBySym.set(sym, collRes);
          }
        }
      } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        const left = unwrapTsExpr(node.left);
        const targetKeys = [];
        const sym = resolvedSym(left);
        if (sym) targetKeys.push(sym);
        const pKey = classPropKey(left, sf);
        if (pKey) targetKeys.push(pKey);
        if (ts.isIdentifier(left)) targetKeys.push(`name:${left.text}`);

        const dbRes = resolveDbExpr(node.right, sf, localDbs, new Set());
        if (dbRes) {
          for (const k of targetKeys) {
            localDbs.set(k, dbRes);
            if (recordGlobal && typeof k === 'object') dbBySym.set(k, dbRes);
          }
        }
        const collRes = resolveCollExpr(node.right, sf, localDbs, localColls, new Set());
        if (collRes) {
          for (const k of targetKeys) {
            localColls.set(k, collRes);
            if (recordGlobal && typeof k === 'object') collBySym.set(k, collRes);
          }
        }
      } else if ((ts.isPropertyAssignment(node) || ts.isPropertyDeclaration(node)) && node.initializer) {
        const sym = resolvedSym(node.name);
        const clsName = ts.isPropertyDeclaration(node) && ts.isClassLike(node.parent)
          ? (node.parent.name?.text ?? 'anon')
          : null;
        const propName = ts.isIdentifier(node.name) || ts.isStringLiteral(node.name) ? node.name.text : null;
        const propKey = clsName && propName ? `${sf.fileName}#this#${clsName}.${propName}` : null;
        const dbRes = resolveDbExpr(node.initializer, sf, localDbs, new Set());
        if (dbRes) {
          if (sym) {
            localDbs.set(sym, dbRes);
            if (recordGlobal) dbBySym.set(sym, dbRes);
          }
          if (propKey) localDbs.set(propKey, dbRes);
        }
        const collRes = resolveCollExpr(node.initializer, sf, localDbs, localColls, new Set());
        if (collRes) {
          if (sym) {
            localColls.set(sym, collRes);
            if (recordGlobal) collBySym.set(sym, collRes);
          }
          if (propKey) localColls.set(propKey, collRes);
        }
      }
    };

    const seed = (sf, recordGlobal) => {
      const localDbs = new Map();
      const localColls = new Map();
      const visit = (n) => {
        recordBindingsInNode(n, sf, localDbs, localColls, recordGlobal);
        ts.forEachChild(n, visit);
      };
      visit(sf);
      return { localDbs, localColls };
    };

    for (const { sf } of mongoFiles) seed(sf, true);

    // Also resolve imports of exported mongo collections/dbs in files that don't directly import 'mongodb'
    const filesToScan = [...mongoFiles];
    for (const file of paths) {
      if (!/\.(?:[cm]?[jt]s|[jt]sx)$/i.test(file)) continue;
      if (filesToScan.some((x) => x.file === file)) continue;
      const sf = program.getSourceFile(`${cwd}/${file}`);
      if (!sf) continue;
      let importsMongoExport = false;
      const checkImport = (stmt) => {
        if (!ts.isImportDeclaration(stmt) || !stmt.importClause?.namedBindings) return;
        if (ts.isNamedImports(stmt.importClause.namedBindings)) {
          for (const el of stmt.importClause.namedBindings.elements) {
            const sym = resolvedSym(el.name);
            if (sym && (collBySym.has(sym) || dbBySym.has(sym))) { importsMongoExport = true; break; }
          }
        }
      };
      sf.statements.forEach(checkImport);
      if (importsMongoExport) filesToScan.push({ file, sf });
    }

    // Pass 2: walk scopes with lexical cloning on function boundaries so inner aliases cannot clobber outer bindings
    for (const { file, sf } of filesToScan) {
      const ctx = contextOf(graph, file);
      const rootDbs = new Map();
      const rootColls = new Map();

      const walk = (node, localDbs, localColls) => {
        const isFnScope = ts.isFunctionLike(node) || ts.isBlock(node);
        const scopeDbs = isFnScope ? new Map(localDbs) : localDbs;
        const scopeColls = isFnScope ? new Map(localColls) : localColls;

        recordBindingsInNode(node, sf, scopeDbs, scopeColls, false);

        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
          const method = node.expression.name.text;
          const edgeLabel = classifyMongoOp(method);
          if (edgeLabel) {
            const resolved = resolveCollExpr(node.expression.expression, sf, scopeDbs, scopeColls, new Set());
            if (resolved?.collName) {
              const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
              const dbId = ensureScopedMongoDb(resolved.dbName, file, line);
              const collId = ensureScopedCollection(dbId, resolved.dbName, resolved.collName, file, line);
              if (collId) {
                emitEdge({
                  source: findScope(file, line),
                  target: collId,
                  label: edgeLabel,
                  provenance: resolved.dbName ? PROVENANCE.RESOLVED : PROVENANCE.INFERRED,
                  file,
                  line,
                  method: `mongodb_${method}`,
                  detail: `${resolved.dbName ? `${resolved.dbName}.` : ''}${resolved.collName}.${method}()`,
                  metadata: { provider: 'mongodb', ...(ctx ? { context: ctx } : {}) },
                });
                stats.operations += 1;
              }
            }
          }
        }
        ts.forEachChild(node, (ch) => walk(ch, scopeDbs, scopeColls));
      };
      walk(sf, rootDbs, rootColls);
    }
  }
}
