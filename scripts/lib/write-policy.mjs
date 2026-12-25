// Ported/adapted from pi-automem-bridge/src/write-policy.ts
import { scanForSecrets, scanPayload, redactDeep, containsToken } from "./secret-scan.mjs";

// A string would be spread into letters, which hides a restrictive tag.
const badTags = (tags) => tags != null && !(Array.isArray(tags) && tags.every((t) => typeof t === "string"));
const BAD_TAGS = "tags must be a list of text values";
const VALID_TYPES = new Set(["Decision", "Pattern", "Preference", "Style", "Habit", "Insight", "Context"]);

export function normalizeCandidate(input, config) {
  const wp = config.writePolicy || {};
  const tags = Array.from(new Set([
    ...(wp.alwaysTag || []),
    ...(input.tags || []),
  ].map((t) => String(t).trim().toLowerCase()).filter(Boolean)));

  // A restrictive metadata category replaces a milder one, so the saved copy keeps it.
  const listed = (cat, list) => matchesCategory({ category: cat, tags: [] }, list);
  const metaCategories = [input.metadata?.category].flat(Infinity);
  const category = [wp.blockedCategories, wp.confirmCategories].map((list) =>
    [input.category, ...metaCategories].find((x) => listed(x, list))).find(Boolean) ?? input.category;

  return {
    content: String(input.content || "").replace(/\s+/g, " ").trim(),
    type: input.type,
    tags,
    importance: clampNumber(input.importance, 0, 1, defaultImportanceForType(input.type)),
    confidence: clampNumber(input.confidence, 0, 1, 0.9),
    source: input.source || wp.defaultSource || "claude-code-session",
    category: (category || inferCategory(input.type, tags)).trim().toLowerCase(),
    metadata: input.metadata,
  };
}

// secretAction "deny" keeps the old whole-write block; anything else (default "redact")
// redacts content, tags and metadata BEFORE normalizing, so lowercased tags can't hide a
// case-sensitive key shape, then re-scans the result. A residual finding or an
// unterminated private key blocks: we never forward what we failed to clean.
const UNSAFE = "secret could not be safely redacted";
// token: config.server.token (env, config, or resolved by the store gate); its exact occurrences
// are redacted as [redacted:token] like any other secret, and found as kind "token" under deny.
function redactCandidate(input, wp, token) {
  if (wp.secretAction === "deny") return { input, redactions: { kinds: [], count: 0 }, fatal: null };
  const acc = { kinds: [], count: 0, fatal: null, token };
  const out = { ...input };
  // Every field that can reach the forwarded payload, redacted BEFORE normalization lowercases
  // category/tags (lowercasing hides AKIA…/AIza…/eyJ… from the final scan).
  for (const k of ["content", "tags", "metadata", "category", "source"]) if (out[k] != null) out[k] = redactDeep(out[k], acc);
  return { input: out, redactions: { kinds: acc.kinds, count: acc.count }, fatal: acc.fatal };
}
export function evaluateWritePolicy(rawInput, config) {
  const wp = config.writePolicy || {};
  const beh = config.behavior || {};
  const token = config.server?.token;
  const invalidTags = badTags(rawInput.tags);
  const { input, redactions, fatal } = redactCandidate(invalidTags ? { ...rawInput, tags: [] } : rawInput, wp, token);
  const normalized = normalizeCandidate(input, config);
  const reasons = [];

  let metadataText = "";
  if (normalized.metadata) {
    try { metadataText = "\n" + JSON.stringify(normalized.metadata); } catch { /* unserializable */ }
  }
  // scanPayload also sees key/value credentials ({ password: "…" }) the serialized scan misses.
  const findings = [...scanForSecrets(normalized.content + "\n" + normalized.tags.join("\n") + metadataText), ...scanPayload(normalized.metadata ?? {}), ...tokenFinding(normalized, token, redactions.count > 0)];
  const mode = wp.mode || "propose";
  const preferredMax = beh.preferredContentLength || 500;
  const hardMax = beh.maxContentLength ?? 2000;
  const minImportance = Number(wp.minImportanceToWrite ?? 0.7);

  if (mode === "off") reasons.push("write policy mode is off");
  if (invalidTags) reasons.push(BAD_TAGS);
  if (!normalized.content) reasons.push("content is empty");
  if (!VALID_TYPES.has(normalized.type)) reasons.push("invalid memory type");
  if (normalized.content.length > hardMax) reasons.push("content exceeds hard length limit");
  if (wp.secretAction === "deny") { if (findings.length > 0) reasons.push("secret/privacy scanner found blocked content"); }
  else if (findings.length > 0 || fatal) reasons.push(UNSAFE);
  if (normalized.importance < minImportance) reasons.push("importance is below configured write threshold");
  if (isBlockedCategory(normalized, wp)) reasons.push("category is blocked by write policy");

  if (reasons.length > 0) return { action: "block", reasons, advisories: [], findings, normalized, redactions };

  // Advisories are informational, never gating — kept separate so they don't read as
  // reasons-to-confirm in the user-facing prompt.
  const advisories = [];
  if (normalized.content.length > preferredMax) {
    advisories.push("content exceeds preferred embedding length; consider shortening");
  }
  if (mode === "confirm-all") return { action: "confirm", reasons: ["write policy requires confirmation for all"], advisories, findings, normalized, redactions };
  if (isConfirmCategory(normalized, wp)) return { action: "confirm", reasons: ["category requires confirmation"], advisories, findings, normalized, redactions };
  if (mode === "safe-auto" && isAutoCategory(normalized, wp)) return { action: "auto", reasons: ["eligible for safe automatic write"], advisories, findings, normalized, redactions };
  return { action: "propose", reasons: ["candidate should be proposed before storing"], advisories, findings, normalized, redactions };
}

