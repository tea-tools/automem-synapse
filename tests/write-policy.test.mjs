import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeCandidate, evaluateWritePolicy, evaluateEditPolicy } from "../scripts/lib/write-policy.mjs";

const CONFIG = {
  writePolicy: {
    mode: "safe-auto",
    autoWriteCategories: ["technical-decision", "agent-pattern", "bug-fix", "tooling-lesson"],
    confirmCategories: ["personal", "financial", "private", "identity"],
    blockedCategories: ["secret", "credential", "api-key", "raw-transcript"],
    minImportanceToWrite: 0.7,
    alwaysTag: ["agent:claude-code"],
    defaultSource: "claude-code-session",
  },
  behavior: { preferredContentLength: 500, maxContentLength: 2000 },
};

// secretAction "deny" keeps the pre-#6 behaviour: a secret blocks the whole write.
const DENY = { ...CONFIG, writePolicy: { ...CONFIG.writePolicy, secretAction: "deny" } };
const ANT = () => "sk-ant-" + "api03abcdefghijklmnopqrstuvwx";

test("normalize lowercases/dedupes tags, clamps importance, adds alwaysTag", () => {
  const n = normalizeCandidate({ content: "  x   y ", type: "Decision", tags: ["DB", "db"], importance: 5 }, CONFIG);
  assert.equal(n.content, "x y");
  assert.deepEqual(n.tags.sort(), ["agent:claude-code", "db"].sort());
  assert.equal(n.importance, 1);
});

test("secret content is blocked (secretAction deny)", () => {
  const d = evaluateWritePolicy({ content: "token = abcdefghijklmnopqrstuvwx", type: "Decision", tags: [], importance: 0.9 }, DENY);
  assert.equal(d.action, "block");
});

test("low importance is blocked", () => {
  const d = evaluateWritePolicy({ content: "minor note", type: "Context", tags: [], importance: 0.2 }, CONFIG);
  assert.equal(d.action, "block");
});

test("auto category in safe-auto auto-writes", () => {
  const d = evaluateWritePolicy({ content: "Chose X over Y", type: "Decision", tags: ["decision"], importance: 0.9 }, CONFIG);
  assert.equal(d.action, "auto");
});

test("confirm category requires confirmation", () => {
  const d = evaluateWritePolicy({ content: "personal note about health", type: "Context", tags: ["personal"], importance: 0.9 }, CONFIG);
  assert.equal(d.action, "confirm");
});

test("edit policy: secrets blocked, sensitive tags confirm, plain edits allow (no empty/importance/dedupe checks)", () => {
  assert.equal(evaluateEditPolicy({ content: "token=abcdefghijklmnopqrstuvwx", tags: [] }, DENY).action, "block");
  assert.equal(evaluateEditPolicy({ content: "ok", tags: ["personal"] }, CONFIG).action, "confirm");
  assert.equal(evaluateEditPolicy({ content: "tweak wording", tags: ["notes"] }, CONFIG).action, "allow");
  assert.equal(evaluateEditPolicy({ tags: ["notes"] }, CONFIG).action, "allow"); // empty content is fine for an edit
});

test("edit policy allows edits that omit content (null or absent)", () => {
  assert.equal(evaluateEditPolicy({ content: null, tags: ["notes"] }, CONFIG).action, "allow");
  assert.equal(evaluateEditPolicy({ tags: ["notes"] }, CONFIG).action, "allow");
  assert.equal(evaluateEditPolicy({ memory_id: "m1" }, CONFIG).action, "allow");
});

test("edit policy serializes non-string content for the length cap and secret scan", () => {
  const hugeObj = { value: "x".repeat(CONFIG.behavior.maxContentLength + 1) };
  assert.equal(evaluateEditPolicy({ content: hugeObj, tags: ["notes"] }, CONFIG).action, "block", "oversized object content must not bypass the cap");
  assert.equal(evaluateEditPolicy({ content: { note: "Authorization: Bearer abcdef0123456789ABCDEF" }, tags: ["notes"] }, DENY).action, "block", "secret nested in non-string content must be caught");
  const r = evaluateEditPolicy({ content: { note: "Authorization: Bearer abcdef0123456789ABCDEF" }, tags: ["notes"] }, CONFIG);
  assert.equal(r.action, "allow", "redact mode: nested secret is redacted, not blocked");
  assert.equal(JSON.stringify(r.input).includes("abcdef0123456789ABCDEF"), false);
  assert.deepEqual(r.redactions, { kinds: ["bearer-token"], count: 1 });
});

test("over-preferred-length note is an advisory, not mixed into gating reasons", () => {
  const long = "word ".repeat(150); // > 500 preferred, < 2000 hard
  const d = evaluateWritePolicy({ content: long, type: "Context", tags: ["misc"], importance: 0.9 }, CONFIG);
  assert.equal(d.action, "propose");
  assert.ok(Array.isArray(d.advisories) && d.advisories.some((a) => /preferred/.test(a)), "advisory present");
  assert.equal(d.reasons.some((r) => /preferred/.test(r)), false, "advisory must not appear as a gating reason");
});

test("edit policy blocks content over the hard length cap", () => {
  const huge = "x".repeat(CONFIG.behavior.maxContentLength + 1);
  assert.equal(evaluateEditPolicy({ content: huge, tags: ["notes"] }, CONFIG).action, "block");
});

