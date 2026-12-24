import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { PLUGIN_CLI_OUTPUT_MAX_BYTES } from "@get-bb/plugin-sdk";
import { cli } from "../src/cli.ts";
import { day } from "../src/rules.ts";
import { setup, thread } from "./fakes/bb.ts";

test("pending beats resolving, status and unavailable SQLite; failures preserve prior age across reload", async context => {
  const fixture = setup();
  context.after(fixture.dispose);
  const dto = fixture.coordinator("thr_demo", { hasPendingInteraction: true, status: "error" });
  const resolving = { id: "request-resolving", status: "resolving", createdAt: 80_000 };
  fixture.control.pending = [resolving, {
    id: "request-pending", status: "pending", createdAt: 81_000, payload: { questions: [{ prompt: "<example>" }] },
  }];
  fixture.control.brokenWork = true;
  const waiting = (await fixture.refresh()).cards[0];
  assert.equal(waiting.column, "wait");
  assert.equal(waiting.preview, "<example>");
  assert.equal(waiting.pendingCount, 1);
  assert.equal(waiting.activeAgentCount, null);
  const restarted = fixture.restart();
  fixture.control.pending = [resolving];
  const stale = (await fixture.refresh()).cards[0];
  assert.equal(stale.column, "wait");
  assert.equal(stale.columnSince, waiting.columnSince);
  assert.equal(stale.stale, true);
  fixture.control.brokenWork = false;
  assert.equal((await fixture.refresh()).cards[0].column, "pause");
  fixture.control.brokenInteractions = true;
  fixture.threads.set(dto.id, { ...dto, status: "active" });
  assert.equal((await fixture.refresh()).cards[0].column, "pause");
  const reads = fixture.calls("threads.interactions.list").length;
  fixture.threads.set(dto.id, { ...dto, status: "active", hasPendingInteraction: false });
  assert.equal((await fixture.refresh()).cards[0].column, "work");
  assert.equal(fixture.calls("threads.interactions.list").length, reads);
  assert.equal(restarted.snapshot.complete, true);
});

test("timer rereads DTO and work, BB command ignored and workflow is not an agent", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const fixture = setup();
  context.after(fixture.dispose);
  const dto = fixture.coordinator("thr_demo", { statusChangedAt: fixture.now() });
  assert.equal((await fixture.refresh()).cards[0].grace, true);
  fixture.control.time += 30_000;
  fixture.workers.set(dto.id, { active: true, agents: 1, movementAt: fixture.now() });
  context.mock.timers.tick(30_000);
  await setImmediate();
  assert.equal(fixture.control.workReads, 2);
  assert.equal(fixture.board.snapshot.cards[0].activeAgentCount, 1);
  assert.ok(fixture.calls("threads.list").some(([raw]) => (raw as { threadIds?: string[] }).threadIds?.includes(dto.id)));
  fixture.workers.delete(dto.id);
  fixture.threads.set(dto.id, { ...dto,
    activity: { ...dto.activity, activeBackgroundCommandCount: 1, activeWorkflowCount: 1, activeBackgroundAgentCount: 2 },
  });
  const workflow = (await fixture.refresh()).cards[0];
  assert.equal(workflow.column, "work");
  assert.equal(workflow.activeAgentCount, 2);
  fixture.threads.set(dto.id, { ...dto, activity: { ...dto.activity, activeBackgroundCommandCount: 1 } });
  const settling = (await fixture.refresh()).cards[0];
  assert.equal(settling.grace, true);
  fixture.control.time += 30_000;
  const waiting = (await fixture.refresh()).cards[0];
  assert.equal(waiting.column, "wait");
  assert.equal(waiting.columnSince, fixture.now() - 30_000);
});

test("root membership, role loss on metadata change, role package and address confirmation", async context => {
  const fixture = setup();
  context.after(fixture.dispose);
  const dto = fixture.coordinator("thr_demo");
  fixture.hints.add(dto.id);
  fixture.coordinator("thr_pack", { projectId: "proj_other" });
  fixture.roles.set("thr_pack", { role: "example-package", base: "orchestrator" });
  fixture.coordinator("thr_child", { parentThreadId: dto.id });
  fixture.coordinator("thr_archived", { archivedAt: 40 });
  fixture.coordinator("thr_deleted", { deletedAt: 40 });
  fixture.threads.set("thr_ordinary", thread("thr_ordinary"));
  assert.deepEqual((await fixture.refresh()).cards.map(card => card.threadId), [dto.id, "thr_pack"]);
  fixture.control.skipInPages.add(dto.id);
  assert.ok((await fixture.refresh()).cards.some(card => card.threadId === dto.id));
  fixture.hints.delete(dto.id);
  fixture.roles.delete(dto.id);
  assert.ok(!(await fixture.refresh()).cards.some(card => card.threadId === dto.id));
  fixture.control.failPage = 0;
  assert.ok((await fixture.refresh()).cards.some(card => card.threadId === "thr_pack" && card.stale));
  fixture.control.failPage = -1;
  fixture.threads.delete("thr_pack");
  assert.equal((await fixture.refresh()).cards.length, 0);
  fixture.roles.set("thr_ordinary", { role: "orchestrator" });
  fixture.hints.add("thr_ordinary");
  assert.equal((await fixture.refresh()).cards[0].threadId, "thr_ordinary");
});

