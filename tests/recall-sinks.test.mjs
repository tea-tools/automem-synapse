// Final fix wave: unsafe IDs (I3) and the exact resolved token (I4) never reach any recall sink.
// Secret literals are split with + so the source never holds a contiguous token.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { readFile, writeFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runHook, expectOk } from "./fixtures/run-hook.mjs";
import { getInjectedIds } from "../scripts/lib/session-cache.mjs";

const script = (n) => fileURLToPath(new URL(`../scripts/${n}.mjs`, import.meta.url));
const textClient = new URL("./fixtures/mock-client-text.mjs", import.meta.url).href;
const TOK = "Zq9" + "opaqueTokenValue_77";
const GHP = "ghp_" + "abcdefghijklmnopqrstuvwxyz0123";

async function env(text, extra = {}) {
  const dir = await mkdtemp(join(tmpdir(), "amsyn-sink-"));
  const log = join(dir, "log.jsonl"), config = join(dir, "c.json");
  await writeFile(config, JSON.stringify({ server: { url: "https://memory.example/mcp" }, observability: { logFile: log }, ...extra }));
  return { log, env: { AUTOMEM_CONFIG_PATH: config, AUTOMEM_SYNAPSE_TEST_CLIENT: textClient, AUTOMEM_API_KEY: TOK, MOCK_RECALL_TEXT: text } };
}
const echo = `Found 2 memories:\n\n1. the key is ${TOK} [t] score=0.95\n   ID: ${GHP}\n2. plain memory [t] score=0.5\n   ID: safe-1`;

for (const [name, input, pick] of [
  ["session-start", (s) => ({ session_id: s, source: "startup" }), (o) => JSON.parse(o).hookSpecificOutput.additionalContext],
  ["subagent-start", (s) => ({ session_id: s, agent_type: "Explore" }), (o) => JSON.parse(o).hookSpecificOutput.additionalContext],
  ["user-prompt-submit", (s) => ({ session_id: s, prompt: "hello", cwd: "/x" }), (o) => o],
]) {
  test(`I3/I4: ${name} strips the token from output and caches only safe IDs`, async () => {
    const e = await env(echo);
    const session = randomUUID();
    const r = await runHook(script(name), input(session), e.env);
    expectOk(r);
    const out = pick(r.stdout);
    assert.ok(out.includes("plain memory"), out);
    assert.equal(r.stdout.includes(TOK), false, r.stdout);
    assert.match(out, /\[redacted:token\]/);
    const cached = getInjectedIds(session);
    assert.equal(cached.includes(GHP), false);
    if (name !== "subagent-start") assert.deepEqual(cached, ["safe-1"]);
    assert.equal((await readFile(e.log, "utf8")).includes(TOK), false);
  });
}

test("I3: a duplicate with an unsafe ID gets a generic prompt and no dup field", async () => {
  const e = await env(`Found 1 memories:\n\n1. Chose X over Y [t] score=0.95\n   ID: ${GHP}`);
  const r = await runHook(script("pre-tool-use"), { session_id: "s", tool_name: "mcp__automem__store_memory", tool_input: { content: "Chose X over Y", type: "Decision", tags: ["decision"], importance: 0.9 } }, e.env);
  expectOk(r);
  const out = JSON.parse(r.stdout).hookSpecificOutput;
  assert.equal(out.permissionDecision, "ask");
  assert.match(out.permissionDecisionReason, /^Possible duplicate of an existing memory\./);
  assert.equal(r.stdout.includes("ghp_"), false);
  const log = await readFile(e.log, "utf8");
  assert.equal(log.includes("ghp_"), false);
  assert.equal(log.split("\n").filter(Boolean).map((l) => JSON.parse(l)).some((l) => "dup" in l), false);
});

test("I3: a duplicate with a safe ID still names it", async () => {
  const e = await env("Found 1 memories:\n\n1. Chose X over Y [t] score=0.95\n   ID: mem-42");
  const r = await runHook(script("pre-tool-use"), { session_id: "s", tool_name: "mcp__automem__store_memory", tool_input: { content: "Chose X over Y", type: "Decision", tags: ["decision"], importance: 0.9 } }, e.env);
  assert.match(JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason, /^Possible duplicate of memory mem-42\./);
});
