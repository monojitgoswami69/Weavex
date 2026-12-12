import ts from 'typescript';
import { contextOf } from '../contexts.mjs';
import { PROVENANCE } from '../schema.mjs';

const LUA_READ_CMDS = new Set([
  'GET', 'MGET', 'HGET', 'HGETALL', 'HMGET', 'SMEMBERS', 'SISMEMBER',
  'LRANGE', 'ZRANGE', 'TTL', 'PTTL', 'EXISTS', 'SCARD', 'ZCARD',
]);
const LUA_WRITE_CMDS = new Set([
  'SET', 'SETEX', 'PSETEX', 'SETNX', 'MSET', 'INCR', 'DECR', 'INCRBY', 'DECRBY',
  'EXPIRE', 'PEXPIRE', 'HSET', 'HMSET', 'HINCRBY', 'LPUSH', 'RPUSH', 'SADD', 'ZADD',
]);
const LUA_DELETE_CMDS = new Set(['DEL', 'UNLINK', 'HDEL', 'SREM', 'ZREM', 'FLUSHDB', 'FLUSHALL']);
const LUA_CALL_RE = /\bredis\.(?:call|pcall)\s*\(\s*['"]([A-Za-z]+)['"]/gi;

function analyzeLuaScriptText(luaSource) {
  const reads = new Set();
  const writes = new Set();
  const deletes = new Set();
  LUA_CALL_RE.lastIndex = 0;
  for (const m of String(luaSource ?? '').matchAll(LUA_CALL_RE)) {
    const cmd = m[1].toUpperCase();
    if (LUA_READ_CMDS.has(cmd)) reads.add(cmd);
    else if (LUA_WRITE_CMDS.has(cmd)) writes.add(cmd);
    else if (LUA_DELETE_CMDS.has(cmd)) deletes.add(cmd);
  }
  return { reads: [...reads], writes: [...writes], deletes: [...deletes] };
}

/**
 * Detect Redis Lua script execution (`createScript`/`eval`/`evalsha`/`register_script`)
 * statically without ever executing Lua scripts.
 */
export function detectRedisLuaStorage({
  graph, input, paths, program, findScope, emitEdge, ensureCache, stats,
}) {
  if (program) {
    const cwd = process.cwd();
    for (const file of paths) {
      if (!/\.(?:[cm]?[jt]s|[jt]sx)$/i.test(file)) continue;
      const text = input[file];
      if (!text || (!text.includes('redis') && !text.includes('Redis'))) continue;
      const sf = program.getSourceFile(`${cwd}/${file}`);
      if (!sf) continue;
      const ctx = contextOf(graph, file);

      const stringConsts = new Map(); // varName -> string literal / template head
      const scriptVars = new Map(); // scriptVarName -> { reads, writes, deletes, line }

      const evalStringExpr = (expr) => {
        if (!expr) return null;
        if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return expr.text;
        if (ts.isTemplateExpression(expr)) {
          return expr.head.text + expr.templateSpans.map((s) => s.literal.text).join('');
        }
        if (ts.isIdentifier(expr) && stringConsts.has(expr.text)) return stringConsts.get(expr.text);
        return null;
      };

      const collectStrings = (node) => {
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
          const val = evalStringExpr(node.initializer);
          if (val !== null) stringConsts.set(node.name.text, val);
        }
        ts.forEachChild(node, collectStrings);
      };
      collectStrings(sf);

      const emitLuaOps = (scopeId, cacheId, ops, line, detail) => {
        if (ops.reads.length) {
          emitEdge({
            source: scopeId,
            target: cacheId,
            label: 'reads_from',
            provenance: PROVENANCE.RESOLVED,
            file,
            line,
            method: 'redis_lua_script',
            detail,
            metadata: { provider: 'redis', scriptCommands: ops.reads, ...(ctx ? { context: ctx } : {}) },
          });
          stats.operations += 1;
        }
        if (ops.writes.length) {
          emitEdge({
            source: scopeId,
            target: cacheId,
            label: 'writes_to',
            provenance: PROVENANCE.RESOLVED,
            file,
            line,
            method: 'redis_lua_script',
            detail,
            metadata: { provider: 'redis', scriptCommands: ops.writes, ...(ctx ? { context: ctx } : {}) },
          });
          emitEdge({
            source: scopeId,
            target: cacheId,
            label: 'caches',
            provenance: PROVENANCE.RESOLVED,
            file,
            line,
            method: 'redis_lua_script',
            detail,
            metadata: { provider: 'redis', scriptCommands: ops.writes, ...(ctx ? { context: ctx } : {}) },
          });
          stats.operations += 1;
        }
        if (ops.deletes.length) {
          emitEdge({
            source: scopeId,
            target: cacheId,
            label: 'invalidates',
            provenance: PROVENANCE.RESOLVED,
            file,
            line,
            method: 'redis_lua_script',
            detail,
            metadata: { provider: 'redis', scriptCommands: ops.deletes, ...(ctx ? { context: ctx } : {}) },
          });
          stats.operations += 1;
        }
      };

      const scan = (node) => {
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
          const method = node.expression.name.text;
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          if ((method === 'createScript' || method === 'defineCommand' || method === 'eval' || method === 'evalsha') &&
              node.arguments.length >= 1) {
            const luaSrc = evalStringExpr(method === 'defineCommand' ? node.arguments[1] : node.arguments[0]);
            if (luaSrc && /redis\.(?:call|pcall)/i.test(luaSrc)) {
              const ops = analyzeLuaScriptText(luaSrc);
              if (ops.reads.length || ops.writes.length || ops.deletes.length) {
                if ((method === 'createScript' || method === 'defineCommand') && ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name)) {
                  scriptVars.set(node.parent.name.text, ops);
                } else {
                  const cacheId = ensureCache('redis', file, line);
                  emitLuaOps(findScope(file, line), cacheId, ops, line, `redis.${method}`);
                }
              }
            }
          } else if (method === 'exec' && ts.isIdentifier(node.expression.expression) && scriptVars.has(node.expression.expression.text)) {
            const ops = scriptVars.get(node.expression.expression.text);
            const cacheId = ensureCache('redis', file, line);
            emitLuaOps(findScope(file, line), cacheId, ops, line, `${node.expression.expression.text}.exec`);
          }
        }
        ts.forEachChild(node, scan);
      };
      scan(sf);

      // Flush created scripts whose `.exec()` could not be matched directly
      for (const [varName, ops] of scriptVars) {
        if (!text.includes(`${varName}.exec`)) {
          const cacheId = ensureCache('redis', file, 1);
          emitLuaOps(findScope(file, 1), cacheId, ops, 1, `createScript(${varName})`);
        }
      }
    }
  }
}
