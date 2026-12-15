import { test } from "node:test";
import assert from "node:assert/strict";
import { runHook, expectOk } from "./fixtures/run-hook.mjs";
import { fileURLToPath } from "node:url";
import { readFile, writeFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const hook = fileURLToPath(new URL("../scripts/post-tool-use.mjs", import.meta.url));

// Every hook must exit 0; expectOk fails the test on a crash or signal.
async function run(input, env = {}) { const r = await runHook(hook, input, env); expectOk(r); return r; }

// Each test gets its own log file + config, so assertions are on lines this test wrote.
async function withLog() {
  const dir = await mkdtemp(join(tmpdir(), "amsyn-post-"));
  const logFile = join(dir, "synapse.log");
  const cfgPath = join(dir, "automem-synapse.json");
  await writeFile(cfgPath, JSON.stringify({ observability: { logFile } }));
  return {
    env: { AUTOMEM_CONFIG_PATH: cfgPath, AUTOMEM_API_KEY: "tok" },
    async lines() {
      try { return (await readFile(logFile, "utf8")).trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)); }
      catch { return []; } // file never created ⇒ nothing was logged
    },
  };
}

test("PostToolUse success records a success outcome carrying the correlation key", async () => {
  const t = await withLog();
  const { code, stdout } = await run({
    session_id: "s1",
    hook_event_name: "PostToolUse",
    tool_name: "mcp__automem__store_memory",
    tool_input: { content: "Chose X over Y" },
    tool_response: { id: "m-42", success: true },
    tool_use_id: "toolu_01ABC",
    duration_ms: 12,
  }, t.env);
  assert.equal(code, 0);
  assert.equal(stdout.trim(), "", "these events cannot change an outcome; stdout must stay empty");
  const [line] = await t.lines();
  assert.ok(line, "expected one outcome record");
  assert.equal(line.hook, "PostToolUse");
  assert.equal(line.outcome, "success");
  assert.equal(line.tool, "store_memory");
  assert.equal(line.toolUseId, "toolu_01ABC"); // the join key /automem-status correlates on
  assert.equal(line.session, "s1");
  assert.equal(line.ms, 12);
  assert.ok(line.ts, "log convention: ts first");
});

test("PostToolUse never copies tool_response into the log (it is the stored content)", async () => {
  const t = await withLog();
  await run({
    session_id: "s1",
    hook_event_name: "PostToolUse",
    tool_name: "mcp__automem__store_memory",
    tool_input: { content: "SUPER-SECRET-MEMORY-BODY" },
    tool_response: { stored: "SUPER-SECRET-MEMORY-BODY" },
    tool_use_id: "toolu_01ABC",
  }, t.env);
  const raw = JSON.stringify(await t.lines());
  assert.equal(raw.includes("SUPER-SECRET-MEMORY-BODY"), false);
});

test("PostToolUseFailure records a failure outcome with the error captured", async () => {
  const t = await withLog();
  const { code, stdout } = await run({
    session_id: "s1",
    hook_event_name: "PostToolUseFailure",
    tool_name: "mcp__automem__store_memory",
    tool_input: { content: "Chose X over Y" },
    tool_use_id: "toolu_01ABC",
    error: "MCP error -32603: upstream returned 503",
    is_interrupt: false,
    duration_ms: 4187,
  }, t.env);
  assert.equal(code, 0);
  assert.equal(stdout.trim(), "");
  const [line] = await t.lines();
  assert.equal(line.hook, "PostToolUseFailure");
  assert.equal(line.outcome, "failure");
  assert.equal(line.error, "http-503"); // a fixed class, never the server's text
  assert.equal(line.ms, 4187);
  assert.equal("interrupted" in line, false); // only recorded when the failure WAS an abort
});

test("an abort is marked interrupted and survives a missing error string", async () => {
  const t = await withLog();
  const { code } = await run({
    session_id: "s1",
    hook_event_name: "PostToolUseFailure",
    tool_name: "mcp__automem__store_memory",
    tool_use_id: "toolu_01ABC",
    is_interrupt: true,
  }, t.env);
  assert.equal(code, 0);
  const [line] = await t.lines();
  assert.equal(line.outcome, "failure"); // must still register as a failure with no error text
  assert.equal(line.interrupted, true);
  assert.equal("error" in line, false);
});

const failure = (error) => ({
  session_id: "s1", hook_event_name: "PostToolUseFailure",
  tool_name: "mcp__automem__store_memory", tool_use_id: "toolu_01ABC", error,
});

test("errors are logged as a fixed class, one per class", async () => {
  for (const [error, want] of [
    ["MCP error: request timed out after 7000ms", "timeout"],
    ["upstream returned 401 Unauthorized", "http-401"],
    ["connect ECONNREFUSED 10.0.0.1:443", "network"],
    ["Exit code 1\n" + "A".repeat(5000), "other"],
  ]) {
    const t = await withLog();
    await run(failure(error), t.env);
    const [line] = await t.lines();
    assert.equal(line.error, want, error.slice(0, 40));
  }
});

