import { loadConfig } from "./lib/config.mjs";
import { evaluateWritePolicy, evaluateEditPolicy } from "./lib/write-policy.mjs";
import { scanPayload, containsToken } from "./lib/secret-scan.mjs";
import { classifyError } from "./lib/error-class.mjs";
import { parseSearchResults } from "./lib/recall.mjs";
import { appendLog } from "./lib/log.mjs";
import { matchWriteTool, WRITE_SUFFIXES } from "./lib/write-tools.mjs";
import { getClientFactory, readStdin } from "./lib/runtime.mjs";
import { resolveToken, hookDeadline } from "./lib/token.mjs";

// systemMessage is shown to the user; an allow's permissionDecisionReason is not.
// Resolves once stdout has flushed: process.exit() would cut a decision larger than the pipe buffer.
function emit(decision, reason, updatedInput, systemMessage) {
  const hookSpecificOutput = { hookEventName: "PreToolUse", permissionDecision: decision, permissionDecisionReason: reason };
  if (updatedInput) hookSpecificOutput.updatedInput = updatedInput;
  const out = { hookSpecificOutput };
  if (systemMessage) out.systemMessage = systemMessage;
  return new Promise((done) => process.stdout.write(JSON.stringify(out), () => done()));
}
// Kinds and a count only — never a value.
function redactionNote(r) {
  return r?.count ? `redacted ${r.count} secret${r.count === 1 ? "" : "s"} (${r.kinds.join(", ")})` : "";
}
const UNSAFE = "secret could not be safely redacted";
function toCandidate(input) {
  return { content: input.content, type: input.type || "Context", tags: input.tags || [], importance: input.importance, confidence: input.confidence, metadata: input.metadata, category: input.category };
}
// Log WHICH scanner rules fired, not just that one did. Kinds only — never the matched
// value, and never the content. Without this the log records "secret/privacy scanner found
// blocked content" and nothing else, so the false-positive rate of any individual rule is
// invisible; diagnosing the 2026-08-02 secret-assignment over-match required probing the
// scanner by hand because seven weeks of denials could not answer it.
function kindsOf(findings) {
  return Array.isArray(findings) && findings.length ? findings.map((f) => f.kind) : undefined;
}
// AutoMem write-tool fields we knowingly forward. Anything outside this allowlist is dropped
// rather than spread through unvetted (the scanner only inspects content/tags/metadata).
const EDIT_FIELDS = ["memory_id", "content", "type", "tags", "importance", "confidence", "metadata", "t_valid", "t_invalid", "embedding"];
const STORE_PASSTHROUGH = ["t_valid", "t_invalid", "embedding"]; // non-policed store fields kept as-is
function pick(obj, keys) {
  const out = {};
  if (obj) for (const k of keys) if (k in obj) out[k] = obj[k];
  return out;
}

