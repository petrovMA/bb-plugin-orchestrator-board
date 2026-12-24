import { isDeepStrictEqual } from "node:util";
import { execFile } from "node:child_process";
import { z } from "zod";
import { prefix } from "./board-contract.ts";
import type { Project } from "./board-contract.ts";
import type { BoardStore } from "./store.ts";

const tracker = z.object({
  prefix, name: z.string(), linkedBbProjectId: z.string().nullish(),
  createdAt: z.iso.datetime({ offset: true }),
});
const listing = z.object({ projects: z.array(tracker) });
const catalog = listing.extend({ checkedAt: z.number() });
type Catalog = z.infer<typeof catalog>;
export const samePrefix = (left: string, right: string) => left.toUpperCase() === right.toUpperCase();
export const catalogLifetime = 600_000;
type Load = (signal: AbortSignal) => Promise<unknown>;

export const runCatalog: Load = signal => new Promise((resolve, reject) => {
  execFile(process.env.BB_CLI || "bb", ["tasks", "project", "list", "--json"],
    { timeout: 20_000, maxBuffer: 4 * 1024 * 1024, signal }, (error, output) => {
      if (error) reject(new Error("catalog-unavailable"));
      else try { resolve(JSON.parse(output)); } catch { reject(new Error("catalog-invalid")); }
    });
});

export class TrackerProjects {
  private saved: Catalog | undefined;
  private persisted: Catalog | undefined;
  private loading?: Promise<void>;
  private attemptedAt = -Infinity;
  status = "unread";
  private readonly now: () => number;
  private readonly load: Load;
  private readonly signal: AbortSignal;

  constructor(store: BoardStore, now: () => number, signal: AbortSignal, load = runCatalog) {
    this.persisted = this.saved = store.get("catalog", catalog);
    const checkedAt = store.get("catalogCheckedAt", z.number());
    if (this.saved && checkedAt !== undefined) this.saved = { ...this.saved, checkedAt };
    this.now = now;
    this.signal = signal;
    this.load = load;
    if (this.saved && this.fresh) this.status = "ok";
  }
  get fresh() { return !!this.saved && this.now() - this.saved.checkedAt < catalogLifetime; }
  get lastSuccessAt() { return this.saved?.checkedAt ?? null; }
  get projects() { return this.saved?.projects ?? []; }
  persist(store: BoardStore) {
    if (!this.saved || this.saved === this.persisted) return;
    const current = this.saved;
    store.atomic(() => {
      if (!isDeepStrictEqual(current.projects, this.persisted?.projects)) store.set("catalog", current);
      if (current.checkedAt !== this.persisted?.checkedAt) store.set("catalogCheckedAt", current.checkedAt);
    });
    this.persisted = current;
  }

  async refresh(retryFailed = false) {
    if (this.loading) return this.loading;
    if (this.fresh || this.signal.aborted || (!retryFailed && this.now() - this.attemptedAt < catalogLifetime)) return;
    this.attemptedAt = this.now();
    this.loading = this.read().finally(() => { this.loading = undefined; });
    return this.loading;
  }
  private async read() {
    try {
      const { projects } = listing.parse(await this.load(this.signal));
      projects.sort((left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt) ||
        left.prefix.localeCompare(right.prefix));
      this.saved = { projects, checkedAt: this.now() };
      this.status = "ok";
    } catch (error) { this.status = error instanceof z.ZodError ? "incompatible" : "unavailable"; }
  }
  byPrefix(prefix: string) { return this.projects.find(project => samePrefix(project.prefix, prefix)); }
  all(): Project[] { return this.projects.map(({ prefix, name }) => ({ prefix, name, key: prefix })); }
  pick(bbProjectId: string, name: string | undefined, override: string | undefined) {
    const selected = override && this.byPrefix(override);
    const effective = selected || this.projects.find(project => project.linkedBbProjectId === bbProjectId);
    const project: Project = effective
      ? { key: effective.prefix, prefix: effective.prefix, name: effective.name }
      : { key: `bb:${bbProjectId}`, prefix: null, name: name ?? "Проект BB" };
    return { project, overrideUnavailable: !!override && !selected && !!this.saved };
  }
}
