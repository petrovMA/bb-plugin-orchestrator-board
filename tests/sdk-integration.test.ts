import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import start from "../server.ts";
import { thread } from "./fakes/bb.ts";
import { workDatabase } from "./fakes/work-db.ts";
import { snapshot } from "../src/board-contract.ts";
import type { ArchiveResult } from "../src/board-contract.ts";

test("SDK registers snapshot, settings, CLI and revision-only signals; shutdown closes the service", async context => {
  const { bb, harness } = createFakePluginHost({ pluginId: "orchestrator-board" });
  context.after(() => harness.dispose());
  await start(bb);
  const background = harness.runService("orchestrator-board");
  const cold = snapshot.parse(await harness.callRpc("snapshot", {}));
  assert.equal(cold.complete, false);
  assert.equal(cold.updatedAt, null);
  assert.throws(() => harness.experimental_watchRpc("badge", { input: {} }), /no watch producer/);
  assert.deepEqual(await harness.callRpc("badge", {}), { count: null, stale: true });
  await assert.rejects(harness.callRpc("project", { threadId: "../other", project: "DEMO" }));
  const resolution = { threadId: "thr_demo", lastMovementAt: 1, resolved: true };
  await assert.rejects(harness.callRpc("resolve", { ...resolution, lastMovementAt: -1 }));
  await assert.rejects(harness.callRpc("resolve", { ...resolution, extra: true }));
  await assert.rejects(harness.callRpc("resolve", { threadId: resolution.threadId, resolved: true }));
  assert.deepEqual(await harness.callRpc("resolve", resolution), { ok: false, code: "chat-changed" });
  assert.equal((await harness.runCli(["list", "--column", "unknown"])).exitCode, 1);
  await harness.setSettings({ staleDays: 2 });
  await setImmediate();
  const changed = snapshot.parse(await harness.callRpc("snapshot", {}));
  assert.equal(changed.staleDays, 2);
  assert.equal(harness.sdk.calls.length, 0);
  assert.equal(harness.realtimeSignals.length, 1);
  assert.deepEqual(harness.realtimeSignals[0].payload, { revision: changed.revision });
  background.controller.abort();
  await background.done;
});

test("SDK events wait for the first sweep, then track creation, archive, restoration, parentage and question closure",
  async context => {
    context.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 100_000 });
    const dataDir = mkdtempSync(join(tmpdir(), "board-events-"));
    const catalog = join(dataDir, "catalog");
    writeFileSync(catalog, "#!/bin/sh\nprintf '%s\\n' '{\"projects\":[{\"prefix\":\"DEMO\",\"name\":\"Example\",\"linkedBbProjectId\":\"proj_demo\",\"createdAt\":\"2025-01-01T00:00:00Z\"}]}'\n",
      { mode: 0o700 });
    const previousCli = process.env.BB_CLI;
    process.env.BB_CLI = catalog;
    workDatabase(dataDir).close();

    let dto = thread("thr_events", { status: "active", hasPendingInteraction: true });
    const { bb, harness } = createFakePluginHost({ pluginId: "orchestrator-board", dataDir, sdk: {
      threads: {
        list: ({ threadIds }) => threadIds ? [dto].filter(row => threadIds.includes(row.id))
          : [dto].filter(row => !row.archivedAt && !row.parentThreadId),
        experimental_listPluginMetadata: () => ({ threads: [{ threadId: dto.id, metadata: { role: "orchestrator" } }] }),
        interactions: { list: () => [{ id: "question", status: "pending", createdAt: 99_000, payload: { title: "Example question" } }] },
      },
      plugins: {
        list: () => ({ plugins: [{ id: "orchestrator", enabled: true, status: "running" }] }),
        callRpc: () => ({ role: "orchestrator", source: null }),
      },
    } });
    context.after(async () => {
      await harness.dispose();
      if (previousCli === undefined) delete process.env.BB_CLI;
      else process.env.BB_CLI = previousCli;
      rmSync(dataDir, { recursive: true, force: true });
    });
    await start(bb);
    const eventThread = () => ({ ...makeThreadResponse(), ...dto });
    await harness.emitThreadEvent("thread.created", { thread: eventThread() });
    const read = async () => snapshot.parse(await harness.callRpc("snapshot", {}));
    async function advance(ms: number) {
      context.mock.timers.tick(ms);
      await setImmediate();
    }
    assert.equal((await read()).revision, 0);
    assert.deepEqual((await read()).cards, []);
    const service = harness.runService("orchestrator-board");
    await advance(2_000);
    await harness.callRpc("refresh", {});
    assert.equal((await read()).cards[0].column, "wait");
    assert.deepEqual(await harness.callRpc("badge", {}), { count: 1, stale: false });
    await advance(1);

    dto = { ...dto, hasPendingInteraction: false };
    await harness.emitThreadEvent("experimental_thread.events", { thread: eventThread(), sequence: 1 });
    await advance(2_000);
    assert.equal((await read()).cards[0].column, "work");
    assert.equal((await read()).cards[0].columnSince, Date.now());

    dto = { ...dto, archivedAt: Date.now() };
    await harness.emitThreadEvent("thread.archived", { thread: eventThread() });
    await advance(2_000);
    assert.deepEqual((await read()).cards, []);
    assert.deepEqual(await harness.callRpc("badge", {}), { count: 0, stale: false });
    dto = { ...dto, archivedAt: null };
    await harness.emitThreadEvent("thread.unarchived", { thread: eventThread() });
    await advance(2_000);
    assert.equal((await read()).cards[0].threadId, dto.id);
    dto = { ...dto, parentThreadId: "thr_parent" };
    await harness.emitThreadEvent("experimental_thread.parentChanged", { thread: eventThread(), previousParentThreadId: null });
    await advance(2_000);
    assert.deepEqual((await read()).cards, []);
    dto = { ...dto, parentThreadId: null };
    await harness.emitThreadEvent("experimental_thread.parentChanged", { thread: eventThread(), previousParentThreadId: "thr_parent" });
    await advance(2_000);
    assert.equal((await read()).cards[0].threadId, dto.id);
    const late = thread("thr_created_late", { status: "active" });
    dto = late;
    await harness.emitThreadEvent("thread.created", { thread: eventThread() });
    await advance(2_000);
    assert.ok((await read()).cards.some(card => card.threadId === late.id));

    harness.sdk.stub("threads.experimental_listCascade", () => ({
      threads: [{ threadId: dto.id, cascadeThreadIds: [] }],
    }));
    harness.sdk.stub("threads.archive", () => {
      dto = { ...dto, archivedAt: Date.now() };
      return { ok: true, archivedThreadIds: [dto.id] };
    });
    harness.sdk.stub("threads.unarchive", () => {
      dto = { ...dto, archivedAt: null };
      return { ok: true, progress: "complete" };
    });
    const warning = await harness.callRpc("archive", { threadId: dto.id }) as ArchiveResult;
    assert.equal(warning.status, "confirm");
    const archived = await harness.callRpc("archive", {
      threadId: dto.id, confirmation: warning.confirmation,
    }) as ArchiveResult;
    assert.equal(archived.status, "archived");
    assert.ok(!(await read()).cards.some(card => card.threadId === late.id));
    assert.deepEqual(await harness.callRpc("undoArchive", { threadId: dto.id, undo: archived.undo }), {
      status: "restored", failed: 0, remainingMs: 0,
    });
    await advance(2_000);
    assert.equal((await read()).cards.find(card => card.threadId === late.id)?.column, "work");
    service.controller.abort();
    await service.done;
  });
