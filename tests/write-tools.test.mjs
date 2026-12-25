import { test } from "node:test";
import assert from "node:assert/strict";
import { matchWriteTool, matcherMismatch } from "../scripts/lib/write-tools.mjs";

test("matchWriteTool returns server and suffix for the first matching name", () => {
  assert.deepEqual(matchWriteTool("mcp__d9ea__store_memory", ["automem", "d9ea"]), { server: "d9ea", suffix: "store_memory" });
  assert.equal(matchWriteTool("mcp__notes__store_memory", ["automem", "d9ea"]), null);
  assert.equal(matchWriteTool("mcp__automem__recall_memory", ["automem"]), null);
  assert.equal(matchWriteTool(undefined, ["automem"]), null);
});

test("overlapping names resolve to the matching server", () => {
  assert.deepEqual(matchWriteTool("mcp__a__b__store_memory", ["a", "a__b"]), { server: "a__b", suffix: "store_memory" });
});

test("matcherMismatch null when the matcher fires for every name", () => {
  assert.equal(matcherMismatch("mcp__.*__store_memory", ["automem", "d9ea"]), null);
});

test("matcherMismatch names the alias a restricted matcher misses", () => {
  const msg = matcherMismatch("mcp__automem__store_memory", ["automem", "d9ea"]);
  assert.match(msg, /d9ea/);
  assert.doesNotMatch(msg, /automem/);
});

test("matcherMismatch reports an empty matcher", () => {
  assert.match(matcherMismatch("", ["automem"]), /automem/);
});
