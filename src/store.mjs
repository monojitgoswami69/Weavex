import { mkdirSync, existsSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const STORE_DIRECTORY = '.weavex';
const DATABASE_FILENAME = 'project.weavex';

function databasePath(root) {
  return join(resolve(root), STORE_DIRECTORY, DATABASE_FILENAME);
}

function createSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS snapshots (
      revision TEXT PRIMARY KEY,
      graph_json TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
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
  return JSON.stringify(graph);
}

/**
 * Open an existing project store.
 * @returns {{save(revision: string, graph: object): string, load(revision?: string): object|null, list(): string[], close(): void}}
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
      const graphJson = validateGraph(graph);
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare(`
          INSERT INTO snapshots (revision, graph_json)
          VALUES (?, ?)
          ON CONFLICT(revision) DO UPDATE SET
            graph_json = excluded.graph_json,
            updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        `).run(revision, graphJson);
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
      return row ? JSON.parse(row.graph_json) : null;
    },

    list() {
      ensureOpen();
      return db.prepare('SELECT revision FROM snapshots ORDER BY rowid').all()
        .map(({ revision }) => revision);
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
