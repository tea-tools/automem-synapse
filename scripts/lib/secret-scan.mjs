// Ported from pi-automem-bridge/src/secret-scan.ts
// secret-assignment: the credential word may END an identifier joined by _ - . (db_password,
// AWS_SECRET, my-api-token) but not start one (password_reset, token_count stay clean).
// The lookbehind lets a match start only at the head of an identifier; without it every
// position inside a long a_b_c… run re-scans the run (quadratic: 100 KB took ~6 s).
// The two halves of the secret-assignment rule, shared with isCredentialPair (key/value pairs).
const CRED_WORD = String.raw`(?:api[_-]?key|token|secret|password|passwd|credential)s?`;
const CRED_VALUE = String.raw`(?!<|your[-_]|example|placeholder|xxx|\.\.\.|\{\{|REDACTED)(?:(?=[A-Za-z0-9_\-\/+=.]*[0-9])[A-Za-z0-9_\-\/+=.]{10,}|[A-Za-z0-9_\-\/+=.]{16,})`;
const SECRET_PATTERNS = [
  { kind: "private-key", regex: /-----BEGIN\s+(?:(?:RSA|EC|DSA|OPENSSH|ENCRYPTED)\s+)?PRIVATE\s+KEY-----/i },
  { kind: "bearer-token", regex: /\bBearer\s+[A-Za-z0-9._~+\/-]+=*/i },
  { kind: "github-token", regex: /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/ },
  { kind: "anthropic-key", regex: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/ },
  { kind: "openai-key", regex: /\bsk-(?!ant-)[A-Za-z0-9_-]{20,}\b/ },
  { kind: "stripe-key", regex: /\b[sr]k_live_[A-Za-z0-9]{16,}\b/ },
  { kind: "aws-access-key", regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { kind: "google-api-key", regex: /\bAIza[0-9A-Za-z_-]{35}/ },
  { kind: "slack-token", regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}/ },
  { kind: "jwt", regex: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/ },
  // Catch-all for credential formats the specific rules above don't know. It is the
  // only rule keyed on the *word* rather than the value's shape, so it is the only one
  // that can fire on ordinary prose — and this plugin stores memories ABOUT engineering,
  // where sentences like "never put password = anything in a tracked file" are exactly
  // the kind of thing worth remembering. Measured 2026-08-02 against 7 weeks of real
  // gate decisions: 129 of 184 denials were the scanner, and the old form of this rule
  // blocked 5 of 7 representative prose/placeholder samples.
  //
  // Narrowed on three axes, each of which a genuine credential satisfies and prose does not:
  //   not a placeholder   — <...>, your-*, example*, xxx, {{...}}, REDACTED
  //   credential charset  — no spaces, none of the punctuation prose uses
  //   entropy-ish value   — >=10 chars WITH a digit, or >=16 chars regardless
  //
  // The two-branch value test is deliberate. A flat >=16 floor was tried first and made
  // `password = "S3cr3tPass2024"` (14) a false NEGATIVE — the repo's own pre-existing test
  // caught it. Short-with-digits and long-without-digits are both real password shapes;
  // "anything" (8, all lowercase) is neither.
  //
  // Trade accepted: a short, all-lowercase, dictionary-word credential is no longer caught
  // HERE. The 11 shape-based rules above still catch every known token format regardless of
  // assignment syntax, and a test asserts that explicitly.
  { kind: "secret-assignment", regex: new RegExp(`(?<![A-Za-z0-9]|[A-Za-z0-9][_.-])(?:[A-Za-z0-9]+[_.-])*${CRED_WORD}\\b['"]?\\s*[:=]\\s*['"]?${CRED_VALUE}`, "i") },
  { kind: "connection-string", regex: /\b(?:postgres|mysql|mongodb|redis):\/\/[^\s]+/i },
];

export function scanForSecrets(text) {
  const findings = [];
  for (const p of SECRET_PATTERNS) {
    const m = String(text).match(p.regex);
    if (m && m[0]) findings.push({ kind: p.kind, match: redact(m[0]) });
  }
  return findings;
}

