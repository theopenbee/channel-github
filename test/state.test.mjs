import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BoundedSet, State } from "../dist/state.js";

test("a bounded set forgets the oldest ids", () => {
  const set = new BoundedSet(2, ["a", "b"]);
  assert.equal(set.add("b"), false);
  assert.equal(set.add("c"), true);
  assert.deepEqual(set.values(), ["b", "c"]);
  assert.equal(set.has("a"), false);
});

test("state round-trips through the data directory", async () => {
  const dir = join(mkdtempSync(join(tmpdir(), "github-state-")), "nested");
  const state = new State(dir);
  await state.load();
  state.repos.set("acme/app", { issues_since: "2026-12-25T00:00:00Z", comments_since: "2026-12-25T00:00:01Z" });
  state.comments.add("1");
  state.issues.add("2");
  state.introduced.add("acme/app#3");
  await state.save();
  const again = new State(dir);
  await again.load();
  assert.deepEqual(again.repos.get("acme/app"), { issues_since: "2026-12-25T00:00:00Z", comments_since: "2026-12-25T00:00:01Z" });
  assert.equal(again.comments.has("1"), true);
  assert.equal(again.issues.has("2"), true);
  assert.equal(again.introduced.has("acme/app#3"), true);
  assert.equal(JSON.parse(readFileSync(join(dir, "state.json"), "utf8")).version, 1);
});

test("a corrupt state file fails loudly instead of starting over", async () => {
  const dir = mkdtempSync(join(tmpdir(), "github-state-"));
  writeFileSync(join(dir, "state.json"), "{not json");
  await assert.rejects(new State(dir).load(), /state\.json is damaged .*delete it to start over/);
});
