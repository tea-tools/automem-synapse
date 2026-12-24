import { test } from "node:test";
import assert from "node:assert/strict";
import { runHook, expectOk } from "./fixtures/run-hook.mjs";
import { fileURLToPath } from "node:url";
import { readFile, writeFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const hook = fileURLToPath(new URL("../scripts/pre-tool-use.mjs", import.meta.url));
const mockClient = new URL("./fixtures/mock-client-empty.mjs", import.meta.url).href; // file:// URL (see note in Task 9)
const throwingClient = new URL("./fixtures/mock-client-throws.mjs", import.meta.url).href;

// Every hook must exit 0; expectOk fails the test on a crash or signal.
async function run(input, env = {}) { const r = await runHook(hook, input, env); expectOk(r); return r; }
const base = { AUTOMEM_SYNAPSE_TEST_CLIENT: mockClient, AUTOMEM_API_KEY: "tok" };

// Temp config + log; returns the env to run under and the log path.
async function cfgEnv(cfg = {}, extra = {}) {
  const dir = await mkdtemp(join(tmpdir(), "amsyn-cfg-"));
  const logFile = join(dir, "synapse.log");
  const cfgPath = join(dir, "automem-synapse.json");
  await writeFile(cfgPath, JSON.stringify({ server: { url: "https://memory.example/mcp" }, observability: { logFile }, ...cfg }));
  return { env: { ...base, AUTOMEM_CONFIG_PATH: cfgPath, ...extra }, logFile };
}
const denyCfg = { writePolicy: { secretAction: "deny" } };

test("non-automem tool is ignored (allow, no output)", async () => {
  const { code, stdout } = await run({ tool_name: "Bash", tool_input: { command: "ls" } }, base);
  assert.equal(code, 0);
  assert.equal(stdout.trim(), "");
});

test("secret content is denied (secretAction deny)", async () => {
  const { env } = await cfgEnv(denyCfg);
  const { stdout } = await run({ session_id: "s", tool_name: "mcp__automem__store_memory", tool_input: { content: "api_key=abcdefghijklmnopqrstuvwx", type: "Decision", importance: 0.9 } }, env);
  const out = JSON.parse(stdout);
  assert.equal(out.hookSpecificOutput.permissionDecision, "deny");
});

test("auto-eligible write is allowed with normalized updatedInput", async () => {
  const { stdout } = await run({ session_id: "s", tool_name: "mcp__automem__store_memory", tool_input: { content: "Chose X over Y", type: "Decision", tags: ["Decision"], importance: 0.9 } }, base);
  const out = JSON.parse(stdout);
  assert.equal(out.hookSpecificOutput.permissionDecision, "allow");
  assert.equal(out.hookSpecificOutput.updatedInput.tags.includes("agent:claude-code"), true);
  assert.equal(out.hookSpecificOutput.updatedInput.metadata.category, "technical-decision"); // derived fields folded into metadata
});

test("non-auto-category write in safe-auto asks (not silent allow)", async () => {
  const { stdout } = await run({ session_id: "s", tool_name: "mcp__automem__store_memory", tool_input: { content: "a plain context note", type: "Context", tags: ["misc"], importance: 0.9 } }, base);
  assert.equal(JSON.parse(stdout).hookSpecificOutput.permissionDecision, "ask");
});

test("invalid stdin fails CLOSED (deny + exit 2)", async () => {
  const { code, signal, stdout } = await runHook(hook, "not json {", base); // expected failure: no expectOk
  assert.equal(code, 2);
  assert.equal(signal, null);
  assert.equal(JSON.parse(stdout).hookSpecificOutput.permissionDecision, "deny");
});

test("update_memory carrying a secret is denied (secretAction deny)", async () => {
  const { env } = await cfgEnv(denyCfg);
  const { stdout } = await run({ session_id: "s", tool_name: "mcp__automem__update_memory", tool_input: { memory_id: "x", content: "token=abcdefghijklmnopqrstuvwx" } }, env);
  assert.equal(JSON.parse(stdout).hookSpecificOutput.permissionDecision, "deny");
});

// CHANGED 2026-08-02. This previously asserted permissionDecision === "allow", on the
// reasoning that a delete carries no content to police. That reasoning is sound and the
// conclusion did not follow: `allow` BYPASSES the permission prompt, so the plugin was
// silently auto-approving a destructive operation it had only secret-scanned. Having no
// content to police is a reason to have no opinion, not a reason to approve.
//
// Emitting nothing (exit 0, no hookSpecificOutput) is the documented no-opinion path and
// returns the decision to the normal permission flow — the same thing this script already
// does for tools that aren't ours.
test("delete_memory yields NO opinion, so the normal permission flow decides", async () => {
  const { stdout } = await run({ session_id: "s", tool_name: "mcp__automem__delete_memory", tool_input: { memory_id: "x" } }, base);
  assert.equal(stdout.trim(), "", "must not emit a permissionDecision for a destructive op");
});

test("delete_memory carrying a secret is still DENIED, not merely deferred", async () => {
  // The no-opinion path must not become a hole: an explicit deny still outranks it.
  const { stdout } = await run({ session_id: "s", tool_name: "mcp__automem__delete_memory", tool_input: { memory_id: "x", content: "sk-ant-" + "A".repeat(24) } }, base);
  assert.equal(JSON.parse(stdout).hookSpecificOutput.permissionDecision, "deny");
});

test("associate_memories is still allowed (non-destructive, payload scanned)", async () => {
  const { stdout } = await run({ session_id: "s", tool_name: "mcp__automem__associate_memories", tool_input: { memory1_id: "a", memory2_id: "b" } }, base);
  assert.equal(JSON.parse(stdout).hookSpecificOutput.permissionDecision, "allow");
});

test("store allow-path strips unknown fields but keeps known AutoMem fields", async () => {
  const { stdout } = await run({ session_id: "s", tool_name: "mcp__automem__store_memory", tool_input: { content: "Chose X over Y", type: "Decision", tags: ["decision"], importance: 0.9, embedding: [1, 2, 3], evil: "unvetted" } }, base);
  const ui = JSON.parse(stdout).hookSpecificOutput.updatedInput;
  assert.equal("evil" in ui, false);        // unknown field never reaches AutoMem
  assert.deepEqual(ui.embedding, [1, 2, 3]); // known AutoMem field preserved
});

test("update allow-path emits an allowlisted updatedInput dropping unknown fields", async () => {
  const { stdout } = await run({ session_id: "s", tool_name: "mcp__automem__update_memory", tool_input: { memory_id: "m1", content: "tweak wording", tags: ["notes"], evil: "x" } }, base);
  const out = JSON.parse(stdout);
  assert.equal(out.hookSpecificOutput.permissionDecision, "allow");
  const ui = out.hookSpecificOutput.updatedInput;
  assert.ok(ui, "update allow should carry an allowlisted updatedInput");
  assert.equal(ui.memory_id, "m1");
  assert.equal("evil" in ui, false);
});

test("store-path log lines carry the tool name (parity with edit/delete paths)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "amsyn-log-"));
  const logFile = join(dir, "synapse.log");
  const cfgPath = join(dir, "automem-synapse.json");
  await writeFile(cfgPath, JSON.stringify({ server: { url: "https://memory.example/mcp" }, observability: { logFile } }));
  const { stdout } = await run(
    { session_id: "s", tool_name: "mcp__automem__store_memory", tool_input: { content: "Chose X over Y", type: "Decision", tags: ["decision"], importance: 0.9 } },
    { ...base, AUTOMEM_CONFIG_PATH: cfgPath },
  );
  assert.equal(JSON.parse(stdout).hookSpecificOutput.permissionDecision, "allow");
  const line = (await readFile(logFile, "utf8")).trim().split("\n").map((l) => JSON.parse(l)).find((l) => l.hook === "PreToolUse" && l.decision);
  assert.ok(line, "expected a PreToolUse decision line");
  assert.equal(line.tool, "store_memory"); // store path must be grep-filterable by tool like the others
});