test("cursor resumes after two pages and a tied successful completion cancels the pause", async context => {
  const fixture = setup();
  context.after(fixture.dispose);
  const dto = fixture.coordinator("thr_demo");
  const wait = (await fixture.refresh()).cards[0];
  fixture.workers.set(dto.id, { active: false, agents: 0, movementAt: 60_000,
    stopped: { id: 1, at: 60_000, reason: "Лимит" } });
  fixture.host.harness.sdk.stub("threads.events.list", ({ beforeSeq }: { beforeSeq?: number }) => {
    if (Number(beforeSeq) === 101) throw new Error("history unavailable");
    const start = Number(beforeSeq ?? 201) - 1;
    return Array.from({ length: 50 }, (_, index) => ({
      type: "turn/completed", seq: start - index, createdAt: 60_001, data: { status: "failed" },
    }));
  });
  const incomplete = (await fixture.refresh()).cards[0];
  assert.equal(incomplete.stale, true);
  assert.equal(incomplete.columnSince, wait.columnSince);
  assert.equal(fixture.calls("threads.events.list").length, 2);
  await fixture.refresh();
  assert.equal(fixture.calls("threads.events.list").length, 3);
  fixture.host.harness.sdk.stub("threads.events.list", () => [
    { type: "turn/completed", seq: 100, createdAt: 60_000, data: { status: "completed" } },
  ]);
  assert.equal((await fixture.refresh()).cards[0].column, "wait");
  assert.deepEqual((fixture.calls("threads.events.list")[0][0] as { types: string[] }).types, ["turn/completed"]);
  fixture.workers.set(dto.id, { active: false, agents: 0, movementAt: 60_002,
    stopped: { id: 2, at: 60_002, reason: "Сбой исполнителя" } });
  assert.equal((await fixture.refresh()).cards[0].reason, "Сбой исполнителя");
});

test("project override, filtered counts, settings, CLI rejection and unavailable catalog", async context => {
  const fixture = setup();
  context.after(fixture.dispose);
  fixture.control.time = 10 * day;
  const old = fixture.coordinator("thr_old", { statusChangedAt: 6 * day });
  fixture.coordinator("thr_edge", { statusChangedAt: 7 * day });
  fixture.coordinator("thr_request", { statusChangedAt: 6 * day, hasPendingInteraction: true });
  fixture.control.pending = [{ status: "pending", id: "request", createdAt: 6 * day, payload: { title: "Not in CLI" } }];
  const current = await fixture.refresh();
  assert.equal(current.waitVisibleCount, 2);
  assert.equal(current.waitCollapsedCount, 1);
  assert.equal(current.cards[0].threadId, "thr_request");
  const registration = cli(fixture.board, fixture.now);
  const run = (args: string[]) => registration.run(args, {} as Parameters<typeof registration.run>[1]);
  assert.equal((await run(["list", "--column", "oops"])).exitCode, 1);
  assert.equal((await run(["list", "--unknown"])).exitCode, 1);
  assert.equal((await run(["project", old.id, "unknown"])).exitCode, 1);
  assert.equal((await run(["project", old.id, "lab"])).exitCode, 0);
  const listing = await run(["list", "--project", "lab", "--column", "wait", "--json"]);
  const body = JSON.parse(listing.stdout!);
  assert.equal(body.waitCollapsedCount, 1);
  assert.equal(body.waitVisibleCount, 0);
  assert.equal(body.cards[0].bbProjectId, "proj_demo");
  assert.doesNotMatch((await run(["list", "--json"])).stdout!, /preview|Not in CLI/);
  fixture.board.setDays(1);
  await setImmediate();
  assert.equal(fixture.board.snapshot.waitVisibleCount, 1);
  assert.equal(fixture.control.catalogs, 1);
  assert.equal((await run(["doctor"])).exitCode, 0);
  const restored = fixture.restart();
  assert.equal(restored.snapshot.cards.find(card => card.threadId === old.id)?.project.prefix, "LAB");
  fixture.control.time += 600_000;
  fixture.control.brokenCatalog = true;
  assert.equal((await fixture.refresh()).cards.find(card => card.threadId === old.id)?.project.prefix, "LAB");
  assert.deepEqual(await restored.project({ threadId: old.id, project: "DEMO" }), { ok: false, code: "catalog-unavailable" });
  assert.equal((await restored.project({ threadId: old.id, project: "auto" })).ok, true);
});

