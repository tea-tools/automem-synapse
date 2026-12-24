import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { runHook, expectOk } from "./fixtures/run-hook.mjs";
import { evaluateWritePolicy, evaluateEditPolicy } from "../scripts/lib/write-policy.mjs";
import { DEFAULTS } from "../scripts/lib/config.mjs";
import { scanForSecrets, redactSecrets } from "../scripts/lib/secret-scan.mjs";
import { startupRecall, turnRecall } from "../scripts/lib/recall.mjs";

const script = (n) => fileURLToPath(new URL(`../scripts/${n}.mjs`, import.meta.url));
const fixture = (n) => new URL(`./fixtures/${n}.mjs`, import.meta.url).href;
const URL_OK = { url: "https://memory.example/mcp" };
const PAT = "github_pat_" + "11ABCDEFG0" + "abcdefghijklmnopqrstuvwxyz0123";
const policy = { writePolicy: DEFAULTS.writePolicy, behavior: DEFAULTS.behavior };
const decision = { content: "Chose X over Y", type: "Decision", tags: ["decision"], importance: 0.9 };

async function setup(cfg) {
  const dir = await mkdtemp(join(tmpdir(), "amsyn-peer-"));
  const log = join(dir, "l.log"), config = join(dir, "c.json");
  await writeFile(config, JSON.stringify({ observability: { logFile: log }, ...cfg }));
  return { dir, log, env: { AUTOMEM_CONFIG_PATH: config, AUTOMEM_SYNAPSE_TEST_CLIENT: fixture("mock-client-empty") } };
}
const store = (input, tool = "mcp__automem__store_memory") => ({ session_id: "s", tool_name: tool, tool_input: input });

test("server names that are present but all invalid fail the gate closed", async () => {
  for (const names of [[], [""], {}, 42, null]) {
    const { env } = await setup({ server: URL_OK, mcpServerName: names });
    const r = await runHook(script("pre-tool-use"), store(decision, "mcp__d9ea__store_memory"), env);
    expectOk(r);
    const out = JSON.parse(r.stdout).hookSpecificOutput;
    assert.equal(out.permissionDecision, "deny", JSON.stringify(names));
    assert.match(out.permissionDecisionReason, /mcpServerName/);
  }
});

test("a restrictive category in metadata is honoured for stores and edits", () => {
  for (const [cat, storeAction, editAction] of [["secret", "block", "block"], ["Private ", "confirm", "confirm"]]) {
    assert.equal(evaluateWritePolicy({ ...decision, metadata: { category: cat } }, policy).action, storeAction, cat);
    assert.equal(evaluateEditPolicy({ memory_id: "m", metadata: { category: cat } }, policy).action, editAction, cat);
    assert.equal(evaluateEditPolicy({ memory_id: "m", metadata: { category: [cat] } }, policy).action, editAction, cat);
  }
});

test("whitespace around a category or a configured category does not hide it", () => {
  assert.equal(evaluateWritePolicy({ ...decision, category: "secret " }, policy).action, "block");
  assert.equal(evaluateEditPolicy({ memory_id: "m", category: " private" }, policy).action, "confirm");
  const spaced = { ...policy, writePolicy: { ...policy.writePolicy, blockedCategories: [" Payroll "] } };
  assert.equal(evaluateWritePolicy({ ...decision, category: "payroll" }, spaced).action, "block");
});

test("fine-grained GitHub tokens are found and redacted", () => {
  assert.deepEqual(scanForSecrets(`use ${PAT} here`).map((f) => f.kind), ["github-token"]);
  assert.equal(redactSecrets(`use ${PAT} here`).text, "use [redacted:github-token] here");
});

test("a large decision reaches the host complete", async () => {
  const { env } = await setup({ server: URL_OK });
  const embedding = Array.from({ length: 60000 }, (_, i) => i / 7);
  const r = await runHook(script("pre-tool-use"), store({ ...decision, content: `Chose X; key ${PAT}`, embedding }), env);
  expectOk(r);
  const out = JSON.parse(r.stdout).hookSpecificOutput;
  assert.equal(out.updatedInput.embedding.length, embedding.length);
  assert.equal(r.stdout.includes(PAT), false);
});

test("without server.url no recall hook runs the token command or the client", async () => {
  for (const [name, event] of [["session-start", { source: "startup" }], ["subagent-start", {}], ["user-prompt-submit", { prompt: "work on it" }]]) {
    const dir = await mkdtemp(join(tmpdir(), "amsyn-peer-"));
    const marker = join(dir, "ran");
    const { env } = await setup({ server: { tokenCommand: [process.execPath, "-e", `require("fs").writeFileSync(${JSON.stringify(marker)},"x");console.log("tok")`] } });
    const r = await runHook(script(name), { session_id: randomUUID(), cwd: dir, ...event }, { ...env, AUTOMEM_SYNAPSE_TEST_CLIENT: fixture("mock-client") });
    expectOk(r);
    assert.equal(r.stdout, "", name);
    assert.equal(existsSync(marker), false, `${name} ran the token command`);
  }
});