test("dedupe failure degrades to allow but is logged (not silently swallowed)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "amsyn-log-"));
  const logFile = join(dir, "synapse.log");
  const cfgPath = join(dir, "automem-synapse.json");
  await writeFile(cfgPath, JSON.stringify({ server: { url: "https://memory.example/mcp" }, observability: { logFile } }));
  const { stdout } = await run(
    { session_id: "s", tool_name: "mcp__automem__store_memory", tool_input: { content: "Chose X over Y", type: "Decision", tags: ["decision"], importance: 0.9 } },
    { AUTOMEM_SYNAPSE_TEST_CLIENT: throwingClient, AUTOMEM_API_KEY: "tok", AUTOMEM_CONFIG_PATH: cfgPath },
  );
  assert.equal(JSON.parse(stdout).hookSpecificOutput.permissionDecision, "allow"); // degrades open by design
  const log = await readFile(logFile, "utf8");
  assert.match(log, /degraded/); // but the degrade is recorded
});

async function aliasEnv(extra = {}, cfg = {}) {
  const dir = await mkdtemp(join(tmpdir(), "amsyn-alias-"));
  const cfgPath = join(dir, "automem-synapse.json");
  await writeFile(cfgPath, JSON.stringify({ server: { url: "https://memory.example/mcp" }, mcpServerName: ["automem", "d9ea"], observability: { logFile: join(dir, "synapse.log") }, ...cfg }));
  return { ...base, AUTOMEM_CONFIG_PATH: cfgPath, ...extra };
}

test("second alias is governed (secretAction deny)", async () => {
  const { stdout } = await run({ session_id: "s", tool_name: "mcp__d9ea__store_memory", tool_input: { content: "api_key=abcdefghijklmnopqrstuvwx", type: "Decision", importance: 0.9 } }, await aliasEnv({}, denyCfg));
  assert.equal(JSON.parse(stdout).hookSpecificOutput.permissionDecision, "deny");
});

test("second alias is governed (redact)", async () => {
  const { stdout } = await run({ session_id: "s", tool_name: "mcp__d9ea__store_memory", tool_input: { content: "Chose X; api_key=abcdefghijklmnopqrstuvwx", type: "Decision", tags: ["decision"], importance: 0.9 } }, await aliasEnv());
  assert.equal(stdout.includes("abcdefghijklmnopqrstuvwx"), false, stdout);
  const out = JSON.parse(stdout).hookSpecificOutput;
  assert.equal(out.permissionDecision, "allow");
  assert.match(out.updatedInput.content, /\[redacted:secret-assignment\]/);
});

test("unrelated server's store_memory is ignored", async () => {
  const { code, stdout } = await run({ session_id: "s", tool_name: "mcp__notes__store_memory", tool_input: { content: "api_key=abcdefghijklmnopqrstuvwx" } }, await aliasEnv());
  assert.equal(code, 0);
  assert.equal(stdout.trim(), "");
});

test("dup hint names the matched server", async () => {
  const hitClient = new URL("./fixtures/mock-client.mjs", import.meta.url).href; // recall returns score 0.9
  const { stdout } = await run(
    { session_id: "s", tool_name: "mcp__d9ea__store_memory", tool_input: { content: "Chose X over Y", type: "Decision", tags: ["decision"], importance: 0.9 } },
    await aliasEnv({ AUTOMEM_SYNAPSE_TEST_CLIENT: hitClient }),
  );
  const out = JSON.parse(stdout).hookSpecificOutput;
  assert.equal(out.permissionDecision, "ask");
  assert.ok(out.permissionDecisionReason.includes("mcp__d9ea__update_memory"));
});