test("728 roots: warm sweep uses exactly the 13 core reads, no CLI or role calls", async context => {
  const fixture = setup();
  context.after(fixture.dispose);
  for (let index = 0; index < 728; index++) {
    const id = `thr_demo_${index}`;
    if (index < 58) { fixture.coordinator(id); fixture.hints.add(id); }
    else fixture.threads.set(id, thread(id));
  }
  const simultaneous = [fixture.refresh(), fixture.refresh()];
  assert.equal(simultaneous[0], simultaneous[1]);
  assert.equal((await simultaneous[0]).complete, true);
  assert.equal(fixture.calls("plugins.callRpc").length, 58);
  const before = fixture.host.harness.sdk.calls.length;
  const final = await fixture.refresh();
  assert.equal(final.complete, true);
  assert.equal(final.cards.length, 58);
  assert.equal(fixture.host.harness.sdk.calls.length - before, 13);
  assert.equal(fixture.control.catalogs, 1);
});

test("events during an in-flight sweep are applied on the next pass", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const fixture = setup();
  context.after(fixture.dispose);
  const dto = fixture.coordinator("thr_demo");
  await fixture.refresh();
  let release!: () => void;
  const paused = new Promise<void>(resolve => { release = resolve; });
  let first = true;
  fixture.host.harness.sdk.stub("threads.list", async ({ threadIds }: { threadIds?: string[] }) => {
    if (threadIds) return threadIds.map(id => fixture.threads.get(id)).filter(Boolean);
    if (!first) return [...fixture.threads.values()];
    first = false;
    await paused;
    return [dto];
  });
  const refresh = fixture.refresh();
  await setImmediate();
  fixture.threads.set(dto.id, { ...dto, status: "active", statusChangedAt: fixture.now() });
  fixture.board.event(dto.id, { lifecycle: true });
  assert.equal(fixture.board.snapshot.cards[0].column, "wait");
  release();
  assert.equal((await refresh).cards[0].column, "wait");
  fixture.control.time += 2_000;
  context.mock.timers.tick(2_000);
  await setImmediate();
  assert.equal(fixture.board.snapshot.cards[0].column, "work");
  fixture.threads.delete(dto.id);
  fixture.board.event(dto.id);
  fixture.control.time += 2_000;
  context.mock.timers.tick(2_000);
  await setImmediate();
  assert.equal(fixture.board.snapshot.cards.length, 0);
});

test("fast sweep finishes when the last watch leaves", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const fixture = setup();
  context.after(fixture.dispose);
  fixture.coordinator("thr_demo");
  const leaveFirst = fixture.board.watch();
  const leaveSecond = fixture.board.watch();
  await setImmediate();
  assert.equal(fixture.control.workReads, 1);
  leaveFirst();
  fixture.control.time += 60_000;
  context.mock.timers.tick(60_000);
  await setImmediate();
  assert.equal(fixture.control.workReads, 2);
  leaveSecond();
  fixture.control.time += 60_000;
  context.mock.timers.tick(60_000);
  await setImmediate();
  assert.equal(fixture.control.workReads, 2);
  fixture.control.time += 840_000;
  context.mock.timers.tick(840_000);
  await setImmediate();
  assert.equal(fixture.control.workReads, 3);
});

test("confirmed missing override falls back and returns when the prefix reappears", async context => {
  const fixture = setup();
  context.after(fixture.dispose);
  const dto = fixture.coordinator("thr_demo");
  await fixture.refresh();
  assert.equal((await fixture.board.project({ threadId: dto.id, project: "LAB" })).ok, true);
  const lab = fixture.control.catalog.pop()!;
  fixture.control.time += 600_000;
  let card = (await fixture.refresh()).cards[0];
  assert.equal(card.project.prefix, "DEMO");
  assert.equal(card.overrideUnavailable, true);
  fixture.control.catalog.push(lab);
  fixture.control.time += 600_000;
  card = (await fixture.refresh()).cards[0];
  assert.equal(card.project.prefix, "LAB");
  assert.equal(card.overrideUnavailable, false);
});

test("CLI distinguishes healthy empty, incomplete empty and output beyond the SDK limit", async context => {
  const fixture = setup();
  context.after(fixture.dispose);
  const registration = cli(fixture.board, fixture.now);
  const run = (args: string[]) => registration.run(args, {} as Parameters<typeof registration.run>[1]);
  fixture.control.brokenWork = true;
  assert.equal((await run(["list", "--json"])).exitCode, 1);
  assert.equal((await run(["doctor"])).exitCode, 1);
  fixture.control.brokenWork = false;
  await fixture.refresh();
  assert.equal((await run(["list", "--project", "DEMO"])).exitCode, 0);
  fixture.coordinator("thr_demo");
  const current = await fixture.refresh();
  const title = "x".repeat(1024 * 1024);
  const card = { ...current.cards[0], title };
  const cards = Array(Math.ceil(PLUGIN_CLI_OUTPUT_MAX_BYTES / title.length)).fill(card);
  const oversized = await cli({
    list: async () => ({ ...current, cards }),
    project: input => fixture.board.project(input), doctor: () => fixture.board.doctor(),
  }, fixture.now).run(["list", "--json"], {} as Parameters<typeof registration.run>[1]);
  assert.equal(oversized.exitCode, 1);
  assert.equal(JSON.parse(oversized.stdout!).code, "output-too-large");
});

