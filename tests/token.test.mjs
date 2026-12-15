import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveToken, redact } from "../scripts/lib/token.mjs";

const stub = fileURLToPath(new URL("./fixtures/token-cmd.mjs", import.meta.url));
async function sentinel() { return join(await mkdtemp(join(tmpdir(), "amsyn-tok-")), "ran"); }
const cmd = (s, ...args) => [process.execPath, stub, s, ...args];
const soon = () => Date.now() + 5000;

test("env token wins, command never spawned", async () => {
  const s = await sentinel();
  const r = await resolveToken({ token: "envtok", tokenCommand: cmd(s, "ok", "cmdtok") }, soon());
  assert.deepEqual(r, { token: "envtok", source: "env-or-config" });
  assert.equal(existsSync(s), false);
});

test("command used when token empty", async () => {
  const s = await sentinel();
  const r = await resolveToken({ token: "", tokenCommand: cmd(s, "ok", "cmdtok") }, soon());
  assert.deepEqual(r, { token: "cmdtok", source: "command" });
});

test("SIGTERM-resistant command is killed at the deadline", async () => {
  const s = await sentinel();
  const t0 = Date.now();
  const r = await resolveToken({ token: "", tokenCommand: cmd(s, "sleep") }, Date.now() + 300);
  assert.equal(r.error, "timeout");
  assert.equal(r.token, "");
  assert.ok(Date.now() - t0 < 1500, `took ${Date.now() - t0} ms`);
  const pid = Number(readFileSync(s, "utf8").trim().split(" ")[1]);
  assert.ok(pid > 0, "stub should record its pid");
  await new Promise((res) => setTimeout(res, 200));
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }); // the child was actually killed
});

test("non-zero exit", async () => {
  const s = await sentinel();
  const r = await resolveToken({ token: "", tokenCommand: cmd(s, "exit") }, soon());
  assert.equal(r.error, "exit");
  assert.equal(JSON.stringify(r).includes("SECRET-IN-STDERR"), false);
});

test("empty output", async () => {
  const s = await sentinel();
  assert.equal((await resolveToken({ token: "", tokenCommand: cmd(s, "empty") }, soon())).error, "empty");
});

test("multiline output rejected", async () => {
  const s = await sentinel();
  const r = await resolveToken({ token: "", tokenCommand: cmd(s, "multiline") }, soon());
  assert.equal(r.error, "malformed");
  assert.equal(r.token, "");
});

test("quote or backslash in output rejected", async () => {
  for (const v of ['ab"c', "ab\\c"]) {
    const s = await sentinel();
    const r = await resolveToken({ token: "", tokenCommand: cmd(s, "ok", v) }, soon());
    assert.equal(r.error, "malformed", v);
    assert.equal(r.token, "");
  }
});

test("stderr over the cap is a failure", async () => {
  // Documented: > 8 KB on stderr fails the command even when it exits 0 with a valid token.
  const s = await sentinel();
  assert.equal((await resolveToken({ token: "", tokenCommand: cmd(s, "bigerr") }, soon())).error, "exit");
});

test("invalid configs never spawn", async () => {
  const s = await sentinel();
  for (const v of ["echo x", [], [""], ["a\u0000b"], {}, null, 0, false]) {
    const r = await resolveToken({ token: "", tokenCommand: v }, soon());
    assert.equal(r.error, "invalid", JSON.stringify(v));
    assert.equal(r.source, "command");
  }
  for (const t of [0, -1, NaN, Infinity, "2000"]) {
    const r = await resolveToken({ token: "", tokenCommand: cmd(s, "ok", "x"), tokenCommandTimeoutMs: t }, soon());
    assert.equal(r.error, "invalid", String(t));
  }
  assert.equal(existsSync(s), false);
});

test("descendant holding stdio does not delay settlement", async () => {
  const s = await sentinel();
  const t0 = Date.now();
  const r = await resolveToken({ token: "", tokenCommand: cmd(s, "grandchild") }, Date.now() + 300);
  assert.equal(r.error, "timeout");
  assert.ok(Date.now() - t0 < 1000, `took ${Date.now() - t0} ms`);
});

test("deadline already passed", async () => {
  const s = await sentinel();
  const r = await resolveToken({ token: "", tokenCommand: cmd(s, "ok", "x") }, Date.now() - 1);
  assert.equal(r.error, "timeout");
  assert.equal(existsSync(s), false);
});

test("no command key, no token", async () => {
  assert.deepEqual(await resolveToken({ token: "" }, soon()), { token: "", source: "none" });
});

test("redact", () => {
  assert.equal(redact("Bearer abc x abc", "abc"), "Bearer [redacted] x [redacted]");
  assert.equal(redact("Error: x", ""), "Error: x");
});

test("missing program", async () => {
  assert.equal((await resolveToken({ token: "", tokenCommand: ["/nonexistent/op"] }, soon())).error, "not-found");
});