test("second alias gates update, delete and associate", async () => {
  const cfg = { mcpServerName: ["automem", "uuid-x"] };
  const upd = await run({ session_id: "s", tool_name: "mcp__uuid-x__update_memory", tool_input: { memory_id: "m1", content: "Chose X over Y", tags: ["decision"] } }, await aliasEnv({}, cfg));
  assert.equal(JSON.parse(upd.stdout).hookSpecificOutput.permissionDecision, "allow");
  const assoc = await run({ session_id: "s", tool_name: "mcp__uuid-x__associate_memories", tool_input: { memory1_id: "a", memory2_id: "b", type: "RELATES_TO" } }, await aliasEnv({}, cfg));
  assert.equal(JSON.parse(assoc.stdout).hookSpecificOutput.permissionDecision, "allow");

  // A clean delete is intentionally no-opinion: empty stdout, and the log records it.
  const dir = await mkdtemp(join(tmpdir(), "amsyn-alias-"));
  const logFile = join(dir, "synapse.log");
  const cfgPath = join(dir, "automem-synapse.json");
  await writeFile(cfgPath, JSON.stringify({ ...cfg, observability: { logFile } }));
  const env = { ...base, AUTOMEM_CONFIG_PATH: cfgPath };
  const del = await run({ session_id: "s", tool_name: "mcp__uuid-x__delete_memory", tool_input: { memory_id: "m1" } }, env);
  assert.equal(del.stdout.trim(), "");
  const lines = (await readFile(logFile, "utf8")).trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(lines.some((l) => l.tool === "delete_memory" && l.decision === "no-opinion"));

  // A secret-bearing delete still denies.
  const secret = await run({ session_id: "s", tool_name: "mcp__uuid-x__delete_memory", tool_input: { memory_id: "api_key=abcdefghij" + "klmnopqrstuvwx" } }, env);
  assert.equal(JSON.parse(secret.stdout).hookSpecificOutput.permissionDecision, "deny");
});

// ---------------------------------------------------------------------------
// Dedupe token from server.tokenCommand. The child env is passed exactly as
// built — AUTOMEM_API_KEY is absent.
// ---------------------------------------------------------------------------
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tokenFixture } from "./fixtures/token-setup.mjs";

async function runExact(input, env) { const r = await runHook(hook, input, env, { merge: false }); expectOk(r); return r; }
const store = () => ({ session_id: randomUUID(), tool_use_id: randomUUID(), tool_name: "mcp__automem__store_memory", tool_input: { content: "Chose X over Y", type: "Decision", tags: ["Decision"], importance: 0.9 } });

test("dedupe uses command token", async () => {
  const f = await tokenFixture(["ok", "cmdtok"]);
  const { stdout } = await runExact(store(), f.env);
  assert.equal(await readFile(f.tokenOut, "utf8"), "cmdtok");
  assert.equal(JSON.parse(stdout).hookSpecificOutput.permissionDecision, "allow");
});

test("delete/associate/update and unrelated tools never spawn", async () => {
  const f = await tokenFixture(["ok", "cmdtok"]);
  // [tool, input, expected decision]; null = no opinion (empty stdout)
  for (const [tool_name, tool_input, want] of [
    ["mcp__automem__delete_memory", { memory_id: "m1" }, null],
    ["mcp__automem__associate_memories", { memory1_id: "a", memory2_id: "b", type: "RELATES_TO" }, "allow"],
    ["mcp__automem__update_memory", { memory_id: "m1", content: "Chose X over Y", tags: ["Decision"] }, "allow"],
    ["Bash", { command: "ls" }, null],
  ]) {
    const r = await runExact({ session_id: randomUUID(), tool_use_id: randomUUID(), tool_name, tool_input }, f.env);
    assert.equal(r.code, 0, tool_name);
    if (want === null) assert.equal(r.stdout, "", tool_name);
    else assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, want, tool_name);
  }
  assert.equal(existsSync(f.sentinel), false);
});

test("dedupeBeforeWrite false never spawns", async () => {
  const f = await tokenFixture(["ok", "cmdtok"], { writePolicy: { dedupeBeforeWrite: false } });
  const { stdout } = await runExact(store(), f.env);
  assert.equal(JSON.parse(stdout).hookSpecificOutput.permissionDecision, "allow");
  assert.equal(existsSync(f.sentinel), false);
});

test("client error carrying the token is redacted in the log", async () => {
  const f = await tokenFixture(["ok", "cmdtok"]);
  const { stdout } = await runExact(store(), { ...f.env, MOCK_THROW_WITH_TOKEN: "1" });
  assert.equal(JSON.parse(stdout).hookSpecificOutput.permissionDecision, "allow"); // dedupe degrades open
  const log = await readFile(f.log, "utf8");
  assert.ok(log.includes('"dedupe":"degraded"'), log);
  assert.equal(log.includes("cmdtok"), false, log);
});

test("a token from tokenCommand is redacted in a store and kept out of the dedupe query", async () => {
  const f = await tokenFixture(["ok", "cmdtok"]);
  const query = join(f.dir, "query");
  const input = store();
  input.tool_input.content = "Chose X; key is cmdtok today";
  input.tool_input.metadata = { note: "cmdtok" };
  const { stdout } = await runExact(input, { ...f.env, AUTOMEM_SYNAPSE_TEST_CLIENT: recordClient, MOCK_QUERY_OUT: query });
  const out = JSON.parse(stdout).hookSpecificOutput;
  assert.equal(out.permissionDecision, "allow");
  assert.equal(out.updatedInput.content, "Chose X; key is [redacted:token] today");
  assert.equal(stdout.includes("cmdtok"), false, stdout);
  assert.equal((await readFile(query, "utf8")).includes("cmdtok"), false);
  assert.equal((await readFile(f.sentinel, "utf8")).trim(), "ok"); // one spawn, shared with dedupe
});

test("a token from tokenCommand denies a store under secretAction deny", async () => {
  const f = await tokenFixture(["ok", "cmdtok"], { writePolicy: { secretAction: "deny" } });
  const input = store();
  input.tool_input.content = "Chose X; key is cmdtok today";
  const { stdout } = await runExact(input, f.env);
  assert.equal(JSON.parse(stdout).hookSpecificOutput.permissionDecision, "deny");
  assert.equal(stdout.includes("cmdtok"), false, stdout);
});

