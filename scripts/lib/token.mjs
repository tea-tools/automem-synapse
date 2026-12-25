// Resolve the AutoMem bearer token. In the Claude desktop app hooks don't see shell env
// vars, so `server.tokenCommand` (an argument list, never a shell string) can supply it.
// Never logs, returns or rethrows the command's stdout, stderr or error text.
import { execFile } from "node:child_process";
import { readFileSync, writeFileSync, rmSync } from "node:fs";

const DEFAULT_TIMEOUT_MS = 5000; // live check: a cold `op read` took ~2 s on an M4
const MAX_TIMER_MS = 2 ** 31 - 1; // setTimeout overflows past this and fires at once
// Single-line bearer value. Excludes quotes and backslashes so JSON escaping in a downstream
// error string can't alter the token and defeat redact().
const TOKEN_RE = /^[A-Za-z0-9._~+\/=-]{1,4096}$/;

// Absolute deadline for a hook whose hooks.json timeout is `hookTimeoutSec`, with 1.5 s headroom.
export function hookDeadline(hookTimeoutSec) {
  return Date.now() + hookTimeoutSec * 1000 - 1500;
}

export function redact(text, token) {
  return token ? String(text).split(token).join("[redacted]") : text;
}

const fail = (error) => ({ token: "", source: "command", error });

// Failure backoff (#20): after a runtime failure the command is not re-run by any hook until
// the marker's `until` passes, so a broken or slow credential command can't stall every hook.
// The marker holds only {until, reason}. Every marker read/write/delete is best effort.
const RUNTIME_FAILURES = new Set(["timeout", "exit", "empty", "malformed", "not-found"]);
function backoffMs(server) {
  const ms = server.tokenCommandBackoffMs;
  return server.tokenBackoffFile && typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? ms : 0;
}
function backoffActive(server, ms) {
  try {
    const m = JSON.parse(readFileSync(server.tokenBackoffFile, "utf8"));
    // shortcut: an `until` beyond one backoff period (clock change, hand edit) is ignored; the cap is a judgement call, revisit if markers ever carry their own period.
    return Number.isFinite(m?.until) && RUNTIME_FAILURES.has(m.reason) && m.until > Date.now() && m.until <= Date.now() + ms;
  } catch { return false; }
}
function recordOutcome(server, ms, r) {
  try {
    if (!r.error) rmSync(server.tokenBackoffFile, { force: true });
    else if (RUNTIME_FAILURES.has(r.error)) writeFileSync(server.tokenBackoffFile, JSON.stringify({ until: Date.now() + ms, reason: r.error }), { mode: 0o600 });
  } catch { /* best effort: a marker failure must never break the hook */ }
}

export function validCommand(cmd) {
  return Array.isArray(cmd) && cmd.length > 0
    && cmd.every((a) => typeof a === "string" && a.length > 0 && !a.includes("\u0000"));
}

export async function resolveToken(server, deadline, { ignoreBackoff = false } = {}) {
  try {
    if (server?.token) return { token: server.token, source: "env-or-config" };
    if (!server || !Object.hasOwn(server, "tokenCommand")) return { token: "", source: "none" };
    const cmd = server.tokenCommand;
    const timeoutMs = server.tokenCommandTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!validCommand(cmd) || typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return fail("invalid");
    const ms = backoffMs(server);
    if (ms && !ignoreBackoff && backoffActive(server, ms)) return fail("backoff");
    const remaining = deadline - Date.now();
    if (!(remaining > 0)) return fail("timeout"); // pre-spawn: no marker
    // The marker is touched only in runCommand's settle path, i.e. after a spawn attempt.
    return await runCommand(cmd, Math.min(timeoutMs, remaining, MAX_TIMER_MS), ms ? (r) => recordOutcome(server, ms, r) : undefined);
  } catch {
    return fail("invalid");
  }
}

function runCommand(cmd, budget, onSettle) {
  return new Promise((resolve) => {
    let settled = false, timedOut = false, child, timer;
    const settle = (r) => { if (!settled) { settled = true; clearTimeout(timer); onSettle?.(r); resolve(r); } };
    try {
      child = execFile(cmd[0], cmd.slice(1), { maxBuffer: 8192, windowsHide: true, encoding: "utf8" }, (err, stdout) => {
        if (timedOut) return settle(fail("timeout"));
        if (err?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return settle(fail("exit"));
        if (err?.code === "ENOENT") return settle(fail("not-found"));
        if (err) return settle(fail("exit"));
        const value = String(stdout).trim();
        if (!value) return settle(fail("empty"));
        if (!TOKEN_RE.test(value)) return settle(fail("malformed"));
        settle({ token: value, source: "command" });
      });
    } catch {
      return settle(fail("invalid"));
    }
    // Settle here, not in the execFile callback: a descendant can hold the pipes open past the kill.
    timer = setTimeout(() => {
      timedOut = true;
      try { child.kill("SIGKILL"); } catch { /* already gone */ }
      for (const s of [child.stdout, child.stderr, child.stdin]) { try { s?.destroy(); } catch { /* ignore */ } }
      settle(fail("timeout"));
    }, budget);
  });
}
