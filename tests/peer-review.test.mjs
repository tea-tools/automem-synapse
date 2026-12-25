import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { detectProject } from "../scripts/lib/project-detect.mjs";
import { createAutomemClient } from "../scripts/lib/automem-client.mjs";
import { runHook, expectOk } from "./fixtures/run-hook.mjs";
import { evaluateWritePolicy, evaluateEditPolicy } from "../scripts/lib/write-policy.mjs";
import { DEFAULTS, loadConfig } from "../scripts/lib/config.mjs";
import { scanForSecrets, redactSecrets, redactDeep } from "../scripts/lib/secret-scan.mjs";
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

test("the folder decides the project, and a switched-off project always wins", () => {
  const cfg = { projectDetection: { public: "project:public", secret: "project:secret" }, projectOverrides: { "project:secret": { enabled: false } } };
  assert.equal(detectProject("/work/secret", "compare public data", cfg).projectTag, "project:secret");
  assert.equal(detectProject("/work/public", "about secret", cfg).projectTag, "project:secret");
  assert.equal(detectProject("/work/secret", "public", { projectDetection: cfg.projectDetection }).projectTag, "project:secret");
});

test("tags that are not a list of text are refused, not split into letters", () => {
  for (const tags of ["secret", "private", { a: 1 }, [["private"]]]) {
    assert.equal(evaluateWritePolicy({ ...decision, tags }, policy).action, "block", JSON.stringify(tags));
    assert.equal(evaluateEditPolicy({ memory_id: "m", tags }, policy).action, "block", JSON.stringify(tags));
  }
});

test("credentials in Markdown, Basic auth headers and quoted passwords are redacted", () => {
  const b64 = "dXNlcjpw" + "YXNzd29yZDEyMzQ1Ng==";
  const pw = "A!bcd123" + "45678901234";
  const jwt = "eyJhbGciOiJI." + "eyJzdWIiOiIx.abcDEF123";
  const aws = "AKIA" + "ABCDEFGHIJKLMNOP";
  for (const [text, leak] of [[`_${PAT}_`, PAT.slice(0, 30)], [`Authorization: Basic ${b64}`, b64], [`password="${pw}" next`, pw], [`_${jwt}_`, "eyJzdWIi"], [`_${aws}_`, aws]]) {
    const r = redactSecrets(text);
    assert.equal(r.text.includes(leak), false, r.text);
    assert.equal(r.fatal, null);
    assert.ok(scanForSecrets(text).length > 0);
  }
  assert.equal(redactDeep({ password: pw }, { kinds: [], count: 0 }).password, "[redacted:secret-assignment]");
  for (const ok of ['password = "$DB_PASSWORD_1"', 'token: "${AUTOMEM_TOKEN_2}"', 'secret: "op://Vault/Item1/field"', "Basic internationalization of the app", 'password: "see the docs, page 12"'])
    assert.deepEqual(scanForSecrets(ok), [], ok);
});

test("an approved, redacted save keeps the sensitive category that caused the question", async () => {
  const { env } = await setup({ server: URL_OK });
  const r = await runHook(script("pre-tool-use"), store({ ...decision, content: `Chose X; key ${PAT}`, metadata: { category: "private" } }), env);
  const out = JSON.parse(r.stdout).hookSpecificOutput;
  assert.equal(out.permissionDecision, "ask");
  assert.equal(out.updatedInput.metadata.category, "private");
});

test("a save you are asked about cannot exceed the length limit through spaces", async () => {
  const { env } = await setup({ server: URL_OK });
  const r = await runHook(script("pre-tool-use"), store({ content: `a${" ".repeat(3000)}b`, type: "Preference" }), env);
  const out = JSON.parse(r.stdout).hookSpecificOutput;
  assert.equal(out.permissionDecision, "deny");
  assert.match(out.permissionDecisionReason, /length limit/);
});

test("an unknown write mode blocks writes and is reported", async () => {
  const { env } = await setup({ server: URL_OK, writePolicy: { mode: "off " } });
  for (const [tool, input] of [["update_memory", { memory_id: "m", content: "x" }], ["associate_memories", { memory1_id: "a", memory2_id: "b" }]]) {
    const r = await runHook(script("pre-tool-use"), store(input, `mcp__automem__${tool}`), env);
    assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, "deny", tool);
  }
  assert.match(loadConfig(env.AUTOMEM_CONFIG_PATH).configWarnings.join(), /writePolicy\.mode/);
});

async function withServer(handler, fn) {
  const srv = createServer(handler);
  await new Promise((ok) => srv.listen(0, "127.0.0.1", ok));
  try { return await fn(`http://127.0.0.1:${srv.address().port}`); } finally { srv.closeAllConnections(); srv.close(); }
}

test("the client never follows a redirect to another server", async () => {
  const seen = [];
  await withServer((q, r) => { seen.push(q.url); r.end("{}"); }, (other) =>
    withServer((q, r) => { r.writeHead(307, { Location: other + q.url }); r.end(); }, async (base) => {
      const c = createAutomemClient({ url: base + "/mcp", token: "t", timeoutMs: 2000 });
      await assert.rejects(c.recall("private text"));
      assert.equal((await c.health()).ok, false);
    }));
  assert.deepEqual(seen, []);
});