test("journal traffic without viewers does no reads, writes or revisions", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const fixture = setup();
  context.after(fixture.dispose);
  const active = fixture.coordinator("thr_active", { status: "active" });
  for (let index = 1; index < 58; index++) fixture.coordinator(`thr_demo_${index}`);
  for (const id of ["thr_worker_one", "thr_worker_two"]) fixture.workerThreads.set(id, active.id);
  await fixture.refresh();
  const before = [fixture.control.workReads, fixture.host.harness.sdk.calls.length, fixture.revisions.length, fixture.writes.length];
  for (let second = 0; second < 60; second++) {
    for (const id of [active.id, ...fixture.workerThreads.keys()]) fixture.board.event(id, { journal: true });
    fixture.control.time += 1_000;
    context.mock.timers.tick(1_000);
    await setImmediate();
  }
  assert.deepEqual([fixture.control.workReads, fixture.host.harness.sdk.calls.length, fixture.revisions.length, fixture.writes.length], before);
});

test("six hours of unwatched reconciliation keep 728 roots classified without advancing the revision", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const fixture = setup();
  context.after(fixture.dispose);
  for (let index = 0; index < 728; index++) {
    const id = `thr_demo_${index}`;
    if (index < 58) fixture.coordinator(id);
    else fixture.threads.set(id, thread(id));
  }
  async function advance(ms: number) {
    fixture.control.time += ms;
    context.mock.timers.tick(ms);
    await setImmediate();
  }
  fixture.board.start();
  await advance(2_000);
  assert.equal(fixture.board.snapshot.complete, true);
  assert.equal(fixture.calls("plugins.callRpc").length, 58);
  const revision = fixture.board.snapshot.revision;
  for (let quarter = 0; quarter < 24; quarter++) {
    await advance(900_000);
    assert.equal(fixture.board.snapshot.complete, true);
    assert.equal(fixture.board.snapshot.lastCompleteAt, fixture.now());
    assert.equal(fixture.board.snapshot.updatedAt, fixture.now());
    assert.equal(fixture.board.snapshot.revision, revision);
  }
  assert.equal(fixture.control.workReads, 25);
  assert.equal(fixture.writes.filter(key => key === "state").length, 1);
  assert.equal(fixture.writes.filter(key => key === "catalog").length, 1);
  assert.equal(fixture.restart().snapshot.lastCompleteAt, fixture.now());
});

test("more than 100 marked candidates resume role checks in one minute", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const fixture = setup();
  context.after(fixture.dispose);
  for (let index = 0; index < 101; index++) fixture.coordinator(`thr_marked_${index}`);
  assert.equal((await fixture.refresh()).complete, false);
  assert.equal(fixture.calls("plugins.callRpc").length, 100);
  fixture.control.time += 60_000;
  context.mock.timers.tick(60_000);
  await setImmediate();
  assert.equal(fixture.board.snapshot.complete, true);
  assert.equal(fixture.calls("plugins.callRpc").length, 101);
});

test("column age follows closing a question, starting a delegation and a missed turn", async context => {
  const fixture = setup();
  context.after(fixture.dispose);
  const active = fixture.coordinator("thr_active", { status: "active", hasPendingInteraction: true });
  const waiting = fixture.coordinator("thr_waiting");
  fixture.control.pending = [{ status: "pending", id: "question", createdAt: 80_000 }];
  await fixture.refresh();
  fixture.control.time += 5_000;
  fixture.threads.set(active.id, { ...active, hasPendingInteraction: false });
  fixture.workers.set(waiting.id, { active: true, agents: 1, startedAt: 101_000, movementAt: 103_000 });
  let current = await fixture.refresh();
  assert.equal(current.cards.find(card => card.threadId === active.id)?.columnSince, 105_000, "closed question");
  assert.equal(current.cards.find(card => card.threadId === waiting.id)?.columnSince, 101_000, "new delegation");
  fixture.control.time += 10_000;
  fixture.threads.set(active.id, { ...active, hasPendingInteraction: false, statusChangedAt: 112_000 });
  current = await fixture.refresh();
  assert.equal(current.cards.find(card => card.threadId === active.id)?.columnSince, 112_000, "missed turn");
  fixture.control.brokenWork = true;
  fixture.threads.set(active.id, { ...active, hasPendingInteraction: false, statusChangedAt: 114_000 });
  current = await fixture.refresh();
  assert.equal(current.cards.find(card => card.threadId === active.id)?.columnSince, 112_000, "stale facts");
  fixture.control.brokenWork = false;
  assert.equal((await fixture.refresh()).cards.find(card => card.threadId === active.id)?.columnSince, 114_000);
});

