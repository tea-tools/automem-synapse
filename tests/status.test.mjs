import { test } from "node:test";
import assert from "node:assert/strict";
import { runHook, expectOk } from "./fixtures/run-hook.mjs";
import { fileURLToPath } from "node:url";
import { writeFile, readFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync } from "node:fs";

const status = fileURLToPath(new URL("../scripts/status.mjs", import.meta.url));
const mockClient = new URL("./fixtures/mock-client.mjs", import.meta.url).href; // file:// URL

// process.env minus AUTOMEM_CONFIG_PATH: an exported shell value must not defeat config isolation.
function envNoConfig() { const { AUTOMEM_CONFIG_PATH, ...rest } = process.env; return rest; }
// Env is passed exactly as given; a crash or signal fails the test instead of yielding "".
async function statusOut(env) { const r = await runHook(status, "", env, { merge: false }); expectOk(r); return r.stdout; }
async function statusExact(env) { return JSON.parse(await statusOut(env)); }

test("status prints health and config summary as JSON", async () => {
  const out = await statusOut({ ...envNoConfig(), AUTOMEM_SYNAPSE_TEST_CLIENT: mockClient, AUTOMEM_API_KEY: "tok" })
  const j = JSON.parse(out);
  assert.equal(j.healthy, true);
  assert.equal(j.writePolicyMode, "safe-auto");
  assert.equal(typeof j.serverUrl, "string");
  assert.equal(j.matcherMismatch, null); // default mcpServerName matches the matcher
  assert.ok("lastHookResult" in j);      // observability surface present
});

test("no false matcher-mismatch warning when mcpServerName is renamed (matcher is server-agnostic)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "amsyn-status-"));
  const p = join(dir, "automem-synapse.json");
  await writeFile(p, JSON.stringify({ mcpServerName: "mem" }));
  const out = await statusOut({ ...envNoConfig(), AUTOMEM_SYNAPSE_TEST_CLIENT: mockClient, AUTOMEM_API_KEY: "tok", AUTOMEM_CONFIG_PATH: p })
  const j = JSON.parse(out);
  assert.deepEqual(j.mcpServerNames, ["mem"]);
  assert.equal(j.matcherMismatch, null); // the broadened matcher covers any server, so no spurious warning
});

// ---------------------------------------------------------------------------
// Downstream write outcomes. The gate logs `allow` BEFORE the write executes, so an
// allow line on its own says nothing about whether the memory was saved. These assert
// that status joins gate decisions to the outcome records post-tool-use.mjs writes.
// ---------------------------------------------------------------------------

const gate = (toolUseId, decision = "allow") => ({ ts: "2026-08-10T00:00:00.000Z", hook: "PreToolUse", tool: "store_memory", session: "s1", toolUseId, decision });
const outcome = (toolUseId, outcome, extra = {}) => ({ ts: "2026-08-10T00:00:01.000Z", hook: outcome === "failure" ? "PostToolUseFailure" : "PostToolUse", tool: "store_memory", session: "s1", toolUseId, outcome, ...extra });

function runStatus(cfgPath) {
  return statusExact({ ...envNoConfig(), AUTOMEM_SYNAPSE_TEST_CLIENT: mockClient, AUTOMEM_API_KEY: "tok", AUTOMEM_CONFIG_PATH: cfgPath });
}

// Writes `text` as the log file (records, or a raw string for malformed input) and runs status.
async function statusWithLog(text) {
  const dir = await mkdtemp(join(tmpdir(), "amsyn-status-"));
  const logFile = join(dir, "synapse.log");
  const cfgPath = join(dir, "automem-synapse.json");
  await writeFile(logFile, Array.isArray(text) ? text.map((r) => JSON.stringify(r)).join("\n") + "\n" : text);
  await writeFile(cfgPath, JSON.stringify({ observability: { logFile } }));
  return runStatus(cfgPath);
}

