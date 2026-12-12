import { mkdirSync, existsSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SANITIZER_VERSION, sanitizeGraph } from './sanitize.mjs';

const STORE_DIRECTORY = '.weavex';
const DATABASE_FILENAME = 'project.weavex';

function databasePath(root) {
  return join(resolve(root), STORE_DIRECTORY, DATABASE_FILENAME);
}

function createSchema(db) {
  try {
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA synchronous = NORMAL;');
    db.exec('PRAGMA busy_timeout = 5000;');
  } catch {
    // Some SQLite builds/filesystems may reject WAL; continue safely.
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS snapshots (
      revision TEXT PRIMARY KEY,
      graph_json TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    ) STRICT;
    CREATE TABLE IF NOT EXISTS snapshot_meta (
      revision TEXT PRIMARY KEY,
      node_count INTEGER NOT NULL DEFAULT 0,
      edge_count INTEGER NOT NULL DEFAULT 0,
      file_count INTEGER NOT NULL DEFAULT 0,
      unresolved_count INTEGER NOT NULL DEFAULT 0,
      schema_version INTEGER NOT NULL DEFAULT 1,
      stats_json TEXT,
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    ) STRICT;
  `);
}

/** Create the local Weavex database if it does not exist yet. */
export function initStore(root) {
  const file = databasePath(root);
  const storeDirectory = join(resolve(root), STORE_DIRECTORY);
  mkdirSync(storeDirectory, { recursive: true });
  try {
    writeFileSync(join(storeDirectory, '.gitignore'), '*\n!.gitignore\n', { flag: 'wx' });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const db = new DatabaseSync(file);
  try {
    createSchema(db);
  } finally {
    db.close();
  }
  return file;
}

function validateRevision(revision) {
  if (typeof revision !== 'string' || revision.trim() === '') {
    throw new TypeError('revision must be a non-empty string');
  }
}

function validateGraph(graph) {
  if (!graph || typeof graph !== 'object' || Array.isArray(graph)) {
    throw new TypeError('graph must be an object');
  }
  if (!Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) {
    throw new TypeError('graph.nodes and graph.edges must be arrays');
  }
  if (!graph.files || typeof graph.files !== 'object' || Array.isArray(graph.files)) {
    throw new TypeError('graph.files must be an object');
  }
  if (graph.sanitizedVersion !== SANITIZER_VERSION) {
    sanitizeGraph(graph);
  }
  return JSON.stringify(graph);
}

/**
 * Open an existing project store.
 * @returns {{save(revision: string, graph: object): string, load(revision?: string): object|null, list(): string[], listMeta(): Array<object>, close(): void}}
 */
export function openStore(root) {
  const file = databasePath(root);
  if (!existsSync(file)) {
    throw new Error(`Weavex is not initialized in ${resolve(root)}. Run "weavex init" first.`);
  }

  const db = new DatabaseSync(file);
  createSchema(db);
  let closed = false;
  const ensureOpen = () => {
    if (closed) throw new Error('Weavex store is closed');
  };

  return {
    save(revision, graph) {
      ensureOpen();
      validateRevision(revision);
      // Never allow an intermediate structural preview to overwrite a completed snapshot.
      if (graph?.phase === 'structural') {
        const existingRow = db.prepare('SELECT graph_json FROM snapshots WHERE revision = ?').get(revision);
        if (existingRow) {
          try {
            const parsed = JSON.parse(existingRow.graph_json);
            if (parsed.phase === 'complete') return revision;
          } catch {}
        }
      }
      // Preserve valid summaries if a competing writer had enriched the same file hashes.
      if (revision === 'WORKTREE' && Array.isArray(graph?.nodes) && !graph.nodes.some(n => n.summary)) {
        const existingRow = db.prepare('SELECT graph_json FROM snapshots WHERE revision = ?').get(revision);
        if (existingRow) {
          try {
            const existing = JSON.parse(existingRow.graph_json);
            if (existing.worktreeKey && existing.worktreeKey === graph.worktreeKey && existing.nodes?.some(n => n.summary)) {
              const byId = new Map(existing.nodes.filter(n => n.summary).map(n => [n.id, n]));
              for (const n of graph.nodes) {
                const prev = byId.get(n.id);
                if (prev) {
                  n.summary = prev.summary;
                  n.summaryDigest = prev.summaryDigest;
                }
              }
            }
          } catch {}
        }
      }

      const graphJson = validateGraph(graph);
      const nodeCount = graph.nodes.length;
      const edgeCount = graph.edges.length;
      const fileCount = Object.keys(graph.files).length;
      const unresolvedCount = Array.isArray(graph.unresolved) ? graph.unresolved.length : 0;
      const schemaVersion = Number.isInteger(graph.schemaVersion) ? graph.schemaVersion : 1;
      const statsJson = graph.stats ? JSON.stringify(graph.stats) : null;
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare(`
          INSERT INTO snapshots (revision, graph_json)
          VALUES (?, ?)
          ON CONFLICT(revision) DO UPDATE SET
            graph_json = excluded.graph_json,
            updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        `).run(revision, graphJson);
        db.prepare(`
          INSERT INTO snapshot_meta (revision, node_count, edge_count, file_count, unresolved_count, schema_version, stats_json)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(revision) DO UPDATE SET
            node_count = excluded.node_count,
            edge_count = excluded.edge_count,
            file_count = excluded.file_count,
            unresolved_count = excluded.unresolved_count,
            schema_version = excluded.schema_version,
            stats_json = excluded.stats_json,
            updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        `).run(revision, nodeCount, edgeCount, fileCount, unresolvedCount, schemaVersion, statsJson);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      return revision;
    },

    load(revision = 'WORKTREE') {
      ensureOpen();
      validateRevision(revision);
      const row = db.prepare('SELECT graph_json FROM snapshots WHERE revision = ?').get(revision);
      if (!row) return null;
      const parsed = JSON.parse(row.graph_json);
      // Safe non-destructive remediation for snapshots persisted prior to sanitizer v1.
      if (parsed && parsed.sanitizedVersion !== SANITIZER_VERSION) {
        sanitizeGraph(parsed);
      }
      return parsed;
    },

    list() {
      ensureOpen();
      return db.prepare('SELECT revision FROM snapshots ORDER BY rowid').all()
        .map(({ revision }) => revision);
    },

    listMeta() {
      ensureOpen();
      const rows = db.prepare(`
        SELECT s.revision, s.created_at, s.updated_at,
               m.node_count, m.edge_count, m.file_count, m.unresolved_count, m.schema_version, m.stats_json
        FROM snapshots s
        LEFT JOIN snapshot_meta m ON m.revision = s.revision
        ORDER BY s.rowid
      `).all();
      return rows.map((row) => ({
        revision: row.revision,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        nodeCount: row.node_count ?? null,
        edgeCount: row.edge_count ?? null,
        fileCount: row.file_count ?? null,
        unresolvedCount: row.unresolved_count ?? null,
        schemaVersion: row.schema_version ?? 1,
        stats: row.stats_json ? JSON.parse(row.stats_json) : null,
      }));
    },

    close() {
      if (!closed) {
        db.close();
        closed = true;
      }
    },
  };
}

export { databasePath };
