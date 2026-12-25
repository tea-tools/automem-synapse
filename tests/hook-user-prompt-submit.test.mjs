import { test } from "node:test";
import assert from "node:assert/strict";
import { runHook, expectOk } from "./fixtures/run-hook.mjs";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

const hook = fileURLToPath(new URL("../scripts/user-prompt-submit.mjs", import.meta.url));
const mockClient = new URL("./fixtures/mock-client.mjs", import.meta.url).href; // file:// URL — Windows import() rejects raw C:\ paths

// Every hook must exit 0; expectOk fails the test on a crash or signal.
async function run(input, env = {}) { const r = await runHook(hook, input, env); expectOk(r); return r; }

test("prints per-turn recall to stdout", async () => {
  // Unique session id per run: the session-cache persists to the OS temp dir, and a
  // reused id would dedup-exclude the only mock memory on the second run.
  const { stdout } = await run({ session_id: randomUUID(), prompt: "work on the gate", cwd: "C:/x" }, { AUTOMEM_SYNAPSE_TEST_CLIENT: mockClient, AUTOMEM_API_KEY: "tok" });
  assert.match(stdout, /mock memory|\[/);
});

test("empty prompt produces no output", async () => {
  const { stdout } = await run({ session_id: "s9", prompt: "", cwd: "C:/x" }, { AUTOMEM_SYNAPSE_TEST_CLIENT: mockClient, AUTOMEM_API_KEY: "tok" });
  assert.equal(stdout.trim(), "");
});

// ---------------------------------------------------------------------------
// Token from server.tokenCommand (desktop app: no shell env reaches hooks).
// The child env is passed exactly as built — AUTOMEM_API_KEY is absent.
// ---------------------------------------------------------------------------
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tokenFixture } from "./fixtures/token-setup.mjs";

async function runExact(input, env) { const r = await runHook(hook, input, env, { merge: false }); expectOk(r); return r; }

test("recall runs with token from command", async () => {
  const f = await tokenFixture(["ok", "cmdtok"]);
  const { stdout } = await runExact({ session_id: randomUUID(), prompt: "work on the gate", cwd: f.dir }, f.env);
  assert.equal(await readFile(f.tokenOut, "utf8"), "cmdtok");
  assert.notEqual(stdout.trim(), "");
});

test("command failure is silent and logs no secret", async () => {
  const f = await tokenFixture(["exit"]);
  const { code, stdout, stderr } = await runExact({ session_id: randomUUID(), prompt: "work on the gate", cwd: f.dir }, f.env);
  assert.equal(code, 0);
  assert.equal(stdout, "");
  assert.equal(stderr, "");
  const log = await readFile(f.log, "utf8");
  assert.ok(log.includes('"token":"command-failed"'), log);
  assert.ok(log.includes('"reason":"exit"'), log);
  assert.equal(log.includes("SECRET-IN-STDERR"), false);
  assert.equal(existsSync(f.tokenOut), false); // no client was created
});

test("turn recall disabled never spawns", async () => {
  const f = await tokenFixture(["ok", "cmdtok"], { turnRecall: { enabled: false } });
  const r = await runExact({ session_id: randomUUID(), prompt: "work on the gate", cwd: f.dir }, f.env);
  assert.equal(r.code, 0);
  assert.equal(r.stdout, "");
  assert.equal(existsSync(f.sentinel), false);
});
