import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate, setTimeout } from "node:timers/promises";
import type { Thread } from "../src/bb-port.ts";
import { setup, thread } from "./fakes/bb.ts";

function archiveFixture() {
  const fixture = setup();
  const root = fixture.coordinator("thr_demo_root");
  const owner = thread("thr_demo_owner", { parentThreadId: root.id });
  const child = thread("thr_demo_child", { parentThreadId: owner.id });
  const order = [child.id, owner.id, root.id];
  fixture.threads.set(owner.id, owner);
  fixture.threads.set(child.id, child);
  const sdk = fixture.host.harness.sdk;
  sdk.stub("threads.experimental_listCascade", () => ({
    threads: [{ threadId: root.id, cascadeThreadIds: [child.id, owner.id] }],
  }));
  function archiveAll() {
    for (const id of order) fixture.threads.set(id, { ...fixture.threads.get(id)!, archivedAt: fixture.now() });
    return { ok: true, archivedThreadIds: order };
  }
  sdk.stub("threads.archive", archiveAll);
  return { ...fixture, root, owner, child, sdk, archiveAll };
}

test("idle archive is explicit and serialized; undo restores owners first and retries failed chats", async context => {
  const fixture = archiveFixture();
  context.after(fixture.dispose);
  const { board, root, owner, child, sdk } = fixture;
  await fixture.refresh();
  assert.equal(fixture.calls("threads.archive").length, 0);
  const [first, second] = await Promise.all([
    board.archive({ threadId: root.id }), board.archive({ threadId: root.id }),
  ]);
  assert.equal(first.status, "archived");
  assert.deepEqual(second, { status: "error", code: "not-open" });
  assert.equal(fixture.calls("threads.archive").length, 1);
  assert.equal(board.snapshot.cards.length, 0);
  assert.deepEqual(board.badge, { count: 0, stale: false });
  assert.equal(first.remainingMs, 10_000);

  let blocked = true;
  sdk.stub("threads.unarchive", ({ threadId }: { threadId: string }) => {
    if (threadId === child.id && blocked) {
      fixture.control.time += 2_000;
      throw new Error("unavailable");
    }
    fixture.threads.set(threadId, { ...fixture.threads.get(threadId)!, archivedAt: null });
    return { ok: true, progress: "complete" };
  });
  const undo = { threadId: root.id, undo: first.undo };
  assert.deepEqual(await Promise.all([board.undoArchive(undo), board.undoArchive(undo)]),
    [{ status: "restored", failed: 1, remainingMs: 8_000 }, { status: "expired" }]);
  assert.deepEqual(await board.archive({ threadId: root.id }), { status: "error", code: "restore-pending" });
  blocked = false;
  assert.deepEqual(await board.undoArchive(undo), { status: "restored", failed: 0, remainingMs: 0 });
  assert.deepEqual(await board.undoArchive(undo), { status: "expired" });
  assert.deepEqual(fixture.calls("threads.unarchive").map(([args]) => (args as { threadId: string }).threadId),
    [root.id, owner.id, child.id, child.id]);
  assert.equal((await fixture.refresh()).cards[0].threadId, root.id);
});

test("fresh archive inspection requires confirmation for active work and asks again when the risk grows", async context => {
  const fixture = archiveFixture();
  context.after(fixture.dispose);
  const { board, root, child } = fixture;
  await fixture.refresh();
  fixture.threads.set(child.id, { ...child, status: "active" });
  const active = await board.archive({ threadId: root.id });
  assert.equal(active.status, "confirm");
  assert.equal(active.active, true);
  assert.equal(active.unknown, false);

  fixture.control.brokenWork = true;
  const unknown = await board.archive({ threadId: root.id, confirmation: active.confirmation });
  assert.equal(unknown.status, "confirm");
  assert.equal(unknown.active, true);
  assert.equal(unknown.unknown, true);
  assert.notEqual(unknown.confirmation, active.confirmation);
  assert.equal(fixture.calls("threads.archive").length, 0);

  const result = await board.archive({ threadId: root.id, confirmation: unknown.confirmation });
  assert.equal(result.status, "archived");
  fixture.control.time += result.remainingMs;
  assert.deepEqual(await board.undoArchive({ threadId: root.id, undo: result.undo }), { status: "expired" });
  assert.equal(fixture.calls("threads.unarchive").length, 0);
});