test("write outcomes: confirmed, failed downstream, and allowed-but-never-confirmed are told apart", async () => {
  const j = await statusWithLog([
    gate("t1"), outcome("t1", "success"),
    gate("t2"), outcome("t2", "failure", { error: "upstream returned 503" }),
    gate("t3"), // allowed, nothing ever confirmed it — the silent-failure case
  ]);
  assert.equal(j.writeOutcomes.allowed, 3);
  assert.equal(j.writeOutcomes.confirmed, 1);
  assert.equal(j.writeOutcomes.failedDownstream, 1);
  assert.equal(j.writeOutcomes.unconfirmed, 1);
  assert.equal(j.writeOutcomes.orphanOutcomes, 0);
});

test("a downstream failure registers as lastFailure (the old predicate could only see gate denials)", async () => {
  const j = await statusWithLog([gate("t1"), outcome("t1", "failure", { error: "upstream returned 503" })]);
  assert.ok(j.lastFailure, "a write that cleared the gate and then failed is still a failure");
  assert.equal(j.lastFailure.outcome, "failure");
});

test("a failure with no error text still registers as lastFailure", async () => {
  // An abort arrives with no `error` string, so keying on `l.error` alone would miss it.
  const j = await statusWithLog([gate("t1"), outcome("t1", "failure", { interrupted: true })]);
  assert.equal(j.lastFailure?.outcome, "failure");
});

test("gate decisions that never reached AutoMem are not counted as writes", async () => {
  const j = await statusWithLog([
    gate("t1", "deny"),
    gate("t2", "ask"),
    gate("t3", "no-opinion"), // delete_memory: gate formed no view; the permission flow decided
  ]);
  assert.equal(j.writeOutcomes.allowed, 0);
  assert.equal(j.writeOutcomes.unconfirmed, 0);
  assert.equal(j.writeOutcomes.orphanOutcomes, 0); // a gate line with no outcome is not an orphan
});

test("an outcome with no matching gate decision is its own category, not miscounted", async () => {
  // A write the gate never saw: logs rotated between the two lines, or the gate was wired later.
  const j = await statusWithLog([gate("t1"), outcome("t1", "success"), outcome("t9", "success")]);
  assert.equal(j.writeOutcomes.orphanOutcomes, 1);
  assert.equal(j.writeOutcomes.allowed, 1);       // the orphan is not invented as an allowed write
  assert.equal(j.writeOutcomes.confirmed, 1);
  assert.equal(j.writeOutcomes.unconfirmed, 0);
});

test("an outcome whose gate decision exists but was not an allow is not an orphan", async () => {
  const j = await statusWithLog([gate("t1", "no-opinion"), outcome("t1", "success")]);
  assert.equal(j.writeOutcomes.orphanOutcomes, 0);
  // The outcome proves the write ran (no-opinion handed the call to the normal permission
  // flow, which approved it) — it must be counted, not silently dropped. Regression for the
  // bug Codex found: this exact fixture used to assert `allowed: 0` here.
  assert.equal(j.writeOutcomes.allowed, 1);
  assert.equal(j.writeOutcomes.confirmed, 1);
});

test("ask/no-opinion decisions are only counted once an outcome proves they actually ran (regression)", async () => {
  const j = await statusWithLog([
    gate("t1", "ask"), outcome("t1", "success"),                          // confirm prompt approved, write happened
    gate("t2", "no-opinion"), outcome("t2", "failure", { error: "timeout" }), // delete approved via normal permission, then failed
    gate("t3", "ask"), // prompt outcome unknown (denied, or still pending) — must NOT be invented as unconfirmed
  ]);
  assert.equal(j.writeOutcomes.allowed, 2);
  assert.equal(j.writeOutcomes.confirmed, 1);
  assert.equal(j.writeOutcomes.failedDownstream, 1);
  assert.equal(j.writeOutcomes.unconfirmed, 0);
  assert.equal(j.writeOutcomes.orphanOutcomes, 0);
});