test("slow command still emits a decision before the hook timeout", async () => {
  const f = await tokenFixture(["sleep"], { server: { tokenCommandTimeoutMs: 60000 } });
  const t0 = Date.now();
  const { stdout } = await runExact(store(), f.env);
  const ms = Date.now() - t0;
  assert.ok(ms < 10000, `took ${ms} ms`); // hooks.json PreToolUse timeout is 10 s
  assert.equal(JSON.parse(stdout).hookSpecificOutput.permissionDecision, "allow");
  const degraded = (await readFile(f.log, "utf8")).trim().split("\n").map((l) => JSON.parse(l)).find((l) => l.dedupe === "degraded");
  assert.equal(degraded.reason, "timeout"); // the token command's fixed reason code, not free text
});

// ---------------------------------------------------------------------------
// #6: redact secrets instead of denying the whole write (default secretAction).
// Secret literals are split with + so the source never holds a contiguous token.
// ---------------------------------------------------------------------------
const recordClient = new URL("./fixtures/mock-client-record.mjs", import.meta.url).href;
const ANT = "sk-ant-" + "api03abcdefghijklmnopqrstuvwx";
const ANT_BODY = "api03abcdefghijklmnopqrstuvwx"; // any fragment of the key showing up is a leak
const leaks = (s) => s.includes(ANT_BODY) || s.includes("sk-ant-");
const storeInput = (extra = {}) => ({ content: `Chose X; rotated ${ANT} yesterday`, type: "Decision", tags: ["decision"], importance: 0.9, ...extra });
const nestedMeta = () => ({ a: { b: [{ c: ANT }, "ok"], n: 1 }, list: ["x", ["y", ANT]] });

test("auto store with a secret: allow + updatedInput redacted + reason announces it", async () => {
  const { env } = await cfgEnv();
  const { stdout } = await run({ session_id: "s", tool_name: "mcp__automem__store_memory", tool_input: storeInput({ metadata: nestedMeta() }) }, env);
  assert.equal(leaks(stdout), false, stdout);
  const j = JSON.parse(stdout);
  const out = j.hookSpecificOutput;
  assert.equal(out.permissionDecision, "allow");
  assert.equal(out.updatedInput.content, "Chose X; rotated [redacted:anthropic-key] yesterday");
  assert.match(out.permissionDecisionReason, /redacted 3 secrets \(anthropic-key\)/);
  assert.equal(j.systemMessage, "automem-synapse redacted 3 secrets (anthropic-key) before storing");
  assert.equal(out.updatedInput.metadata.a.n, 1);                 // nested shape preserved
  assert.equal(out.updatedInput.metadata.a.b[0].c, "[redacted:anthropic-key]");
  assert.equal(out.updatedInput.metadata.category, "technical-decision");
});

test("single redaction reason reads 'redacted 1 secret (kind)'", async () => {
  const { env } = await cfgEnv();
  const { stdout } = await run({ session_id: "s", tool_name: "mcp__automem__store_memory", tool_input: storeInput() }, env);
  const j = JSON.parse(stdout);
  assert.match(j.hookSpecificOutput.permissionDecisionReason, /redacted 1 secret \(anthropic-key\)/);
  assert.equal(j.systemMessage, "automem-synapse redacted 1 secret (anthropic-key) before storing");
});

test("no systemMessage and unchanged reason without redactions", async () => {
  const { env } = await cfgEnv();
  const { stdout } = await run({ session_id: "s", tool_name: "mcp__automem__store_memory", tool_input: { content: "Chose X over Y", type: "Decision", tags: ["decision"], importance: 0.9 } }, env);
  const j = JSON.parse(stdout);
  assert.equal("systemMessage" in j, false);
  assert.equal(j.hookSpecificOutput.permissionDecisionReason, "Vetted by automem-synapse");
});

test("propose store with a secret: ask carries updatedInput", async () => {
  const { env } = await cfgEnv();
  const { stdout } = await run({ session_id: "s", tool_name: "mcp__automem__store_memory", tool_input: { content: `a plain note ${ANT}`, type: "Context", tags: ["misc"], importance: 0.9, metadata: nestedMeta() } }, env);
  assert.equal(leaks(stdout), false, stdout);
  const out = JSON.parse(stdout).hookSpecificOutput;
  assert.equal(out.permissionDecision, "ask");
  assert.match(out.permissionDecisionReason, /redacted 3 secrets \(anthropic-key\)/);
  assert.equal(out.updatedInput.content, "a plain note [redacted:anthropic-key]");
  assert.equal(out.updatedInput.metadata.list[1][1], "[redacted:anthropic-key]");
});

test("propose store without a secret: ask carries no updatedInput (unchanged)", async () => {
  const { env } = await cfgEnv();
  const { stdout } = await run({ session_id: "s", tool_name: "mcp__automem__store_memory", tool_input: { content: "a plain context note", type: "Context", tags: ["misc"], importance: 0.9 } }, env);
  const out = JSON.parse(stdout).hookSpecificOutput;
  assert.equal(out.permissionDecision, "ask");
  assert.equal("updatedInput" in out, false);
});

test("update_memory with a secret: allow carries redacted content and no synthesized fields", async () => {
  const { env } = await cfgEnv();
  const { stdout } = await run({ session_id: "s", tool_name: "mcp__automem__update_memory", tool_input: { memory_id: "m1", content: `fix ${ANT}` } }, env);
  assert.equal(leaks(stdout), false, stdout);
  const j = JSON.parse(stdout);
  const out = j.hookSpecificOutput;
  assert.equal(out.permissionDecision, "allow");
  assert.deepEqual(out.updatedInput, { memory_id: "m1", content: "fix [redacted:anthropic-key]" });
  assert.match(out.permissionDecisionReason, /redacted 1 secret \(anthropic-key\)/);
  assert.match(j.systemMessage, /redacted 1 secret \(anthropic-key\)/);
});

