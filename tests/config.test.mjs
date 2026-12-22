import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, DEFAULTS } from "../scripts/lib/config.mjs";

test("missing config file returns defaults with token from env", async () => {
  const saved = process.env.AUTOMEM_API_KEY;
  process.env.AUTOMEM_API_KEY = "tok-123";
  try {
    const cfg = loadConfig("C:/nonexistent/automem-synapse.json");
    assert.equal(cfg.writePolicy.mode, "safe-auto");
    assert.equal(cfg.server.token, "tok-123");
  } finally {
    if (saved === undefined) delete process.env.AUTOMEM_API_KEY; else process.env.AUTOMEM_API_KEY = saved;
  }
});

test("user config overrides defaults shallowly per section", async () => {
  const dir = await mkdtemp(join(tmpdir(), "amsyn-"));
  const p = join(dir, "automem-synapse.json");
  await writeFile(p, JSON.stringify({ writePolicy: { mode: "confirm-all", minImportanceToWrite: 0.5 } }));
  const cfg = loadConfig(p);
  assert.equal(cfg.writePolicy.mode, "confirm-all");
  assert.equal(cfg.writePolicy.minImportanceToWrite, 0.5);
  // untouched defaults survive
  assert.deepEqual(cfg.writePolicy.blockedCategories, DEFAULTS.writePolicy.blockedCategories);
});

test("projectDetection/projectOverrides never alias the shared DEFAULTS object", () => {
  const a = loadConfig("C:/nonexistent/automem-synapse.json");
  const b = loadConfig("C:/nonexistent/automem-synapse.json");
  assert.notEqual(a.projectOverrides, DEFAULTS.projectOverrides);   // fresh object, not the shared ref
  assert.notEqual(a.projectDetection, DEFAULTS.projectDetection);
  assert.notEqual(a.projectOverrides, b.projectOverrides);          // and fresh per call
});

async function namesFor(cfgObj) {
  const dir = await mkdtemp(join(tmpdir(), "amsyn-"));
  const p = join(dir, "automem-synapse.json");
  await writeFile(p, JSON.stringify(cfgObj));
  return loadConfig(p).mcpServerNames;
}

test("mcpServerName string becomes a one-item list", async () => {
  assert.deepEqual(await namesFor({ mcpServerName: "mem" }), ["mem"]);
});
test("mcpServerName array keeps non-empty strings", async () => {
  assert.deepEqual(await namesFor({ mcpServerName: ["automem", "", 7, "d9ea"] }), ["automem", "d9ea"]);
});
test("invalid mcpServerName falls back to default", async () => {
  for (const v of [[], [""], 42]) assert.deepEqual(await namesFor({ mcpServerName: v }), ["automem"]);
});
test("missing mcpServerName gives the default", async () => {
  assert.deepEqual(await namesFor({}), ["automem"]);
});
test("whitespace-only names rejected", async () => {
  assert.deepEqual(await namesFor({ mcpServerName: ["  ", "mem"] }), ["mem"]);
});

test("plaintext token ignored whenever tokenCommand key present", async () => {
  const saved = process.env.AUTOMEM_API_KEY;
  delete process.env.AUTOMEM_API_KEY;
  try {
    const dir = await mkdtemp(join(tmpdir(), "amsyn-"));
    const p = join(dir, "automem-synapse.json");
    for (const tokenCommand of [["x"], "x", {}, null, 0, false]) {
      await writeFile(p, JSON.stringify({ server: { token: "plain", tokenCommand } }));
      assert.equal(loadConfig(p).server.token, "", JSON.stringify(tokenCommand));
    }
    // Without the key, the plaintext token still applies (existing configs unchanged).
    await writeFile(p, JSON.stringify({ server: { token: "plain" } }));
    assert.equal(loadConfig(p).server.token, "plain");
    // The env var still wins when the key is present.
    process.env.AUTOMEM_API_KEY = "envtok";
    await writeFile(p, JSON.stringify({ server: { token: "plain", tokenCommand: ["x"] } }));
    assert.equal(loadConfig(p).server.token, "envtok");
  } finally {
    if (saved === undefined) delete process.env.AUTOMEM_API_KEY; else process.env.AUTOMEM_API_KEY = saved;
  }
});

test("server names are trimmed", async () => {
  assert.deepEqual(await namesFor({ mcpServerName: [" mem "] }), ["mem"]);
});

