import { realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { delegation, groupWork, releaseActive, row, untimedStart, worker, workerActive } from "./orchestrator-port.ts";
import type { WorkSnapshot } from "./orchestrator-port.ts";

const common = "id, coordinator_thread_id, status, created_at, updated_at";
const definitions = [
  { table: "delegations", fields: common + ", thread_id, finished_at, reissue_of",
    statuses: [...workerActive, "done", "failed", "stalled", "quota", "reissued", "cancelled"] },
  { table: "helpers", fields: common + ", thread_id",
    statuses: [...workerActive, "done", "failed", "stalled", "quota", "cancelled"] },
  { table: "releases", fields: common, statuses: [...releaseActive, "rejected", "published", "failed"] },
] as const;
type Result = { work: WorkSnapshot; status: "ok" } |
  { work?: undefined; status: "missing" | "unsafe-path" | "incompatible" | "busy" | "unavailable" };

export const orchestratorWorkReader = (server: BbPluginApi["server"]) =>
  () => readOrchestratorWork(server.experimental_dataDir);

export function readOrchestratorWork(dataDir: string): Result {
  let db: DatabaseSync | undefined;
  try {
    const root = realpathSync(dataDir);
    const path = realpathSync(join(root, "plugins", "orchestrator", "data.db"));
    const within = relative(root, path);
    if (!within || within === ".." || within.startsWith(`..${sep}`) || isAbsolute(within) || !statSync(path).isFile()) {
      return { status: "unsafe-path" };
    }
    db = new DatabaseSync(path, { readOnly: true });
    db.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=100; BEGIN");
    for (const { table, fields, statuses } of definitions) {
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name=? AND type='table'").get(table)) {
        return { status: "incompatible" };
      }
      const columns = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(info => info.name));
      if (fields.split(", ").some(field => !columns.has(field))) return { status: "incompatible" };
      if (db.prepare(`SELECT 1 FROM ${table} WHERE status IS NULL OR status NOT IN
        (${statuses.map(() => "?").join(",")}) LIMIT 1`).get(...statuses)) return { status: "incompatible" };
    }
    const delegations = delegation.array().parse(db.prepare(`SELECT ${definitions[0].fields} FROM delegations`).all());
    const helpers = worker.array().parse(db.prepare(`SELECT ${definitions[1].fields} FROM helpers
      WHERE status IN (?,?)`).all(...workerActive));
    const releases = row.array().parse(db.prepare(`SELECT ${common} FROM releases WHERE status IN (?,?)`).all(...releaseActive));
    // A short-lived helper or release may already have ended when first seen.
    const untimedStarts = untimedStart.array().parse(db.prepare(`
      SELECT coordinator_thread_id, MAX(created_at) AS created_at FROM (
        SELECT coordinator_thread_id, MAX(created_at) AS created_at FROM helpers GROUP BY coordinator_thread_id
        UNION ALL
        SELECT coordinator_thread_id, MAX(created_at) AS created_at FROM releases GROUP BY coordinator_thread_id
      ) GROUP BY coordinator_thread_id
    `).all());
    db.exec("COMMIT");
    return { status: "ok", work: groupWork(delegations, helpers, releases, untimedStarts) };
  } catch (error) {
    const { code, errcode } = error as { code?: string; errcode?: number };
    return { status: code === "ENOENT" ? "missing" : error instanceof z.ZodError ? "incompatible"
      : errcode === 5 || errcode === 6 ? "busy" : "unavailable" };
  } finally {
    db?.close();
  }
}