test("update_memory with a secret in a confirm category: ask carries redacted input", async () => {
  const { env } = await cfgEnv();
  const { stdout } = await run({ session_id: "s", tool_name: "mcp__automem__update_memory", tool_input: { memory_id: "m1", content: "ok", tags: ["personal"], metadata: nestedMeta() } }, env);
  assert.equal(leaks(stdout), false, stdout);
  const out = JSON.parse(stdout).hookSpecificOutput;
  assert.equal(out.permissionDecision, "ask");
  assert.equal(out.updatedInput.metadata.a.b[0].c, "[redacted:anthropic-key]");
  assert.deepEqual(out.updatedInput.tags, ["personal"]);
});

test("dedupe query is the redacted content", async () => {
  const qFile = join(await mkdtemp(join(tmpdir(), "amsyn-q-")), "q.txt");
  const { env } = await cfgEnv({}, { AUTOMEM_SYNAPSE_TEST_CLIENT: recordClient, MOCK_QUERY_OUT: qFile });
  const { stdout } = await run({ session_id: "s", tool_name: "mcp__automem__store_memory", tool_input: storeInput() }, env);
  const q = await readFile(qFile, "utf8");
  assert.equal(leaks(q), false, q);
  assert.ok(q.includes("[redacted:anthropic-key]"), q);
  assert.equal(JSON.parse(stdout).hookSpecificOutput.permissionDecision, "allow");
});

test("duplicate-hit ask on a redacted write carries updatedInput and leaks nothing", async () => {
  const qFile = join(await mkdtemp(join(tmpdir(), "amsyn-q-")), "q.txt");
  const { env } = await cfgEnv({}, { AUTOMEM_SYNAPSE_TEST_CLIENT: recordClient, MOCK_QUERY_OUT: qFile, MOCK_SCORE: "0.95" });
  const { stdout } = await run({ session_id: "s", tool_name: "mcp__automem__store_memory", tool_input: storeInput({ metadata: nestedMeta() }) }, env);
  assert.equal(leaks(stdout), false, stdout);
  assert.equal(leaks(await readFile(qFile, "utf8")), false);
  const out = JSON.parse(stdout).hookSpecificOutput;
  assert.equal(out.permissionDecision, "ask");
  assert.match(out.permissionDecisionReason, /Possible duplicate of memory m1.*redacted 3 secrets/);
  assert.equal(out.updatedInput.content, "Chose X; rotated [redacted:anthropic-key] yesterday");
  assert.equal(out.updatedInput.metadata.list[1][1], "[redacted:anthropic-key]");
});

test("log records redacted kinds, never values", async () => {
  const { env, logFile } = await cfgEnv();
  await run({ session_id: "s", tool_name: "mcp__automem__store_memory", tool_input: storeInput() }, env);
  const log = await readFile(logFile, "utf8");
  assert.equal(leaks(log), false, log);
  const line = log.trim().split("\n").map((l) => JSON.parse(l)).find((l) => l.decision === "allow");
  assert.deepEqual(line.redacted, ["anthropic-key"]);
});

test("delete_memory with a secret still denies", async () => {
  const { env } = await cfgEnv();
  const { stdout } = await run({ session_id: "s", tool_name: "mcp__automem__delete_memory", tool_input: { memory_id: "x", content: ANT } }, env);
  assert.equal(JSON.parse(stdout).hookSpecificOutput.permissionDecision, "deny");
  assert.equal(leaks(stdout), false);
});

test("secret in delete memory_id or an association id denies", async () => {
  const { env } = await cfgEnv();
  for (const [tool_name, tool_input] of [
    ["mcp__automem__delete_memory", { memory_id: ANT }],
    ["mcp__automem__associate_memories", { memory1_id: "a", memory2_id: ANT, type: "RELATES_TO" }],
    ["mcp__automem__associate_memories", { memory1_id: "a", memory2_id: "b", extra: { [ANT]: 1 } }],
  ]) {
    const { stdout } = await run({ session_id: "s", tool_name, tool_input }, env);
    assert.equal(JSON.parse(stdout).hookSpecificOutput.permissionDecision, "deny", JSON.stringify(tool_input).slice(0, 40));
    assert.equal(leaks(stdout), false);
  }
});

test("a secret in a passthrough field is never forwarded (quoted assignment JSON hides)", async () => {
  const { env } = await cfgEnv();
  const pw = 'password = "S3cr3t' + 'Pass2024"';
  for (const [tool_name, tool_input] of [
    ["mcp__automem__store_memory", { content: "Chose X over Y", type: "Decision", tags: ["decision"], importance: 0.9, t_valid: pw }],
    ["mcp__automem__store_memory", { content: "a plain context note", type: "Context", tags: ["misc"], importance: 0.9, t_valid: pw }],
    ["mcp__automem__update_memory", { memory_id: "m1", content: "tweak", t_invalid: pw }],
    ["mcp__automem__update_memory", { memory_id: ANT, content: "tweak" }],
  ]) {
    const { stdout } = await run({ session_id: "s", tool_name, tool_input }, env);
    assert.equal(stdout.includes("S3cr3tPass2024") || leaks(stdout), false, stdout);
    const out = JSON.parse(stdout).hookSpecificOutput;
    assert.equal(out.permissionDecision, "deny", tool_name);
    assert.match(out.permissionDecisionReason, /secret could not be safely redacted/);
  }
});

test("an unknown field carrying a secret blocks the raw-forwarding ask", async () => {
  const { env } = await cfgEnv();
  const { stdout } = await run({ session_id: "s", tool_name: "mcp__automem__store_memory", tool_input: { content: "a plain context note", type: "Context", tags: ["misc"], importance: 0.9, evil: ANT } }, env);
  assert.equal(JSON.parse(stdout).hookSpecificOutput.permissionDecision, "deny");
  assert.equal(leaks(stdout), false);
});

