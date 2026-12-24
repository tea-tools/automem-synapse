import { test } from "node:test";
import assert from "node:assert/strict";
import { runHook, expectOk } from "./fixtures/run-hook.mjs";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { readFile, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tokenFixture } from "./fixtures/token-setup.mjs";
import { getInjectedIds } from "../scripts/lib/session-cache.mjs";

const hook = fileURLToPath(new URL("../scripts/subagent-start.mjs", import.meta.url));
const mockClient = new URL("./fixtures/mock-client.mjs", import.meta.url).href;
const throwsClient = new URL("./fixtures/mock-client-throws.mjs", import.meta.url).href;

async function run(input, env = {}, opts) { const r = await runHook(hook, input, env, opts); expectOk(r); return r; }
// Temp config with a log file; returns env pieces.
async function cfg(extra = {}) {
  const dir = await mkdtemp(join(tmpdir(), "amsyn-sub-"));
  const log = join(dir, "log.jsonl");
  const config = join(dir, "c.json");
  await writeFile(config, JSON.stringify({ server: { url: "https://memory.example/mcp" }, observability: { logFile: log }, ...extra }));
  return { log, env: { AUTOMEM_CONFIG_PATH: config } };
}
const ev = (o = {}) => ({ session_id: randomUUID(), agent_id: "a1", agent_type: "Explore", hook_event_name: "SubagentStart", cwd: "/x", ...o });

test("injects additionalContext with hookEventName SubagentStart", async () => {
  const c = await cfg();
  const { stdout } = await run(ev(), { ...c.env, AUTOMEM_SYNAPSE_TEST_CLIENT: mockClient, AUTOMEM_API_KEY: "tok" });
  const out = JSON.parse(stdout);
  assert.equal(out.hookSpecificOutput.hookEventName, "SubagentStart");
  assert.match(out.hookSpecificOutput.additionalContext, /mock memory/);
});

test("disabled → exit 0, no output", async () => {
  const c = await cfg({ subagentRecall: { enabled: false } });
  const { stdout } = await run(ev(), { ...c.env, AUTOMEM_SYNAPSE_TEST_CLIENT: mockClient, AUTOMEM_API_KEY: "tok" });
  assert.equal(stdout, "");
});

test("no token → exit 0, no output", async () => {
  const c = await cfg();
  const { stdout } = await run(ev(), { ...c.env, AUTOMEM_SYNAPSE_TEST_CLIENT: mockClient });
  assert.equal(stdout, "");
});

test("client throws → exit 0, no output", async () => {
  const c = await cfg();
  const { stdout } = await run(ev(), { ...c.env, AUTOMEM_SYNAPSE_TEST_CLIENT: throwsClient, AUTOMEM_API_KEY: "tok" });
  assert.equal(stdout, "");
});

test("malformed stdin → exit 0, no output", async () => {
  const { stdout } = await run("not json", { AUTOMEM_SYNAPSE_TEST_CLIENT: mockClient, AUTOMEM_API_KEY: "tok" });
  assert.equal(stdout, "");
});

test("does not write the parent session cache", async () => {
  const c = await cfg();
  const session = randomUUID();
  const before = [...getInjectedIds(session)];
  await run(ev({ session_id: session }), { ...c.env, AUTOMEM_SYNAPSE_TEST_CLIENT: mockClient, AUTOMEM_API_KEY: "tok" });
  assert.deepEqual([...getInjectedIds(session)], before);
});

test("log line has hook SubagentStart, agent type, count; no content", async () => {
  const c = await cfg();
  await run(ev({ agent_type: "Explore" }), { ...c.env, AUTOMEM_SYNAPSE_TEST_CLIENT: mockClient, AUTOMEM_API_KEY: "tok" });
  const line = JSON.parse((await readFile(c.log, "utf8")).trim().split("\n").pop());
  assert.equal(line.hook, "SubagentStart");
  assert.equal(line.agent, "Explore");
  assert.equal(line.count, 1);
  assert.doesNotMatch(JSON.stringify(line), /mock memory/);
});

test("token command failure logs command-failed and exits silently", async () => {
  const f = await tokenFixture(["exit"]);
  const { stdout } = await run(ev(), f.env, { merge: false });
  assert.equal(stdout, "");
  assert.match(await readFile(f.log, "utf8"), /"hook":"SubagentStart".*"token":"command-failed"/);
});