test("archive and undo preserve the board resolution after reconciliation and restart", async context => {
  const fixture = archiveFixture();
  context.after(fixture.dispose);
  const { board, root, sdk } = fixture;
  fixture.workers.set(root.id, { active: true, agents: 1, movementAt: fixture.now(), untimed: ["helper:1"] });
  await fixture.refresh();
  fixture.workers.delete(root.id);
  const finished = (await fixture.refresh()).cards[0].lastMovementAt;
  fixture.control.time += 30_000;
  const waiting = (await fixture.refresh()).cards[0];
  assert.equal(waiting.lastMovementAt, finished);
  assert.ok(finished > root.statusChangedAt);
  const marked = await board.resolve({ threadId: root.id, lastMovementAt: finished, resolved: true });
  assert.equal(marked.ok, true);
  const archived = await board.archive({ threadId: root.id });
  assert.equal(archived.status, "archived");
  assert.equal(board.snapshot.waitResolvedCount, 0);
  sdk.stub("threads.unarchive", ({ threadId }: { threadId: string }) => {
    fixture.threads.set(threadId, { ...fixture.threads.get(threadId)!, archivedAt: null });
    return { ok: true, progress: "complete" };
  });
  await board.undoArchive({ threadId: root.id, undo: archived.undo });
  assert.equal(board.snapshot.waitResolvedCount, 1);
  assert.equal((await fixture.refresh()).waitResolvedCount, 1);
  const second = await board.archive({ threadId: root.id });
  assert.equal(second.status, "archived");
  fixture.restart();
  fixture.threads.set(root.id, { ...root, archivedAt: null });
  const restored = await fixture.refresh();
  assert.deepEqual(restored.cards[0].resolution, marked.resolution);
  assert.equal(restored.cards[0].lastMovementAt, finished);
});

test("root agent and unreadable cascade each require server confirmation", async context => {
  const fixture = archiveFixture();
  context.after(fixture.dispose);
  await fixture.refresh();
  fixture.workers.set(fixture.root.id, { active: true, agents: 1, movementAt: fixture.now() });
  const active = await fixture.board.archive({ threadId: fixture.root.id });
  assert.equal(active.status, "confirm");
  assert.equal(active.active, true);
  fixture.sdk.stub("threads.experimental_listCascade", () => { throw new Error("unavailable"); });
  const unknown = await fixture.board.archive({ threadId: fixture.root.id, confirmation: active.confirmation });
  assert.equal(unknown.status, "confirm");
  assert.equal(unknown.unknown, true);
  assert.equal(fixture.calls("threads.archive").length, 0);
});

test("ambiguous archive of an open root remains unverified", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const fixture = archiveFixture();
  context.after(fixture.dispose);
  await fixture.refresh();
  fixture.sdk.stub("threads.archive", () => {
    throw new Error("lost response");
  });
  assert.deepEqual(await fixture.board.archive({ threadId: fixture.root.id }), { status: "error", code: "archive-unverified" });
  fixture.control.time += 2_000;
  context.mock.timers.tick(2_000);
  await setImmediate();
  assert.equal(fixture.board.snapshot.cards.length, 1);
  assert.equal(fixture.calls("threads.archive").length, 1);
});

test("ambiguous archive offers undo from preflight and ambiguous undo checks the actual thread", async context => {
  const fixture = archiveFixture();
  context.after(fixture.dispose);
  const { root, owner, child, sdk, board, threads } = fixture;
  await fixture.refresh();
  sdk.stub("threads.archive", () => {
    fixture.archiveAll();
    fixture.control.time += 12_000;
    throw new Error("lost response");
  });
  sdk.stub("threads.unarchive", ({ threadId }: { threadId: string }) => {
    threads.set(threadId, { ...threads.get(threadId)!, archivedAt: null });
    throw new Error("lost response");
  });
  const result = await board.archive({ threadId: root.id });
  assert.equal(result.status, "archived");
  assert.equal(result.cascadeUncertain, true);
  assert.equal(result.remainingMs, 10_000);
  assert.equal(board.snapshot.cards.length, 0);
  assert.deepEqual(await board.undoArchive({ threadId: root.id, undo: result.undo }),
    { status: "restored", failed: 0, remainingMs: 0 });
  assert.deepEqual(fixture.calls("threads.unarchive").map(([args]) => (args as { threadId: string }).threadId),
    [root.id, owner.id, child.id]);
});

