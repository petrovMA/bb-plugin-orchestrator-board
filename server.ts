import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { BbPort } from "./src/bb-port.ts";
import { rpcContract } from "./src/board-contract.ts";
import { BoardService } from "./src/board-service.ts";
import type { Signal } from "./src/board-service.ts";
import { cli } from "./src/cli.ts";
import { MIGRATIONS } from "./src/migrations.ts";
import { orchestratorWorkReader } from "./src/orchestrator-active-work.ts";
import { descriptors } from "./src/settings.ts";
import { Store } from "./src/store.ts";
import { TrackerProjects } from "./src/tracker-projects.ts";

function untilAbort(signal: AbortSignal) {
  return signal.aborted ? Promise.resolve() :
    new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
}

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define(descriptors);
  const config = await settings.get();
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS);
  const stop = new AbortController();
  const store = new Store(db);
  const board = new BoardService({
    bb: new BbPort(bb.sdk, stop.signal, Date.now), store, tracker: new TrackerProjects(store, Date.now, stop.signal),
    work: orchestratorWorkReader(bb.server), now: Date.now,
    notify(revision, badgeChanged) {
      bb.realtime.publish("board.changed", { revision });
      bb.rpc.experimental_invalidate(badgeChanged ? ["board", "board-badge"] : ["board"]);
    },
    freshened: () => bb.rpc.experimental_invalidate(["board"]),
    failed: () => bb.log.warn("board-refresh-failed"),
  }, config.staleDays);
  settings.onChange(next => board.setDays(next.staleDays));
  bb.cli.register(cli(board));
  bb.rpc.register(rpcContract, { snapshot: () => board.snapshot, badge: () => board.badge,
    refresh: async () => ({ revision: (await board.refresh()).revision }),
    project: input => board.project(input), archive: input => board.archive(input), undoArchive: input => board.undoArchive(input),
    resolve: input => board.resolve(input) });
  bb.rpc.experimental_whileWatched("snapshot", async (_, signal) => {
    if (signal.aborted) return;
    const leave = board.watch();
    try { await untilAbort(signal); }
    finally { leave(); }
  });
  function event(thread: { id: string; parentThreadId: string | null }, signal: Signal = {}) {
    board.event(thread.id, { ...signal, child: thread.parentThreadId !== null });
  }
  bb.events.on("thread.created", ({ thread }) => event(thread));
  bb.events.on("thread.active", ({ thread }) => event(thread, { lifecycle: true }));
  bb.events.on("thread.idle", ({ thread, lastAssistantText }) => event(thread, {
    lifecycle: true, assistant: { at: thread.updatedAt, text: lastAssistantText?.slice(0, 4096) ?? null },
  }));
  bb.events.on("thread.failed", ({ thread }) => event(thread, { lifecycle: true }));
  bb.events.on("thread.archived", ({ thread }) => event(thread));
  bb.events.on("thread.deleted", ({ thread }) => event(thread));
  bb.events.on("thread.unarchived", ({ thread }) => event(thread, { invalidatesRole: true }));
  bb.events.on("experimental_thread.parentChanged", ({ thread }) => event(thread, {
    invalidatesRole: true,
  }));
  bb.events.on("interaction.pending", ({ thread, interaction }) => event(thread, { movementAt: interaction.createdAt }));
  bb.events.on("experimental_thread.events", ({ thread }) => event(thread, { journal: true }));
  bb.background.service("orchestrator-board", {
    async start(signal) {
      board.start();
      try { await untilAbort(signal); }
      finally { stop.abort(); board.stop(); }
    },
  });
  bb.onDispose(() => { stop.abort(); board.stop(); });
}
