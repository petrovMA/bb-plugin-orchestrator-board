import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { z } from "zod";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;
export interface BoardStore {
  get<Schema extends z.ZodType>(key: string, schema: Schema): z.output<Schema> | undefined;
  set(key: string, value: unknown): void;
  atomic<T>(write: () => T): T;
}

export class Store implements BoardStore {
  private readonly db: Database;
  constructor(db: Database) { this.db = db; }
  get<Schema extends z.ZodType>(key: string, schema: Schema): z.output<Schema> | undefined {
    const row = this.db.prepare("SELECT value FROM board_kv WHERE key=?").get(key) as { value: string } | undefined;
    if (!row) return undefined;
    try { return schema.safeParse(JSON.parse(row.value)).data; } catch { return undefined; }
  }
  set(key: string, value: unknown) {
    this.db.prepare("INSERT INTO board_kv VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .run(key, JSON.stringify(value));
  }
  atomic<T>(write: () => T) { return this.db.transaction(write)(); }
}