test("mode off blocks edits too", () => {
  const off = { writePolicy: { ...CONFIG.writePolicy, mode: "off" }, behavior: CONFIG.behavior };
  assert.equal(evaluateEditPolicy({ content: "anything", tags: ["notes"] }, off).action, "block");
});

// ── secretAction redact (default, #6) ─────────────────────────────────────────
test("secretAction redact: store with a secret proceeds with redacted content", () => {
  const d = evaluateWritePolicy({ content: `Chose X; key ${ANT()} rotated`, type: "Decision", tags: ["decision"], importance: 0.9 }, CONFIG);
  assert.notEqual(d.action, "block", d.reasons.join("; "));
  assert.ok(d.normalized.content.includes("[redacted:anthropic-key]"));
  assert.equal(d.normalized.content.includes("sk-ant-"), false);
  assert.equal(d.redactions.count, 1);
  assert.deepEqual(d.redactions.kinds, ["anthropic-key"]);
});

test("secretAction deny keeps blocking", () => {
  const d = evaluateWritePolicy({ content: `Chose X; key ${ANT()}`, type: "Decision", tags: ["decision"], importance: 0.9 }, DENY);
  assert.equal(d.action, "block");
  assert.ok(d.reasons.includes("secret/privacy scanner found blocked content"));
});

test("unknown secretAction is treated as redact", () => {
  const odd = { ...CONFIG, writePolicy: { ...CONFIG.writePolicy, secretAction: "shrug" } };
  const d = evaluateWritePolicy({ content: `Chose X; key ${ANT()}`, type: "Decision", tags: ["decision"], importance: 0.9 }, odd);
  assert.notEqual(d.action, "block");
  assert.equal(d.redactions.count, 1);
});

test("metadata and tags are redacted", () => {
  const aws = "AKIA" + "1234567890ABCD12";
  const d = evaluateWritePolicy({
    content: "Chose X over Y", type: "Decision", tags: ["decision", aws],
    importance: 0.9, metadata: { note: ANT(), deep: [{ x: ["ok", "Bearer " + "abcdef0123456789ABCDEF"] }], n: 3 },
  }, CONFIG);
  assert.notEqual(d.action, "block", d.reasons.join("; "));
  const json = JSON.stringify(d.normalized);
  for (const frag of ["sk-ant-", "akia", "AKIA", "abcdef0123456789"]) assert.equal(json.includes(frag), false, frag);
  assert.equal(d.normalized.metadata.n, 3);
  assert.equal(d.redactions.count, 3);
});

test("edit policy redacts content and keeps omitted fields omitted", () => {
  const d = evaluateEditPolicy({ memory_id: "m1", content: `note ${ANT()}` }, CONFIG);
  assert.equal(d.action, "allow");
  assert.equal(d.input.content, "note [redacted:anthropic-key]");
  assert.deepEqual(Object.keys(d.input).sort(), ["content", "memory_id"]);
  assert.deepEqual(d.redactions, { kinds: ["anthropic-key"], count: 1 });
});

test("unredactable private key blocks", () => {
  const content = "-----BEGIN RSA " + "PRIVATE KEY-----\nMIIEowIBAAKCAQEA";
  const d = evaluateWritePolicy({ content, type: "Decision", tags: ["decision"], importance: 0.9 }, CONFIG);
  assert.equal(d.action, "block");
  assert.ok(d.reasons.includes("secret could not be safely redacted"));
  const e = evaluateEditPolicy({ content }, CONFIG);
  assert.equal(e.action, "block");
  assert.ok(e.reasons.includes("secret could not be safely redacted"));
});

// ── credential stored as a metadata key/value pair ────────────────────────────
const PW = () => "S3cr3tPass" + "2024";
const pairMeta = () => ({ password: PW(), db: { apiKey: "abcdEFGH" + "12345678" }, list: [{ secret: PW() }, "ok"], placeholder: { password: "your-password" }, token_count: "12" });

test("metadata key/value credentials are redacted, keys kept, placeholders untouched", () => {
  const d = evaluateWritePolicy({ content: "Chose X over Y", type: "Decision", tags: ["decision"], importance: 0.9, metadata: pairMeta() }, CONFIG);
  assert.equal(d.action, "auto", d.reasons.join("; "));
  const m = d.normalized.metadata;
  assert.equal(m.password, "[redacted:secret-assignment]");
  assert.equal(m.db.apiKey, "[redacted:secret-assignment]");
  assert.equal(m.list[0].secret, "[redacted:secret-assignment]");
  assert.equal(m.list[1], "ok");
  assert.equal(m.placeholder.password, "your-password");
  assert.equal(m.token_count, "12");
  assert.deepEqual(d.redactions, { kinds: ["secret-assignment"], count: 3 });
});

test("metadata key/value credential blocks in deny mode", () => {
  const d = evaluateWritePolicy({ content: "Chose X over Y", type: "Decision", tags: ["decision"], importance: 0.9, metadata: { password: PW() } }, DENY);
  assert.equal(d.action, "block");
  assert.equal(evaluateEditPolicy({ memory_id: "m1", metadata: { password: PW() } }, DENY).action, "block");
});

test("edit policy redacts metadata key/value credentials", () => {
  const d = evaluateEditPolicy({ memory_id: "m1", metadata: { db: { apiKey: "abcdEFGH" + "12345678" } } }, CONFIG);
  assert.equal(d.action, "allow");
  assert.deepEqual(d.input, { memory_id: "m1", metadata: { db: { apiKey: "[redacted:secret-assignment]" } } });
  assert.equal(d.redactions.count, 1);
});