(async () => {
  const deadline = hookDeadline(10); // hooks.json PreToolUse timeout
  let config, suffix, corr = {};
  try {
    const event = JSON.parse(await readStdin());
    config = loadConfig();
    // An unreadable/invalid config can't name the aliases (a desktop `mcp__<uuid>__` would read
    // as "not ours"), so any write-suffixed MCP tool fails closed. hooks.json's matcher has
    // already narrowed the tool set; recall hooks stay best effort.
    if ((config.configInvalid || config.serverNamesInvalid) && typeof event.tool_name === "string" && /^mcp__.+__/.test(event.tool_name) && WRITE_SUFFIXES.some((x) => event.tool_name.endsWith("__" + x))) {
      const reason = config.configInvalid ? "config unreadable or invalid JSON" : "mcpServerName has no valid server name";
      appendLog(config.observability.logFile, { hook: "PreToolUse", session: event.session_id, toolUseId: event.tool_use_id, decision: "deny", reasons: [reason] });
      await emit("deny", "Blocked by automem-synapse: " + reason);
      return process.exit(0);
    }
    const m = matchWriteTool(event.tool_name, config.mcpServerNames);
    if (!m) return process.exit(0); // not ours: allow
    suffix = m.suffix;

    // Correlation key, spread into every log line below. Until this existed the gate logged
    // WHAT it decided but nothing that could tie the decision to the write it governed, so
    // the downstream outcome recorded by `post-tool-use.mjs` had nothing to join against and
    // `/automem-status` could only ever report gate-time denials.
    // `tool_use_id` is documented on PreToolUse, PostToolUse and PostToolUseFailure alike
    // (Claude Code hooks reference, verified 2026-08-10), so the join is an exact id match.
    // `session` alone would not do: a session issues many writes. `session` is carried
    // anyway — it is what makes a log line greppable per session, and it is the naming the
    // recall hooks already use.
    corr = { session: event.session_id, toolUseId: event.tool_use_id };
    const log = (fields) => appendLog(config.observability.logFile, { hook: "PreToolUse", tool: suffix, ...corr, ...fields });

    // The one exit for every vetted store/update decision (allow or ask). With redactions it
    // appends the note to the reason, forwards the sanitized `updated` on ask as well as
    // allow (an ask without updatedInput would forward the RAW input on approval), announces
    // the redaction to the user on allow, and logs the kinds. Without redactions the output
    // is exactly what it was before #6.
    const finish = async (decision, reason, updated, redactions, fields = {}) => {
      const note = redactionNote(redactions);
      // Without a redaction an approved save is stored as written, so the limit applies to that text.
      if (decision === "ask" && !note && String(event.tool_input?.content ?? "").length > (config.behavior.maxContentLength ?? 2000)) {
        const reason = "content exceeds hard length limit";
        log({ decision: "deny", reasons: [reason] });
        await emit("deny", "Blocked by automem-synapse: " + reason);
        return process.exit(0);
      }
      log({ decision, ...fields, ...(note && { redacted: redactions.kinds }) });
      await emit(decision, note ? `${reason}; ${note}` : reason,
        decision === "allow" || note ? updated : undefined,
        decision === "allow" && note ? `automem-synapse ${note} before storing` : undefined);
      return process.exit(0);
    };
    // Scan what can actually reach AutoMem: `updated`, plus the raw input whenever an ask
    // may forward it unchanged. Runs before dedupe, whose query leaves the machine.
    // A known token (env/config, or tokenCommand's once a store has resolved it) counts as a secret too.
    // exemptLabels only for `updated` after our redaction ran; raw input is strict (N6).
    const scan = (v, redacted = false) => [...scanPayload(v), ...(containsToken(v, config.server.token, { exemptLabels: redacted }) ? [{ kind: "token" }] : [])];
    const unsafeToForward = async (updated, redactions) => {
      const findings = [...scan(updated, redactions?.count > 0), ...(redactions?.count ? [] : scan(event.tool_input))];
      if (!findings.length) return false;
      log({ decision: "deny", reasons: [UNSAFE], findings: kindsOf(findings) });
      await emit("deny", "Blocked by automem-synapse: " + UNSAFE);
      return true;
    };

    // Mode "off" blocks ALL writes (store, update, delete, associate).
    if (config.writePolicy.mode === "off") {
      appendLog(config.observability.logFile, { hook: "PreToolUse", tool: suffix, ...corr, decision: "deny", reasons: ["write policy mode is off"] });
      await emit("deny", "Blocked by automem-synapse: write policy mode is off");
      return process.exit(0);
    }

    // update_memory can carry user content/tags → run the EDIT policy (secrets + category),
    // but not the empty-content / min-importance / dedupe checks that only fit a fresh store.
    // The raw input goes in (not toCandidate), so fields the caller omitted stay omitted.
    if (suffix === "update_memory") {
      const d = evaluateEditPolicy(event.tool_input || {}, config);
      if (d.action === "block") { log({ decision: "deny", reasons: d.reasons, findings: kindsOf(d.findings) }); await emit("deny", "Blocked by automem-synapse: " + d.reasons.join("; ")); return process.exit(0); }
      const updated = pick(d.input, EDIT_FIELDS);
      if (await unsafeToForward(updated, d.redactions)) return process.exit(0);
      if (d.action === "confirm") return finish("ask", "Confirm edit: " + d.reasons.join("; "), updated, d.redactions, { reasons: d.reasons });
      return finish("allow", "Vetted by automem-synapse (edit)", updated, d.redactions);
    }

    // delete_memory / associate_memories carry no policed content → secret-scan only.
    if (suffix !== "store_memory") {
      // Every string value and key (memory_id, association IDs, …), not just content.
      const findings = scan(event.tool_input ?? {});
      if (findings.length) {
        appendLog(config.observability.logFile, { hook: "PreToolUse", tool: suffix, ...corr, decision: "deny", findings: findings.map((f) => f.kind) });
        await emit("deny", `Blocked by automem-synapse: secret detected in ${suffix} payload`);
        return process.exit(0);
      }
      // Past here the payload is secret-clean — but that is ALL this gate checked, and
      // "no secrets in the arguments" is not an opinion about whether the operation is
      // wanted. `permissionDecision: "allow"` bypasses the permission prompt entirely,
      // so emitting it for delete_memory meant this plugin silently auto-approved a
      // destructive operation it had formed no view on.
      //
      // delete_memory  → say nothing. Exiting 0 with no hookSpecificOutput is the
      //   documented "no opinion" path (the same thing this script already does at the
      //   not-our-tool check) and hands the decision back to the normal permission flow.
      //   Chosen over emitting the newer `defer` enum value deliberately: identical
      //   semantics, no dependency on the host being new enough to know the value, and
      //   less code — this plugin's whole virtue is being small and fail-safe.
      // associate_memories → still allow. It is non-destructive, it links existing
      //   records, and its payload was scanned; adding a prompt there is friction with
      //   no risk behind it.
      if (suffix === "delete_memory") {
        appendLog(config.observability.logFile, { hook: "PreToolUse", tool: suffix, ...corr, decision: "no-opinion", reasons: ["destructive; gate only scanned for secrets"] });
        return process.exit(0);
      }
      appendLog(config.observability.logFile, { hook: "PreToolUse", tool: suffix, ...corr, decision: "allow" });
      await emit("allow", "Vetted by automem-synapse (non-content write)");
      return process.exit(0);
    }

    // store_memory: full pipeline
    const candidate = toCandidate(event.tool_input || {});
    // Resolve dedupe's token before the scan, so a tokenCommand token counts as a secret too.
    // On failure the token is unknown: the scan can't look for it and dedupe degrades below.
    const tok = config.writePolicy.dedupeBeforeWrite && candidate.content ? await resolveToken(config.server, deadline) : null;
    if (tok?.token) config.server.token = tok.token;
    const decision = evaluateWritePolicy(candidate, config);

    if (decision.action === "block") {
      appendLog(config.observability.logFile, { hook: "PreToolUse", tool: suffix, ...corr, decision: "deny", reasons: decision.reasons, findings: kindsOf(decision.findings) });
      await emit("deny", "Blocked by automem-synapse: " + decision.reasons.join("; "));
      return process.exit(0);
    }

    // One sanitized input, built from the (redacted) normalized candidate before dedupe.
    // Carry ALL normalized fields: AutoMem store takes content/type/tags/importance/metadata,
    // so persist derived source/category/confidence inside metadata rather than dropping them.
    // Metadata comes from n.metadata (redacted), never from the raw tool_input.
    const n = decision.normalized;
    const updated = {
      ...pick(event.tool_input, STORE_PASSTHROUGH), // only known AutoMem fields survive; unknown ones are dropped
      content: n.content, type: n.type, tags: n.tags, importance: n.importance,
      metadata: { ...(n.metadata || {}), source: n.source, category: n.category, confidence: n.confidence },
    };
    const red = decision.redactions;
    if (await unsafeToForward(updated, red)) return process.exit(0);

    // dedupe (network; degrade gracefully on failure). No server.url: off, not a failure.
    if (tok && config.server.url) {
      try {
        // A token failure has a fixed reason code (e.g. "backoff"); log it as such, like the recall hooks do.
        if (tok.error) throw Object.assign(new Error("token"), { tokenReason: tok.error });
        // source "none": no token configured — dedupe runs anonymously, exactly as before.
        const timeoutMs = Math.min(config.turnRecall.timeoutMs, deadline - Date.now());
        if (timeoutMs <= 0) throw new Error("no time left for dedupe");
        const createClient = await getClientFactory();
        const client = createClient({ url: config.server.url, token: tok.token, timeoutMs });
        const { text } = await client.recall(decision.normalized.content, { limit: 1 });
        const hit = parseSearchResults(text, tok.token).find((r) => (r.score ?? 0) >= (config.writePolicy.dedupeMinScore ?? 0.85));
        // hit.id is "" unless it passed isSafeId: then the prompt stays generic and no dup is logged.
        if (hit) return await finish("ask", `Possible duplicate of ${hit.id ? `memory ${hit.id}` : "an existing memory"}. Update it (mcp__${m.server}__update_memory) instead, or confirm a new store.`, updated, red, hit.id ? { dup: hit.id } : {});
      } catch (e) {
        // dedupe degrades open (local policy already passed) but the degrade is recorded, not silent.
        appendLog(config.observability.logFile, { hook: "PreToolUse", tool: suffix, ...corr, dedupe: "degraded", ...(e?.tokenReason ? { token: "command-failed", reason: e.tokenReason } : { error: classifyError(e) }) });
      }
    }

    // Only "auto" is allowed silently. "confirm" and "propose" (safe-auto's
    // "confirm everything outside the auto categories") both require the user.
    if (decision.action === "confirm" || decision.action === "propose") {
      const lead = decision.action === "propose" ? "Not an auto-write category — confirm before storing: " : "Confirm before storing: ";
      return finish("ask", lead + decision.reasons.join("; "), updated, red, { action: decision.action, reasons: decision.reasons });
    }

    // auto → allow with transparent normalization.
    return finish("allow", "Vetted by automem-synapse", updated, red, { normalized: true });
  } catch {
    // FAIL-CLOSED: never let an unvetted write through on error. Set the exit code
    // FIRST so the guarantee holds even if appendLog/emit themselves throw.
    process.exitCode = 2;
    // A local exception's text can quote input (a JSON parse error quotes stdin, and "position 503"
    // would read as a status), so it is never classified from its text: always "gate-error".
    const msg = "gate-error";
    try { appendLog(config?.observability?.logFile, { hook: "PreToolUse", tool: suffix, ...corr, decision: "deny", error: msg }); } catch { /* ignore */ }
    try { await emit("deny", "automem-synapse gate error (fail-closed): " + msg); } catch { /* ignore */ }
    process.exit(2);
  }
})();