test("a reply that is not an MCP result is an error, not an empty recall", async () => {
  await withServer((q, r) => { r.setHeader("content-type", "text/html"); r.end("<html>"); }, async (base) => {
    await assert.rejects(createAutomemClient({ url: base + "/mcp", timeoutMs: 2000 }).recall("x"));
  });
});

test("quoted passwords starting with $ or % and short Basic logins are caught, variables and prose are not", () => {
  const b64 = (s) => Buffer.from(s).toString("base64");
  for (const s of ['password = "%' + 'aB3!xK9@qL5#mN7^pR"', 'password = "$' + '9aB!xK9@qL5#mN"', "Authorization: Basic " + b64("a:xyz"), "Authorization: Basic " + b64("someone:longer-pass-1")]) {
    assert.ok(scanForSecrets(s).length, s);
    assert.doesNotMatch(redactSecrets("x " + s + " y").text, /xK9|YTp|c29t/, s);
  }
  for (const s of ['password = "$DB_PASSWORD_2024"', 'password = "${DB_PASSWORD_2024}"', 'password = "$(op read item-2024)"', 'password = "%DB_PASSWORD_2024%"', 'password = "$env:DB_PASSWORD_2024"', "Authorization: Basic authentication is required", "Authorization: Basic credentials"]) {
    assert.deepEqual(scanForSecrets(s), [], s);
    assert.equal(redactSecrets(s).text, s);
  }
});

test("a setting group of the wrong type turns that feature off instead of restoring its defaults", async () => {
  for (const bad of ["off", ["off"], null, false]) {
    const { env } = await setup({ server: URL_OK, writePolicy: bad, turnRecall: bad, startupRecall: bad, subagentRecall: bad });
    const cfg = loadConfig(env.AUTOMEM_CONFIG_PATH);
    assert.equal(cfg.writePolicy.mode, "off");
    for (const k of ["turnRecall", "startupRecall", "subagentRecall"]) assert.equal(cfg[k].enabled, false, k);
    for (const k of ["writePolicy", "turnRecall", "startupRecall", "subagentRecall"]) assert.match(cfg.configWarnings.join("\n"), new RegExp(k));
  }
});

test("an empty MCP result is an error, not an empty recall", async () => {
  const reply = (initResult, toolResult) => async (q, r) => {
    let b = ""; for await (const c of q) b += c;
    const m = JSON.parse(b);
    r.setHeader("content-type", "application/json");
    r.end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: m.method === "initialize" ? initResult : toolResult }));
  };
  const ok = { protocolVersion: "2025-03-26" };
  const recall = (init, tool) => withServer(reply(init, tool), (base) => createAutomemClient({ url: base + "/mcp", timeoutMs: 2000 }).recall("x"));
  await assert.rejects(recall({}, { content: [{ type: "text", text: "Found 0 memories" }] }));
  await assert.rejects(recall(ok, {}));
  await assert.rejects(recall(ok, { content: [] }));
  assert.deepEqual(await recall(ok, { content: [{ type: "text", text: "Found 0 memories" }] }), { text: "Found 0 memories" });
});

test("Basic logins are found inside Markdown, and prose after the header is left alone", () => {
  const login = Buffer.from("a:xyz").toString("base64");
  for (const w of ["_", "__", "`", "**"]) {
    const s = `Authorization: Basic ${w}${login}${w}`;
    assert.equal(scanForSecrets(s)[0]?.kind, "basic-auth", s);
    assert.ok(!redactSecrets(s).text.includes(login.replace(/=+$/, "")), s);
  }
  for (const s of ["Authorization: Basic\nOther headers are optional", "Authorization: Basic Other headers", "Authorization: Basic auth or Bearer"]) assert.equal(redactSecrets(s).text, s);
});

test("a switch that is not true or false counts as off, and bad category lists block writes", async () => {
  for (const bad of ["false", 0, null, "no"]) {
    const { env } = await setup({ server: URL_OK, turnRecall: { enabled: bad }, startupRecall: { enabled: bad }, subagentRecall: { enabled: bad }, writePolicy: { dedupeBeforeWrite: bad }, projectOverrides: { "project:x": { enabled: bad } } });
    const cfg = loadConfig(env.AUTOMEM_CONFIG_PATH);
    assert.deepEqual([cfg.turnRecall.enabled, cfg.startupRecall.enabled, cfg.subagentRecall.enabled, cfg.writePolicy.dedupeBeforeWrite, cfg.projectOverrides["project:x"].enabled], [false, false, false, false, false], String(bad));
    assert.equal(cfg.writePolicy.mode, "safe-auto");
    for (const k of ["turnRecall.enabled", "dedupeBeforeWrite", "projectOverrides"]) assert.match(cfg.configWarnings.join("\n"), new RegExp(k));
  }
  for (const [k, bad] of [["blockedCategories", null], ["confirmCategories", "private"], ["blockedCategories", [1]]]) {
    const { env } = await setup({ server: URL_OK, writePolicy: { [k]: bad } });
    assert.equal(loadConfig(env.AUTOMEM_CONFIG_PATH).writePolicy.mode, "off", k);
  }
  const { env } = await setup({ server: URL_OK, projectOverrides: "off" });
  assert.equal(loadConfig(env.AUTOMEM_CONFIG_PATH).turnRecall.enabled, false);
});