test("a log of only legacy lines (no correlation key) still yields a sane status", async () => {
  const j = await statusWithLog([
    { ts: "2026-06-01T00:00:00.000Z", hook: "PreToolUse", tool: "store_memory", decision: "allow" },
    { ts: "2026-06-01T00:00:01.000Z", hook: "PreToolUse", tool: "store_memory", decision: "allow", normalized: true },
    { ts: "2026-06-01T00:00:02.000Z", hook: "SessionStart", session: "s0", count: 3, bytes: 100, ms: 12 },
  ]);
  assert.equal(j.writeOutcomes.uncorrelatable, 2);
  // Crucially NOT reported as silent failures: unjoinable is "unknown", not "broken".
  assert.equal(j.writeOutcomes.unconfirmed, 0);
  assert.equal(j.writeOutcomes.allowed, 0);
  assert.equal(j.writeOutcomes.orphanOutcomes, 0);
  assert.equal(j.lastFailure, null);
  assert.ok(j.lastHookResult, "the last line is still reported");
});

test("legacy lines mixed with correlated ones do not disturb the correlated counts", async () => {
  const j = await statusWithLog([
    { ts: "2026-06-01T00:00:00.000Z", hook: "PreToolUse", tool: "store_memory", decision: "allow" },
    gate("t1"), outcome("t1", "success"),
  ]);
  assert.equal(j.writeOutcomes.uncorrelatable, 1);
  assert.equal(j.writeOutcomes.allowed, 1);
  assert.equal(j.writeOutcomes.confirmed, 1);
});

test("a garbage log line does not crash the reporter", async () => {
  const j = await statusWithLog("not json {\n" + JSON.stringify(gate("t1")) + "\n" + JSON.stringify(outcome("t1", "success")) + "\n");
  assert.equal(j.writeOutcomes.confirmed, 1);
});

test("a missing log file reports nulls rather than throwing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "amsyn-status-"));
  const cfgPath = join(dir, "automem-synapse.json");
  await writeFile(cfgPath, JSON.stringify({ observability: { logFile: join(dir, "nope.log") } }));
  const j = await runStatus(cfgPath);
  assert.equal(j.lastHookResult, null);
  assert.equal(j.writeOutcomes, null);
});

test("the correlation window is bounded and reported, so a huge log is not read whole", async () => {
  // 5000 records; only the last CORRELATION_WINDOW (200) may be correlated.
  const records = [];
  for (let i = 0; i < 2500; i++) { records.push(gate("t" + i)); records.push(outcome("t" + i, "success")); }
  const j = await statusWithLog(records);
  assert.ok(j.writeOutcomes.window <= 200, `window should be capped, got ${j.writeOutcomes.window}`);
  assert.ok(j.writeOutcomes.allowed <= 200);
  assert.ok(j.writeOutcomes.confirmed > 0);
});

test("matcherMismatch null for array config", async () => {
  const dir = await mkdtemp(join(tmpdir(), "amsyn-status-"));
  const p = join(dir, "automem-synapse.json");
  await writeFile(p, JSON.stringify({ mcpServerName: ["automem", "d9ea"] }));
  const out = await statusOut({ ...envNoConfig(), AUTOMEM_SYNAPSE_TEST_CLIENT: mockClient, AUTOMEM_API_KEY: "tok", AUTOMEM_CONFIG_PATH: p })
  const j = JSON.parse(out);
  assert.deepEqual(j.mcpServerNames, ["automem", "d9ea"]);
  assert.equal(j.matcherMismatch, null);
});

// ---------------------------------------------------------------------------
// Token from server.tokenCommand. The child env is passed exactly as built —
// AUTOMEM_API_KEY is absent.
// ---------------------------------------------------------------------------
import { tokenFixture } from "./fixtures/token-setup.mjs";


test("tokenSource and tokenError reported", async () => {
  const ok = await tokenFixture(["ok", "cmdtok"]);
  let j = await statusExact(ok.env);
  assert.equal(j.tokenPresent, true);
  assert.equal(j.tokenSource, "command");
  assert.equal(j.tokenError, null);
  assert.equal(JSON.stringify(j).includes("cmdtok"), false);

  const bad = await tokenFixture(["exit"]);
  j = await statusExact(bad.env);
  assert.equal(j.tokenPresent, false);
  assert.equal(j.tokenSource, "command");
  assert.equal(j.tokenError, "exit");
  assert.equal(JSON.stringify(j).includes("SECRET-IN-STDERR"), false);
});

