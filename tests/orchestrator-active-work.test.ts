import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import { readOrchestratorWork } from "../src/orchestrator-active-work.ts";
import { setup } from "./fakes/bb.ts";
import { workDatabase } from "./fakes/work-db.ts";

test("full read-only snapshot, global reissues, tie break, active work beyond last 50 and p95", context => {
  const root = mkdtempSync(join(tmpdir(), "board-fixture-"));
  context.after(() => rmSync(root, { force: true, recursive: true }));
  const path = join(root, "plugins", "orchestrator", "data.db");
  const db = workDatabase(root);
  db.exec(`
    BEGIN;
    WITH RECURSIVE items(id) AS (SELECT 1 UNION ALL SELECT id+1 FROM items WHERE id<1329)
      INSERT INTO delegations SELECT id, 'thr_demo_' || (id % 58), 'done', 10, 20, NULL, 20, NULL FROM items;
    INSERT INTO delegations VALUES
      (1330,'thr_demo_2','quota',100,101,NULL,102,NULL),
      (1331,'thr_demo_2','stalled',100,101,NULL,102,NULL),
      (1332,'thr_demo_3','failed',100,101,NULL,102,NULL),
      (1333,'thr_demo_4','done',103,104,NULL,104,1332),
      (1334,'thr_demo_1','running',1,1,'thr_worker',NULL,NULL);
    INSERT INTO helpers VALUES (1,'thr_demo_1','running',1,1,'thr_worker'),
      (2,'thr_demo_1','dispatching',1,1,NULL);
    INSERT INTO releases VALUES (1,'thr_demo_0','publishing',1,1);
    WITH RECURSIVE items(id) AS (SELECT 3 UNION ALL SELECT id+1 FROM items WHERE id<65)
      INSERT INTO helpers SELECT id, 'thr_demo_1', 'done', 1, 200, NULL FROM items;
    WITH RECURSIVE items(id) AS (SELECT 2 UNION ALL SELECT id+1 FROM items WHERE id<65)
      INSERT INTO releases SELECT id, 'thr_demo_0', 'published', 1, 200 FROM items;
    COMMIT;
  `);
  db.close();
  const before = readFileSync(path);
  const result = readOrchestratorWork(root);
  assert.equal(result.status, "ok");
  const work = result.work!.coordinators;
  assert.equal(work.size, 58);
  assert.equal(work.get("thr_demo_0")?.active, true);
  assert.equal(work.get("thr_demo_0")?.agents, 0);
  assert.equal(work.get("thr_demo_1")?.agents, 2);
  assert.deepEqual(work.get("thr_demo_2")?.stopped, { id: 1331, at: 102, reason: "Нет прогресса" });
  assert.equal(work.get("thr_demo_3")?.stopped, undefined);
  const durations = Array.from({ length: 20 }, () => {
    const start = performance.now();
    assert.equal(readOrchestratorWork(root).status, "ok");
    return performance.now() - start;
  }).sort((left, right) => left - right);
  const p95 = durations[18];
  context.diagnostic(`SQLite p95: ${p95.toFixed(2)} ms (20 warmed reads)`);
  assert.ok(p95 <= 250);
  assert.deepEqual(readFileSync(path), before);
  const writer = new DatabaseSync(path);
  writer.exec("UPDATE helpers SET status='new-status' WHERE id=2");
  assert.equal(readOrchestratorWork(root).status, "incompatible");
  writer.exec("DROP TABLE releases");
  assert.equal(readOrchestratorWork(root).status, "incompatible");
  writer.close();
});

test("missing and escaped database paths are not opened or created", context => {
  const root = mkdtempSync(join(tmpdir(), "board-fixture-"));
  const outside = mkdtempSync(join(tmpdir(), "board-outside-"));
  context.after(() => { rmSync(root, { force: true, recursive: true }); rmSync(outside, { force: true, recursive: true }); });
  assert.equal(readOrchestratorWork(root).status, "missing");
  const dir = join(root, "plugins", "orchestrator");
  mkdirSync(dir, { recursive: true });
  const path = join(outside, "data.db");
  new DatabaseSync(path).close();
  symlinkSync(path, join(dir, "data.db"));
  assert.equal(readOrchestratorWork(root).status, "unsafe-path");
});

test("late SQL updates to terminal records do not move a waiting card", async context => {
  const root = mkdtempSync(join(tmpdir(), "board-fixture-"));
  const db = workDatabase(root);
  const fixture = setup();
  context.after(async () => { await fixture.dispose(); db.close(); rmSync(root, { force: true, recursive: true }); });
  const dto = fixture.coordinator("thr_movement");
  db.exec(`
    INSERT INTO delegations VALUES (1,'thr_movement','done',10000,60000,NULL,60000,NULL);
    INSERT INTO helpers VALUES (1,'thr_movement','running',10000,60000,NULL);
    INSERT INTO releases VALUES (1,'thr_movement','publishing',10000,60000);
  `);
  async function reconcile() {
    fixture.workers.set(dto.id, readOrchestratorWork(root).work!.coordinators.get(dto.id)!);
    return (await fixture.refresh()).cards[0];
  }
  assert.equal((await reconcile()).column, "work");
  db.exec("UPDATE helpers SET status='done'; UPDATE releases SET status='published'");
  const finish = fixture.now();
  assert.equal((await reconcile()).lastMovementAt, finish);
  fixture.control.time += 30_000;
  const waiting = await reconcile();
  assert.equal(waiting.column, "wait");
  assert.equal((await fixture.board.resolve({ threadId: dto.id, lastMovementAt: finish, resolved: true })).ok, true);
  db.exec(`UPDATE delegations SET updated_at=${fixture.now()};
    UPDATE helpers SET updated_at=${fixture.now()}; UPDATE releases SET updated_at=${fixture.now()}`);
  const after = await reconcile();
  assert.equal(after.column, "wait");
  assert.equal(after.columnSince, waiting.columnSince);
  assert.equal(after.lastMovementAt, finish);
  assert.equal(fixture.board.snapshot.waitResolvedCount, 1);
  fixture.control.time += 60_000;
  db.exec(`INSERT INTO helpers VALUES (2,'thr_movement','done',${fixture.now()},${fixture.now()},NULL)`);
  const afterShortHelper = await reconcile();
  assert.equal(afterShortHelper.column, "wait");
  assert.equal(afterShortHelper.columnSince, waiting.columnSince);
  assert.equal(afterShortHelper.lastMovementAt, fixture.now());
  assert.equal(fixture.board.snapshot.waitResolvedCount, 0);
});

test("WAL reader sees committed work while a separate connection writes", context => {
  const root = mkdtempSync(join(tmpdir(), "board-wal-"));
  const db = workDatabase(root);
  const writer = new DatabaseSync(join(root, "plugins", "orchestrator", "data.db"));
  context.after(() => { writer.close(); db.close(); rmSync(root, { force: true, recursive: true }); });
  db.exec("PRAGMA journal_mode=WAL; INSERT INTO releases VALUES (1,'thr_wal','publishing',1,1)");
  writer.exec("BEGIN IMMEDIATE; UPDATE releases SET status='published' WHERE id=1");
  const during = readOrchestratorWork(root);
  assert.equal(during.status, "ok");
  assert.equal(during.work?.coordinators.get("thr_wal")?.active, true);
  writer.exec("COMMIT");
  const after = readOrchestratorWork(root);
  assert.equal(after.status, "ok");
  assert.equal(after.work?.coordinators.get("thr_wal")?.active ?? false, false);
});
