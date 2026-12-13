import path from 'node:path';
import ts from 'typescript';
import { makeEvidence, PROVENANCE } from '../schema.mjs';
import { syntaxProgramFor } from '../typescript.mjs';
import { detectMongoStorage } from './storage-mongo.mjs';
import { detectVectorStorage } from './storage-vector.mjs';
import { detectRedisLuaStorage } from './storage-redis.mjs';

const DETECTOR = 'database';
const MAX_COLUMNS = 64;

const JS_TS_RE = /\.(?:[cm]?[jt]s|[jt]sx)$/i;
const PRISMA_RE = /\.prisma$/i;
const SQL_RE = /\.sql$/i;
const PY_RE = /\.py$/i;
const MIGRATION_PATH_RE = /(?:^|\/)(?:prisma\/)?migrations\//i;

const SQL_KEYWORDS = new Set([
  'select', 'from', 'where', 'insert', 'into', 'values', 'update', 'set', 'delete',
  'join', 'inner', 'left', 'right', 'full', 'outer', 'cross', 'on', 'as', 'and', 'or',
  'not', 'null', 'true', 'false', 'only', 'lateral', 'dual', 'unnest', 'table',
  'if', 'exists', 'with', 'recursive', 'returning', 'order', 'by', 'group', 'having',
  'limit', 'offset', 'union', 'all', 'distinct', 'case', 'when', 'then', 'else', 'end',
  'create', 'alter', 'drop', 'index', 'view', 'primary', 'foreign', 'key', 'references',
  'constraint', 'unique', 'check', 'default', 'cascade', 'restrict', 'generated',
  'identity', 'serial', 'bigserial', 'smallserial', 'each', 'row', 'now', 'current_timestamp',
]);

const PRISMA_READ_METHODS = new Set([
  'findMany', 'findFirst', 'findFirstOrThrow', 'findUnique', 'findUniqueOrThrow',
  'count', 'aggregate', 'groupBy',
]);
const PRISMA_WRITE_METHODS = new Set([
  'create', 'createMany', 'createManyAndReturn', 'update', 'updateMany', 'upsert',
]);
const PRISMA_DELETE_METHODS = new Set(['delete', 'deleteMany']);
const PRISMA_RAW_METHODS = new Set([
  '$queryRaw', '$queryRawUnsafe', '$executeRaw', '$executeRawUnsafe',
]);

const SUPABASE_READ_METHODS = new Set(['select']);
const SUPABASE_WRITE_METHODS = new Set(['insert', 'update', 'upsert']);
const SUPABASE_DELETE_METHODS = new Set(['delete']);

const SUPABASE_STORAGE_READ = new Set([
  'download', 'list', 'getPublicUrl', 'createSignedUrl', 'createSignedUrls', 'exists', 'info',
]);
const SUPABASE_STORAGE_WRITE = new Set([
  'upload', 'uploadToSignedUrl', 'update', 'move', 'copy',
]);
const SUPABASE_STORAGE_DELETE = new Set(['remove']);

const ORM_READ_METHODS = new Set([
  'find', 'findOne', 'findById', 'findByIds', 'findAndCount', 'findOneBy', 'findBy',
  'findAll', 'findByPk', 'count', 'countDocuments', 'estimatedDocumentCount',
  'aggregate', 'distinct', 'exists',
]);
const ORM_WRITE_METHODS = new Set([
  'create', 'save', 'update', 'updateOne', 'updateMany', 'insertOne', 'insertMany',
  'insert', 'upsert', 'bulkCreate', 'findOneAndUpdate', 'findByIdAndUpdate', 'replaceOne',
]);
const ORM_DELETE_METHODS = new Set([
  'delete', 'deleteOne', 'deleteMany', 'remove', 'destroy',
  'findOneAndDelete', 'findByIdAndDelete', 'softDelete',
]);

const REDIS_READ_METHODS = new Set([
  'get', 'mget', 'hget', 'hgetall', 'hmget', 'smembers', 'sismember',
  'lrange', 'zrange', 'exists', 'ttl', 'keys', 'getBuffer', 'getex',
]);
const REDIS_WRITE_METHODS = new Set([
  'set', 'setex', 'psetex', 'setnx', 'mset', 'hset', 'hmset', 'hincrby',
  'sadd', 'lpush', 'rpush', 'zadd', 'incr', 'decr', 'incrby', 'decrby', 'expire',
]);
const REDIS_DELETE_METHODS = new Set(['del', 'unlink', 'hdel', 'srem', 'zrem', 'flushdb', 'flushall']);

const DJANGO_READ_METHODS = new Set([
  'filter', 'exclude', 'get', 'all', 'first', 'last', 'count', 'exists',
  'values', 'values_list', 'aggregate', 'annotate', 'select_related', 'prefetch_related',
  'latest', 'earliest', 'in_bulk', 'iterator',
]);
const DJANGO_WRITE_METHODS = new Set([
  'create', 'get_or_create', 'update_or_create', 'update', 'bulk_create', 'bulk_update',
]);
const DJANGO_DELETE_METHODS = new Set(['delete']);

