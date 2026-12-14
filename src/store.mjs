import { mkdirSync, existsSync, writeFileSync, renameSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { sanitizeGraph } from './sanitize.mjs';

const STORE_DIRECTORY = '.weavex';
const DATABASE_FILENAME = 'project.weavex';

function databasePath(root) {
  return join(resolve(root), STORE_DIRECTORY, DATABASE_FILENAME);
}

/**
 * busy_timeout MUST be installed before any pragma that can contend for a lock
 * (journal_mode on a non-WAL database takes an exclusive lock while converting).
 * Each pragma is isolated so one rejection cannot skip the others.
 */
export function createSchema(db) {
  try { db.exec('PRAGMA busy_timeout = 5000;'); } catch {
    // Unsupported pragma: continue with driver defaults.
  }
  try { db.exec('PRAGMA journal_mode = WAL;'); } catch {
    // Some SQLite builds/filesystems may reject WAL; continue safely.
  }
  try { db.exec('PRAGMA synchronous = NORMAL;'); } catch {
    // Non-fatal durability preference.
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
    CREATE TABLE IF NOT EXISTS weavex_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    ) STRICT;
  `);
}

// SQLite result codes 11 (CORRUPT) and 26 (NOTADB) plus driver messages identify
// an unusable database file. Other failures (locks, permissions) are NOT corruption.
function isCorruptionFailure(error) {
  if (error?.errcode === 11 || error?.errcode === 26) return true;
  return /file is not a database|database disk image is malformed|database corruption|malformed database schema/i.test(error?.message ?? '');
}

function corruptionError(error, root) {
  const wrapped = new Error(
    `Weavex store in ${resolve(root)} is corrupt (${error?.message ?? 'unknown SQLite error'}). ` +
    'Recover with recoverStore() or "weavex init" after quarantining the file; no data was modified.',
  );
  wrapped.code = 'WEAVEX_STORE_CORRUPT';
  wrapped.cause = error;
  return wrapped;
}

/** Create the local Weavex database if it does not exist yet. */
export function initStore(root) {
  const file = databasePath(root);
  const storeDirectory = join(resolve(root), STORE_DIRECTORY);
  mkdirSync(storeDirectory, { recursive: true });
  try {
    writeFileSync(join(storeDirectory, '.gitignore'), '*\n', { flag: 'wx' });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const db = new DatabaseSync(file);
  try {
    createSchema(db);
  } catch (error) {
    if (isCorruptionFailure(error)) throw corruptionError(error, root);
    throw error;
  } finally {
    db.close();
  }
  return file;
}

/**
 * Probe REAL data health, not just the page-1 schema (H1). A torn write can
 * corrupt a snapshots b-tree/overflow DATA page while page 1 stays valid, so
 * openStore/createSchema succeed yet every load/save fails with a raw SQLite
 * error. `PRAGMA quick_check` walks every page (including overflow chains) and
 * the row counts exercise each table root; any failure means the file is
 * unusable. Throws WEAVEX_STORE_CORRUPT on corruption; returns when healthy.
 * NOTE: a bare `SELECT count(*)` is NOT sufficient on its own — it can succeed
 * while an overflow payload page is malformed — so quick_check is authoritative.
 */
function probeStoreHealth(root) {
  const file = databasePath(root);
  let db;
  try {
    db = new DatabaseSync(file);
    createSchema(db); // ST-10: busy_timeout first; idempotent on a healthy store.
    const rows = db.prepare('PRAGMA quick_check').all();
    const ok = rows.length === 1 && String(Object.values(rows[0])[0]).trim().toLowerCase() === 'ok';
    if (!ok) {
      const detail = rows.map((r) => Object.values(r)[0]).join('; ').slice(0, 300);
      throw corruptionError(new Error(`SQLite quick_check failed: ${detail}`), root);
    }
    // Actual data reads across every table root (cheap; complements quick_check).
    db.prepare('SELECT count(*) AS n FROM snapshots').get();
    db.prepare('SELECT count(*) AS n FROM snapshot_meta').get();
    db.prepare('SELECT count(*) AS n FROM weavex_meta').get();
  } catch (error) {
    if (error?.code === 'WEAVEX_STORE_CORRUPT') throw error;
    if (isCorruptionFailure(error)) throw corruptionError(error, root);
    throw error;
  } finally {
    try { db?.close(); } catch { /* already closed */ }
  }
}

/**
 * Recovery path for a corrupt store (ST-08): quarantines the unreadable database
 * file beside itself and re-initializes an empty store. Healthy stores are left
 * untouched. CLI/doctor can catch `code === 'WEAVEX_STORE_CORRUPT'` from
 * openStore/initStore and call this instead of dead-ending. The health probe
 * reads actual data (H1) so data-page corruption with an intact schema is also
 * quarantined + re-initialized rather than reported as a healthy dead-end.
 */
export function recoverStore(root) {
  const file = databasePath(root);
  if (!existsSync(file)) {
    initStore(root);
    return { recovered: false, reason: 'missing', backupPath: null };
  }
  try {
    // Probe actual data (H1): schema-open alone misses torn DATA pages.
    probeStoreHealth(root);
  } catch (error) {
    if (error?.code !== 'WEAVEX_STORE_CORRUPT') throw error;
    const backupPath = `${file}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    renameSync(file, backupPath);
    for (const suffix of ['-wal', '-shm']) {
      try { renameSync(`${file}${suffix}`, `${backupPath}${suffix}`); } catch { /* absent */ }
    }
    initStore(root);
    return { recovered: true, reason: 'corrupt', backupPath };
  }
  return { recovered: false, reason: 'healthy', backupPath: null };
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
  // The version field is part of the untrusted snapshot. Always sanitize so a
  // forged/current marker cannot bypass the boundary.
  sanitizeGraph(graph);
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
  try {
    createSchema(db);
  } catch (error) {
    db.close();
    if (isCorruptionFailure(error)) throw corruptionError(error, root);
    throw error;
  }
  let closed = false;
  const ensureOpen = () => {
    if (closed) throw new Error('Weavex store is closed');
  };

  // Data-page corruption can surface on ANY read/write, not just schema open
  // (H1). Wrap SQLite failures so every data path raises the same recoverable
  // WEAVEX_STORE_CORRUPT signal the CLI/doctor key on. Idempotent: an already
  // wrapped error passes through unchanged (no double-wrapping).
  const guardData = (operation) => {
    try {
      return operation();
    } catch (error) {
      if (error?.code === 'WEAVEX_STORE_CORRUPT') throw error;
      if (isCorruptionFailure(error)) throw corruptionError(error, root);
      throw error;
    }
  };

  // SQLite data_version tracks other connections. total_changes also covers
  // competing work on this connection. Only compare stamps from this store.
  const versionQuery = db.prepare('SELECT data_version, total_changes() AS local FROM pragma_data_version');
  const changeStamp = () => {
    ensureOpen();
    const row = guardData(() => versionQuery.get());
    return `${row.data_version}:${row.local}`;
  };

  return {
    changeStamp,
    save(revision, graph, expectedStamp) {
      ensureOpen();
      validateRevision(revision);
      const graphJson = validateGraph(graph);
      const nodeCount = graph.nodes.length;
      const edgeCount = graph.edges.length;
      const fileCount = Object.keys(graph.files).length;
      const unresolvedCount = Array.isArray(graph.unresolved) ? graph.unresolved.length : 0;
      const schemaVersion = Number.isInteger(graph.schemaVersion) ? graph.schemaVersion : 1;
      const statsJson = graph.stats ? JSON.stringify(graph.stats) : null;
      return guardData(() => {
        db.exec('BEGIN IMMEDIATE');
        try {
          if (expectedStamp !== undefined && expectedStamp !== changeStamp()) {
            db.exec('ROLLBACK');
            return false;
          }
          // Never allow an intermediate structural preview to overwrite a completed
          // snapshot. Re-check INSIDE the write transaction: a competing writer may
          // commit 'complete' between any earlier read and this lock (ST-11 TOCTOU).
          if (graph?.phase === 'structural') {
            const existingRow = db.prepare('SELECT graph_json FROM snapshots WHERE revision = ?').get(revision);
            if (existingRow) {
              try {
                const parsed = JSON.parse(existingRow.graph_json);
                if (parsed.phase === 'complete') {
                  db.exec('ROLLBACK');
                  return revision;
                }
              } catch {}
            }
          }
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
          // Best-effort rollback: a malformed image may reject ROLLBACK too; never
          // let that mask the original (possibly corruption) failure (H1).
          try { db.exec('ROLLBACK'); } catch { /* preserve original error */ }
          throw error;
        }
        return revision;
      });
    },

    /**
     * Retention policy (ST-09): keep the newest `keep` commit snapshots plus
     * WORKTREE (never pruned). Oldest-by-insertion commit rows are removed with
     * their metadata. Returns the pruned revisions.
     */
    pruneSnapshots(keep = 20) {
      ensureOpen();
      const limit = Number.isFinite(keep) ? Math.max(0, Math.floor(keep)) : 20;
      return guardData(() => {
        db.exec('BEGIN IMMEDIATE');
        let pruned = [];
        try {
          pruned = db.prepare(
            "SELECT revision FROM snapshots WHERE revision != 'WORKTREE' ORDER BY rowid DESC LIMIT -1 OFFSET ?",
          ).all(limit).map(({ revision }) => revision);
          const delSnapshot = db.prepare('DELETE FROM snapshots WHERE revision = ?');
          const delMeta = db.prepare('DELETE FROM snapshot_meta WHERE revision = ?');
          for (const revision of pruned) {
            delSnapshot.run(revision);
            delMeta.run(revision);
          }
          db.exec('COMMIT');
        } catch (error) {
          try { db.exec('ROLLBACK'); } catch { /* preserve original error */ }
          throw error;
        }
        if (pruned.length) {
          // Best-effort page reclaim; a no-op unless auto_vacuum=INCREMENTAL.
          try { db.exec('PRAGMA incremental_vacuum;'); } catch {}
        }
        return pruned;
      });
    },

    load(revision = 'WORKTREE') {
      ensureOpen();
      validateRevision(revision);
      const row = guardData(() => db.prepare('SELECT graph_json FROM snapshots WHERE revision = ?').get(revision));
      if (!row) return null;
      const parsed = JSON.parse(row.graph_json);
      // Stored JSON can predate this sanitizer or have a forged version marker.
      if (parsed) sanitizeGraph(parsed);
      return parsed;
    },

    list() {
      ensureOpen();
      return guardData(() => db.prepare('SELECT revision FROM snapshots ORDER BY rowid').all())
        .map(({ revision }) => revision);
    },

    listMeta() {
      ensureOpen();
      const rows = guardData(() => db.prepare(`
        SELECT s.revision, s.created_at, s.updated_at,
               m.node_count, m.edge_count, m.file_count, m.unresolved_count, m.schema_version, m.stats_json
        FROM snapshots s
        LEFT JOIN snapshot_meta m ON m.revision = s.revision
        ORDER BY s.rowid
      `).all());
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

    getMeta(key) {
      ensureOpen();
      if (typeof key !== 'string' || !key) return null;
      const row = guardData(() => db.prepare('SELECT value FROM weavex_meta WHERE key = ?').get(key));
      if (!row) return null;
      try { return JSON.parse(row.value); } catch { return null; }
    },

    setMeta(key, value) {
      ensureOpen();
      if (typeof key !== 'string' || !key) throw new TypeError('meta key must be non-empty');
      guardData(() => db.prepare(`
        INSERT INTO weavex_meta (key, value)
        VALUES (?, ?)
        ON CONFLICT(key) DO UPDATE SET
          value = excluded.value,
          updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      `).run(key, JSON.stringify(value)));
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
