import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";

/**
 * Node 22 native SQLite (WAL) store for compacted Yjs document states.
 * Zero C++ build dependencies; enforces bounded WAL size to protect small disks.
 */
export class SqliteYjsStore {
  constructor(dataDir) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.dbPath = path.join(dataDir, "yjs-sync.sqlite");
    this.db = new DatabaseSync(this.dbPath);

    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_size_limit = 33554432;
      PRAGMA wal_autocheckpoint = 1000;

      CREATE TABLE IF NOT EXISTS documents (
        name TEXT PRIMARY KEY,
        state BLOB NOT NULL,
        byte_size INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_documents_updated ON documents(updated_at DESC);
    `);
  }

  fetch(documentName) {
    const row = this.db
      .prepare("SELECT state FROM documents WHERE name = ?")
      .get(documentName);
    if (!row || !row.state) return null;
    return row.state instanceof Uint8Array
      ? row.state
      : new Uint8Array(row.state);
  }

  store(documentName, state) {
    const u8 = state instanceof Uint8Array ? state : new Uint8Array(state);
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO documents (name, state, byte_size, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET
           state = excluded.state,
           byte_size = excluded.byte_size,
           updated_at = excluded.updated_at`
      )
      .run(documentName, u8, u8.byteLength, now);
    return now;
  }

  delete(documentName) {
    this.db.prepare("DELETE FROM documents WHERE name = ?").run(documentName);
  }

  listAllNames() {
    return this.db
      .prepare("SELECT name, byte_size, updated_at FROM documents ORDER BY updated_at DESC")
      .all();
  }

  getStats() {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS count, COALESCE(SUM(byte_size), 0) AS totalBytes, COALESCE(MAX(updated_at), 0) AS lastUpdatedAt FROM documents"
      )
      .get();
    return {
      documentCount: Number(row?.count || 0),
      totalStateBytes: Number(row?.totalBytes || 0),
      lastUpdatedAt: Number(row?.lastUpdatedAt || 0),
    };
  }

  checkpoint() {
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } catch {}
  }

  close() {
    this.checkpoint();
    this.db.close();
  }
}