test("a token that is not text is ignored", async () => {
  const saved = process.env.AUTOMEM_API_KEY; delete process.env.AUTOMEM_API_KEY;
  try {
    const { env } = await setup({ server: { ...URL_OK, token: [] } });
    assert.equal(loadConfig(env.AUTOMEM_CONFIG_PATH).server.token, "");
  } finally { if (saved !== undefined) process.env.AUTOMEM_API_KEY = saved; }
});

test("malformed MCP results are errors even when they look filled in", async () => {
  const text = [{ type: "text", text: "Found 0 memories" }];
  for (const [init, tool] of [[{ protocolVersion: true }, { content: text }], [{ protocolVersion: "2025-03-26" }, { content: { 0: { text: "x" } } }], [{ protocolVersion: "2025-03-26" }, { content: [{ type: "text", text: "" }] }]]) {
    await withServer(async (q, r) => {
      let b = ""; for await (const c of q) b += c;
      const m = JSON.parse(b);
      r.setHeader("content-type", "application/json");
      r.end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: m.method === "initialize" ? init : tool }));
    }, (base) => assert.rejects(createAutomemClient({ url: base + "/mcp", timeoutMs: 2000 }).recall("x")));
  }
});

test("credentials are found when Markdown wraps the whole line or the login is on the next line", () => {
  const login = Buffer.from("a:xyz").toString("base64"), opaque = "abc123def456ghi789";
  for (const s of [`_Authorization: Basic ${login}_`, `Authorization: Basic\n  ${login}`, `_Bearer ${opaque}_`, `_postgres://u:${opaque}@h/db_`]) {
    assert.ok(scanForSecrets(s).length, s);
    assert.ok(![login.replace(/=+$/, ""), opaque].some((v) => redactSecrets(s).text.includes(v)), s);
  }
  const start = Date.now();
  redactSecrets("Authorization: Basic a" + "_".repeat(200000) + "b");
  assert.ok(Date.now() - start < 1000, `took ${Date.now() - start}ms`);
});

test("every mistyped recall switch is off and mistyped write limits block writes", async () => {
  const flags = { expandRelations: "false", expandEntities: "false" };
  let { env } = await setup({ server: URL_OK, turnRecall: flags, projectOverrides: { "project:x": flags } });
  const cfg = loadConfig(env.AUTOMEM_CONFIG_PATH);
  for (const c of [cfg.turnRecall, cfg.projectOverrides["project:x"]]) assert.deepEqual([c.expandRelations, c.expandEntities], [false, false]);
  for (const extra of [{ writePolicy: { minImportanceToWrite: false } }, { writePolicy: { dedupeMinScore: "1" } }, { behavior: { maxContentLength: "long" } }, { behavior: false }]) {
    ({ env } = await setup({ server: URL_OK, ...extra }));
    assert.equal(loadConfig(env.AUTOMEM_CONFIG_PATH).writePolicy.mode, "off", JSON.stringify(extra));
  }
});

test("a recall reply must be a text block", async () => {
  await withServer(async (q, r) => {
    let b = ""; for await (const c of q) b += c;
    const m = JSON.parse(b);
    r.setHeader("content-type", "application/json");
    r.end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-03-26", content: [{ type: "image", text: "Found 0 memories" }] } }));
  }, (base) => assert.rejects(createAutomemClient({ url: base + "/mcp", timeoutMs: 2000 }).recall("x")));
});

test("Markdown-formatted headers are caught and prose about Bearer is left alone", () => {
  const login = Buffer.from("a:xyz").toString("base64"), opaque = "abc123def456ghi789";
  for (const s of [`**Authorization:** Basic ${login}`, `Authorization: Basic\n${login}`, `Bearer _Bearer ${opaque}_`, `Authorization: Bearer ${opaque}`, `Bearer token_${opaque}`, `Bearer token.${opaque}`, `Bearer token._${opaque}`, `Bearer token_.${opaque}`, `Bearer auth__..${opaque}`, `Bearer auth-${opaque}`]) {
    const r = redactSecrets(s);
    assert.ok(r.fatal || ![login.replace(/=+$/, ""), opaque].some((v) => r.text.includes(v)), s);
  }
  for (const s of ["Use _Bearer authentication_ for requests.", "Use _Bearer authentication_.", "Use Bearer tokens.", "Send Bearer tokens over https.", "**Authorization:** Basic auth"]) assert.equal(redactSecrets(s).text, s);
});

test("a hard length limit of 0 is kept, not replaced by the default", () => {
  const cfg = { ...policy, behavior: { ...DEFAULTS.behavior, maxContentLength: 0 } };
  assert.equal(evaluateWritePolicy(decision, cfg).action, "block");
  assert.equal(evaluateEditPolicy({ memory_id: "m", content: "x" }, cfg).action, "block");
});