test("unterminated private key in a store denies", async () => {
  const { env } = await cfgEnv();
  const { stdout } = await run({ session_id: "s", tool_name: "mcp__automem__store_memory", tool_input: { content: "-----BEGIN RSA " + "PRIVATE KEY-----\nMIIEowIBAAKCAQEAabcdef", type: "Decision", tags: ["decision"], importance: 0.9 } }, env);
  const out = JSON.parse(stdout).hookSpecificOutput;
  assert.equal(out.permissionDecision, "deny");
  assert.match(out.permissionDecisionReason, /secret could not be safely redacted/);
  assert.equal(stdout.includes("MIIEow"), false);
});

test("fail-closed error output never echoes a secret from malformed stdin", async () => {
  const { code, stdout } = await runHook(hook, `{"tool_input":{"content":"${ANT}"} oops`, base);
  assert.equal(code, 2);
  assert.equal(JSON.parse(stdout).hookSpecificOutput.permissionDecision, "deny");
  assert.equal(leaks(stdout), false, stdout);
});

test("fail-closed deny reason carries only the gate-error class", async () => {
  // Malformed stdin quoting prose and a number that looks like a status code.
  const { code, stdout } = await runHook(hook, `{"tool_input":{"content":"Chose 503 over Y; prefers tea"}} oops`, base);
  assert.equal(code, 2);
  const out = JSON.parse(stdout).hookSpecificOutput;
  assert.equal(out.permissionDecision, "deny");
  assert.equal(out.permissionDecisionReason, "automem-synapse gate error (fail-closed): gate-error");
  assert.equal(stdout.includes("prefers tea"), false);
});

test("a secret-assignment value's tail past the scan charset is not stored", async () => {
  const { env } = await cfgEnv();
  const { stdout } = await run({ session_id: "s", tool_name: "mcp__automem__store_memory", tool_input: { content: "Chose X; api_key: abcd1234" + "efgh5678#ijkl9012 done", type: "Decision", tags: ["decision"], importance: 0.9 } }, env);
  assert.equal(stdout.includes("ijkl9012"), false, stdout);
  const out = JSON.parse(stdout).hookSpecificOutput;
  assert.equal(out.permissionDecision, "allow");
  assert.equal(out.updatedInput.content, "Chose X; [redacted:secret-assignment] done");
});

// ── credential stored as a metadata key/value pair ────────────────────────────
const PW = "S3cr3tPass" + "2024";

test("store metadata {password: ...} is redacted, key kept, announced", async () => {
  const { env } = await cfgEnv();
  const { stdout } = await run({ session_id: "s", tool_name: "mcp__automem__store_memory", tool_input: { content: "Chose X over Y", type: "Decision", tags: ["decision"], importance: 0.9, metadata: { password: PW, rows: [{ db: { apiKey: "abcdEFGH" + "12345678" } }] } } }, env);
  assert.equal(stdout.includes(PW) || stdout.includes("abcdEFGH"), false, stdout);
  const j = JSON.parse(stdout);
  assert.equal(j.hookSpecificOutput.permissionDecision, "allow");
  assert.equal(j.hookSpecificOutput.updatedInput.metadata.password, "[redacted:secret-assignment]");
  assert.equal(j.hookSpecificOutput.updatedInput.metadata.rows[0].db.apiKey, "[redacted:secret-assignment]");
  assert.equal(j.systemMessage, "automem-synapse redacted 2 secrets (secret-assignment) before storing");
});

test("store metadata {password: ...} denies under secretAction deny", async () => {
  const { env } = await cfgEnv(denyCfg);
  const { stdout } = await run({ session_id: "s", tool_name: "mcp__automem__store_memory", tool_input: { content: "Chose X over Y", type: "Decision", tags: ["decision"], importance: 0.9, metadata: { password: PW } } }, env);
  assert.equal(JSON.parse(stdout).hookSpecificOutput.permissionDecision, "deny");
  assert.equal(stdout.includes(PW), false);
});

test("update_memory metadata key/value credential is redacted", async () => {
  const { env } = await cfgEnv();
  const { stdout } = await run({ session_id: "s", tool_name: "mcp__automem__update_memory", tool_input: { memory_id: "m1", metadata: { db_password: PW } } }, env);
  assert.equal(stdout.includes(PW), false, stdout);
  const out = JSON.parse(stdout).hookSpecificOutput;
  assert.equal(out.permissionDecision, "allow");
  assert.deepEqual(out.updatedInput, { memory_id: "m1", metadata: { db_password: "[redacted:secret-assignment]" } });
});

test("final-payload scan catches a key/value credential in a passthrough object", async () => {
  const { env } = await cfgEnv();
  const { stdout } = await run({ session_id: "s", tool_name: "mcp__automem__store_memory", tool_input: { content: "Chose X over Y", type: "Decision", tags: ["decision"], importance: 0.9, t_valid: { password: PW } } }, env);
  assert.equal(stdout.includes(PW), false, stdout);
  const out = JSON.parse(stdout).hookSpecificOutput;
  assert.equal(out.permissionDecision, "deny");
  assert.match(out.permissionDecisionReason, /secret could not be safely redacted/);
});

test("a key in category is redacted before lowercasing, never forwarded in any case", async () => {
  const { env } = await cfgEnv();
  const aws = "AKIA" + "1234567890ABCD12";
  const { stdout } = await run({ session_id: "s", tool_name: "mcp__automem__store_memory", tool_input: { content: `a plain note ${ANT}`, type: "Context", tags: ["misc"], importance: 0.9, category: aws } }, env);
  assert.equal(stdout.toLowerCase().includes(aws.toLowerCase()), false, stdout);
  assert.equal(leaks(stdout), false, stdout);
  const out = JSON.parse(stdout).hookSpecificOutput;
  assert.ok(out.permissionDecision === "deny" || out.updatedInput.metadata.category === "[redacted:aws-access-key]", stdout);
});

