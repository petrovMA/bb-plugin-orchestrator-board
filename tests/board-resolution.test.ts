import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { cli } from "../src/cli.ts";
import { noWork } from "../src/orchestrator-port.ts";
import { day } from "../src/rules.ts";
import { setup } from "./fakes/bb.ts";

test("resolve and return agree across snapshot, badge and filtered CLI", async context => {
  const fixture = setup();
  context.after(fixture.dispose);
  const old = fixture.coordinator("thr_old", { statusChangedAt: 1 });
  const dto = fixture.coordinator("thr_demo", { statusChangedAt: 4 * day });
  fixture.control.time = 4 * day + 100_000;
  const { board } = fixture;
  const start = await fixture.refresh();
  assert.equal(start.waitVisibleCount, 1);
  assert.equal(start.waitCollapsedCount, 1);
  assert.equal(start.waitResolvedCount, 0);
  assert.equal(board.badge.count, 1);
  const input = { threadId: dto.id, lastMovementAt: dto.statusChangedAt, resolved: true };
  const marked = await board.resolve(input);
  const resolution = { seen: dto.statusChangedAt, at: fixture.now() };
  assert.deepEqual(marked, { ok: true, revision: board.snapshot.revision, resolution });
  assert.equal(board.badge.count, 0);
  assert.equal((await board.resolve({ ...input, threadId: old.id, lastMovementAt: 1 })).ok, true);
  assert.equal(board.snapshot.waitCollapsedCount, 0);
  assert.equal(board.snapshot.waitResolvedCount, 2);
  assert.equal(board.snapshot.cards.length, 2);
  const registration = cli(board, fixture.now);
  const run = (args: string[]) => registration.run(args, {} as Parameters<typeof registration.run>[1]);
  const filter = ["list", "--project", "DEMO", "--column", "wait"];
  const json = JSON.parse((await run([...filter, "--json"])).stdout!);
  assert.equal(json.waitVisibleCount, 0);
  assert.equal(json.waitCollapsedCount, 0);
  assert.equal(json.waitResolvedCount, 2);
  assert.deepEqual(json.cards.find((card: { threadId: string }) => card.threadId === dto.id).resolution, resolution);
  const listing = (await run(filter)).stdout!;
  assert.match(listing, /Ждёт меня: 0\. Давно без движения: 0\. Разобрано: 2/);
  assert.match(listing, /thr_demo.*Разобрано · /);
  assert.equal((await board.resolve({ ...input, resolved: false })).ok, true);
  assert.equal(board.snapshot.waitResolvedCount, 1);
  assert.equal(board.badge.count, 1);
  assert.equal(fixture.calls("threads.archive").length, 0);
  assert.strictEqual(fixture.threads.get(dto.id), dto);
});

test("resolving one chat after restart keeps the board incomplete until a full sweep", async context => {
  const fixture = setup();
  context.after(fixture.dispose);
  const dto = fixture.coordinator("thr_demo");
  const other = fixture.coordinator("thr_other");
  const before = await fixture.refresh();
  assert.equal(before.complete, true);
  fixture.control.time += 1_000;
  fixture.threads.set(other.id, { ...other, status: "active", statusChangedAt: fixture.now() });

  const board = fixture.restart();
  const input = { threadId: dto.id, lastMovementAt: dto.statusChangedAt, resolved: true };
  const resolution = { seen: input.lastMovementAt, at: fixture.now() };
  assert.deepEqual(await board.resolve(input), { ok: true, revision: board.snapshot.revision, resolution });
  assert.deepEqual(fixture.contents.get(`resolved:${dto.id}`), resolution);
  assert.equal(board.snapshot.waitResolvedCount, 1);
  assert.equal(board.snapshot.complete, false);
  assert.equal(board.snapshot.stale, true);
  assert.equal(board.snapshot.lastCompleteAt, before.lastCompleteAt);
  assert.equal(board.snapshot.cards.find(card => card.threadId === other.id)?.column, "wait");

  const after = await fixture.refresh();
  assert.equal(after.complete, true);
  assert.equal(after.stale, false);
  assert.equal(after.lastCompleteAt, fixture.now());
  assert.equal(after.cards.find(card => card.threadId === other.id)?.column, "work");
  assert.equal(after.waitResolvedCount, 1);
});