test("credential failure surfaces in lastFailure after a later success", async () => {
  const f = await tokenFixture(["ok", "cmdtok"]);
  await writeFile(f.log, [
    { ts: "2026-12-13T00:00:00.000Z", hook: "UserPromptSubmit", session: "s1", token: "command-failed", reason: "timeout" },
    { ts: "2026-12-13T00:00:01.000Z", hook: "UserPromptSubmit", session: "s1", count: 1, bytes: 10, ms: 5 },
  ].map((l) => JSON.stringify(l)).join("\n") + "\n");
  const j = await statusExact(f.env);
  assert.equal(j.lastFailure.token, "command-failed");
  assert.equal(j.lastHookResult.count, 1);
});

test("memoryCount is null when the health field is not a number", async () => {
  const j = await statusExact({ ...envNoConfig(), AUTOMEM_SYNAPSE_TEST_CLIENT: mockClient, AUTOMEM_API_KEY: "tok", MOCK_HEALTH_BODY: JSON.stringify({ memory_count: { evil: "x" } }) });
  assert.equal(j.memoryCount, null);
  const k = await statusExact({ ...envNoConfig(), AUTOMEM_SYNAPSE_TEST_CLIENT: mockClient, AUTOMEM_API_KEY: "tok", MOCK_HEALTH_BODY: JSON.stringify({ memory_count: 7 }) });
  assert.equal(k.memoryCount, 7);
  const m = await statusExact({ ...envNoConfig(), AUTOMEM_SYNAPSE_TEST_CLIENT: mockClient, AUTOMEM_API_KEY: "tok", MOCK_HEALTH_BODY: JSON.stringify({ memory_count: "12" }) });
  assert.equal(m.memoryCount, null);
});

// Hermeticity guard: with the env token set, a configured tokenCommand must never run.
test("status does not run tokenCommand when the env token is set", async () => {
  const dir = await mkdtemp(join(tmpdir(), "amsyn-status-"));
  const marker = join(dir, "ran");
  const p = join(dir, "automem-synapse.json");
  await writeFile(p, JSON.stringify({ server: { tokenCommand: [process.execPath, "-e", "require('fs').writeFileSync(process.argv[1],'x')", marker] }, observability: { logFile: join(dir, "l.log") } }));
  const j = await runStatus(p);
  assert.equal(j.tokenSource, "env-or-config");
  assert.equal(existsSync(marker), false);
});

test("status shows configWarnings", async () => {
  const dir = await mkdtemp(join(tmpdir(), "amsyn-status-"));
  const p = join(dir, "automem-synapse.json");
  await writeFile(p, JSON.stringify({ server: { url: "https://memory.example/mcp" }, mcpServerName: ["ok", ""], observability: { logFile: join(dir, "l.log") } }));
  const j = await runStatus(p);
  assert.deepEqual(j.configWarnings, ["mcpServerName: ignored 1 invalid entry"]);
  const noUrl = join(dir, "no-url.json");
  await writeFile(noUrl, "{}");
  assert.deepEqual((await statusExact({ ...envNoConfig(), AUTOMEM_CONFIG_PATH: noUrl, AUTOMEM_SYNAPSE_TEST_CLIENT: mockClient, AUTOMEM_API_KEY: "tok" })).configWarnings, ["server.url: not set; recall and the duplicate check are off"]);
});

test("mismatch path end to end", async () => {
  const dir = await mkdtemp(join(tmpdir(), "amsyn-status-"));
  const hooksPath = join(dir, "hooks.json");
  await writeFile(hooksPath, JSON.stringify({ hooks: { PreToolUse: [{ matcher: "mcp__other__store_memory" }] } }));
  const j = await statusExact({ ...envNoConfig(), AUTOMEM_SYNAPSE_TEST_CLIENT: mockClient, AUTOMEM_API_KEY: "tok", AUTOMEM_SYNAPSE_HOOKS_PATH: hooksPath });
  assert.match(j.matcherMismatch, /does not fire/);
});

