import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runHook, expectOk } from "../fixtures/run-hook.mjs";
import { fileURLToPath } from "node:url";

const hook = fileURLToPath(new URL("../../scripts/pre-tool-use.mjs", import.meta.url));

// A dedicated temp config, never the user's: explicit endpoint (AUTOMEM_SMOKE_URL),
// a test log, env-only auth and no tokenCommand, so no credential tool can run.
test("live: gate runs dedupe against the real sidecar and reaches a decision", { skip: !(process.env.AUTOMEM_API_KEY && process.env.AUTOMEM_SMOKE_URL) }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "amsyn-smoke-"));
  const config = join(dir, "automem-synapse.json");
  await writeFile(config, JSON.stringify({ server: { url: process.env.AUTOMEM_SMOKE_URL, tokenEnv: "AUTOMEM_API_KEY" }, observability: { logFile: join(dir, "smoke.log") } }));
  const input = { session_id: "smoke", tool_name: "mcp__automem__store_memory", tool_input: { content: "automem-synapse smoke probe " + Date.now(), type: "Context", tags: ["smoke"], importance: 0.9 } };
  const r = await runHook(hook, input, { AUTOMEM_API_KEY: process.env.AUTOMEM_API_KEY, AUTOMEM_CONFIG_PATH: config, AUTOMEM_SYNAPSE_TEST_CLIENT: "" });
  expectOk(r);
  const decision = JSON.parse(r.stdout).hookSpecificOutput.permissionDecision;
  assert.ok(["allow", "ask"].includes(decision), "unexpected gate decision"); // benign content → allow, or ask if a near-dup exists
  assert.doesNotMatch(await readFile(join(dir, "smoke.log"), "utf8"), /degraded/, "the duplicate check did not reach the server");
});