test("return works without orchestrator work data and still rejects stale movement", async context => {
  const fixture = setup();
  context.after(fixture.dispose);
  const dto = fixture.coordinator("thr_demo");
  const { board } = fixture;
  await fixture.refresh();
  const input = { threadId: dto.id, lastMovementAt: dto.statusChangedAt, resolved: true };
  assert.equal((await board.resolve(input)).ok, true);
  fixture.control.brokenWork = true;
  const undo = { ...input, resolved: false };
  assert.deepEqual(await board.resolve({ ...undo, lastMovementAt: input.lastMovementAt - 1 }),
    { ok: false, code: "chat-changed" });
  assert.equal(board.snapshot.waitResolvedCount, 1);

  assert.deepEqual(await board.resolve(undo), { ok: true, revision: board.snapshot.revision, resolution: null });
  assert.equal(board.snapshot.sources.work.status, "incompatible");
  assert.equal(board.snapshot.waitResolvedCount, 0);
  assert.equal(board.snapshot.waitVisibleCount, 1);
  assert.equal(fixture.contents.get(`resolved:${dto.id}`), null);
  assert.deepEqual(await board.resolve(input), { ok: false, code: "unavailable" });
});

test("old saved state loads and a resolution survives restart and repeated unavailable sweeps", async context => {
  const fixture = setup();
  context.after(fixture.dispose);
  const dto = fixture.coordinator("thr_demo");
  await fixture.refresh();
  const prior = fixture.contents.get("state") as {
    snapshot: { waitResolvedCount?: number };
    transitions: [string, { observedStatus?: string }][];
  };
  delete prior.snapshot.waitResolvedCount;
  for (const [, transition] of prior.transitions) delete transition.observedStatus;
  let board = fixture.restart();
  assert.equal(board.snapshot.cards.length, 1);
  assert.equal(board.snapshot.waitResolvedCount, 0);
  const input = { threadId: dto.id, lastMovementAt: dto.statusChangedAt, resolved: true };
  const marked = await board.resolve(input);
  assert.equal(marked.ok, true);
  board = fixture.restart();
  assert.equal(board.snapshot.waitResolvedCount, 1);
  for (const brokenWork of [true, true, false, false]) {
    fixture.control.time += 60_000;
    fixture.control.brokenWork = brokenWork;
    const renewed = await fixture.refresh();
    assert.equal(renewed.waitResolvedCount, 1);
    assert.equal(renewed.cards[0].lastMovementAt, input.lastMovementAt);
    assert.deepEqual(renewed.cards[0].resolution, marked.ok && marked.resolution);
  }
  assert.equal(board.badge.count, 0);
});

for (const event of ["turn", "request", "delegation starts", "delegation finishes"] as const) {
  test(`new ${event} clears the resolution permanently`, async context => {
    const fixture = setup();
    context.after(fixture.dispose);
    const dto = fixture.coordinator("thr_demo");
    const { board } = fixture;
    await fixture.refresh();
    const input = { threadId: dto.id, lastMovementAt: dto.statusChangedAt, resolved: true };
    assert.equal((await board.resolve(input)).ok, true);
    fixture.control.time += 100_000;
    const timestamp = fixture.now() - 50_000;
    if (event === "turn") fixture.threads.set(dto.id, { ...dto, statusChangedAt: timestamp });
    if (event === "request") {
      fixture.control.pending = [{ id: "request", status: "pending", createdAt: timestamp }];
      fixture.threads.set(dto.id, { ...dto, hasPendingInteraction: true });
    }
    if (event === "delegation starts") fixture.workers.set(dto.id, { ...noWork, active: true, agents: 1, movementAt: timestamp });
    if (event === "delegation finishes") {
      fixture.workers.set(dto.id, { ...noWork, movementAt: timestamp, finishedAt: timestamp });
    }
    const after = await fixture.refresh();
    assert.equal(after.waitResolvedCount, 0);
    assert.equal(after.cards[0].resolution, undefined);
    assert.equal(after.cards[0].lastMovementAt, timestamp);
    assert.equal(after.cards[0].column, event === "delegation starts" ? "work" : "wait");
    assert.equal(fixture.contents.get(`resolved:${dto.id}`), null);
    assert.equal(fixture.restart().snapshot.cards[0].resolution, undefined);
    assert.deepEqual(await fixture.refresh().then(current => current.cards[0].resolution), undefined);
  });
}