test("JSON-style content in a store has its credential value redacted", async () => {
  const { env } = await cfgEnv();
  const { stdout } = await run({ session_id: "s", tool_name: "mcp__automem__store_memory", tool_input: { content: 'Chose X; config {"api_key": "S3cr3tPass' + '2024"}', type: "Decision", tags: ["decision"], importance: 0.9 } }, env);
  assert.equal(stdout.includes("S3cr3tPass2024"), false, stdout);
  const out = JSON.parse(stdout).hookSpecificOutput;
  assert.equal(out.permissionDecision, "allow");
  assert.match(out.updatedInput.content, /\[redacted:secret-assignment\]/);
});

// ---- final fix wave ----
const PEM_BODY = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC" + "QWERTYasdfgh1234567890zxcv";

test("C1: Bearer eating an unterminated key header still denies, body never forwarded", async () => {
  const qFile = join(await mkdtemp(join(tmpdir(), "amsyn-q-")), "q.txt");
  const { env } = await cfgEnv({}, { AUTOMEM_SYNAPSE_TEST_CLIENT: recordClient, MOCK_QUERY_OUT: qFile });
  const { stdout } = await run({ session_id: "s", tool_name: "mcp__automem__store_memory", tool_input: { content: "Chose X; Bearer -----BEGIN " + "PRIVATE KEY-----\n" + PEM_BODY, type: "Decision", tags: ["decision"], importance: 0.9 } }, env);
  const out = JSON.parse(stdout).hookSpecificOutput;
  assert.equal(out.permissionDecision, "deny");
  assert.equal(stdout.includes("MIIEvQ"), false);
  await assert.rejects(readFile(qFile, "utf8"), "dedupe query must never run");
});

test("C2: escaped quote inside a quoted password leaves no tail in updatedInput or the dedupe query", async () => {
  const qFile = join(await mkdtemp(join(tmpdir(), "amsyn-q-")), "q.txt");
  const { env } = await cfgEnv({}, { AUTOMEM_SYNAPSE_TEST_CLIENT: recordClient, MOCK_QUERY_OUT: qFile });
  const content = 'Chose X; config {"password":"sample123456\\"privateTail"} ok';
  const { stdout } = await run({ session_id: "s", tool_name: "mcp__automem__store_memory", tool_input: { content, type: "Decision", tags: ["decision"], importance: 0.9 } }, env);
  assert.equal(stdout.includes("privateTail"), false, stdout);
  assert.equal((await readFile(qFile, "utf8")).includes("privateTail"), false);
  assert.equal(JSON.parse(stdout).hookSpecificOutput.permissionDecision, "allow");
});

test("C2: multiline quoted value leaves no second-line tail", async () => {
  const { env } = await cfgEnv();
  const content = 'Chose X; password="sample123456\nsecondLineTail" ok';
  const { stdout } = await run({ session_id: "s", tool_name: "mcp__automem__store_memory", tool_input: { content, type: "Decision", tags: ["decision"], importance: 0.9 } }, env);
  assert.equal(stdout.includes("secondLineTail"), false, stdout);
});

// I4 (writes): the exact token, when known from env/config (never by spawning a command).
const WTOK = "Zq9" + "opaqueTokenValue_77";
const storeTok = (extra = {}) => ({ content: `Chose X; the key was ${WTOK} once`, type: "Decision", tags: ["decision"], importance: 0.9, ...extra });

test("I4: a known token in a store is redacted, announced, and kept out of the dedupe query", async () => {
  const qFile = join(await mkdtemp(join(tmpdir(), "amsyn-q-")), "q.txt");
  const { env } = await cfgEnv({}, { AUTOMEM_API_KEY: WTOK, AUTOMEM_SYNAPSE_TEST_CLIENT: recordClient, MOCK_QUERY_OUT: qFile });
  const { stdout } = await run({ session_id: "s", tool_name: "mcp__automem__store_memory", tool_input: storeTok({ metadata: { note: WTOK } }) }, env);
  assert.equal(stdout.includes(WTOK), false, stdout);
  assert.equal((await readFile(qFile, "utf8")).includes(WTOK), false);
  const j = JSON.parse(stdout);
  assert.equal(j.hookSpecificOutput.permissionDecision, "allow");
  assert.equal(j.hookSpecificOutput.updatedInput.content, "Chose X; the key was [redacted:token] once");
  assert.match(j.systemMessage, /redacted 2 secrets \(token\)/);
});

test("I4: a token-only redaction on an ask still forwards the redacted input", async () => {
  const { env } = await cfgEnv({}, { AUTOMEM_API_KEY: WTOK });
  const { stdout } = await run({ session_id: "s", tool_name: "mcp__automem__store_memory", tool_input: storeTok({ type: "Context", tags: [] }) }, env);
  const out = JSON.parse(stdout).hookSpecificOutput;
  assert.equal(out.permissionDecision, "ask");
  assert.equal(stdout.includes(WTOK), false, stdout);
  assert.match(out.updatedInput.content, /\[redacted:token\]/);
});

test("I4: a known token denies under secretAction deny, in delete/associate IDs, and in passthrough fields", async () => {
  const deny = await cfgEnv(denyCfg, { AUTOMEM_API_KEY: WTOK });
  const plain = await cfgEnv({}, { AUTOMEM_API_KEY: WTOK });
  for (const [env, tool_name, tool_input] of [
    [deny.env, "mcp__automem__store_memory", storeTok()],
    [deny.env, "mcp__automem__update_memory", { memory_id: "m1", content: "x " + WTOK }],
    [plain.env, "mcp__automem__delete_memory", { memory_id: WTOK }],
    [plain.env, "mcp__automem__associate_memories", { memory1_id: "a", memory2_id: WTOK, type: "RELATES_TO" }],
    [plain.env, "mcp__automem__store_memory", storeTok({ content: "Chose X over Y", t_valid: WTOK })],
  ]) {
    const { stdout } = await run({ session_id: "s", tool_name, tool_input }, env);
    assert.equal(JSON.parse(stdout).hookSpecificOutput.permissionDecision, "deny", `${tool_name} ${JSON.stringify(tool_input)}`);
    assert.equal(stdout.includes(WTOK), false);
  }
});