test("idle grace reads a delayed delegation and later addresses its coordinator only", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const fixture = setup();
  context.after(fixture.dispose);
  const coordinator = fixture.coordinator("thr_dispatch", { status: "active" });
  fixture.coordinator("thr_other");
  await fixture.refresh();
  async function advance(ms: number) {
    fixture.control.time += ms;
    context.mock.timers.tick(ms);
    await setImmediate();
  }
  fixture.threads.set(coordinator.id, { ...coordinator, status: "idle", statusChangedAt: fixture.now() });
  fixture.board.event(coordinator.id, { lifecycle: true });
  await advance(2_000);
  assert.equal(fixture.board.snapshot.cards.find(card => card.threadId === coordinator.id)?.grace, true);
  fixture.workers.set(coordinator.id, { active: true, agents: 1, startedAt: fixture.now(), movementAt: fixture.now() });
  fixture.workerThreads.set("thr_delayed", coordinator.id);
  await advance(28_000);
  assert.equal(fixture.board.snapshot.cards.find(card => card.threadId === coordinator.id)?.activeAgentCount, 1);
  const before = fixture.calls("threads.list").length;
  fixture.board.event("thr_delayed", { lifecycle: true });
  await advance(2_000);
  assert.deepEqual(fixture.calls("threads.list").slice(before).map(([args]) =>
    (args as { threadIds?: string[] }).threadIds), [[coordinator.id]]);
});

test("failed grace checks back off and startup restores the timer", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const fixture = setup();
  context.after(fixture.dispose);
  const dto = fixture.coordinator("thr_grace", { statusChangedAt: fixture.now() });
  await fixture.refresh();
  async function advance(ms: number) {
    fixture.control.time += ms;
    context.mock.timers.tick(ms);
    await setImmediate();
  }
  fixture.control.brokenWork = true;
  await advance(30_000);
  assert.equal(fixture.board.snapshot.cards[0].column, "work");
  assert.equal(fixture.board.snapshot.cards[0].stale, true);
  await advance(30_000);
  assert.equal(fixture.control.workReads, 3);
  fixture.control.brokenWork = false;
  await advance(59_000);
  assert.equal(fixture.control.workReads, 3);
  await advance(1_000);
  assert.equal(fixture.board.snapshot.cards[0].column, "wait");

  fixture.threads.set(dto.id, { ...dto, statusChangedAt: fixture.now() });
  assert.equal((await fixture.refresh()).cards[0].grace, true);
  const restarted = fixture.restart();
  fixture.control.brokenWork = true;
  restarted.start();
  await advance(2_000);
  assert.equal(restarted.snapshot.sources.work.status, "incompatible");
  fixture.control.brokenWork = false;
  await advance(28_000);
  assert.equal(restarted.snapshot.cards[0].column, "wait");
  assert.equal(restarted.snapshot.cards[0].columnSince, fixture.now() - 30_000);
});

test("addressed read recovery clears its failure; a failed second page requires full recovery", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const fixture = setup();
  context.after(fixture.dispose);
  for (let index = 0; index < 100; index++) fixture.threads.set(`thr_plain_${index}`, thread(`thr_plain_${index}`));
  const tail = fixture.coordinator("thr_tail");
  await fixture.refresh();
  const address = async () => {
    fixture.board.event(tail.id);
    fixture.control.time += 2_000;
    context.mock.timers.tick(2_000);
    await setImmediate();
  };
  fixture.host.harness.sdk.stub("threads.list", () => { throw new Error("unavailable"); });
  await address();
  assert.equal(fixture.board.snapshot.cards[0].stale, true);
  fixture.host.harness.sdk.stub("threads.list", ({ offset = 0, threadIds, limit = 100 }: {
    offset?: number; threadIds?: string[]; limit?: number;
  }) => {
    if (offset === fixture.control.failPage && !threadIds) throw new Error("page failed");
    if (threadIds) return threadIds.map(id => fixture.threads.get(id)).filter(Boolean);
    return [...fixture.threads.values()].slice(offset, offset + limit);
  });
  await address();
  assert.equal(fixture.board.snapshot.complete, true);
  assert.equal(fixture.board.snapshot.cards[0].stale, false);
  fixture.control.failPage = 100;
  const partial = await fixture.refresh();
  assert.equal(partial.complete, false);
  assert.equal(partial.cards[0].threadId, tail.id);
  assert.equal(partial.cards[0].stale, true);
  await address();
  assert.equal(fixture.board.snapshot.complete, false);
  assert.equal(fixture.board.snapshot.sources.threads.status, "incomplete");
  fixture.control.failPage = -1;
  assert.equal((await fixture.refresh()).complete, true);
});

test("overrides reject unknown and ordinary threads; list shows BB names without trackers", async context => {
  const fixture = setup();
  context.after(fixture.dispose);
  const untracked = fixture.coordinator("thr_untracked", { projectId: "proj_untracked" });
  fixture.threads.set("thr_ordinary", thread("thr_ordinary"));
  await fixture.refresh();
  for (const threadId of ["thr_unknown", "thr_ordinary"]) {
    assert.deepEqual(await fixture.board.project({ threadId, project: "DEMO" }), { ok: false, code: "not-coordinator" });
  }
  const text = await cli(fixture.board, fixture.now).run(["list"], {} as never);
  assert.equal(text.exitCode, 0);
  assert.match(text.stdout!, /thr_untracked · wait · Untracked example · Example thr_untracked · 50 с · агентов: 0/);
  assert.equal(fixture.board.snapshot.cards[0].project.key, `bb:${untracked.projectId}`);
});

