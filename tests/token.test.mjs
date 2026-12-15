import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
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

// ---------------------------------------------------------------------------
// Failure backoff (#20). Tests pass tokenBackoffFile and tokenCommandBackoffMs directly.
// ---------------------------------------------------------------------------
const RUNTIME_CODES = ["timeout", "exit", "empty", "malformed", "not-found"];
async function bo(mode, extra = {}) {
  const s = await sentinel();
  const marker = join(s, "..", "log.token-backoff.json");
  const server = { token: "", tokenCommand: cmd(s, ...mode), tokenCommandBackoffMs: 60000, tokenBackoffFile: marker, ...extra };
  return { s, marker, server };
}
const readMarker = (m) => JSON.parse(readFileSync(m, "utf8"));

test("failure writes a marker with only until and reason", async () => {
  const { marker, server } = await bo(["exit"]);
  const t0 = Date.now();
  assert.equal((await resolveToken(server, soon())).error, "exit");
  const m = readMarker(marker);
  assert.deepEqual(Object.keys(m).sort(), ["reason", "until"]);
  assert.equal(m.reason, "exit");
  assert.ok(RUNTIME_CODES.includes(m.reason));
  assert.ok(Number.isFinite(m.until) && m.until >= t0 + 60000 && m.until <= Date.now() + 60000);
});

test("active backoff skips the command", async () => {
  const { s, marker, server } = await bo(["ok", "cmdtok"]);
  writeFileSync(marker, JSON.stringify({ until: Date.now() + 30000, reason: "timeout" }));
  assert.deepEqual(await resolveToken(server, soon()), { token: "", source: "command", error: "backoff" });
  assert.equal(existsSync(s), false);
});

test("expired backoff runs the command", async () => {
  const { s, marker, server } = await bo(["ok", "cmdtok"]);
  writeFileSync(marker, JSON.stringify({ until: Date.now() - 1, reason: "timeout" }));
  assert.equal((await resolveToken(server, soon())).token, "cmdtok");
  assert.equal(existsSync(s), true);
});

test("success clears the marker", async () => {
  const { marker, server } = await bo(["ok", "cmdtok"]);
  writeFileSync(marker, JSON.stringify({ until: Date.now() - 1, reason: "exit" }));
  assert.equal((await resolveToken(server, soon())).token, "cmdtok");
  assert.equal(existsSync(marker), false);
});

test("ignoreBackoff runs the command and a success clears the marker", async () => {
  const { s, marker, server } = await bo(["ok", "cmdtok"]);
  writeFileSync(marker, JSON.stringify({ until: Date.now() + 30000, reason: "exit" }));
  assert.equal((await resolveToken(server, soon(), { ignoreBackoff: true })).token, "cmdtok");
  assert.equal(existsSync(s), true);
  assert.equal(existsSync(marker), false);
});

test("backoffMs 0 disables", async () => {
  for (const ms of [0, -1, NaN, "300000"]) {
    const { s, marker, server } = await bo(["exit"], { tokenCommandBackoffMs: ms });
    writeFileSync(marker, JSON.stringify({ until: Date.now() + 30000, reason: "exit" }));
    assert.equal((await resolveToken(server, soon())).error, "exit", String(ms)); // marker ignored: command ran
    assert.equal(existsSync(s), true);
    assert.equal(readMarker(marker).until > Date.now() + 1000, true); // untouched, not rewritten from now
  }
});

test("no tokenBackoffFile disables", async () => {
  const s = await sentinel();
  const server = { token: "", tokenCommand: cmd(s, "exit"), tokenCommandBackoffMs: 60000 };
  assert.equal((await resolveToken(server, soon())).error, "exit");
  assert.equal((await resolveToken(server, soon())).error, "exit");
  assert.equal(readFileSync(s, "utf8").trim().split("\n").length, 2);
});

test("invalid config does not write a marker", async () => {
  const { marker, server } = await bo(["exit"], { tokenCommand: "echo x" });
  assert.equal((await resolveToken(server, soon())).error, "invalid");
  assert.equal(existsSync(marker), false);
});

test("pre-spawn timeout (deadline passed) does not write a marker", async () => {
  const { s, marker, server } = await bo(["exit"]);
  assert.equal((await resolveToken(server, Date.now() - 1)).error, "timeout");
  assert.equal(existsSync(s), false);
  assert.equal(existsSync(marker), false);
});

test("an active marker never suppresses an env token", async () => {
  const { marker, server } = await bo(["ok", "cmdtok"], { token: "envtok" });
  writeFileSync(marker, JSON.stringify({ until: Date.now() + 30000, reason: "exit" }));
  assert.deepEqual(await resolveToken(server, soon()), { token: "envtok", source: "env-or-config" });
});

test("a malformed marker is ignored and the command runs", async () => {
  for (const bad of ["{not json", JSON.stringify({ until: "soon", reason: "exit" }), JSON.stringify({ until: Date.now() + 30000, reason: "bogus" }),
    JSON.stringify({ until: Date.now() + 30000, reason: "invalid" }), JSON.stringify({ until: Date.now() + 9e9, reason: "exit" }), "null"]) {
    const { s, marker, server } = await bo(["ok", "cmdtok"]);
    writeFileSync(marker, bad);
    assert.equal((await resolveToken(server, soon())).token, "cmdtok", bad);
    assert.equal(existsSync(s), true);
  }
});

test("each runtime failure writes its own reason", async () => {
  for (const [mode, code] of [[["empty"], "empty"], [["multiline"], "malformed"]]) {
    const { marker, server } = await bo(mode);
    assert.equal((await resolveToken(server, soon())).error, code);
    assert.equal(readMarker(marker).reason, code);
  }
  const { marker, server } = await bo([], { tokenCommand: ["/nonexistent/op"] });
  assert.equal((await resolveToken(server, soon())).error, "not-found");
  assert.equal(readMarker(marker).reason, "not-found");
  const t = await bo(["sleep"]);
  assert.equal((await resolveToken(t.server, Date.now() + 300)).error, "timeout");
  assert.equal(readMarker(t.marker).reason, "timeout");
});

test("an unwritable marker path does not break resolution", async () => {
  const { server } = await bo(["exit"], { tokenBackoffFile: "/nonexistent-dir/x/marker.json" });
  assert.equal((await resolveToken(server, soon())).error, "exit");
});