function redact(value) {
  if (value.length <= 12) return "[redacted]";
  return value.slice(0, 6) + "…" + value.slice(-4);
}

// Redaction (#6). Private keys are redacted as whole BEGIN…END blocks; every other rule
// reuses its scan regex with the global flag. Order = label order inside a merged span.
const PEM_MARKER = /-----(BEGIN|END)\s+((?:RSA|EC|DSA|OPENSSH|ENCRYPTED)\s+)?PRIVATE\s+KEY-----/gi;
const REDACT_PATTERNS = [
  { kind: "private-key" },
  ...SECRET_PATTERNS.slice(1).map((p) => ({ kind: p.kind, regex: new RegExp(p.regex.source, p.regex.flags + "g") })),
];
export const UNTERMINATED = "private-key-unterminated";
const ORDER = new Map([UNTERMINATED, ...REDACT_PATTERNS.map((p) => p.kind)].map((k, i) => [k, i]));

// One forward pass over the ORIGINAL text's BEGIN/END markers (linear; a lazy BEGIN…END
// regex restarted its body search at every header). A BEGIN while one is open, or one never
// closed by an END of its own type, is unterminated: its body can't be bounded, so the result
// is fatal and nothing that contains it may be forwarded. Decided before span merging, so an
// overlapping rule (e.g. a Bearer span eating the header) can't hide it. Each unterminated
// header is also replaced by its own `private-key-unterminated` label, which tells recall
// which record held it.
function pemBlocks(text) {
  const spans = [], loose = [];
  let open = null;
  for (const m of text.matchAll(PEM_MARKER)) {
    const type = (m[2] || "").replace(/\s+/g, " ").toUpperCase();
    const marker = { start: m.index, end: m.index + m[0].length, type };
    if (m[1].toUpperCase() === "BEGIN") {
      if (open) loose.push(open);
      open = marker;
    } else if (open && open.type === type) {
      spans.push({ start: open.start, end: marker.end, kinds: ["private-key"] });
      open = null;
    }
  }
  if (open) loose.push(open);
  for (const h of loose) spans.push({ start: h.start, end: h.end, kinds: [UNTERMINATED] });
  return { spans, fatal: loose.length > 0 };
}