test("cold doctor shares the sweep and reports disabled, missing and incompatible sources", async context => {
  for (const [condition, source, status] of [
    ["disabled", "orchestrator", "disabled"], ["missing", "orchestrator", "missing"], ["brokenWork", "work", "incompatible"],
  ] as const) {
    const fixture = setup();
    context.after(fixture.dispose);
    fixture.control[condition] = true;
    fixture.coordinator("thr_diagnostic");
    const [diagnostic, current] = await Promise.all([fixture.board.doctor(), fixture.refresh()]);
    assert.equal(diagnostic.sources[source].status, status);
    assert.equal(diagnostic.ok, false);
    assert.equal(diagnostic.updatedAt, current.updatedAt);
    assert.equal(fixture.calls("plugins.list").length, 1);
  }
});

test("stopping an in-flight sweep cannot publish over its replacement", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const fixture = setup();
  context.after(fixture.dispose);
  const dto = fixture.coordinator("thr_restart");
  const before = await fixture.refresh();
  let unblock!: () => void;
  const pending = new Promise<void>(resolve => { unblock = resolve; });
  let first = true;
  fixture.host.harness.sdk.stub("threads.list", async () => {
    if (first) {
      first = false;
      await pending;
      return [{ ...dto, title: "Obsolete title" }];
    }
    return [{ ...dto, title: "Fresh title" }];
  });
  const old = fixture.refresh();
  await setImmediate();
  const replacement = fixture.restart();
  replacement.start();
  assert.equal(replacement.snapshot.cards[0].title, dto.title);
  fixture.control.time += 2_000;
  context.mock.timers.tick(2_000);
  await setImmediate();
  assert.equal(replacement.snapshot.cards[0].title, "Fresh title");
  unblock();
  await old;
  assert.equal(fixture.revisions.at(-1), before.revision + 1);
  assert.equal(fixture.restart().snapshot.cards[0].title, "Fresh title");
});

test("watched journal batches coordinator reads for ten seconds and ignores worker journals", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const fixture = setup();
  context.after(fixture.dispose);
  const dto = fixture.coordinator("thr_watched", { status: "active" });
  fixture.workerThreads.set("thr_worker", dto.id);
  const leave = fixture.board.watch();
  await setImmediate();
  const before = fixture.control.workReads;
  fixture.board.event("thr_worker", { journal: true });
  fixture.board.event(dto.id, { journal: true });
  async function advance(ms: number) {
    fixture.control.time += ms;
    context.mock.timers.tick(ms);
    await setImmediate();
  }
  await advance(9_000);
  fixture.board.event(dto.id, { journal: true });
  assert.equal(fixture.control.workReads, before);
  await advance(1_000);
  assert.equal(fixture.control.workReads, before + 1);
  const [lastRead] = fixture.calls("threads.list").at(-1)!;
  assert.deepEqual((lastRead as { threadIds?: string[] }).threadIds, [dto.id]);
  assert.equal(fixture.revisions.length, 1);
  leave();
});

test("events queued before startup apply only after the first full sweep", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const fixture = setup();
  context.after(fixture.dispose);
  const dto = fixture.coordinator("thr_new", { status: "active" });
  let unblock!: () => void;
  const paused = new Promise<void>(resolve => { unblock = resolve; });
  fixture.host.harness.sdk.stub("threads.list", async ({ threadIds }: { threadIds?: string[] }) => {
    if (threadIds) return [dto];
    await paused;
    return [];
  });
  fixture.board.event(dto.id);
  fixture.board.start();
  async function advance(ms: number) {
    fixture.control.time += ms;
    context.mock.timers.tick(ms);
    await setImmediate();
  }
  await advance(2_000);
  assert.equal(fixture.board.snapshot.revision, 0);
  assert.equal(fixture.calls("threads.list").length, 1);
  assert.equal((fixture.calls("threads.list")[0][0] as { offset: number }).offset, 0);
  unblock();
  await setImmediate();
  assert.equal(fixture.board.snapshot.complete, true);
  assert.equal(fixture.board.snapshot.cards.length, 0);
  await advance(1);
  assert.equal(fixture.board.snapshot.cards[0].threadId, dto.id);
});