test("echoed memory prose, a short token and a long token all log as other and never appear", async () => {
  for (const leak of ["Alex prefers dark roast and hates meetings before ten", "abc123xyz", "Zq" + "9".repeat(2) + "Kx".repeat(30)]) {
    const t = await withLog();
    await run(failure(`rejected payload: {"content":"${leak}"}`), t.env);
    const lines = await t.lines();
    assert.equal(lines[0].error, "other");
    assert.equal(JSON.stringify(lines).includes(leak), false, leak);
  }
});

test("failure error with a bare 32-char token is masked", async () => {
  const run32 = "A".repeat(10) + "b1C2d3E4f5G6h7J8k9L0mn";
  const t = await withLog();
  await run(failure("auth failed for " + run32), t.env);
  const lines = await t.lines();
  assert.equal(JSON.stringify(lines).includes(run32), false);
  assert.equal(lines[0].error, "other");
});

test("env token is masked", async () => {
  const t = await withLog();
  const envTok = "envTok" + "Q7".repeat(6);
  await run(failure(`Bearer ${envTok} rejected`), { ...t.env, AUTOMEM_API_KEY: envTok });
  const lines = await t.lines();
  assert.equal(lines[0].error, "other");
  assert.equal(JSON.stringify(lines).includes(envTok), false);
});

test("an error echoing a secret is reduced to finding KINDS, never the value", async () => {
  const t = await withLog();
  const secret = "sk-ant-" + "A".repeat(30);
  await run({
    session_id: "s1",
    hook_event_name: "PostToolUseFailure",
    tool_name: "mcp__automem__store_memory",
    tool_use_id: "toolu_01ABC",
    error: `rejected payload: {"content":"${secret}"}`,
  }, t.env);
  const raw = JSON.stringify(await t.lines());
  assert.equal(raw.includes(secret), false, "the matched secret value must never reach the log");
  assert.equal((await t.lines())[0].error, "other"); // a fixed class; scanner kinds are no longer needed
});

test("a non-AutoMem tool logs nothing and exits 0", async () => {
  const t = await withLog();
  const { code, stdout } = await run({
    session_id: "s1", hook_event_name: "PostToolUse",
    tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "toolu_01ABC",
  }, t.env);
  assert.equal(code, 0);
  assert.equal(stdout.trim(), "");
  assert.deepEqual(await t.lines(), []);
});

test("a read tool on OUR server logs nothing (only writes have outcomes to record)", async () => {
  const t = await withLog();
  await run({
    session_id: "s1", hook_event_name: "PostToolUse",
    tool_name: "mcp__automem__recall_memory", tool_input: { query: "x" }, tool_use_id: "toolu_01ABC",
  }, t.env);
  assert.deepEqual(await t.lines(), []);
});

test("narrowing follows the CONFIGURED server name, like the gate", async () => {
  const dir = await mkdtemp(join(tmpdir(), "amsyn-post-"));
  const logFile = join(dir, "synapse.log");
  const cfgPath = join(dir, "automem-synapse.json");
  await writeFile(cfgPath, JSON.stringify({ mcpServerName: "mem", observability: { logFile } }));
  const env = { AUTOMEM_CONFIG_PATH: cfgPath, AUTOMEM_API_KEY: "tok" };
  const read = async () => { try { return (await readFile(logFile, "utf8")).trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };

  await run({ hook_event_name: "PostToolUse", tool_name: "mcp__automem__store_memory", tool_use_id: "a" }, env);
  assert.deepEqual(await read(), [], "the default server name is not this install's server");

  await run({ hook_event_name: "PostToolUse", tool_name: "mcp__mem__store_memory", tool_use_id: "b" }, env);
  const lines = await read();
  assert.equal(lines.length, 1);
  assert.equal(lines[0].toolUseId, "b");
});

test("malformed stdin exits 0 silently — these events cannot block, so erroring is pure downside", async () => {
  const t = await withLog();
  const { code, stdout } = await run("not json {", t.env);
  assert.equal(code, 0);
  assert.equal(stdout.trim(), "");
  assert.deepEqual(await t.lines(), []);
});

test("empty stdin exits 0 silently", async () => {
  const t = await withLog();
  const { code, stdout } = await run("", t.env);
  assert.equal(code, 0);
  assert.equal(stdout.trim(), "");
});

test("a missing hook_event_name still lands a failure on the failure side", async () => {
  // Belt-and-braces fallback: only the failure event carries a top-level `error`, so an
  // absent/renamed event name must not silently record a failed write as a success.
  const t = await withLog();
  await run({
    session_id: "s1", tool_name: "mcp__automem__store_memory",
    tool_use_id: "toolu_01ABC", error: "boom",
  }, t.env);
  const [line] = await t.lines();
  assert.equal(line.outcome, "failure");
});

test("outcome logged with correct suffix for second alias", async () => {
  const dir = await mkdtemp(join(tmpdir(), "amsyn-post-"));
  const logFile = join(dir, "synapse.log");
  const cfgPath = join(dir, "automem-synapse.json");
  await writeFile(cfgPath, JSON.stringify({ mcpServerName: ["automem", "d9ea"], observability: { logFile } }));
  await run({ hook_event_name: "PostToolUse", tool_name: "mcp__d9ea__update_memory", tool_use_id: "c" }, { AUTOMEM_CONFIG_PATH: cfgPath, AUTOMEM_API_KEY: "tok" });
  const lines = (await readFile(logFile, "utf8")).trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].tool, "update_memory");
});