test("untimed work advances once on observed completion, including across restart and database failure", async context => {
  const fixture = setup();
  context.after(fixture.dispose);
  const dto = fixture.coordinator("thr_demo");
  const { board } = fixture;
  await fixture.refresh();
  assert.equal((await board.resolve({ threadId: dto.id, lastMovementAt: dto.statusChangedAt, resolved: true })).ok, true);
  fixture.workers.set(dto.id, { ...noWork, active: true, untimed: ["release:1"], movementAt: dto.statusChangedAt });
  const start = (await fixture.refresh()).cards[0];
  assert.equal(start.column, "work");
  assert.ok(start.lastMovementAt > dto.statusChangedAt);
  fixture.restart();
  for (const brokenWork of [true, true, false, false]) {
    fixture.control.time += 10_000;
    fixture.control.brokenWork = brokenWork;
    assert.equal((await fixture.refresh()).cards[0].lastMovementAt, start.lastMovementAt);
  }
  fixture.workers.delete(dto.id);
  const ended = (await fixture.refresh()).cards[0];
  assert.equal(ended.lastMovementAt, fixture.now());
  fixture.control.time += 30_000;
  assert.equal((await fixture.refresh()).cards[0].column, "wait");
  const restarted = fixture.restart();
  assert.equal((await restarted.resolve({ threadId: dto.id, lastMovementAt: ended.lastMovementAt, resolved: true })).ok, true);
  for (const brokenWork of [false, true, false]) {
    fixture.control.time += 60_000;
    fixture.control.brokenWork = brokenWork;
    const current = await fixture.refresh();
    assert.equal(current.cards[0].lastMovementAt, ended.lastMovementAt);
    assert.equal(current.waitResolvedCount, 1);
  }
});

test("resolve rejects stale movement, a live pending request, and cards outside wait", async context => {
  const fixture = setup();
  context.after(fixture.dispose);
  const dto = fixture.coordinator("thr_demo");
  const running = fixture.coordinator("thr_work", { status: "active" });
  await fixture.refresh();
  const input = { threadId: dto.id, lastMovementAt: dto.statusChangedAt, resolved: true };
  const changedChat = { ok: false, code: "chat-changed" };
  assert.deepEqual(await fixture.board.resolve({ ...input, lastMovementAt: 1 }), changedChat);
  assert.deepEqual(await fixture.board.resolve({ ...input, threadId: running.id }), changedChat);
  fixture.control.pending = [{ id: "request", status: "pending", createdAt: fixture.now() }];
  fixture.threads.set(dto.id, { ...dto, hasPendingInteraction: true });
  assert.deepEqual(await fixture.board.resolve(input), changedChat);
  const current = fixture.board.snapshot.cards.find(card => card.threadId === dto.id)!;
  assert.equal(current.pendingCount, 1);
  assert.deepEqual(await fixture.board.resolve({ ...input, lastMovementAt: current.lastMovementAt }), changedChat);
  assert.ok(!fixture.writes.includes(`resolved:${dto.id}`));
});

test("a request closed before the addressed read still advances movement from its event", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const fixture = setup();
  context.after(fixture.dispose);
  const dto = fixture.coordinator("thr_demo");
  await fixture.refresh();
  const { board } = fixture;
  assert.equal((await board.resolve({ threadId: dto.id, lastMovementAt: dto.statusChangedAt, resolved: true })).ok, true);
  const movementAt = fixture.now();
  board.event(dto.id, { movementAt });
  board.event(dto.id);
  fixture.control.time += 2_000;
  context.mock.timers.tick(2_000);
  await setImmediate();
  assert.equal(board.snapshot.cards[0].lastMovementAt, movementAt);
  assert.equal(board.snapshot.waitResolvedCount, 0);
  assert.equal(board.badge.count, 1);
});

test("resolve serializes with a blocked full sweep and verifies fresh facts after it", async context => {
  const fixture = setup();
  context.after(fixture.dispose);
  const dto = fixture.coordinator("thr_demo");
  await fixture.refresh();
  const input = { threadId: dto.id, lastMovementAt: dto.statusChangedAt, resolved: true };
  async function race(change: () => void) {
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    fixture.host.harness.sdk.stub("threads.list", async ({ threadIds }: { threadIds?: string[] }) => {
      if (threadIds) return [fixture.threads.get(dto.id)];
      await blocked;
      return [dto];
    });
    const sweep = fixture.refresh();
    await setImmediate();
    let done = false;
    const mark = fixture.board.resolve(input).finally(() => { done = true; });
    await setImmediate();
    assert.equal(done, false);
    change();
    release();
    await sweep;
    return mark;
  }
  assert.equal((await race(() => {})).ok, true);
  assert.equal((await fixture.refresh()).waitResolvedCount, 1);
  assert.equal((await fixture.board.resolve({ ...input, resolved: false })).ok, true);
  assert.deepEqual(await race(() => fixture.threads.set(dto.id, { ...dto, status: "active", statusChangedAt: fixture.now() })),
    { ok: false, code: "chat-changed" });
  assert.equal(fixture.board.snapshot.cards[0].column, "work");
});
