import assert from "node:assert/strict";
import { test } from "node:test";
import { setup } from "./fakes/bb.ts";
import { LinearError } from "../src/linear-client.ts";

test("Linear nullable trashed across issue operations and comments", async () => {
  const f = setup();
  const issue = { id: "i", identifier: "GH-1", url: "", title: "title", team: { id: "team" }, trashed: null };
  f.linear.issues.set("i", issue as any);
  assert.equal((await f.bridge.linear.issue("i"))?.trashed, null);
  assert.equal((await f.bridge.linear.issues(["i"]))[0].trashed, null);
  f.linear.add(issue as any, "c");
  assert.equal((await f.bridge.linear.comments(["i"], f.bb.time - 1, f.bb.time + 1, null)).nodes[0].issue.trashed, null);
  const created = await f.bridge.linear.createIssue({ id: "new", title: "new", teamId: "team", stateId: "started", labelIds: [] });
  assert.equal(created.trashed, null);
});

test("Linear missing issue INPUT_ERROR is narrowly classified", async () => {
  const f = setup();
  f.linear.once("Issue", () => Response.json({ errors: [{ message: "Entity not found: Issue", path: ["issue"], extensions: { type: "invalid input", code: "INPUT_ERROR", statusCode: 400, userError: true, userPresentableMessage: "Could not find referenced Issue." } }], data: null }));
  assert.equal(await f.bridge.linear.issue("missing"), null);
  f.linear.once("Issue", () => Response.json({ errors: [{ message: "Bad input", extensions: { code: "INPUT_ERROR" } }], data: null }));
  await assert.rejects(f.bridge.linear.issue("missing"), (error: unknown) => error instanceof LinearError && error.code === "invalid");
});