// Value tails: detection only needs a prefix, redaction needs the whole value (e.g.
// "pw: abcd1234efgh#tail"). A quoted value runs to its closing quote, escape-aware (\" does
// not end it) and across newlines; with no closing quote it runs to the end of the text, so
// no tail is ever left. Unquoted runs to whitespace; a bearer token stops at whitespace or a
// quote (it usually sits inside a quoted header value).
const TAIL = { '"': /(?:[^"\\]|\\[\s\S])*/y, "'": /(?:[^'\\]|\\[\s\S])*/y, bare: /\S*/y, bearer: /[^\s'"]*/y };

// All spans are computed against the ORIGINAL text, then overlapping/adjacent spans are
// merged and replaced once. Sequential replace would let one rule's label split another
// rule's match and leave credential fragments behind.
export function redactSecrets(input) {
  const text = String(input);
  const pem = pemBlocks(text);
  const spans = [...pem.spans];
  for (const p of REDACT_PATTERNS) {
    if (!p.regex) continue;
    const re = p.regex;
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text))) {
      if (!m[0]) { re.lastIndex++; continue; }
      let end = m.index + m[0].length;
      if (p.kind === "secret-assignment" || p.kind === "bearer-token") {
        const q = p.kind === "secret-assignment" && /[:=]\s*(['"])/.exec(m[0]);
        const tail = q ? TAIL[q[1]] : p.kind === "bearer-token" ? TAIL.bearer : TAIL.bare;
        tail.lastIndex = end;
        end += tail.exec(text)[0].length;
        re.lastIndex = end; // resume past the covered tail: rescanning it is quadratic
      }
      spans.push({ start: m.index, end, kinds: [p.kind] });
    }
  }
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged = [];
  for (const s of spans) {
    const last = merged[merged.length - 1];
    if (last && s.start <= last.end) {
      last.end = Math.max(last.end, s.end);
      for (const k of s.kinds) if (!last.kinds.includes(k)) last.kinds.push(k);
    } else merged.push({ ...s, kinds: [...s.kinds] });
  }
  let out = "", pos = 0;
  const kinds = [];
  for (const s of merged) {
    s.kinds.sort((a, b) => ORDER.get(a) - ORDER.get(b));
    for (const k of s.kinds) if (!kinds.includes(k)) kinds.push(k);
    out += text.slice(pos, s.start) + `[redacted:${s.kinds.join("+")}]`;
    pos = s.end;
  }
  out += text.slice(pos);
  return { text: out, kinds, count: merged.length, fatal: pem.fatal ? UNTERMINATED : null };
}

// A credential split across an object key and its value, e.g. { "db_password": "S3cr3t..." }:
// the key holds a credential word as a whole word (camelCase split, so "apiKey" counts) and
// the value passes the same value test as the secret-assignment rule.
const KEY_WORD = new RegExp(`(?:^|[^a-z0-9])${CRED_WORD}(?:$|[^a-z0-9])`);
const VALUE_START = new RegExp(`^['"]?${CRED_VALUE}`, "i");
export function isCredentialPair(key, value) {
  return typeof value === "string" && KEY_WORD.test(String(key).replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase()) && VALUE_START.test(value);
}

// Scan every string value and every object key, then the serialized whole. The recursive
// pass matters: JSON escaping (\") hides quoted assignments from the serialized scan.
export function scanPayload(value) {
  const parts = [], pairs = [];
  (function walk(v) {
    if (typeof v === "string") parts.push(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) {
      parts.push(k);
      if (isCredentialPair(k, x)) pairs.push({ kind: "secret-assignment", match: "[redacted]" });
      walk(x);
    }
  })(value);
  try { parts.push(JSON.stringify(value) ?? ""); } catch { parts.push(String(value)); }
  return [...pairs, ...parts.flatMap((p) => scanForSecrets(p))];
}

// Deep redaction of a decoded value (moved from write-policy so recall decodes JSON the same
// way). acc = { kinds, count, fatal, token? }. With acc.token, every exact occurrence of the
// resolved bearer token becomes [redacted:token] before the scan rules run. Object keys are
// kept; a credential-word key's value goes ({ "password": "…" } → key kept, value redacted).
// Any non-plain shape is serialized first, never passed through unscanned.
const addKind = (acc, k) => { if (!acc.kinds.includes(k)) acc.kinds.push(k); };
export function redactDeep(v, acc) {
  if (typeof v === "string") {
    let s = v;
    if (acc.token && s.includes(acc.token)) {
      const parts = s.split(acc.token);
      acc.count += parts.length - 1;
      addKind(acc, "token");
      s = parts.join("[redacted:token]");
    }
    const r = redactSecrets(s);
    for (const k of r.kinds) addKind(acc, k);
    acc.count += r.count;
    acc.fatal ||= r.fatal;
    return r.text;
  }
  if (v === null || v === undefined || typeof v === "number" || typeof v === "boolean") return v;
  if (Array.isArray(v)) return v.map((x) => redactDeep(x, acc));
  if (Object.getPrototypeOf(v) === Object.prototype) {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => {
      if (!isCredentialPair(k, x)) return [k, redactDeep(x, acc)];
      addKind(acc, "secret-assignment");
      acc.count += 1;
      return [k, "[redacted:secret-assignment]"];
    }));
  }
  let str;
  try { str = JSON.stringify(v) ?? String(v); } catch { str = String(v); }
  return redactDeep(str, acc);
}

// A memory ID that may be printed, logged or cached: 1–128 chars of [A-Za-z0-9._:-], not
// credential-shaped, and not containing the resolved token. Anything else is dropped.
export function isSafeId(id, token) {
  return typeof id === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(id) && scanForSecrets(id).length === 0 && !(token && id.includes(token));
}

// Exact resolved-token occurrences anywhere in a payload. JSON.stringify leaves token
// characters ([A-Za-z0-9._~+/=-]) unescaped, so one substring test covers keys and values.
export function containsToken(value, token) {
  if (!token) return false;
  try { return (JSON.stringify(value) ?? "").includes(token); } catch { return String(value).includes(token); }
}