for (const event of ["thread.idle", "interaction.pending", "thread.archived", "thread.created"] as const) {
  test(`${event} recovers from an addressed read failure without viewers`, async context => {
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const fixture = setup();
    context.after(fixture.dispose);
    const id = "thr_event";
    if (event !== "thread.created") fixture.coordinator(id, {
      status: event === "thread.archived" ? "idle" : "active",
    });
    await fixture.refresh();
    const before = fixture.board.snapshot.waitVisibleCount;
    if (event === "thread.created") fixture.coordinator(id);
    else {
      const dto = fixture.threads.get(id)!;
      fixture.threads.set(id, { ...dto, status: event === "thread.idle" ? "idle" : dto.status,
        hasPendingInteraction: event === "interaction.pending", archivedAt: event === "thread.archived" ? fixture.now() : null });
      fixture.control.pending = [{ status: "pending", id: "request-demo", createdAt: fixture.now() }];
    }
    if (event === "interaction.pending") fixture.control.brokenInteractions = true;
    else if (event === "thread.created") {
      let fail = true;
      fixture.host.harness.sdk.stub("threads.experimental_listPluginMetadata", () => {
        if (fail) { fail = false; throw new Error("temporary metadata failure"); }
        return { threads: [{ threadId: id, metadata: { role: "orchestrator" } }] };
      });
    } else {
      let fail = true;
      fixture.host.harness.sdk.stub("threads.list", ({ threadIds }: { threadIds: string[] }) => {
        assert.deepEqual(threadIds, [id]);
        if (fail) { fail = false; throw new Error("temporary thread read failure"); }
        return [fixture.threads.get(id)];
      });
    }
    const advance = async (ms: number) => {
      fixture.control.time += ms;
      context.mock.timers.tick(ms);
      await setImmediate();
    };
    fixture.board.event(id, { lifecycle: event === "thread.idle" });
    await advance(2_000);
    assert.equal(fixture.board.snapshot.waitVisibleCount, before);
    assert.equal(fixture.board.snapshot.complete, false);
    fixture.control.brokenInteractions = false;
    await advance(29_999);
    assert.equal(fixture.board.snapshot.waitVisibleCount, before);
    await advance(1);
    const archived = event === "thread.archived";
    assert.equal(fixture.board.snapshot.cards[0]?.column, archived ? undefined : "wait");
    assert.equal(fixture.board.snapshot.waitVisibleCount, archived ? 0 : 1);
    assert.equal(fixture.board.snapshot.complete, true);
  });
}

test("first full read retries in 30 seconds; role failures retry only the affected thread", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const fixture = setup();
  context.after(fixture.dispose);
  const bad = fixture.coordinator("thr_role_delayed");
  fixture.coordinator("thr_other_role");
  fixture.control.failPage = 0;
  let fail = true;
  fixture.host.harness.sdk.stub("plugins.callRpc", ({ input }: { input: { threadId: string } }) => {
    if (input.threadId === bad.id && fail) throw new Error("role unavailable");
    return { role: "orchestrator", source: null };
  });
  const advance = async (ms: number) => {
    fixture.control.time += ms;
    context.mock.timers.tick(ms);
    await setImmediate();
  };
  assert.equal((await fixture.refresh()).complete, false);
  fixture.control.failPage = -1;
  await advance(30_000);
  assert.equal(fixture.board.snapshot.unclassifiedCount, 1);
  assert.equal(fixture.calls("threads.list").length, 2);
  await advance(30_000);
  await advance(30_000);
  assert.equal(fixture.calls("threads.list").length, 3);
  assert.equal(fixture.calls("plugins.callRpc").length, 3);
  fail = false;
  await advance(30_000);
  assert.equal(fixture.board.snapshot.complete, true);
  assert.equal(fixture.board.snapshot.waitVisibleCount, 2);
  assert.deepEqual(fixture.calls("threads.list").slice(2).map(([args]) =>
    (args as { threadIds: string[] }).threadIds), [[bad.id], [bad.id]]);
});

test("failure reading a known ordinary thread does not affect the board", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const fixture = setup();
  context.after(fixture.dispose);
  fixture.threads.set("thr_plain", thread("thr_plain"));
  fixture.coordinator("thr_demo_board");
  assert.equal((await fixture.refresh()).complete, true);
  fixture.host.harness.sdk.stub("threads.list", () => { throw new Error("temporary failure"); });
  fixture.board.event("thr_plain");
  fixture.control.time += 2_000;
  context.mock.timers.tick(2_000);
  await setImmediate();
  assert.equal(fixture.board.snapshot.complete, true);
  assert.equal(fixture.board.snapshot.waitVisibleCount, 1);
  fixture.host.harness.sdk.stub("threads.list", () => [fixture.threads.get("thr_plain")]);
  fixture.host.harness.sdk.stub("threads.experimental_listPluginMetadata", () => { throw new Error("temporary failure"); });
  fixture.board.event("thr_plain");
  fixture.control.time += 2_000;
  context.mock.timers.tick(2_000);
  await setImmediate();
  assert.equal(fixture.board.snapshot.complete, true);
});

test("age of resumed work in a paused idle thread starts at the new delegation", async context => {
  const fixture = setup();
  context.after(fixture.dispose);
  const dto = fixture.coordinator("thr_paused");
  fixture.workers.set(dto.id, { active: false, agents: 0, movementAt: 60_000,
    stopped: { id: 1, at: 60_000, reason: "Лимит" } });
  assert.equal((await fixture.refresh()).cards[0].column, "pause");
  fixture.control.time += 10_000;
  fixture.workers.set(dto.id, { active: true, agents: 1, startedAt: 105_000, movementAt: 105_000 });
  const resumed = (await fixture.refresh()).cards[0];
  assert.equal(resumed.column, "work");
  assert.equal(resumed.columnSince, 105_000);
});