const SQL_SELECT_RE = /^\s*(?:WITH\b[\s\S]*?\)\s*)?SELECT\b[\s\S]*?\bFROM\s+(?:ONLY\s+)?[`"'\[]?(?:[a-zA-Z_]\w*\.)?([a-zA-Z_]\w*)[`"'\]]?/i;
const SQL_INSERT_RE = /^\s*INSERT\s+(?:IGNORE\s+|OR\s+\w+\s+)?INTO\s+[`"'\[]?(?:[a-zA-Z_]\w*\.)?([a-zA-Z_]\w*)[`"'\]]?/i;
const SQL_UPDATE_RE = /^\s*UPDATE\s+(?:ONLY\s+)?[`"'\[]?(?:[a-zA-Z_]\w*\.)?([a-zA-Z_]\w*)[`"'\]]?\s+SET\b/i;
const SQL_DELETE_RE = /^\s*DELETE\s+FROM\s+(?:ONLY\s+)?[`"'\[]?(?:[a-zA-Z_]\w*\.)?([a-zA-Z_]\w*)[`"'\]]?/i;

const cleanPath = (value) => String(value).replace(/\\/g, '/').replace(/^\.\//, '');

function toSnakeCase(name) {
  return String(name ?? '')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/[^a-zA-Z0-9_]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .toLowerCase();
}

function normalizeTableName(raw) {
  if (!raw) return null;
  let s = String(raw).trim().replace(/^[`"'\[]+|[`"'\]]+$/g, '');
  if (s.includes('.')) s = s.split('.').at(-1).replace(/^[`"'\[]+|[`"'\]]+$/g, '');
  s = s.trim().toLowerCase();
  if (!s || !/^[a-z_][a-z0-9_]*$/.test(s)) return null;
  if (SQL_KEYWORDS.has(s)) return null;
  return s;
}

function buildLineIndex(source) {
  const starts = [0];
  for (let i = 0; i < source.length; i += 1) {
    if (source.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function lineFromIndex(starts, offset) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (starts[mid] <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  return hi + 1;
}

function extractSqlOperation(text) {
  if (!text || text.length < 10) return null;
  const trimmed = text.trim();
  let match = SQL_SELECT_RE.exec(trimmed);
  if (match) {
    const table = normalizeTableName(match[1]);
    return table ? { label: 'reads_from', table, verb: 'SELECT' } : null;
  }
  match = SQL_INSERT_RE.exec(trimmed);
  if (match) {
    const table = normalizeTableName(match[1]);
    return table ? { label: 'writes_to', table, verb: 'INSERT' } : null;
  }
  match = SQL_UPDATE_RE.exec(trimmed);
  if (match) {
    const table = normalizeTableName(match[1]);
    return table ? { label: 'writes_to', table, verb: 'UPDATE' } : null;
  }
  match = SQL_DELETE_RE.exec(trimmed);
  if (match) {
    const table = normalizeTableName(match[1]);
    return table ? { label: 'deletes_from', table, verb: 'DELETE' } : null;
  }
  return null;
}

function stripSqlCommentsPreserveLines(sql) {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/--[^\n]*/g, (m) => ' '.repeat(m.length));
}

function extractBalancedBlock(source, openBraceIdx) {
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = openBraceIdx; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1];
    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') { inBlockComment = false; i += 1; }
      continue;
    }
    if (inSingle) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === '/' && next === '/') { inLineComment = true; i += 1; continue; }
    if (ch === '/' && next === '*') { inBlockComment = true; i += 1; continue; }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return { body: source.slice(openBraceIdx + 1, i), endIdx: i };
    }
  }
  return null;
}

function extractBalancedParens(source, openIdx) {
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  for (let i = openIdx; i < source.length; i += 1) {
    const ch = source[i];
    if (inSingle) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return { body: source.slice(openIdx + 1, i), endIdx: i };
    }
  }
  return null;
}

function splitTopLevelCommas(text) {
  const parts = [];
  let depth = 0;
  let start = 0;
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inSingle) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  if (start < text.length) parts.push(text.slice(start));
  return parts;
}

function buildScopeIndex(builder) {
  const byFile = new Map();
  for (const [file, list] of builder.byFile.entries()) {
    const scopes = list
      .filter((n) => (n.type === 'function' || n.type === 'method') && Number.isInteger(n.line))
      .map((n) => ({
        id: n.id,
        start: n.line,
        end: Number.isInteger(n.endLine) && n.endLine >= n.line ? n.endLine : n.line,
      }))
      .sort((a, b) => (a.end - a.start) - (b.end - b.start) || a.start - b.start);
    byFile.set(file, scopes);
  }
  return (file, line) => {
    const scopes = byFile.get(file);
    if (scopes && Number.isInteger(line)) {
      for (const s of scopes) {
        if (line >= s.start && line <= s.end) return s.id;
      }
    }
    return `file:${file}`;
  };
}

function isStringLit(node) {
  return Boolean(node) && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node));
}

function getPropertyNameText(name) {
  if (!name) return null;
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text;
  return null;
}

function getObjectPropValue(obj, propName) {
  if (!obj || !ts.isObjectLiteralExpression(obj)) return null;
  for (const prop of obj.properties) {
    if (ts.isPropertyAssignment(prop) && getPropertyNameText(prop.name) === propName) {
      return prop.initializer;
    }
  }
  return null;
}

function isInsideNode(node, predicate) {
  let cur = node;
  while (cur) {
    if (predicate(cur)) return true;
    cur = cur.parent;
  }
  return false;
}

function findEnclosingTsCallChainRoot(node) {
  let cur = node;
  while (ts.isPropertyAccessExpression(cur) || ts.isCallExpression(cur)) {
    cur = ts.isCallExpression(cur) ? cur.expression : cur.expression;
  }
  return ts.isIdentifier(cur) ? cur.text : null;
}

function s3CommandAction(cmdName) {
  if (!cmdName) return 'queries';
  if (/^(Get|Head|List|Select)/i.test(cmdName)) return 'reads_from';
  if (/^(Put|Create|Copy|Upload|CompleteMultipart)/i.test(cmdName)) return 'writes_to';
  if (/^Delete/i.test(cmdName)) return 'deletes_from';
  return 'queries';
}

/**
 * Detect database schemas, ORM models, migrations, queries/mutations, caches,
 * and object storage usage across Prisma, Drizzle, TypeORM, Sequelize, Mongoose,
 * Supabase, SQLAlchemy, Django ORM, raw SQL, Redis, S3, and GCS.
 */
export function detectDatabase(files, graph, builder, options = {}) {
  const input = Object.fromEntries(
    Object.entries(files ?? {}).map(([f, src]) => [cleanPath(f), String(src)]),
  );
  const paths = Object.keys(input).sort();
  const findScope = buildScopeIndex(builder);

  const stats = {
    databases: 0,
    models: 0,
    tables: 0,
    collections: 0,
    columns: 0,
    migrations: 0,
    caches: 0,
    buckets: 0,
    operations: 0,
    relations: 0,
  };

  const addedTables = new Set();
  const addedCollections = new Set();
  const addedModels = new Set();
  const addedColumns = new Set();
  const addedDatabases = new Set();
  const addedCaches = new Set();
  const addedBuckets = new Set();

  // Registries for cross-referencing models, tables, and foreign keys
  const prismaModels = new Map(); // Name -> { modelId, tableId, tableName, file }
  const prismaPendingRelations = [];
  const drizzleVarsByFile = new Map(); // file -> Map(varName -> { tableId, tableName, declSymbol, columns: Set })
  const drizzleByDeclSymbol = new Map(); // ts.Symbol -> { tableId, tableName, columns: Set }
  const drizzlePendingRelations = [];
  const ormModels = new Map(); // Name -> { modelId, targetId, targetName, kind: 'table'|'collection', file }
  const ormModelsLower = new Map(); // lower -> entry
  const pyModels = new Map(); // ClassName -> { modelId, tableId, tableName, file, orm }
  const pyPendingRelations = [];

  const emitEdge = ({ source, target, label, provenance = PROVENANCE.EXTRACTED, file, line, method, detail, metadata }) => {
    if (!source || !target || !label) return null;
    if (source === target && label === 'references') return null;
    const edge = builder.addEdge({
      source,
      target,
      label,
      provenance,
      detector: DETECTOR,
      file,
      line,
      metadata,
      evidence: [makeEvidence({
        file,
        line,
        detector: DETECTOR,
        method,
        provenance,
        detail,
      })],
    });
    return edge;
  };

  const ensureDatabase = (provider, file, line, extra = {}) => {
    const key = String(provider).toLowerCase();
    const id = `database:${key}`;
    if (!addedDatabases.has(id)) {
      addedDatabases.add(id);
      stats.databases += 1;
    }
    builder.addNode({
      id,
      name: key,
      type: 'database',
      file,
      line,
      metadata: { provider: key, ...extra },
    });
    return id;
  };

  const ensureTable = (rawName, file, line, extra = {}) => {
    const name = normalizeTableName(rawName) ?? toSnakeCase(rawName);
    if (!name) return null;
    const id = `table:${name}`;
    if (!addedTables.has(id)) {
      addedTables.add(id);
      stats.tables += 1;
    }
    builder.addNode({
      id,
      name,
      type: 'table',
      ...(file ? { file } : {}),
      ...(line ? { line } : {}),
      ...(Object.keys(extra).length ? { metadata: extra } : {}),
    });
    return { id, name };
  };

  const ensureCollection = (rawName, file, line, extra = {}) => {
    const name = toSnakeCase(rawName);
    if (!name) return null;
    const id = `collection:${name}`;
    if (!addedCollections.has(id)) {
      addedCollections.add(id);
      stats.collections += 1;
    }
    builder.addNode({
      id,
      name,
      type: 'collection',
      ...(file ? { file } : {}),
      ...(line ? { line } : {}),
      ...(Object.keys(extra).length ? { metadata: extra } : {}),
    });
    return { id, name };
  };

  const ensureModel = (file, modelName, line, extra = {}) => {
    const id = `model:${file}:${modelName}`;
    if (!addedModels.has(id)) {
      addedModels.add(id);
      stats.models += 1;
    }
    builder.addNode({
      id,
      name: modelName,
      type: 'model',
      file,
      line,
      metadata: extra,
    });
    return id;
  };

  const ensureColumn = (tableId, tableName, colName, file, line, extra = {}) => {
    const cleanCol = String(colName).trim().replace(/^[`"'\[]+|[`"'\]]+$/g, '');
    if (!cleanCol) return null;
    const id = `column:${tableName}:${cleanCol}`;
    if (!addedColumns.has(id)) {
      addedColumns.add(id);
      stats.columns += 1;
    }
    builder.addNode({
      id,
      name: cleanCol,
      type: 'column',
      ...(file ? { file } : {}),
      ...(line ? { line } : {}),
      metadata: extra,
    });
    emitEdge({
      source: tableId,
      target: id,
      label: 'contains',
      provenance: PROVENANCE.EXTRACTED,
      file,
      line,
      method: 'column_declaration',
    });
    return id;
  };

  const ensureCache = (engine = 'redis', file = null, line = null) => {
    const id = `cache:${engine}`;
    if (!addedCaches.has(id)) {
      addedCaches.add(id);
      stats.caches += 1;
    }
    builder.addNode({
      id,
      name: engine,
      type: 'cache',
      ...(file ? { file } : {}),
      ...(line ? { line } : {}),
      metadata: { engine },
    });
    return id;
  };

  const ensureBucket = (provider, bucketName, file, line) => {
    const cleanBucket = String(bucketName).trim();
    if (!cleanBucket) return null;
    const id = `storage_bucket:${provider}:${cleanBucket}`;
    if (!addedBuckets.has(id)) {
      addedBuckets.add(id);
      stats.buckets += 1;
    }
    builder.addNode({
      id,
      name: cleanBucket,
      type: 'storage_bucket',
      file,
      line,
      metadata: { provider, bucket: cleanBucket },
    });
    return id;
  };

  const registerOrmModel = (name, entry) => {
    ormModels.set(name, entry);
    ormModelsLower.set(name.toLowerCase(), entry);
  };

  // =========================================================================
  // 1A. PRISMA SCHEMA (*.prisma)
  // =========================================================================
  for (const file of paths) {
    if (!PRISMA_RE.test(file)) continue;
    const source = input[file];
    const lines = buildLineIndex(source);

    // datasource blocks
    const dsRe = /\bdatasource\s+(\w+)\s*\{/g;
    let m;
    while ((m = dsRe.exec(source)) !== null) {
      const dsName = m[1];
      const openIdx = source.indexOf('{', m.index);
      const block = extractBalancedBlock(source, openIdx);
      if (!block) continue;
      const line = lineFromIndex(lines, m.index);
      const provMatch = /\bprovider\s*=\s*["']([^"']+)["']/.exec(block.body);
      if (provMatch) {
        const dbId = ensureDatabase(provMatch[1], file, line, { datasource: dsName });
        emitEdge({
          source: `file:${file}`,
          target: dbId,
          label: 'configured_by',
          provenance: PROVENANCE.EXTRACTED,
          file,
          line,
          method: 'prisma_datasource',
          detail: `datasource ${dsName} (${provMatch[1]})`,
        });
      }
    }

    // model blocks
    const modelRe = /\bmodel\s+(\w+)\s*\{/g;
    while ((m = modelRe.exec(source)) !== null) {
      const modelName = m[1];
      const openIdx = source.indexOf('{', m.index);
      const block = extractBalancedBlock(source, openIdx);
      if (!block) continue;
      const modelLine = lineFromIndex(lines, m.index);
      const mapMatch = /@@map\(\s*["']([^"']+)["']\s*\)/.exec(block.body);
      const mappedTable = mapMatch ? mapMatch[1] : toSnakeCase(modelName);
      const table = ensureTable(mappedTable, file, modelLine, { orm: 'prisma', model: modelName });
      if (!table) continue;

      const fields = [];
      const bodyLines = block.body.split('\n');
      const bodyStartLine = lineFromIndex(lines, openIdx + 1);
      let colCount = 0;

      for (let i = 0; i < bodyLines.length; i += 1) {
        const rawLine = bodyLines[i];
        const stripped = rawLine.replace(/\/\/.*$/, '').trim();
        if (!stripped || stripped.startsWith('@@')) continue;
        const fm = /^(\w+)\s+(\w+)(\[\]|\?)?(?:\s+(.*))?$/.exec(stripped);
        if (!fm) continue;
        const [, fieldName, fieldType, modifier = '', attrs = ''] = fm;
        const fieldLine = bodyStartLine + i;
        const colMap = /@map\(\s*["']([^"']+)["']\s*\)/.exec(attrs);
        const colName = colMap ? colMap[1] : fieldName;
        const hasRelation = /@relation\b/.test(attrs);
        const isPk = /@id\b/.test(attrs);
        const isUnique = /@unique\b/.test(attrs);
        const isList = modifier === '[]';
        const isOptional = modifier === '?';

        if (fields.length < MAX_COLUMNS) {
          fields.push({
            name: colName,
            fieldName,
            type: fieldType,
            optional: isOptional,
            list: isList,
            pk: isPk,
            unique: isUnique,
          });
        }

        if (hasRelation) {
          prismaPendingRelations.push({
            fromModel: modelName,
            fromTableId: table.id,
            targetModel: fieldType,
            fieldName,
            file,
            line: fieldLine,
          });
        } else if (colCount < MAX_COLUMNS) {
          ensureColumn(table.id, table.name, colName, file, fieldLine, {
            dataType: fieldType,
            optional: isOptional,
            list: isList,
            pk: isPk,
            unique: isUnique,
          });
          colCount += 1;
        }
      }

      const modelId = ensureModel(file, modelName, modelLine, {
        orm: 'prisma',
        table: table.name,
        fields,
      });

      emitEdge({
        source: modelId,
        target: table.id,
        label: 'maps_to',
        provenance: PROVENANCE.EXTRACTED,
        file,
        line: modelLine,
        method: 'prisma_model',
        detail: `model ${modelName} -> ${table.name}`,
      });
      emitEdge({
        source: `file:${file}`,
        target: modelId,
        label: 'contains',
        provenance: PROVENANCE.EXTRACTED,
        file,
        line: modelLine,
        method: 'prisma_model',
      });

      const entry = { modelId, tableId: table.id, tableName: table.name, targetId: table.id, targetName: table.name, kind: 'table', file };
      prismaModels.set(modelName, entry);
      prismaModels.set(modelName.toLowerCase(), entry);
      registerOrmModel(modelName, entry);
    }
  }

  // Resolve Prisma @relation edges
  for (const rel of prismaPendingRelations) {
    const from = prismaModels.get(rel.fromModel);
    const to = prismaModels.get(rel.targetModel);
    if (!from || !to) continue;
    emitEdge({
      source: from.modelId,
      target: to.modelId,
      label: 'references',
      provenance: PROVENANCE.EXTRACTED,
      file: rel.file,
      line: rel.line,
      method: 'prisma_relation',
      detail: `@relation ${rel.fromModel}.${rel.fieldName} -> ${rel.targetModel}`,
    });
    if (from.tableId !== to.tableId) {
      emitEdge({
        source: from.tableId,
        target: to.tableId,
        label: 'references',
        provenance: PROVENANCE.EXTRACTED,
        file: rel.file,
        line: rel.line,
        method: 'prisma_relation',
      });
    }
    stats.relations += 1;
  }

  // =========================================================================
  // 1E. RAW SQL MIGRATIONS & SCHEMAS (*.sql)
  // =========================================================================
  for (const file of paths) {
    if (!SQL_RE.test(file)) continue;
    const rawSource = input[file];
    const source = stripSqlCommentsPreserveLines(rawSource);
    const lines = buildLineIndex(source);
    const isMigration = MIGRATION_PATH_RE.test(file);
    let migrationId = null;
    const affectedTables = new Set();

    if (isMigration) {
      migrationId = `migration:${file}`;
      builder.addNode({
        id: migrationId,
        name: path.posix.basename(file),
        type: 'migration',
        file,
        line: 1,
        metadata: { path: file },
      });
      stats.migrations += 1;
      emitEdge({
        source: `file:${file}`,
        target: migrationId,
        label: 'contains',
        provenance: PROVENANCE.EXTRACTED,
        file,
        line: 1,
        method: 'sql_migration',
      });
    }

    // CREATE TABLE
    const createRe = /\bCREATE\s+(?:TEMP(?:ORARY)?\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([`"'\[\]a-zA-Z0-9_.]+)\s*\(/gi;
    let m;
    while ((m = createRe.exec(source)) !== null) {
      const table = ensureTable(m[1], file, lineFromIndex(lines, m.index), { source: 'sql' });
      if (!table) continue;
      const line = lineFromIndex(lines, m.index);
      affectedTables.add(table.id);

      const openParen = source.indexOf('(', m.index);
      const parens = extractBalancedParens(source, openParen);
      if (parens) {
        const items = splitTopLevelCommas(parens.body);
        let colCount = 0;
        for (const item of items) {
          const entry = item.trim();
          if (!entry) continue;
          // Foreign key reference
          const refRe = /\bREFERENCES\s+([`"'\[\]a-zA-Z0-9_.]+)/gi;
          let rm;
          while ((rm = refRe.exec(entry)) !== null) {
            const refTable = ensureTable(rm[1], file, line);
            if (refTable && refTable.id !== table.id) {
              emitEdge({
                source: table.id,
                target: refTable.id,
                label: 'references',
                provenance: PROVENANCE.EXTRACTED,
                file,
                line,
                method: 'sql_foreign_key',
                detail: `${table.name} REFERENCES ${refTable.name}`,
              });
              stats.relations += 1;
            }
          }
          // Skip table-level constraints when emitting columns
          if (/^(?:CONSTRAINT|PRIMARY\s+KEY|FOREIGN\s+KEY|UNIQUE|CHECK|EXCLUDE)\b/i.test(entry)) continue;
          const colMatch = /^([`"'\[]?[a-zA-Z_][a-zA-Z0-9_]*[`"'\]]?)\s+([a-zA-Z_][a-zA-Z0-9_]*(?:\s*\([^)]*\))?)/.exec(entry);
          if (colMatch && colCount < MAX_COLUMNS) {
            ensureColumn(table.id, table.name, colMatch[1], file, line, {
              dataType: colMatch[2].trim(),
            });
            colCount += 1;
          }
        }
      }

      if (migrationId) {
        emitEdge({
          source: migrationId,
          target: table.id,
          label: 'migrates',
          provenance: PROVENANCE.EXTRACTED,
          file,
          line,
          method: 'sql_create_table',
          detail: `CREATE TABLE ${table.name}`,
        });
      }
    }

    // ALTER TABLE
    const alterRe = /\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?([`"'\[\]a-zA-Z0-9_.]+)/gi;
    while ((m = alterRe.exec(source)) !== null) {
      const table = ensureTable(m[1], file, lineFromIndex(lines, m.index), { source: 'sql' });
      if (!table) continue;
      const line = lineFromIndex(lines, m.index);
      const semiIdx = source.indexOf(';', m.index);
      const stmt = source.slice(m.index, semiIdx === -1 ? source.length : semiIdx);
      const refRe = /\bREFERENCES\s+([`"'\[\]a-zA-Z0-9_.]+)/gi;
      let rm;
      while ((rm = refRe.exec(stmt)) !== null) {
        const refTable = ensureTable(rm[1], file, line);
        if (refTable && refTable.id !== table.id) {
          emitEdge({
            source: table.id,
            target: refTable.id,
            label: 'references',
            provenance: PROVENANCE.EXTRACTED,
            file,
            line,
            method: 'sql_alter_fk',
            detail: `ALTER TABLE ${table.name} REFERENCES ${refTable.name}`,
          });
          stats.relations += 1;
        }
      }
      if (migrationId && !affectedTables.has(table.id)) {
        affectedTables.add(table.id);
        emitEdge({
          source: migrationId,
          target: table.id,
          label: 'migrates',
          provenance: PROVENANCE.EXTRACTED,
          file,
          line,
          method: 'sql_alter_table',
          detail: `ALTER TABLE ${table.name}`,
        });
      }
    }
  }

  // =========================================================================
  // 1D. PYTHON: SQLAlchemy & Django ORM (*.py)
  // =========================================================================
  for (const file of paths) {
    if (!PY_RE.test(file)) continue;
    const source = input[file];
    const lines = buildLineIndex(source);
    const hasSqlAlchemy = /\bsqlalchemy\b/.test(source) || /\b__tablename__\b/.test(source);
    const hasDjango = /\bdjango\.db\b/.test(source) || /\bmodels\.Model\b/.test(source);

    if (hasSqlAlchemy || hasDjango) {
      const pyLines = source.split('\n');
      let i = 0;
      while (i < pyLines.length) {
        const cm = /^class\s+(\w+)\s*\(([^)]*)\)\s*:/.exec(pyLines[i]);
        if (!cm) { i += 1; continue; }
        const [, className, bases] = cm;
        const classLine = i + 1;
        const baseList = bases.split(',').map((b) => b.trim());

        // Gather indented class body
        const bodyLines = [];
        let j = i + 1;
        while (j < pyLines.length) {
          const line = pyLines[j];
          if (line.trim() === '' || line.trim().startsWith('#')) {
            bodyLines.push({ text: line, line: j + 1 });
            j += 1;
            continue;
          }
          if (/^\s+/.test(line)) {
            bodyLines.push({ text: line, line: j + 1 });
            j += 1;
          } else {
            break;
          }
        }

        const bodyText = bodyLines.map((b) => b.text).join('\n');
        const tablenameMatch = /\b__tablename__\s*=\s*["']([^"']+)["']/.exec(bodyText);
        const isDjangoModel = hasDjango && baseList.some((b) => b === 'models.Model' || b === 'Model' || b.endsWith('.Model'));
        const isSqlAlchemyModel = hasSqlAlchemy && (
          Boolean(tablenameMatch) ||
          baseList.some((b) => b === 'Base' || b === 'db.Model' || b === 'DeclarativeBase' || b.endsWith('Base'))
        );

        if (isDjangoModel || isSqlAlchemyModel) {
          const dbTableMatch = isDjangoModel ? /\bdb_table\s*=\s*["']([^"']+)["']/.exec(bodyText) : null;
          const tableName = tablenameMatch?.[1] ?? dbTableMatch?.[1] ?? toSnakeCase(className);
          const orm = isDjangoModel ? 'django' : 'sqlalchemy';
          const table = ensureTable(tableName, file, classLine, { orm, model: className });
          if (table) {
            const modelId = ensureModel(file, className, classLine, { orm, table: table.name });
            emitEdge({
              source: modelId,
              target: table.id,
              label: 'maps_to',
              provenance: PROVENANCE.EXTRACTED,
              file,
              line: classLine,
              method: `${orm}_model`,
              detail: `class ${className} -> ${table.name}`,
            });
            emitEdge({
              source: `file:${file}`,
              target: modelId,
              label: 'contains',
              provenance: PROVENANCE.EXTRACTED,
              file,
              line: classLine,
              method: `${orm}_model`,
            });

            let colCount = 0;
            for (const { text, line } of bodyLines) {
              const trimmed = text.trim();
              if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('def ') || trimmed.startsWith('class ')) continue;

              // Column detection
              const fieldMatch = /^(\w+)\s*(?::\s*[^=]+)?=\s*(.+)$/.exec(trimmed);
              if (fieldMatch) {
                const [, fieldName, rhs] = fieldMatch;
                if (fieldName.startsWith('_')) continue;

                // ForeignKey / OneToOneField / ManyToManyField / relationship
                const djRel = /(?:models\.)?(ForeignKey|OneToOneField|ManyToManyField)\s*\(\s*["']?([a-zA-Z_][\w.]*)["']?/.exec(rhs);
                if (djRel) {
                  pyPendingRelations.push({
                    fromModel: className,
                    fromTableId: table.id,
                    target: djRel[2].split('.').at(-1),
                    file,
                    line,
                    method: `django_${djRel[1]}`,
                  });
                }
                const saFk = /ForeignKey\s*\(\s*["']([^"']+)["']/.exec(rhs);
                if (saFk) {
                  const refTable = saFk[1].split('.')[0];
                  pyPendingRelations.push({
                    fromModel: className,
                    fromTableId: table.id,
                    targetTable: refTable,
                    file,
                    line,
                    method: 'sqlalchemy_ForeignKey',
                  });
                }
                const saRel = /\brelationship\s*\(\s*["']?(\w+)["']?/.exec(rhs);
                if (saRel && saRel[1] !== 'back_populates') {
                  pyPendingRelations.push({
                    fromModel: className,
                    fromTableId: table.id,
                    target: saRel[1],
                    file,
                    line,
                    method: 'sqlalchemy_relationship',
                  });
                }

                const isSaCol = /\b(?:Column|mapped_column)\s*\(/.test(rhs);
                const isDjCol = /\bmodels\.[A-Z]\w*Field\s*\(/.test(rhs) || Boolean(djRel);
                if ((isSaCol || isDjCol) && colCount < MAX_COLUMNS) {
                  ensureColumn(table.id, table.name, fieldName, file, line, { orm });
                  colCount += 1;
                }
              }
            }

            const entry = { modelId, tableId: table.id, tableName: table.name, file, orm };
            pyModels.set(className, entry);
            registerOrmModel(className, {
              modelId,
              targetId: table.id,
              targetName: table.name,
              kind: 'table',
              file,
            });
          }
        }
        i = j;
      }
    }
  }

  // Resolve Python ORM relations
  for (const rel of pyPendingRelations) {
    const from = pyModels.get(rel.fromModel);
    if (!from) continue;
    if (rel.targetTable) {
      const targetTable = ensureTable(rel.targetTable, rel.file, rel.line);
      if (targetTable && targetTable.id !== from.tableId) {
        emitEdge({
          source: from.tableId,
          target: targetTable.id,
          label: 'references',
          provenance: PROVENANCE.EXTRACTED,
          file: rel.file,
          line: rel.line,
          method: rel.method,
        });
        stats.relations += 1;
      }
    } else if (rel.target) {
      const to = pyModels.get(rel.target);
      if (to && to.modelId !== from.modelId) {
        emitEdge({
          source: from.modelId,
          target: to.modelId,
          label: 'references',
          provenance: PROVENANCE.EXTRACTED,
          file: rel.file,
          line: rel.line,
          method: rel.method,
        });
        stats.relations += 1;
      }
    }
  }

  // =========================================================================
  // 1B, 1C, 2, 3. JS/TS AST PASS via programFor(graph)
  // =========================================================================
  const program = syntaxProgramFor(input, graph);
  const cwd = process.cwd();
  const tsFiles = [];
  if (program) {
    for (const file of paths) {
      if (!JS_TS_RE.test(file)) continue;
      const abs = path.resolve(cwd, file);
      const sf = program.getSourceFile(abs);
      if (sf) tsFiles.push({ file, sf, source: input[file] });
    }
  }

  // Pass 1 over TS/JS: collect imports, ORM declarations, cache/storage clients
  const fileMeta = new Map();

  for (const { file, sf } of tsFiles) {
    const meta = {
      drizzleTableFns: new Set(),
      hasDrizzle: false,
      drizzleVars: new Set(),
      hasPrisma: false,
      prismaClients: new Set(['prisma']),
      hasSupabase: false,
      supabaseClients: new Set(['supabase']),
      hasTypeOrm: false,
      hasSequelize: false,
      sequelizeClients: new Set(['sequelize']),
      hasMongoose: false,
      mongooseModelFns: new Set(),
      mongooseAliases: new Set(['mongoose']),
      hasRedis: false,
      redisClients: new Set(),
      hasS3: false,
      hasGcs: false,
      gcsClients: new Set(),
    };
    fileMeta.set(file, meta);

    const recordImport = (specifier, namedBindings, defaultName, namespaceName) => {
      if (specifier === 'drizzle-orm' || specifier.startsWith('drizzle-orm/')) {
        meta.hasDrizzle = true;
        for (const [orig, local] of namedBindings) {
          if (orig === 'pgTable' || orig === 'mysqlTable' || orig === 'sqliteTable') {
            meta.drizzleTableFns.add(local);
          }
        }
      }
      if (specifier === '@prisma/client' || specifier.startsWith('@prisma/client/')) {
        meta.hasPrisma = true;
      }
      if (specifier === '@supabase/supabase-js') {
        meta.hasSupabase = true;
      }
      if (specifier === 'typeorm') {
        meta.hasTypeOrm = true;
      }
      if (specifier === 'sequelize') {
        meta.hasSequelize = true;
      }
      if (specifier === 'mongoose') {
        meta.hasMongoose = true;
        if (defaultName) meta.mongooseAliases.add(defaultName);
        if (namespaceName) meta.mongooseAliases.add(namespaceName);
        for (const [orig, local] of namedBindings) {
          if (orig === 'model') meta.mongooseModelFns.add(local);
        }
      }
      if (specifier === 'ioredis' || specifier === 'redis' || specifier === '@upstash/redis') {
        meta.hasRedis = true;
        if (defaultName && specifier === 'ioredis') meta.redisClients.add('redis');
      }
      if (specifier === '@aws-sdk/client-s3' || specifier === 'aws-sdk') {
        meta.hasS3 = true;
      }
      if (specifier === '@google-cloud/storage') {
        meta.hasGcs = true;
      }
    };

    const drizzleMap = new Map();
    drizzleVarsByFile.set(file, drizzleMap);

    const getLine = (node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

    // Collect imports first
    for (const stmt of sf.statements) {
      if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
        const spec = stmt.moduleSpecifier.text;
        const clause = stmt.importClause;
        let defaultName = null;
        let namespaceName = null;
        const named = [];
        if (clause) {
          if (clause.name) defaultName = clause.name.text;
          if (clause.namedBindings) {
            if (ts.isNamespaceImport(clause.namedBindings)) {
              namespaceName = clause.namedBindings.name.text;
            } else if (ts.isNamedImports(clause.namedBindings)) {
              for (const el of clause.namedBindings.elements) {
                named.push([el.propertyName ? el.propertyName.text : el.name.text, el.name.text]);
              }
            }
          }
        }
        recordImport(spec, named, defaultName, namespaceName);
      }
    }

    // Collect declarations & client bindings
    const scanDecls = (node) => {
      // Client instantiations
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        const varName = node.name.text;
        const init = node.initializer;
        if (ts.isNewExpression(init) && ts.isIdentifier(init.expression)) {
          const ctor = init.expression.text;
          if (meta.hasPrisma && ctor === 'PrismaClient') meta.prismaClients.add(varName);
          if (meta.hasRedis && ctor === 'Redis') meta.redisClients.add(varName);
          if (meta.hasGcs && ctor === 'Storage') meta.gcsClients.add(varName);
          if (meta.hasSequelize && ctor === 'Sequelize') meta.sequelizeClients.add(varName);
        } else if (ts.isCallExpression(init)) {
          const fnName = ts.isIdentifier(init.expression) ? init.expression.text : null;
          if (meta.hasRedis && (fnName === 'createClient' || fnName === 'Redis')) meta.redisClients.add(varName);
          if (meta.hasSupabase && fnName === 'createClient') meta.supabaseClients.add(varName);
          if (meta.hasDrizzle && fnName === 'drizzle') meta.drizzleVars.add(varName);
        }
      }

      // Drizzle: pgTable / mysqlTable / sqliteTable
      if (meta.drizzleTableFns.size && ts.isCallExpression(node) && ts.isIdentifier(node.expression) &&
        meta.drizzleTableFns.has(node.expression.text) && node.arguments.length >= 1 && isStringLit(node.arguments[0])) {
        const tableName = node.arguments[0].text;
        const line = getLine(node);
        const varDecl = ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name)
          ? node.parent.name.text : null;
        const modelName = varDecl || tableName;
        const table = ensureTable(tableName, file, line, { orm: 'drizzle', model: modelName });
        if (table) {
          const modelId = ensureModel(file, modelName, line, { orm: 'drizzle', table: table.name });
          emitEdge({
            source: modelId,
            target: table.id,
            label: 'maps_to',
            provenance: PROVENANCE.EXTRACTED,
            file,
            line,
            method: `drizzle_${node.expression.text}`,
            detail: `${node.expression.text}('${tableName}')`,
          });
          emitEdge({
            source: `file:${file}`,
            target: modelId,
            label: 'contains',
            provenance: PROVENANCE.EXTRACTED,
            file,
            line,
            method: `drizzle_${node.expression.text}`,
          });
          const colSet = new Set();
          if (varDecl) {
            const entry = { tableId: table.id, tableName: table.name, columns: colSet };
            drizzleMap.set(varDecl, entry);
            const checker = program?.getTypeChecker?.();
            if (checker && ts.isVariableDeclaration(node.parent)) {
              const sym = checker.getSymbolAtLocation(node.parent.name);
              if (sym) drizzleByDeclSymbol.set(sym, entry);
            }
          }
          registerOrmModel(modelName, {
            modelId,
            targetId: table.id,
            targetName: table.name,
            kind: 'table',
            file,
          });

          // Columns & .references(() => otherTable.col)
          const colsArg = node.arguments[1];
          if (colsArg && ts.isObjectLiteralExpression(colsArg)) {
            let colCount = 0;
            for (const prop of colsArg.properties) {
              if (!ts.isPropertyAssignment(prop) || colCount >= MAX_COLUMNS) continue;
              const colName = getPropertyNameText(prop.name);
              if (!colName) continue;
              colSet.add(colName);
              const colLine = getLine(prop);
              ensureColumn(table.id, table.name, colName, file, colLine, { orm: 'drizzle' });
              colCount += 1;

              // Check for .references(() => targetTable.col) inside initializer
              const findRef = (expr) => {
                if (ts.isCallExpression(expr) && ts.isPropertyAccessExpression(expr.expression) &&
                  expr.expression.name.text === 'references' && expr.arguments.length >= 1) {
                  const cb = expr.arguments[0];
                  if (ts.isArrowFunction(cb) && ts.isPropertyAccessExpression(cb.body) &&
                    ts.isIdentifier(cb.body.expression)) {
                    drizzlePendingRelations.push({
                      fromTableId: table.id,
                      toVar: cb.body.expression.text,
                      file,
                      line: getLine(expr),
                    });
                  }
                }
                ts.forEachChild(expr, findRef);
              };
              findRef(prop.initializer);
            }
          }
        }
      }

      // TypeORM: @Entity(...) class
      if (ts.isClassDeclaration(node) && node.name) {
        const decorators = ts.canHaveDecorators(node) ? ts.getDecorators(node) : undefined;
        if (decorators?.length) {
          for (const dec of decorators) {
            const expr = dec.expression;
            const decName = ts.isCallExpression(expr) && ts.isIdentifier(expr.expression)
              ? expr.expression.text
              : ts.isIdentifier(expr) ? expr.text : null;
            if (decName === 'Entity' && (meta.hasTypeOrm || decorators.some((d) => {
              const e = d.expression;
              const n = ts.isCallExpression(e) && ts.isIdentifier(e.expression) ? e.expression.text : ts.isIdentifier(e) ? e.text : '';
              return n === 'Column' || n === 'PrimaryGeneratedColumn' || n === 'Entity';
            }))) {
              let tableName = toSnakeCase(node.name.text);
              if (ts.isCallExpression(expr) && expr.arguments.length >= 1) {
                const arg0 = expr.arguments[0];
                if (isStringLit(arg0)) tableName = arg0.text;
                else if (ts.isObjectLiteralExpression(arg0)) {
                  const nameVal = getObjectPropValue(arg0, 'name');
                  if (isStringLit(nameVal)) tableName = nameVal.text;
                }
              }
              const line = getLine(node);
              const table = ensureTable(tableName, file, line, { orm: 'typeorm', model: node.name.text });
              if (table) {
                const modelId = ensureModel(file, node.name.text, line, { orm: 'typeorm', table: table.name });
                emitEdge({
                  source: modelId,
                  target: table.id,
                  label: 'maps_to',
                  provenance: PROVENANCE.EXTRACTED,
                  file,
                  line,
                  method: 'typeorm_entity',
                  detail: `@Entity('${tableName}')`,
                });
                emitEdge({
                  source: `file:${file}`,
                  target: modelId,
                  label: 'contains',
                  provenance: PROVENANCE.EXTRACTED,
                  file,
                  line,
                  method: 'typeorm_entity',
                });
                registerOrmModel(node.name.text, {
                  modelId,
                  targetId: table.id,
                  targetName: table.name,
                  kind: 'table',
                  file,
                });

                let colCount = 0;
                for (const member of node.members) {
                  if (!ts.isPropertyDeclaration(member) || !member.name || colCount >= MAX_COLUMNS) continue;
                  const mDecs = ts.canHaveDecorators(member) ? ts.getDecorators(member) : undefined;
                  if (!mDecs?.length) continue;
                  const isCol = mDecs.some((d) => {
                    const e = d.expression;
                    const n = ts.isCallExpression(e) && ts.isIdentifier(e.expression) ? e.expression.text : ts.isIdentifier(e) ? e.text : '';
                    return n === 'Column' || n === 'PrimaryColumn' || n === 'PrimaryGeneratedColumn' || n === 'CreateDateColumn' || n === 'UpdateDateColumn';
                  });
                  if (isCol) {
                    const colName = getPropertyNameText(member.name);
                    if (colName) {
                      ensureColumn(table.id, table.name, colName, file, getLine(member), { orm: 'typeorm' });
                      colCount += 1;
                    }
                  }
                }
              }
            }
          }
        }
      }

      // Sequelize: sequelize.define('Model', { ... }, { tableName: '...' })
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'define' && ts.isIdentifier(node.expression.expression) &&
        (meta.hasSequelize || node.expression.expression.text === 'sequelize') &&
        meta.sequelizeClients.has(node.expression.expression.text) &&
        node.arguments.length >= 1 && isStringLit(node.arguments[0])) {
        const modelName = node.arguments[0].text;
        let tableName = toSnakeCase(modelName);
        if (node.arguments[2] && ts.isObjectLiteralExpression(node.arguments[2])) {
          const tn = getObjectPropValue(node.arguments[2], 'tableName');
          if (isStringLit(tn)) tableName = tn.text;
        }
        const line = getLine(node);
        const table = ensureTable(tableName, file, line, { orm: 'sequelize', model: modelName });
        if (table) {
          const modelId = ensureModel(file, modelName, line, { orm: 'sequelize', table: table.name });
          emitEdge({
            source: modelId,
            target: table.id,
            label: 'maps_to',
            provenance: PROVENANCE.EXTRACTED,
            file,
            line,
            method: 'sequelize_define',
            detail: `sequelize.define('${modelName}')`,
          });
          emitEdge({
            source: `file:${file}`,
            target: modelId,
            label: 'contains',
            provenance: PROVENANCE.EXTRACTED,
            file,
            line,
            method: 'sequelize_define',
          });
          registerOrmModel(modelName, {
            modelId,
            targetId: table.id,
            targetName: table.name,
            kind: 'table',
            file,
          });
          if (node.arguments[1] && ts.isObjectLiteralExpression(node.arguments[1])) {
            let colCount = 0;
            for (const prop of node.arguments[1].properties) {
              if (!ts.isPropertyAssignment(prop) || colCount >= MAX_COLUMNS) continue;
              const colName = getPropertyNameText(prop.name);
              if (colName) {
                ensureColumn(table.id, table.name, colName, file, getLine(prop), { orm: 'sequelize' });
                colCount += 1;
              }
            }
          }
        }
      }

      // Mongoose: mongoose.model('Name', schema) or model('Name', schema)
      if (ts.isCallExpression(node) && node.arguments.length >= 2 && isStringLit(node.arguments[0])) {
        const isMongooseCall = (
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === 'model' &&
          ts.isIdentifier(node.expression.expression) &&
          meta.mongooseAliases.has(node.expression.expression.text) &&
          meta.hasMongoose
        ) || (
          ts.isIdentifier(node.expression) &&
          meta.mongooseModelFns.has(node.expression.text)
        );
        if (isMongooseCall) {
          const modelName = node.arguments[0].text;
          const explicitColl = node.arguments[2] && isStringLit(node.arguments[2]) ? node.arguments[2].text : null;
          const collName = explicitColl ?? toSnakeCase(modelName);
          const line = getLine(node);
          const coll = ensureCollection(collName, file, line, { orm: 'mongoose', model: modelName });
          if (coll) {
            const modelId = ensureModel(file, modelName, line, { orm: 'mongoose', collection: coll.name });
            emitEdge({
              source: modelId,
              target: coll.id,
              label: 'maps_to',
              provenance: PROVENANCE.EXTRACTED,
              file,
              line,
              method: 'mongoose_model',
              detail: `mongoose.model('${modelName}') -> ${coll.name}`,
            });
            emitEdge({
              source: `file:${file}`,
              target: modelId,
              label: 'contains',
              provenance: PROVENANCE.EXTRACTED,
              file,
              line,
              method: 'mongoose_model',
            });
            registerOrmModel(modelName, {
              modelId,
              targetId: coll.id,
              targetName: coll.name,
              kind: 'collection',
              file,
            });
          }
        }
      }

      ts.forEachChild(node, scanDecls);
    };

    scanDecls(sf);
  }

  // Resolve Drizzle .references() foreign keys
  const uniqueDrizzleVars = new Map();
  for (const [, map] of drizzleVarsByFile.entries()) {
    for (const [k, v] of map.entries()) {
      if (!uniqueDrizzleVars.has(k)) uniqueDrizzleVars.set(k, v);
      else uniqueDrizzleVars.set(k, null); // ambiguous
    }
  }
  for (const rel of drizzlePendingRelations) {
    const target = drizzleVarsByFile.get(rel.file)?.get(rel.toVar) ?? uniqueDrizzleVars.get(rel.toVar);
    if (!target || target.tableId === rel.fromTableId) continue;
    emitEdge({
      source: rel.fromTableId,
      target: target.tableId,
      label: 'references',
      provenance: PROVENANCE.EXTRACTED,
      file: rel.file,
      line: rel.line,
      method: 'drizzle_references',
    });
    stats.relations += 1;
  }

  // Pass 2 over TS/JS: operations (Prisma, Supabase, Drizzle, ORM models, raw SQL, Redis, S3/GCS)
  const checker = program?.getTypeChecker?.();
  const resolveDrizzleTable = (identNode, fileDrizzleMap) => {
    if (!identNode || !ts.isIdentifier(identNode)) return null;
    if (checker) {
      let sym = checker.getSymbolAtLocation(identNode);
      if (sym && (sym.flags & ts.SymbolFlags.Alias)) {
        try { sym = checker.getAliasedSymbol(sym); } catch {}
      }
      if (sym && drizzleByDeclSymbol.has(sym)) return drizzleByDeclSymbol.get(sym);
    }
    return fileDrizzleMap?.get(identNode.text) ?? uniqueDrizzleVars.get(identNode.text) ?? null;
  };

  for (const { file, sf } of tsFiles) {
    const meta = fileMeta.get(file);
    const drizzleMap = drizzleVarsByFile.get(file);
    const getLine = (node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

    const scanOps = (node) => {
      // Drizzle column access: `certificates.mailStatus` (only when `certificates` resolves to a Drizzle table!)
      if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
        const resolved = resolveDrizzleTable(node.expression, drizzleMap);
        const colName = node.name.text;
        if (resolved && resolved.columns?.has(colName)) {
          const line = getLine(node);
          const colId = `column:${resolved.tableName}:${colName}`;
          if (builder.hasNode(colId)) {
            emitEdge({
              source: findScope(file, line),
              target: colId,
              label: 'reads_from',
              provenance: PROVENANCE.RESOLVED,
              file,
              line,
              method: 'drizzle_column_ref',
              detail: `${resolved.tableName}.${colName}`,
            });
          }
        }
      }
      // 1. Prisma: prisma.<model>.<op>() and prisma.$queryRaw / $executeRaw
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const propAccess = node.expression;
        const methodName = propAccess.name.text;
        const obj = propAccess.expression;

        // prisma.$queryRaw(...) / prisma.$executeRaw(...)
        if (ts.isIdentifier(obj) && meta.prismaClients.has(obj.text) && PRISMA_RAW_METHODS.has(methodName)) {
          const line = getLine(node);
          const source = findScope(file, line);
          let targetId = null;
          const arg0 = node.arguments[0];
          if (arg0 && (isStringLit(arg0) || ts.isTemplateExpression(arg0))) {
            const text = isStringLit(arg0) ? arg0.text : arg0.head.text;
            const sqlOp = extractSqlOperation(text);
            if (sqlOp) {
              const t = ensureTable(sqlOp.table, file, line);
              if (t) targetId = t.id;
            }
          }
          if (!targetId) targetId = ensureDatabase('prisma', file, line);
          emitEdge({
            source,
            target: targetId,
            label: 'queries',
            provenance: PROVENANCE.EXTRACTED,
            file,
            line,
            method: `prisma_${methodName}`,
            detail: `${obj.text}.${methodName}`,
          });
          stats.operations += 1;
        }

        // prisma.<model>.<method>(...)
        if (ts.isPropertyAccessExpression(obj) && ts.isIdentifier(obj.expression) &&
          meta.prismaClients.has(obj.expression.text)) {
          const modelProp = obj.name.text;
          let edgeLabel = null;
          if (PRISMA_READ_METHODS.has(methodName)) edgeLabel = 'reads_from';
          else if (PRISMA_WRITE_METHODS.has(methodName)) edgeLabel = 'writes_to';
          else if (PRISMA_DELETE_METHODS.has(methodName)) edgeLabel = 'deletes_from';

          if (edgeLabel && !modelProp.startsWith('$')) {
            const line = getLine(node);
            const source = findScope(file, line);
            const known = prismaModels.get(modelProp.toLowerCase());
            const target = known
              ? { id: known.tableId }
              : ensureTable(toSnakeCase(modelProp), file, line, { orm: 'prisma' });
            if (target) {
              emitEdge({
                source,
                target: target.id,
                label: edgeLabel,
                provenance: known ? PROVENANCE.RESOLVED : PROVENANCE.EXTRACTED,
                file,
                line,
                method: `prisma_${methodName}`,
                detail: `${obj.expression.text}.${modelProp}.${methodName}`,
              });
              stats.operations += 1;
            }
          }
        }

        // Supabase: supabase.from('table').select/insert/update/upsert/delete
        if (ts.isCallExpression(obj) && ts.isPropertyAccessExpression(obj.expression) &&
          obj.expression.name.text === 'from' && ts.isIdentifier(obj.expression.expression) &&
          meta.supabaseClients.has(obj.expression.expression.text) &&
          obj.arguments.length >= 1 && isStringLit(obj.arguments[0])) {
          let edgeLabel = null;
          if (SUPABASE_READ_METHODS.has(methodName)) edgeLabel = 'reads_from';
          else if (SUPABASE_WRITE_METHODS.has(methodName)) edgeLabel = 'writes_to';
          else if (SUPABASE_DELETE_METHODS.has(methodName)) edgeLabel = 'deletes_from';

          if (edgeLabel) {
            const tableName = obj.arguments[0].text;
            const line = getLine(node);
            const table = ensureTable(tableName, file, line, { orm: 'supabase' });
            if (table) {
              emitEdge({
                source: findScope(file, line),
                target: table.id,
                label: edgeLabel,
                provenance: PROVENANCE.EXTRACTED,
                file,
                line,
                method: `supabase_${methodName}`,
                detail: `supabase.from('${tableName}').${methodName}`,
              });
              stats.operations += 1;
            }
          }
        }

        // Supabase Storage: supabase.storage.from('bucket').upload/download/remove/...
        if (ts.isCallExpression(obj) && ts.isPropertyAccessExpression(obj.expression) &&
          obj.expression.name.text === 'from' &&
          ts.isPropertyAccessExpression(obj.expression.expression) &&
          obj.expression.expression.name.text === 'storage' &&
          ts.isIdentifier(obj.expression.expression.expression) &&
          meta.supabaseClients.has(obj.expression.expression.expression.text) &&
          obj.arguments.length >= 1 && isStringLit(obj.arguments[0])) {
          const bucketName = obj.arguments[0].text;
          const line = getLine(node);
          const bucketId = ensureBucket('supabase', bucketName, file, line);
          let edgeLabel = 'queries';
          if (SUPABASE_STORAGE_READ.has(methodName)) edgeLabel = 'reads_from';
          else if (SUPABASE_STORAGE_WRITE.has(methodName)) edgeLabel = 'writes_to';
          else if (SUPABASE_STORAGE_DELETE.has(methodName)) edgeLabel = 'deletes_from';
          if (bucketId) {
            emitEdge({
              source: findScope(file, line),
              target: bucketId,
              label: edgeLabel,
              provenance: PROVENANCE.EXTRACTED,
              file,
              line,
              method: `supabase_storage_${methodName}`,
              detail: `supabase.storage.from('${bucketName}').${methodName}`,
            });
            stats.operations += 1;
          }
        }

        // Drizzle: db.select().from(table) / tx.select().from(table)
        if (methodName === 'from' && node.arguments.length >= 1 && ts.isIdentifier(node.arguments[0]) &&
          ts.isCallExpression(obj) && ts.isPropertyAccessExpression(obj.expression) &&
          (obj.expression.name.text === 'select' || obj.expression.name.text === 'selectDistinct')) {
          const resolved = resolveDrizzleTable(node.arguments[0], drizzleMap);
          if (resolved) {
            const line = getLine(node);
            const recv = obj.expression.expression.getText(sf);
            emitEdge({
              source: findScope(file, line),
              target: resolved.tableId,
              label: 'reads_from',
              provenance: PROVENANCE.RESOLVED,
              file,
              line,
              method: 'drizzle_select',
              detail: `${recv}.select().from(${resolved.tableName})`,
            });
            stats.operations += 1;
          }
        }

        // Drizzle: db.insert(table) / db.update(table) / db.delete(table) + .set({ col })
        if ((methodName === 'insert' || methodName === 'update' || methodName === 'delete') &&
          node.arguments.length >= 1 && ts.isIdentifier(node.arguments[0])) {
          const resolved = resolveDrizzleTable(node.arguments[0], drizzleMap);
          if (resolved) {
            const line = getLine(node);
            const edgeLabel = methodName === 'delete' ? 'deletes_from' : 'writes_to';
            const scope = findScope(file, line);
            emitEdge({
              source: scope,
              target: resolved.tableId,
              label: edgeLabel,
              provenance: PROVENANCE.RESOLVED,
              file,
              line,
              method: `drizzle_${methodName}`,
              detail: `${obj.getText(sf)}.${methodName}(${resolved.tableName})`,
            });
            stats.operations += 1;

            // Check chained `.set({ colName: ... })` or `.values({ colName: ... })` on parent CallExpression
            let chain = node.parent;
            while (chain && (ts.isPropertyAccessExpression(chain) || ts.isCallExpression(chain))) {
              if (ts.isCallExpression(chain) && ts.isPropertyAccessExpression(chain.expression) &&
                (chain.expression.name.text === 'set' || chain.expression.name.text === 'values') &&
                chain.arguments[0] && ts.isObjectLiteralExpression(chain.arguments[0])) {
                for (const prop of chain.arguments[0].properties) {
                  const k = ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop)
                    ? getPropertyNameText(prop.name) : null;
                  if (k && resolved.columns?.has(k)) {
                    const colId = `column:${resolved.tableName}:${k}`;
                    if (builder.hasNode(colId)) {
                      emitEdge({
                        source: scope,
                        target: colId,
                        label: edgeLabel,
                        provenance: PROVENANCE.RESOLVED,
                        file,
                        line: getLine(prop),
                        method: `drizzle_${methodName}_column`,
                        detail: `${resolved.tableName}.${k}`,
                      });
                    }
                  }
                }
              }
              chain = chain.parent;
            }
          }
        }

        // Mongoose / TypeORM / Sequelize model method calls
        if (ts.isIdentifier(obj) && !meta.prismaClients.has(obj.text) && !meta.redisClients.has(obj.text)) {
          const modelEntry = ormModels.get(obj.text);
          if (modelEntry) {
            let edgeLabel = null;
            if (ORM_READ_METHODS.has(methodName)) edgeLabel = 'reads_from';
            else if (ORM_WRITE_METHODS.has(methodName)) edgeLabel = 'writes_to';
            else if (ORM_DELETE_METHODS.has(methodName)) edgeLabel = 'deletes_from';
            if (edgeLabel) {
              const line = getLine(node);
              emitEdge({
                source: findScope(file, line),
                target: modelEntry.targetId,
                label: edgeLabel,
                provenance: PROVENANCE.RESOLVED,
                file,
                line,
                method: `orm_${methodName}`,
                detail: `${obj.text}.${methodName}`,
              });
              stats.operations += 1;
            }
          }
        }

        // Redis cache operations
        if (ts.isIdentifier(obj) && (meta.redisClients.has(obj.text) || (meta.hasRedis && /redis|cache/i.test(obj.text)))) {
          const lowerMethod = methodName.toLowerCase();
          const line = getLine(node);
          const source = findScope(file, line);
          if (REDIS_READ_METHODS.has(lowerMethod)) {
            const cacheId = ensureCache('redis', file, line);
            emitEdge({
              source,
              target: cacheId,
              label: 'reads_from',
              provenance: PROVENANCE.EXTRACTED,
              file,
              line,
              method: `redis_${lowerMethod}`,
              detail: `${obj.text}.${methodName}`,
            });
            stats.operations += 1;
          } else if (REDIS_WRITE_METHODS.has(lowerMethod)) {
            const cacheId = ensureCache('redis', file, line);
            emitEdge({
              source,
              target: cacheId,
              label: 'caches',
              provenance: PROVENANCE.EXTRACTED,
              file,
              line,
              method: `redis_${lowerMethod}`,
              detail: `${obj.text}.${methodName}`,
            });
            emitEdge({
              source,
              target: cacheId,
              label: 'writes_to',
              provenance: PROVENANCE.EXTRACTED,
              file,
              line,
              method: `redis_${lowerMethod}`,
              detail: `${obj.text}.${methodName}`,
            });
            stats.operations += 1;
          } else if (REDIS_DELETE_METHODS.has(lowerMethod)) {
            const cacheId = ensureCache('redis', file, line);
            emitEdge({
              source,
              target: cacheId,
              label: 'invalidates',
              provenance: PROVENANCE.EXTRACTED,
              file,
              line,
              method: `redis_${lowerMethod}`,
              detail: `${obj.text}.${methodName}`,
            });
            stats.operations += 1;
          }
        }

        // GCS: storage.bucket('name')
        if (meta.hasGcs && methodName === 'bucket' && node.arguments.length >= 1 && isStringLit(node.arguments[0])) {
          const bucketName = node.arguments[0].text;
          const line = getLine(node);
          const bucketId = ensureBucket('gcs', bucketName, file, line);
          if (bucketId) {
            emitEdge({
              source: findScope(file, line),
              target: bucketId,
              label: 'queries',
              provenance: PROVENANCE.EXTRACTED,
              file,
              line,
              method: 'gcs_bucket',
              detail: `storage.bucket('${bucketName}')`,
            });
            stats.operations += 1;
          }
        }
      }

      // Prisma tagged template: prisma.$queryRaw`SELECT ...`
      if (ts.isTaggedTemplateExpression(node) && ts.isPropertyAccessExpression(node.tag) &&
        ts.isIdentifier(node.tag.expression) && meta.prismaClients.has(node.tag.expression.text) &&
        PRISMA_RAW_METHODS.has(node.tag.name.text)) {
        const line = getLine(node);
        const text = ts.isNoSubstitutionTemplateLiteral(node.template)
          ? node.template.text
          : node.template.head.text;
        const sqlOp = extractSqlOperation(text);
        const targetId = sqlOp
          ? ensureTable(sqlOp.table, file, line)?.id
          : ensureDatabase('prisma', file, line);
        if (targetId) {
          emitEdge({
            source: findScope(file, line),
            target: targetId,
            label: sqlOp ? sqlOp.label : 'queries',
            provenance: PROVENANCE.EXTRACTED,
            file,
            line,
            method: `prisma_${node.tag.name.text}`,
            detail: `${node.tag.expression.text}.${node.tag.name.text}`,
          });
          stats.operations += 1;
        }
      }

      // AWS S3: new GetObjectCommand({ Bucket: 'my-bucket', ... })
      if (meta.hasS3 && ts.isNewExpression(node) && ts.isIdentifier(node.expression) &&
        /Command$/.test(node.expression.text) && node.arguments?.[0] &&
        ts.isObjectLiteralExpression(node.arguments[0])) {
        const bucketVal = getObjectPropValue(node.arguments[0], 'Bucket');
        if (isStringLit(bucketVal)) {
          const line = getLine(node);
          const bucketId = ensureBucket('s3', bucketVal.text, file, line);
          if (bucketId) {
            emitEdge({
              source: findScope(file, line),
              target: bucketId,
              label: s3CommandAction(node.expression.text),
              provenance: PROVENANCE.EXTRACTED,
              file,
              line,
              method: `s3_${node.expression.text}`,
              detail: `${node.expression.text} (Bucket: ${bucketVal.text})`,
            });
            stats.operations += 1;
          }
        }
      }

      // Raw SQL string literals (only when starting with SQL keywords)
      if ((isStringLit(node) || ts.isTemplateExpression(node)) &&
        !isInsideNode(node, (n) => ts.isImportDeclaration(n) || ts.isExportDeclaration(n))) {
        const text = isStringLit(node) ? node.text : node.head.text;
        const sqlOp = extractSqlOperation(text);
        if (sqlOp) {
          const line = getLine(node);
          const table = ensureTable(sqlOp.table, file, line, { source: 'raw_sql' });
          if (table) {
            emitEdge({
              source: findScope(file, line),
              target: table.id,
              label: sqlOp.label,
              provenance: PROVENANCE.INFERRED,
              file,
              line,
              method: `raw_sql_${sqlOp.verb.toLowerCase()}`,
              detail: `${sqlOp.verb} ${sqlOp.table}`,
            });
            stats.operations += 1;
          }
        }
      }

      ts.forEachChild(node, scanOps);
    };

    scanOps(sf);
  }

  // =========================================================================
  // 2 & 3. PYTHON OPERATIONS (Django, SQLAlchemy, raw SQL, Redis, S3, GCS)
  // =========================================================================
  for (const file of paths) {
    if (!PY_RE.test(file)) continue;
    const source = input[file];
    const pyLines = source.split('\n');
    const hasRedis = /\b(?:import\s+redis|from\s+redis\s+import)\b/.test(source);
    const hasBoto3 = /\bboto3\b/.test(source);
    const hasGcs = /\bgoogle\.cloud\.storage\b/.test(source);

    const redisVars = new Set(['redis', 'redis_client']);
    if (hasRedis) {
      for (const m of source.matchAll(/^\s*(\w+)\s*=\s*(?:redis\.)?(?:Redis|StrictRedis|from_url)\s*\(/gm)) {
        redisVars.add(m[1]);
      }
    }

    for (let i = 0; i < pyLines.length; i += 1) {
      const lineText = pyLines[i];
      const lineNum = i + 1;
      const trimmed = lineText.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;

      // Django: Model.objects.<method>(...)
      for (const m of lineText.matchAll(/\b([A-Z]\w*)\.objects\.([a-z_]+)\s*\(/g)) {
        const [, modelName, methodName] = m;
        let edgeLabel = null;
        if (DJANGO_READ_METHODS.has(methodName)) edgeLabel = 'reads_from';
        else if (DJANGO_WRITE_METHODS.has(methodName)) edgeLabel = 'writes_to';
        else if (DJANGO_DELETE_METHODS.has(methodName)) edgeLabel = 'deletes_from';
        if (!edgeLabel) continue;
        const entry = pyModels.get(modelName) ?? ormModels.get(modelName);
        const targetId = entry
          ? (entry.tableId ?? entry.targetId)
          : ensureTable(toSnakeCase(modelName), file, lineNum, { orm: 'django' })?.id;
        if (targetId) {
          emitEdge({
            source: findScope(file, lineNum),
            target: targetId,
            label: edgeLabel,
            provenance: entry ? PROVENANCE.RESOLVED : PROVENANCE.EXTRACTED,
            file,
            line: lineNum,
            method: `django_${methodName}`,
            detail: `${modelName}.objects.${methodName}`,
          });
          stats.operations += 1;
        }
      }

      // SQLAlchemy: session.query(Model)
      for (const m of lineText.matchAll(/\b(?:\w+\.)?session\.query\(\s*([A-Z]\w*)/g)) {
        const modelName = m[1];
        const entry = pyModels.get(modelName) ?? ormModels.get(modelName);
        const targetId = entry
          ? (entry.tableId ?? entry.targetId)
          : ensureTable(toSnakeCase(modelName), file, lineNum, { orm: 'sqlalchemy' })?.id;
        if (targetId) {
          emitEdge({
            source: findScope(file, lineNum),
            target: targetId,
            label: 'reads_from',
            provenance: entry ? PROVENANCE.RESOLVED : PROVENANCE.EXTRACTED,
            file,
            line: lineNum,
            method: 'sqlalchemy_query',
            detail: `session.query(${modelName})`,
          });
          stats.operations += 1;
        }
      }

      // Redis (Python)
      if (hasRedis) {
        for (const m of lineText.matchAll(/\b(\w+)\.([a-z_]+)\s*\(/g)) {
          const [, recv, methodName] = m;
          if (!redisVars.has(recv)) continue;
          if (REDIS_READ_METHODS.has(methodName)) {
            const cacheId = ensureCache('redis', file, lineNum);
            emitEdge({
              source: findScope(file, lineNum),
              target: cacheId,
              label: 'reads_from',
              provenance: PROVENANCE.EXTRACTED,
              file,
              line: lineNum,
              method: `redis_${methodName}`,
              detail: `${recv}.${methodName}`,
            });
            stats.operations += 1;
          } else if (REDIS_WRITE_METHODS.has(methodName)) {
            const cacheId = ensureCache('redis', file, lineNum);
            emitEdge({
              source: findScope(file, lineNum),
              target: cacheId,
              label: 'caches',
              provenance: PROVENANCE.EXTRACTED,
              file,
              line: lineNum,
              method: `redis_${methodName}`,
              detail: `${recv}.${methodName}`,
            });
            emitEdge({
              source: findScope(file, lineNum),
              target: cacheId,
              label: 'writes_to',
              provenance: PROVENANCE.EXTRACTED,
              file,
              line: lineNum,
              method: `redis_${methodName}`,
              detail: `${recv}.${methodName}`,
            });
            stats.operations += 1;
          } else if (REDIS_DELETE_METHODS.has(methodName)) {
            const cacheId = ensureCache('redis', file, lineNum);
            emitEdge({
              source: findScope(file, lineNum),
              target: cacheId,
              label: 'invalidates',
              provenance: PROVENANCE.EXTRACTED,
              file,
              line: lineNum,
              method: `redis_${methodName}`,
              detail: `${recv}.${methodName}`,
            });
            stats.operations += 1;
          }
        }
      }

      // S3 (Python boto3): Bucket='name'
      if (hasBoto3) {
        const bm = /\bBucket\s*=\s*["']([^"']+)["']/.exec(lineText);
        if (bm) {
          const bucketId = ensureBucket('s3', bm[1], file, lineNum);
          if (bucketId) {
            emitEdge({
              source: findScope(file, lineNum),
              target: bucketId,
              label: 'queries',
              provenance: PROVENANCE.EXTRACTED,
              file,
              line: lineNum,
              method: 'boto3_s3',
              detail: `Bucket='${bm[1]}'`,
            });
            stats.operations += 1;
          }
        }
      }

      // GCS (Python): storage.bucket('name')
      if (hasGcs) {
        const gm = /\.bucket\(\s*["']([^"']+)["']\s*\)/.exec(lineText);
        if (gm) {
          const bucketId = ensureBucket('gcs', gm[1], file, lineNum);
          if (bucketId) {
            emitEdge({
              source: findScope(file, lineNum),
              target: bucketId,
              label: 'queries',
              provenance: PROVENANCE.EXTRACTED,
              file,
              line: lineNum,
              method: 'gcs_bucket',
              detail: `bucket('${gm[1]}')`,
            });
            stats.operations += 1;
          }
        }
      }

      // Raw SQL strings in Python
      for (const sm of lineText.matchAll(/(["'])((?:\\.|(?!\1).){10,})\1/g)) {
        const sqlOp = extractSqlOperation(sm[2]);
        if (sqlOp) {
          const table = ensureTable(sqlOp.table, file, lineNum, { source: 'raw_sql' });
          if (table) {
            emitEdge({
              source: findScope(file, lineNum),
              target: table.id,
              label: sqlOp.label,
              provenance: PROVENANCE.INFERRED,
              file,
              line: lineNum,
              method: `raw_sql_${sqlOp.verb.toLowerCase()}`,
              detail: `${sqlOp.verb} ${sqlOp.table}`,
            });
            stats.operations += 1;
          }
        }
      }
    }
  }

  const storageCtx = {
    graph,
    builder,
    input,
    paths,
    program,
    findScope,
    emitEdge,
    ensureCache,
    stats,
    addedDatabases,
    addedCollections,
  };
  detectMongoStorage(storageCtx);
  detectVectorStorage(storageCtx);
  detectRedisLuaStorage(storageCtx);

  return stats;
}