test("without server.url a store skips the duplicate check and logs no failure", async () => {
  const { env, log } = await setup({});
  const r = await runHook(script("pre-tool-use"), store(decision), { ...env, AUTOMEM_API_KEY: "tok", AUTOMEM_SYNAPSE_TEST_CLIENT: fixture("mock-client-throws") });
  expectOk(r);
  assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, "allow");
  assert.doesNotMatch(await readFile(log, "utf8"), /degraded/);
});

test("turn recall never sends a secret or the token from the prompt", async () => {
  const sent = [];
  const client = { recall: async (q) => { sent.push(q); return { text: "" }; } };
  const cfg = { turnRecall: { ...DEFAULTS.turnRecall } };
  await turnRecall(client, `why does ${PAT} fail with opaqueTok99`, null, cfg, new Set(), "opaqueTok99");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].includes(PAT) || sent[0].includes("opaqueTok99"), false, sent[0]);
  assert.match(sent[0], /why does .* fail/);
  await turnRecall(client, "-----BEGIN PRIVATE" + " KEY-----\nabc", null, cfg);
  assert.equal(sent.length, 1, "an unterminated key is not sent at all");
});

test("status hides a legacy dup id that is the current token", async () => {
  const { env, log } = await setup({ server: URL_OK });
  await writeFile(log, JSON.stringify({ hook: "PreToolUse", tool: "store_memory", decision: "ask", dup: "opaqueTok99" }) + "\n");
  const out = await new Promise((res, rej) => execFile(process.execPath, [script("status")], { env: { ...process.env, ...env, AUTOMEM_API_KEY: "opaqueTok99" } }, (e, so) => (e ? rej(e) : res(so))));
  assert.equal(out.includes("opaqueTok99"), false);
});

test("the recall command names an unreadable config, not a missing address", async () => {
  const dir = await mkdtemp(join(tmpdir(), "amsyn-peer-"));
  const config = join(dir, "c.json");
  await writeFile(config, "{ nope");
  const out = await new Promise((res, rej) => execFile(process.execPath, [script("recall-cli"), "x"], { env: { ...process.env, AUTOMEM_CONFIG_PATH: config } }, (e, so) => (e ? rej(e) : res(so))));
  assert.match(out, /can't be read|invalid JSON/);
  assert.doesNotMatch(out, /set server\.url/);
});

test("a memory cut by the byte budget is not marked as already seen", async () => {
  const text = JSON.stringify([1, 2, 3].map((n) => ({ id: `mem-${n}`, type: "Context", content: `${n}`.repeat(60) })));
  const client = { recall: async () => ({ text }) };
  const t = await turnRecall(client, "x", null, { turnRecall: { ...DEFAULTS.turnRecall, maxBytes: 100 } });
  assert.deepEqual([t.ids, t.truncated], [["mem-1"], true]);
  const s = await startupRecall(client, { startupRecall: { ...DEFAULTS.startupRecall, maxBytes: 100 } });
  assert.deepEqual([s.ids, s.truncated], [["mem-1"], true]);
});

test("a project override can turn per-turn recall off", async () => {
  let calls = 0;
  const client = { recall: async () => { calls++; return { text: "" }; } };
  const cfg = { turnRecall: { ...DEFAULTS.turnRecall }, projectOverrides: { "project:x": { enabled: false } } };
  await turnRecall(client, "hello", { projectTag: "project:x", projectLabel: "x" }, cfg);
  assert.equal(calls, 0);
  await turnRecall(client, "hello", { projectTag: "project:y", projectLabel: "y" }, cfg);
  assert.equal(calls, 1);
});

test("the recall command redacts a secret in its query", async () => {
  const { dir, env } = await setup({ server: URL_OK });
  const queryOut = join(dir, "q");
  const run = (q) => new Promise((res, rej) => execFile(process.execPath, [script("recall-cli"), q], { env: { ...process.env, ...env, AUTOMEM_API_KEY: "tok", MOCK_QUERY_OUT: queryOut, AUTOMEM_SYNAPSE_TEST_CLIENT: fixture("mock-client-record") } }, (e, so) => (e ? rej(e) : res(so))));
  await run(`find ${PAT}`);
  assert.equal(await readFile(queryOut, "utf8"), "find [redacted:github-token]");
});

test("the client introduces itself with the released version", async () => {
  const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  const source = await readFile(new URL("../scripts/lib/automem-client.mjs", import.meta.url), "utf8");
  assert.ok(source.includes(`name: "automem-synapse", version: "${version}"`));
});