// Lighter gate for edits (update_memory): secrets + blocked/confirm category only.
// Skips the empty-content / min-importance / dedupe checks that only fit a fresh store.
// Returns `input`: the caller's fields with content/tags/metadata redacted — nothing added.
export function evaluateEditPolicy(rawInput, config) {
  const wp = config.writePolicy || {};
  const beh = config.behavior || {};
  if (wp.mode === "off") return { action: "block", reasons: ["write policy mode is off"], findings: [], redactions: { kinds: [], count: 0 } };
  if (badTags(rawInput.tags)) return { action: "block", reasons: [BAD_TAGS], findings: [], redactions: { kinds: [], count: 0 } };
  const token = config.server?.token;
  const { input, redactions, fatal } = redactCandidate(rawInput, wp, token);
  const done = (action, reasons, findings) => ({ action, reasons, findings, input, redactions });
  const tags = (input.tags || []).map((t) => String(t).trim().toLowerCase());
  const norm = { ...input, tags, category: (input.category || inferCategory(input.type || "Context", tags)).toLowerCase() };
  let metadataText = "";
  if (input.metadata) { try { metadataText = "\n" + JSON.stringify(input.metadata); } catch { /* unserializable */ } }
  // Serialize non-string content so neither the secret scan nor the length cap can be
  // bypassed by passing content as an object/array (which would also be forwarded raw on the
  // update allow-path). null/undefined → "" (omitting content is valid for an edit).
  const contentStr = typeof input.content === "string" ? input.content
    : input.content == null ? "" : safeStringify(input.content);
  const findings = [...scanForSecrets(contentStr + "\n" + tags.join("\n") + metadataText), ...scanPayload(input.metadata ?? {}), ...tokenFinding(input, token, redactions.count > 0)];
  if (findings.length > 0 || fatal) return done("block", [wp.secretAction === "deny" ? "secret/privacy scanner found blocked content" : UNSAFE], findings);
  // Same hard length cap the store path enforces — an edit must not be a back door around it.
  if (contentStr.length > (beh.maxContentLength ?? 2000)) {
    return done("block", ["content exceeds hard length limit"], findings);
  }
  if (isBlockedCategory(norm, wp)) return done("block", ["category is blocked by write policy"], findings);
  if (wp.mode === "confirm-all" || isConfirmCategory(norm, wp)) return done("confirm", ["edit requires confirmation"], findings);
  return done("allow", [], findings);
}

// Generated labels are exempt only when our redaction ran; deny mode and raw input stay strict.
function tokenFinding(value, token, redacted) {
  return containsToken(value, token, { exemptLabels: redacted }) ? [{ kind: "token", match: "[redacted]" }] : [];
}
// metadata.category is stored too, so it counts as well as the top-level category: the stricter one wins.
function matchesCategory(c, list) {
  const clean = (x) => String(x).trim().toLowerCase();
  const s = new Set((list || []).map(clean));
  return [c.category, c.metadata?.category, ...c.tags].flat(Infinity).some((x) => x != null && s.has(clean(x)));
}
const isBlockedCategory = (c, wp) => matchesCategory(c, wp.blockedCategories);
const isConfirmCategory = (c, wp) => matchesCategory(c, wp.confirmCategories);
function isAutoCategory(c, wp) {
  const s = new Set((wp.autoWriteCategories || []).map((x) => x.toLowerCase()));
  return s.has(c.category || "") || s.has(c.type.toLowerCase()) || c.tags.some((t) => s.has(t));
}
function inferCategory(type, tags) {
  if (tags.includes("preference")) return "preference";
  if (tags.includes("decision")) return "technical-decision";
  if (tags.includes("bug-fix")) return "bug-fix";
  if (tags.includes("pattern")) return "agent-pattern";
  if (tags.includes("private") || tags.includes("personal")) return "private";
  switch (type) {
    case "Decision": return "technical-decision";
    case "Preference": return "preference";
    case "Pattern": return "agent-pattern";
    case "Insight": return "tooling-lesson";
    default: return "context";
  }
}
function defaultImportanceForType(type) {
  switch (type) {
    case "Decision": return 0.9;
    case "Preference": return 0.85;
    case "Pattern": return 0.8;
    case "Insight": return 0.8;
    case "Style": return 0.7;
    case "Habit": return 0.65;
    case "Context": return 0.6;
    default: return 0.5;
  }
}
function safeStringify(value) {
  try { return JSON.stringify(value) ?? String(value); }
  catch { return String(value); } // circular/unserializable → still a non-empty string for scanning
}
function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}