test("badge counts open questions at any age and keeps the last known count on failure", async context => {
  const fixture = setup();
  context.after(fixture.dispose);
  fixture.control.time += 4 * day;
  fixture.coordinator("thr_old_wait");
  fixture.coordinator("thr_old_question", { hasPendingInteraction: true });
  fixture.coordinator("thr_recent_wait", { statusChangedAt: fixture.now() - 3_600_000 });
  fixture.control.pending = [{ id: "request-demo", status: "pending", createdAt: 60_000 }];
  await fixture.refresh();
  assert.deepEqual(fixture.board.badge, { count: 2, stale: false });
  fixture.control.brokenInteractions = true;
  await fixture.refresh();
  assert.deepEqual(fixture.board.badge, { count: 2, stale: true });
});

test("initial catalog failure uses the first sweep backoff and recovers without viewers", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const fixture = setup();
  context.after(fixture.dispose);
  fixture.coordinator("thr_catalog_demo");
  fixture.control.brokenCatalog = true;
  assert.equal((await fixture.refresh()).complete, false);
  const advance = async (ms: number) => {
    fixture.control.time += ms;
    context.mock.timers.tick(ms);
    await setImmediate();
  };
  await advance(30_000);
  assert.equal(fixture.control.catalogs, 2);
  fixture.control.brokenCatalog = false;
  await advance(59_999);
  assert.equal(fixture.control.catalogs, 2);
  await advance(1);
  assert.equal(fixture.control.catalogs, 3);
  assert.equal(fixture.board.snapshot.complete, true);
});

for (const source of ["plugins.callRpc", "plugins.list", "threads.experimental_listPluginMetadata"] as const) {
  test(`fresh questions still update the badge when ${source} fails`, async context => {
    const fixture = setup();
    context.after(fixture.dispose);
    const dto = fixture.coordinator("thr_demo_question", { status: "error" });
    assert.equal((await fixture.refresh()).cards[0].column, "pause");
    fixture.control.time += 900_000;
    fixture.threads.set(dto.id, { ...dto, hasPendingInteraction: true });
    fixture.control.pending = [{
      id: "request-demo", status: "pending", createdAt: fixture.now(),
      payload: { questions: [{ prompt: "# **Choose**\n- [Example](https://example.invalid/a(b))\n- `demo`" }] },
    }];
    fixture.host.harness.sdk.stub(source, () => { throw new Error("temporary failure"); });
    const updated = await fixture.refresh();
    assert.equal(updated.cards[0].column, "wait");
    assert.equal(updated.cards[0].preview, "Choose\nExample\ndemo");
    assert.deepEqual(fixture.board.badge, { count: 1, stale: true });
  });
}

test("first full retry after restart ignores previous successful sweep time", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const fixture = setup();
  context.after(fixture.dispose);
  fixture.coordinator("thr_demo");
  const original = await fixture.refresh();
  const restarted = fixture.restart();
  fixture.control.failPage = 0;
  assert.equal((await restarted.refresh()).lastCompleteAt, original.lastCompleteAt);
  fixture.control.failPage = -1;
  fixture.control.time += 30_000;
  context.mock.timers.tick(30_000);
  await setImmediate();
  assert.equal(restarted.snapshot.complete, true);
  assert.equal(restarted.snapshot.lastCompleteAt, fixture.now());
});

test("a failed read of a child event does not make the snapshot incomplete", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const fixture = setup();
  context.after(fixture.dispose);
  fixture.coordinator("thr_demo_root");
  await fixture.refresh();
  fixture.host.harness.sdk.stub("threads.list", () => { throw new Error("temporary failure"); });
  fixture.board.event("thr_demo_child", { child: true });
  fixture.control.time += 2_000;
  context.mock.timers.tick(2_000);
  await setImmediate();
  assert.equal(fixture.board.snapshot.complete, true);
  assert.equal(fixture.board.snapshot.unclassifiedCount, 0);
});

test("archiving the last coordinator does not require work data to confirm an empty board", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const fixture = setup();
  context.after(fixture.dispose);
  const dto = fixture.coordinator("thr_demo");
  await fixture.refresh();
  fixture.control.brokenWork = true;
  fixture.threads.set(dto.id, { ...dto, archivedAt: fixture.now() });
  fixture.board.event(dto.id);
  fixture.control.time += 2_000;
  context.mock.timers.tick(2_000);
  await setImmediate();
  assert.equal(fixture.board.snapshot.complete, true);
  assert.deepEqual(fixture.board.snapshot.cards, []);
  assert.equal(fixture.board.snapshot.sources.work.status, "incompatible");
});

test("waiting preview distinguishes deferred reading, failure and a formatted reply", async context => {
  const fixture = setup();
  context.after(fixture.dispose);
  fixture.coordinator("thr_demo");
  let reply: string | undefined;
  fixture.host.harness.sdk.stub("threads.output", () => {
    if (reply === undefined) throw new Error("temporary failure");
    return { output: reply };
  });
  assert.equal((await fixture.refresh()).cards[0].previewStatus, "loading");
  const leave = fixture.board.watch();
  assert.equal((await fixture.refresh()).cards[0].previewStatus, "unavailable");
  reply = "## Result\n```ts\nexample()\n```";
  assert.equal((await fixture.refresh()).cards[0].preview, "Result\n\nexample()");
  leave();
});
