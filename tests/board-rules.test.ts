import assert from "node:assert/strict";
import { test } from "node:test";
import { noPending } from "../src/bb-port.ts";
import { noWork } from "../src/orchestrator-port.ts";
import { previewColumn } from "../src/rules.ts";

const idle = { now: 130_000, status: "idle", statusAt: 100_000, idleSince: 100_000,
  pending: noPending, work: noWork, bbActive: false, pause: false };

test("status, active work, unavailable work and the exact grace boundary", () => {
  const cases = [
    [{ status: "active" }, "work"], [{ status: "starting" }, "work"],
    [{ status: "pending" }, "work"], [{ status: "stopping" }, "work"], [{ status: "error" }, "pause"],
    [{ bbActive: true }, "work"], [{ work: { ...noWork, active: true } }, "work"],
    [{ now: 129_999 }, "work"], [{ now: 130_000 }, "wait"],
    [{ status: "active", work: undefined }, undefined], [{ status: "error", work: undefined }, undefined],
    [{ bbActive: undefined }, undefined], [{ pending: undefined }, undefined], [{ pause: undefined }, undefined],
    [{ pending: { count: 1, at: 15 }, status: "error", work: undefined }, "wait"],
  ] as const;
  for (const [facts, expected] of cases) assert.equal(previewColumn({ ...idle, ...facts })?.column, expected);
  assert.equal(previewColumn(idle)?.columnSince, 100_000);
});