test("status ignores backoff and reports the real error", async () => {
  const f = await tokenFixture(["exit"]);
  const marker = f.log + ".token-backoff.json";
  await writeFile(marker, JSON.stringify({ until: Date.now() + 60000, reason: "timeout" }));
  const j = await statusExact(f.env);
  assert.equal(j.tokenError, "exit"); // ran the command despite the marker
  assert.equal(existsSync(f.sentinel), true);
  assert.equal(JSON.parse(await readFile(marker, "utf8")).reason, "exit");
});

test("a successful status run clears an existing marker", async () => {
  const f = await tokenFixture(["ok", "cmdtok"]);
  const marker = f.log + ".token-backoff.json";
  await writeFile(marker, JSON.stringify({ until: Date.now() + 60000, reason: "exit" }));
  const j = await statusExact(f.env);
  assert.equal(j.tokenError, null);
  assert.equal(existsSync(marker), false);
});

test("status classifies error text in old log lines", async () => {
  const leak = "Alex prefers tea; token abc123xyz";
  const j = await statusWithLog([
    { ts: "2026-08-10T00:00:00.000Z", hook: "PreToolUse", tool: "store_memory", decision: "allow", dedupe: "degraded", error: "Error: " + leak },
    outcome("t1", "failure", { error: "upstream returned 503: " + leak }),
  ]);
  assert.equal(JSON.stringify(j).includes(leak), false);
  assert.equal(j.lastFailure.error, "http-503");
  assert.equal(j.lastHookResult.error, "http-503");
  const k = await statusWithLog([outcome("t2", "failure", { error: "network" })]);
  assert.equal(k.lastFailure.error, "network"); // already-classified values survive
});

test("a primitive last log line does not null the tail report", async () => {
  const j = await statusWithLog([outcome("t1", "failure", { error: "network" })].map((r) => JSON.stringify(r)).join("\n") + "\n5\n");
  assert.equal(j.lastHookResult, 5);
  assert.equal(j.lastFailure.error, "network");
});

// ---- final fix wave ----
test("I3: status drops a legacy unsafe dup value, keeps a safe one", async () => {
  const ghp = "ghp_" + "abcdefghijklmnopqrstuvwxyz0123";
  const j = await statusWithLog([{ hook: "PreToolUse", tool: "store_memory", decision: "deny", dup: { content: "memory text" } }, { hook: "PreToolUse", tool: "store_memory", decision: "ask", dup: ghp }]);
  assert.equal("dup" in j.lastHookResult, false);
  assert.equal("dup" in j.lastFailure, false);
  assert.equal(JSON.stringify(j).includes("ghp_") || JSON.stringify(j).includes("memory text"), false);
  const k = await statusWithLog([{ hook: "PreToolUse", tool: "store_memory", decision: "ask", dup: "mem-42" }]);
  assert.equal(k.lastHookResult.dup, "mem-42");
});

async function statusWithUrl(url) {
  const dir = await mkdtemp(join(tmpdir(), "amsyn-status-"));
  const cfgPath = join(dir, "automem-synapse.json");
  await writeFile(cfgPath, JSON.stringify({ server: { url }, observability: { logFile: join(dir, "l.log") } }));
  return runStatus(cfgPath);
}

test("I9: status prints only the server URL's origin", async () => {
  const pw = "hunter2" + "Pass";
  assert.equal((await statusWithUrl(`https://user:${pw}@mem.example.com:8443/mcp?sig=abc123#frag`)).serverUrl, "https://mem.example.com:8443");
  assert.equal((await statusWithUrl("https://mem.example.com/mcp?X-Amz-Signature=deadbeef")).serverUrl, "https://mem.example.com");
  assert.equal((await statusWithUrl("not a url")).serverUrl, "<invalid url>");
  assert.equal((await statusWithUrl("file:///etc/passwd")).serverUrl, "<invalid url>");
});