test("I4: update_memory with a known token is redacted", async () => {
  const { env } = await cfgEnv({}, { AUTOMEM_API_KEY: WTOK });
  const { stdout } = await run({ session_id: "s", tool_name: "mcp__automem__update_memory", tool_input: { memory_id: "m1", content: "now " + WTOK } }, env);
  const out = JSON.parse(stdout).hookSpecificOutput;
  assert.equal(stdout.includes(WTOK), false, stdout);
  assert.equal(out.updatedInput.content, "now [redacted:token]");
});

// I7: an invalid config can't establish the aliases, so any write-suffixed tool fails closed.
async function badCfgEnv(body) {
  const dir = await mkdtemp(join(tmpdir(), "amsyn-bad-"));
  const cfgPath = join(dir, "automem-synapse.json");
  if (body !== undefined) await writeFile(cfgPath, body);
  return { ...base, AUTOMEM_CONFIG_PATH: cfgPath, HOME: dir }; // HOME: the default log lands in the temp dir
}

test("I7: invalid JSON config denies every write-suffixed tool, any server name", async () => {
  const env = await badCfgEnv("{ oops");
  for (const tool of ["mcp__8f3c2a10-uuid__store_memory", "mcp__automem__store_memory", "mcp__x__update_memory", "mcp__x__delete_memory", "mcp__x__associate_memories"]) {
    const { stdout } = await run({ session_id: "s", tool_name: tool, tool_input: { content: "Chose X", type: "Decision", importance: 0.9 } }, env);
    const out = JSON.parse(stdout).hookSpecificOutput;
    assert.equal(out.permissionDecision, "deny", tool);
    assert.equal(out.permissionDecisionReason, "Blocked by automem-synapse: config unreadable or invalid JSON");
  }
  const other = await run({ session_id: "s", tool_name: "mcp__x__recall_memory", tool_input: {} }, env);
  assert.equal(other.stdout.trim(), "");
});

test("I7: a missing config keeps today's behaviour (unconfigured alias is not ours)", async () => {
  const env = await badCfgEnv(undefined);
  const { stdout } = await run({ session_id: "s", tool_name: "mcp__8f3c2a10-uuid__store_memory", tool_input: { content: "Chose X" } }, env);
  assert.equal(stdout.trim(), "");
});

test("M10: a dedupe skipped by token backoff logs the fixed reason, not 'other'", async () => {
  const f = await tokenFixture(["ok", "cmdtok"]);
  await writeFile(f.log + ".token-backoff.json", JSON.stringify({ until: Date.now() + 60000, reason: "exit" }));
  const { stdout } = await runExact(store(), f.env);
  assert.equal(JSON.parse(stdout).hookSpecificOutput.permissionDecision, "allow");
  const line = (await readFile(f.log, "utf8")).trim().split("\n").map((l) => JSON.parse(l)).find((l) => l.dedupe === "degraded");
  assert.equal(line.token, "command-failed");
  assert.equal(line.reason, "backoff");
  assert.equal("error" in line, false);
  assert.equal(existsSync(f.sentinel), false);
});

// ---- fix wave 2: N1-N3 through the gate (each was an `auto` allow that leaked) ----
test("N1-N3: gate repros never forward the tail, the key body or the JWT", async () => {
  const jwt = "eyJhbGciOiJIUzI1NiJ9." + "eyJzdWIiOiIxMjMifQ.abc123";
  for (const [content, apiKey, leak, want] of [
    ["Chose X; -----BEGIN " + "PRIVATE KEY-----\nYWJj", "PRIVATE", "YWJj", "deny"],
    ["Chose X; password=opaque123456" + "privateTail ok", "opaque123456", "privateTail", "allow"],
    ['Chose X; password=sample123456,password="second123456 privateTail" ok', undefined, "privateTail", "allow"],
    ["Chose X; Bearer abc,Bearer privateTail ok", undefined, "privateTail", "allow"],
    ["Chose X; flag -" + jwt + " ok", undefined, "abc123", "allow"],
  ]) {
    const { env } = await cfgEnv({}, apiKey ? { AUTOMEM_API_KEY: apiKey } : {});
    const { stdout } = await run({ session_id: "s", tool_name: "mcp__automem__store_memory", tool_input: { content, type: "Decision", tags: ["decision"], importance: 0.9 } }, env);
    assert.equal(stdout.includes(leak), false, `${content} -> ${stdout}`);
    assert.equal(JSON.parse(stdout).hookSpecificOutput.permissionDecision, want, content);
  }
});

test("N6: label-shaped content carrying the token is denied under deny mode and redacted under redact", async () => {
  const tok = "opaquesynthetic" + "secret";
  const content = `Chose X; [redacted:${tok}] ok`;
  for (const [cfg, want] of [[denyCfg, "deny"], [{}, "allow"]]) {
    const { env } = await cfgEnv(cfg, { AUTOMEM_API_KEY: tok });
    const { stdout } = await run({ session_id: "s", tool_name: "mcp__automem__store_memory", tool_input: { content, type: "Decision", tags: ["decision"], importance: 0.9 } }, env);
    assert.equal(stdout.includes(tok), false, stdout);
    assert.equal(JSON.parse(stdout).hookSpecificOutput.permissionDecision, want);
  }
});

test("W3: ambiguous overlapping credentials deny a store", async () => {
  const { env } = await cfgEnv();
  const { stdout } = await run({ session_id: "s", tool_name: "mcp__automem__store_memory", tool_input: { content: "Chose X; Bearer Bearer privateTail", type: "Decision", tags: ["decision"], importance: 0.9 } }, env);
  assert.equal(JSON.parse(stdout).hookSpecificOutput.permissionDecision, "deny");
  assert.equal(stdout.includes("privateTail"), false);
});