async function warningsFor(obj) {
  const dir = await mkdtemp(join(tmpdir(), "amsyn-"));
  const p = join(dir, "automem-synapse.json");
  await writeFile(p, JSON.stringify(obj));
  return loadConfig(p).configWarnings;
}
test("dropped server names produce a warning", async () => {
  assert.ok((await warningsFor({ mcpServerName: ["ok", 42, ""] })).includes("mcpServerName: ignored 2 invalid entries"));
});
test("invalid tokenCommand produces a warning without echoing it", async () => {
  const w = await warningsFor({ server: { tokenCommand: "op read secret-ref" } });
  assert.ok(w.some((m) => m.includes("server.tokenCommand")));
  assert.ok(!JSON.stringify(w).includes("secret-ref"));
});
test("invalid tokenCommandTimeoutMs warns", async () => {
  const w = await warningsFor({ server: { tokenCommand: ["x"], tokenCommandTimeoutMs: "soon" } });
  assert.ok(w.some((m) => m.includes("server.tokenCommandTimeoutMs")));
  assert.ok(!JSON.stringify(w).includes("soon"));
});
test("unknown secretAction warns", async () => {
  const w = await warningsFor({ writePolicy: { secretAction: "dney" } });
  assert.ok(w.some((m) => m.includes("writePolicy.secretAction")));
  assert.ok(!JSON.stringify(w).includes("dney"));
});
test("valid config has no warnings", async () => {
  assert.deepEqual(await warningsFor({ mcpServerName: ["a"], server: { url: "https://memory.example/mcp", tokenCommand: ["x"], tokenCommandTimeoutMs: 2000 }, writePolicy: { secretAction: "deny" } }), []);
  assert.deepEqual(await warningsFor({ server: { url: "https://memory.example/mcp" } }), []);
});
test("whitespace-only name is dropped with a warning; null timeout does not warn", async () => {
  assert.ok((await warningsFor({ mcpServerName: ["  ", "mem"] })).includes("mcpServerName: ignored 1 invalid entry"));
  assert.deepEqual(await warningsFor({ server: { url: "https://memory.example/mcp", tokenCommand: ["x"], tokenCommandTimeoutMs: null } }), []);
});

test("backoff defaults and the derived marker path", async () => {
  const dir = await mkdtemp(join(tmpdir(), "amsyn-cfg-"));
  const p = join(dir, "c.json");
  await writeFile(p, JSON.stringify({ server: { tokenBackoffFile: "/elsewhere" }, observability: { logFile: join(dir, "l.log") } }));
  const cfg = loadConfig(p);
  assert.equal(cfg.server.tokenCommandBackoffMs, 300000);
  assert.equal(cfg.server.tokenBackoffFile, join(dir, "l.log") + ".token-backoff.json"); // user value can't win
  await writeFile(p, JSON.stringify({ observability: { logFile: "" } }));
  assert.equal(loadConfig(p).server.tokenBackoffFile, undefined);
});

// ---- final fix wave: I7 ----
test("I7: unreadable or invalid JSON config is flagged with a fixed warning; missing is not", async () => {
  const dir = await mkdtemp(join(tmpdir(), "amsyn-cfgbad-"));
  for (const [name, body] of [["bad.json", "{ not json"], ["null.json", "null"], ["arr.json", "[1]"], ["str.json", '"x"']]) {
    await writeFile(join(dir, name), body);
    const cfg = loadConfig(join(dir, name));
    assert.equal(cfg.configInvalid, true, name);
    assert.deepEqual(cfg.configWarnings, ["config: unreadable or invalid JSON"], name);
    assert.equal(cfg.mcpServerNames[0], "automem");
  }
  const asDir = loadConfig(dir); // EISDIR: present but unreadable
  assert.equal(asDir.configInvalid, true);
  const missing = loadConfig(join(dir, "nope.json"));
  assert.equal(missing.configInvalid, false);
  assert.deepEqual(missing.configWarnings, ["server.url: not set; recall and the duplicate check are off"]);
});

// The plugin must never ship an address of its own: prompts, memory text and tokens would go
// to that server for anyone who hasn't set server.url.
test("no built-in server address: server.url is empty and a warning says so until it is set", async () => {
  const missing = loadConfig("C:/nonexistent/automem-synapse.json");
  assert.equal(missing.server.url, "");
  assert.deepEqual(missing.configWarnings, ["server.url: not set; recall and the duplicate check are off"]);
  const p = join(await mkdtemp(join(tmpdir(), "amsyn-")), "c.json");
  await writeFile(p, JSON.stringify({ server: { url: "https://memory.example/mcp" } }));
  const set = loadConfig(p);
  assert.equal(set.server.url, "https://memory.example/mcp");
  assert.deepEqual(set.configWarnings, []);
});
