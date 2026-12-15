import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runHook, expectOk } from "../fixtures/run-hook.mjs";
import { DEFAULTS } from "../../scripts/lib/config.mjs";
import { fileURLToPath } from "node:url";

const hook = fileURLToPath(new URL("../../scripts/pre-tool-use.mjs", import.meta.url));

// A dedicated temp config, never the user's: explicit endpoint (AUTOMEM_SMOKE_URL or the
// default), a test log, env-only auth and no tokenCommand, so no credential tool can run.
test("live: gate runs dedupe against the real sidecar and reaches a decision", { skip: !process.env.AUTOMEM_API_KEY }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "amsyn-smoke-"));
  const config = join(dir, "automem-synapse.json");
  await writeFile(config, JSON.stringify({ server: { url: process.env.AUTOMEM_SMOKE_URL || DEFAULTS.server.url, tokenEnv: "AUTOMEM_API_KEY" }, observability: { logFile: join(dir, "smoke.log") } }));
  const input = { session_id: "smoke", tool_name: "mcp__automem__store_memory", tool_input: { content: "automem-synapse smoke probe " + Date.now(), type: "Context", tags: ["smoke"], importance: 0.9 } };
  const r = await runHook(hook, input, { AUTOMEM_API_KEY: process.env.AUTOMEM_API_KEY, AUTOMEM_CONFIG_PATH: config });
  expectOk(r); // not fail-closed: live dedupe degraded or passed
  const decision = JSON.parse(r.stdout).hookSpecificOutput.permissionDecision;
  assert.ok(["allow", "ask"].includes(decision), "unexpected gate decision"); // benign content → allow, or ask if a near-dup exists
});
