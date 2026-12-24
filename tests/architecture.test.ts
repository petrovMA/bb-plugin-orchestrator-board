import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";

test("only the read-only adapter can locate and open the adjacent database", () => {
  const paths = ["server.ts", ...readdirSync("src").map(file => `src/${file}`)];
  for (const path of paths) {
    const source = readFileSync(path, "utf8");
    if (path !== "src/orchestrator-active-work.ts") {
      assert.doesNotMatch(source, /node:sqlite|experimental_dataDir/, path);
    }
    if (path !== "src/tracker-projects.ts") assert.doesNotMatch(source, /node:child_process/, path);
    assert.doesNotMatch(source, /fetch\(|https?:\/\/|linear-client|outbox/, path);
  }
});