test("SDK archive and undo accept replies after 12 seconds", { timeout: 35_000 }, async context => {
  const fixture = archiveFixture();
  context.after(fixture.dispose);
  const { root, sdk, threads, board } = fixture;
  await fixture.refresh();
  sdk.stub("threads.archive", async ({ signal }: { signal: AbortSignal }) => {
    await setTimeout(12_000, undefined, { signal });
    fixture.control.time += 12_000;
    threads.set(root.id, { ...root, archivedAt: fixture.now() });
    return { ok: true, archivedThreadIds: [root.id] };
  });
  sdk.stub("threads.unarchive", async ({ signal }: { signal: AbortSignal }) => {
    await setTimeout(12_000, undefined, { signal });
    fixture.control.time += 12_000;
    threads.set(root.id, root);
    return { ok: true };
  });
  const result = await board.archive({ threadId: root.id });
  assert.equal(result.status, "archived");
  assert.equal(result.cascadeUncertain, false);
  assert.equal(result.remainingMs, 10_000);
  assert.deepEqual(await board.undoArchive({ threadId: root.id, undo: result.undo }),
    { status: "restored", failed: 0, remainingMs: 0 });
});

test("stopping the plugin aborts the SDK archive wait", { timeout: 3_000 }, async () => {
  const fixture = archiveFixture();
  const { root, sdk, board } = fixture;
  await fixture.refresh();
  let started!: () => void;
  const archiving = new Promise<void>(resolve => { started = resolve; });
  sdk.stub("threads.archive", async ({ signal }: { signal: AbortSignal }) => {
    started();
    await setTimeout(12_000, undefined, { signal });
    throw new Error("expected cancellation");
  });
  const result = board.archive({ threadId: root.id });
  await archiving;
  await fixture.dispose();
  assert.deepEqual(await result, { status: "error", code: "stopped" });
});

test("undo commits before an unfinished sweep and the old sweep keeps the restored card", { timeout: 3_000 }, async context => {
  const fixture = archiveFixture();
  const { root, threads, sdk, board } = fixture;
  const next = fixture.coordinator("thr_demo_next");
  await fixture.refresh();
  const archived = await board.archive({ threadId: root.id });
  assert.equal(archived.status, "archived");

  let finish!: (rows: Thread[]) => void;
  let started!: () => void;
  const reading = new Promise<void>(resolve => { started = resolve; });
  const page = new Promise<Thread[]>(resolve => { finish = resolve; });
  const olderRows = [threads.get(root.id)!, { ...next, title: "Заголовок после сверки" }];
  context.after(async () => { finish(olderRows); await fixture.dispose(); });
  sdk.stub("threads.list", () => { started(); return page; });
  sdk.stub("threads.unarchive", ({ threadId }: { threadId: string }) => {
    threads.set(threadId, { ...threads.get(threadId)!, archivedAt: null });
    return { ok: true };
  });
  const sweep = fixture.refresh();
  await reading;
  assert.deepEqual(await board.undoArchive({ threadId: root.id, undo: archived.undo }),
    { status: "restored", failed: 0, remainingMs: 0 });
  assert.ok(board.snapshot.cards.some(card => card.threadId === root.id));

  finish(olderRows);
  const updated = await sweep;
  assert.equal(updated.cards.find(card => card.threadId === next.id)?.title, "Заголовок после сверки");
  assert.ok(updated.cards.some(card => card.threadId === root.id));
});

test("undo of one chat finishes while another chat is still archiving", { timeout: 3_000 }, async context => {
  const fixture = archiveFixture();
  const { root, threads, sdk, board } = fixture;
  const next = fixture.coordinator("thr_demo_next");
  await fixture.refresh();
  const archived = await board.archive({ threadId: root.id });
  assert.equal(archived.status, "archived");
  sdk.stub("threads.experimental_listCascade", () => ({ threads: [{ threadId: next.id, cascadeThreadIds: [] }] }));
  let finish!: () => void;
  let started!: () => void;
  const archiving = new Promise<void>(resolve => { started = resolve; });
  const pending = new Promise<void>(resolve => { finish = resolve; });
  context.after(async () => { finish(); await fixture.dispose(); });
  sdk.stub("threads.archive", async () => {
    started();
    await pending;
    threads.set(next.id, { ...next, archivedAt: fixture.now() });
    return { ok: true, archivedThreadIds: [next.id] };
  });
  sdk.stub("threads.unarchive", ({ threadId }: { threadId: string }) => {
    threads.set(threadId, { ...threads.get(threadId)!, archivedAt: null });
    return { ok: true };
  });
  const second = board.archive({ threadId: next.id });
  await archiving;
  assert.deepEqual(await board.undoArchive({ threadId: root.id, undo: archived.undo }),
    { status: "restored", failed: 0, remainingMs: 0 });
  assert.ok(board.snapshot.cards.some(card => card.threadId === root.id));
  finish();
  assert.equal((await second).status, "archived");
  assert.ok(board.snapshot.cards.some(card => card.threadId === root.id));
});
