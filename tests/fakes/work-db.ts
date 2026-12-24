import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export function workDatabase(root: string) {
  const dir = join(root, "plugins", "orchestrator");
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, "data.db"));
  db.exec(`
    CREATE TABLE delegations (id INTEGER, coordinator_thread_id TEXT, status TEXT, created_at INTEGER,
      updated_at INTEGER, thread_id TEXT, finished_at INTEGER, reissue_of INTEGER);
    CREATE TABLE helpers (id INTEGER, coordinator_thread_id TEXT, status TEXT, created_at INTEGER,
      updated_at INTEGER, thread_id TEXT);
    CREATE TABLE releases (id INTEGER, coordinator_thread_id TEXT, status TEXT, created_at INTEGER, updated_at INTEGER);
  `);
  return db;
}
