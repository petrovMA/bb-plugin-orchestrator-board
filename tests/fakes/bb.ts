import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { z } from "zod";
import { BbPort } from "../../src/bb-port.ts";
import type { Thread } from "../../src/bb-port.ts";
import { BoardService } from "../../src/board-service.ts";
import { noWork } from "../../src/orchestrator-port.ts";
import type { Work } from "../../src/orchestrator-port.ts";
import type { BoardStore } from "../../src/store.ts";
import { TrackerProjects } from "../../src/tracker-projects.ts";

export function thread(id: string, override: Partial<Thread> = {}): Thread {
  return {
    ...makeThreadResponse({ id, projectId: "proj_demo", title: `Example ${id}`, status: "idle" }),
    activity: { activeBackgroundAgentCount: 0, activeBackgroundCommandCount: 0, activePlanModeCount: 0, activeWorkflowCount: 0 },
    hasPendingInteraction: false, statusChangedAt: 50_000, ...override,
  } as Thread;
}
export function setup() {
  const contents = new Map<string, unknown>();
  const writes: string[] = [];
  const store: BoardStore = {
    get<Schema extends z.ZodType>(key: string, schema: Schema) { return schema.safeParse(contents.get(key)).data as z.output<Schema> | undefined; },
    set(key, value) { writes.push(key); contents.set(key, JSON.parse(JSON.stringify(value))); },
    atomic(write) { return write(); },
  };
  const threads = new Map<string, Thread>();
  const roles = new Map<string, { role: string; base?: string }>();
  const hints = new Set<string>();
  const workers = new Map<string, Work>();
  const workerThreads = new Map<string, string>();
  const control = {
    time: 100_000, workReads: 0, catalogs: 0, pending: [] as unknown[], brokenWork: false, brokenCatalog: false,
    disabled: false, missing: false, brokenInteractions: false, failPage: -1, skipInPages: new Set<string>(),
    catalog: [{ prefix: "DEMO", name: "Example", linkedBbProjectId: "proj_demo", createdAt: "2025-01-01T00:00:00Z" },
      { prefix: "LAB", name: "Lab", linkedBbProjectId: "proj_demo", createdAt: "2025-02-01T00:00:00Z" }],
  };
  const now = () => control.time;
  const host = createFakePluginHost({ pluginId: "orchestrator-board", sdk: {
    threads: {
      list: ({ offset = 0, threadIds, limit = 100 }) => {
        if (threadIds) return threadIds.map(id => threads.get(id)).filter(Boolean);
        if (offset === control.failPage) throw new Error("unavailable");
        return [...threads.values()].filter(thread => !control.skipInPages.has(thread.id)).slice(Number(offset), Number(offset) + Number(limit));
      },
      experimental_listPluginMetadata: ({ threadIds }) => ({
        threads: threadIds.filter(id => hints.has(id)).map(threadId => ({ threadId, metadata: { role: "orchestrator" } })),
      }),
      interactions: { list: () => {
        if (control.brokenInteractions) throw new Error("unavailable");
        return control.pending;
      } },
      events: { list: () => [] },
    },
    projects: { get: () => ({ name: "Untracked example" }) },
    system: { version: () => ({ currentVersion: "0.52.0" }) },
    plugins: {
      list: () => ({ plugins: control.missing ? [] : [{ id: "orchestrator", enabled: !control.disabled, status: "running" }] }),
      callRpc: ({ input }) => ({ role: "executor", ...roles.get((input as { threadId: string }).threadId), source: null }),
    },
  } });
  const lifecycle = new AbortController();
  const revisions: number[] = [];
  const port = new BbPort(host.bb.sdk, lifecycle.signal, now);
  const create = () => new BoardService({
    bb: port, store, tracker: new TrackerProjects(store, now, lifecycle.signal, async () => {
      control.catalogs++;
      if (control.brokenCatalog) throw new Error("unavailable");
      return { projects: control.catalog };
    }),
    work: () => {
      control.workReads++;
      return control.brokenWork ? { status: "incompatible" } :
        { status: "ok", work: { coordinators: workers, workerThreads: new Map(workerThreads) } };
    },
    now, notify: revision => { revisions.push(revision); }, failed: () => { throw new Error("background failed"); },
  }, 3);
  const boards = [create()];
  const refresh = () => boards.at(-1)!.refresh();
  const restart = () => { boards.at(-1)!.stop(); const next = create(); boards.push(next); return next; };
  function coordinator(id: string, override: Partial<Thread> = {}) {
    const dto = thread(id, override);
    threads.set(id, dto);
    hints.add(id);
    roles.set(id, { role: "orchestrator" });
    workers.set(id, { ...noWork });
    return dto;
  }
  async function dispose() { lifecycle.abort(); for (const board of boards) board.stop(); await host.harness.dispose(); }
  return { control, threads, roles, hints, workers, board: boards[0], host, revisions, coordinator,
    now, refresh, restart, dispose, contents, writes, workerThreads, calls: (name: string) => host.harness.sdk.callsTo(name) };
}
