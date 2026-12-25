// Ported from pi-automem-bridge/src/secret-scan.ts
// secret-assignment: the credential word may END an identifier joined by _ - . (db_password,
// AWS_SECRET, my-api-token) but not start one (password_reset, token_count stay clean).
// The lookbehind lets a match start only at the head of an identifier; without it every
// position inside a long a_b_c… run re-scans the run (quadratic: 100 KB took ~6 s).
// The two halves of the secret-assignment rule, shared with isCredentialPair (key/value pairs).
const CRED_WORD = String.raw`(?:api[_-]?key|token|secret|password|passwd|credential)s?`;
const CRED_VALUE = String.raw`(?!<|your[-_]|example|placeholder|xxx|\.\.\.|\{\{|REDACTED)(?:(?=[A-Za-z0-9_\-\/+=.]*[0-9])[A-Za-z0-9_\-\/+=.]{10,}|[A-Za-z0-9_\-\/+=.]{16,})`;
// Inside quotes (or as a whole metadata value) punctuation is allowed too, given a digit.
// $VARS, templates and references such as op://… are not credentials.
const QUOTED_VALUE = String.raw`(?!<|your[-_]|example|placeholder|xxx|\.\.\.|\{\{|REDACTED|\[redacted|\$[({]|\$env:|\$[a-z_][a-z0-9_]*(?:["'\\]|$)|%[a-z_][a-z0-9_]*%|[a-z]+:\/\/)(?=[^\s"'\\]*[0-9])[^\s"'\\]{10,}`;
// Shape rules start at (?<![A-Za-z0-9]) rather than \b, so Markdown's _token_ is seen.
const SECRET_PATTERNS = [
  { kind: "private-key", regex: /-----BEGIN\s+(?:(?:RSA|EC|DSA|OPENSSH|ENCRYPTED)\s+)?PRIVATE\s+KEY-----/i },
  { kind: "bearer-token", regex: /(?<![A-Za-z0-9])Bearer\s+(?!(?:auth|authentication|authorization|tokens?|scheme|headers?|credentials?)(?![_.]*[A-Za-z0-9~+\/=-]))[A-Za-z0-9._~+\/-]+=*/i }, // not the phrase "Bearer authentication"
  { kind: "basic-auth", find: findBasic },
  { kind: "github-token", regex: /(?<![A-Za-z0-9])(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{20,}\b/ },
  { kind: "anthropic-key", regex: /(?<![A-Za-z0-9])sk-ant-[A-Za-z0-9_-]{20,}\b/ },
  { kind: "openai-key", regex: /(?<![A-Za-z0-9])sk-(?!ant-)[A-Za-z0-9_-]{20,}\b/ },
  { kind: "stripe-key", regex: /(?<![A-Za-z0-9])[sr]k_live_[A-Za-z0-9]{16,}(?![A-Za-z0-9])/ },
  { kind: "aws-access-key", regex: /(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}(?![A-Za-z0-9])/ },
  { kind: "google-api-key", regex: /(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{35}/ },
  { kind: "slack-token", regex: /(?<![A-Za-z0-9])xox[baprs]-[A-Za-z0-9-]{10,}/ },
  { kind: "jwt", find: findJwt }, // same matches as /(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/, linear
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
  { kind: "secret-assignment", regex: new RegExp(`(?<![A-Za-z0-9]|[A-Za-z0-9][_.-])(?:[A-Za-z0-9]+[_.-])*${CRED_WORD}\\b(?:\\\\?['"])?\\s*[:=]\\s*(?:(?:\\\\?['"])?${CRED_VALUE}|\\\\?['"]${QUOTED_VALUE})`, "i") }, // optional \ before quotes: JSON-escaped text
  { kind: "connection-string", regex: /(?<![A-Za-z0-9])(?:postgres|mysql|mongodb|redis):\/\/[^\s]+/i },
];

// Only a value that decodes to a readable user:password counts, so "Basic authentication" is prose.
// "_" can be Base64 or Markdown around the value, so try both readings.
function isLogin(value) {
  const v = value.replace(/=+$/, "");
  if (v.length % 4 === 1) return false;
  const text = Buffer.from(v, "base64").toString("utf8");
  return text.includes(":") && !/[\x00-\x1f\x7f\ufffd]/.test(text);
}
function trimUnderscores(v) { // a loop, because /_+$/ is quadratic on a long run
  let a = 0, b = v.length;
  while (v[a] === "_") a++;
  while (b > a && v[b - 1] === "_") b--;
  return v.slice(a, b);
}
function findBasic(text, from = 0) {
  const re = /(?<![A-Za-z0-9])Authorization[\\"'`*_]*[ \t]*[:=][ \t\\"'`*_]*Basic(?:[ \t]+|[ \t]*\r?\n[ \t]*)[`*]*([A-Za-z0-9+\/_-]+={0,2})/gi;
  re.lastIndex = from;
  for (let m; (m = re.exec(text)); ) if (isLogin(m[1]) || isLogin(trimUnderscores(m[1]))) return { index: m.index, 0: m[0] };
  return null;
}

// The JWT regex /\beyJ<seg>\.eyJ<seg>\.<seg>/ (seg = [A-Za-z0-9_-]+) restarts at every "eyJ"
// after a "-" and rescans the run each time (quadratic on "eyJ-eyJ-…"). Every start inside one
// run shares that run's end and suffix, so only the earliest \b-valid start per run needs
// testing: one pass over runs, each looked at a bounded number of times.
const RUN = /[A-Za-z0-9_-]+/g;
function findJwt(text, from = 0) {
  RUN.lastIndex = from;
  let r;
  while ((r = RUN.exec(text))) {
    const run = r[0], runEnd = r.index + run.length;
    // \b before "eyJ": at the run's start (preceded by a non-word char) or right after "-" or "_".
    const off = run.startsWith("eyJ") ? 0 : run.search(/[-_]eyJ/) + 1;
    if (off > 0 || run.startsWith("eyJ")) {
      const start = r.index + off;
      if (runEnd - start >= 4 && text.startsWith(".eyJ", runEnd)) {
        RUN.lastIndex = runEnd + 1;
        const r2 = RUN.exec(text);
        if (r2 && r2.index === runEnd + 1 && r2[0].length >= 4) {
          const end2 = r2.index + r2[0].length;
          if (text[end2] === ".") {
            RUN.lastIndex = end2 + 1;
            const r3 = RUN.exec(text);
            if (r3 && r3.index === end2 + 1) return { index: start, 0: text.slice(start, r3.index + r3[0].length) };
          }
        }
      }
    }
    RUN.lastIndex = runEnd;
  }
  return null;
}
function firstMatch(p, text) {
  return p.find ? p.find(text) : text.match(p.regex);
}

export function scanForSecrets(text) {
  const findings = [];
  for (const p of SECRET_PATTERNS) {
    const m = firstMatch(p, String(text));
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
  ...SECRET_PATTERNS.slice(1).map((p) => (p.find ? p : { kind: p.kind, regex: new RegExp(p.regex.source, p.regex.flags + "g") })),
];
export const UNTERMINATED = "private-key-unterminated";
export const AMBIGUOUS = "ambiguous-overlap";
const ORDER = new Map([UNTERMINATED, AMBIGUOUS, ...REDACT_PATTERNS.map((p) => p.kind), "token"].map((k, i) => [k, i]));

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

// Fail closed on ambiguity. A rule's global scan resumes after its previous match, so a match
// of the SAME rule starting inside that match's prefix is never seen (e.g. "Bearer Bearer x",
// where the inner Bearer's value would run past the outer span). These anchors mirror the
// heads of the two tailed rules; an anchor strictly inside a merged span with no span of its
// own rule starting there is unclaimed, so the result is fatal. PEM blocks and JWTs need no
// anchor: both come from independent passes with no tail.
const ANCHORS = [
  [new RegExp(`(?<![A-Za-z0-9]|[A-Za-z0-9][_.-])(?:[A-Za-z0-9]+[_.-])*${CRED_WORD}\\b(?:\\\\?['"])?\\s*[:=]`, "gi"), "secret-assignment"],
  [/(?<![A-Za-z0-9])Bearer\s/gi, "bearer-token"],
];

// All spans are computed against the ORIGINAL text, then overlapping/adjacent spans are
// merged and replaced once. Sequential replace would let one rule's label split another
// rule's match and leave credential fragments behind. `token` (the resolved bearer token,
// when known) is one more detector over the same original text: replacing it first would
// destroy other rules' evidence (a PEM header, an assignment's value).
export function redactSecrets(input, token) {
  const text = String(input);
  const pem = pemBlocks(text);
  const spans = [...pem.spans];
  if (typeof token === "string" && token) for (let i = text.indexOf(token); i >= 0; i = text.indexOf(token, i + token.length)) spans.push({ start: i, end: i + token.length, kinds: ["token"] });
  // Tail ends are memoized per tail kind. A later match whose tail starts inside a range
  // already scanned shares its end (no boundary char lies in between, and a tail never
  // starts mid-escape: it follows a value char, never a backslash), so each tail is scanned
  // once while every match is still found and can extend coverage.
  const memo = {};
  const tailEnd = (kind, from) => {
    const c = memo[kind];
    if (c && from >= c.from && from <= c.to) return c.to;
    const re = TAIL[kind];
    re.lastIndex = from;
    const to = from + re.exec(text)[0].length;
    memo[kind] = { from, to };
    return to;
  };
  for (const p of REDACT_PATTERNS) {
    if (p.find) {
      // Resume after the first segment, not the whole match: a JWT starting at segment 2 or 3
      // of this one would otherwise be skipped and its later segments left behind.
      for (let m = p.find(text, 0); m; m = p.find(text, m.index + Math.max(1, m[0].indexOf(".")))) spans.push({ start: m.index, end: m.index + m[0].length, kinds: [p.kind] });
      continue;
    }
    if (!p.regex) continue;
    const re = p.regex;
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text))) {
      if (!m[0]) { re.lastIndex++; continue; }
      let end = m.index + m[0].length;
      if (p.kind === "secret-assignment" || p.kind === "bearer-token") {
        const q = p.kind === "secret-assignment" && /[:=]\s*\\?(['"])/.exec(m[0]);
        end = tailEnd(q ? q[1] : p.kind === "bearer-token" ? "bearer" : "bare", end);
      }
      spans.push({ start: m.index, end, kinds: [p.kind] });
    }
  }
  const starts = new Set(spans.map((s) => s.kinds[0] + ":" + s.start));
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged = [];
  for (const s of spans) {
    const last = merged[merged.length - 1];
    if (last && s.start <= last.end) {
      last.end = Math.max(last.end, s.end);
      for (const k of s.kinds) if (!last.kinds.includes(k)) last.kinds.push(k);
    } else merged.push({ ...s, kinds: [...s.kinds] });
  }
  let ambiguous = false;
  for (const [re, kind] of ANCHORS) {
    re.lastIndex = 0;
    let j = 0, m;
    while ((m = re.exec(text))) {
      while (j < merged.length && merged[j].end <= m.index) j++;
      const s = merged[j];
      if (s && s.start < m.index && !starts.has(kind + ":" + m.index)) {
        ambiguous = true;
        if (!s.kinds.includes(AMBIGUOUS)) s.kinds.push(AMBIGUOUS);
      }
    }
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
  return { text: out, kinds, count: merged.length, fatal: pem.fatal ? UNTERMINATED : ambiguous ? AMBIGUOUS : null };
}

// A credential split across an object key and its value, e.g. { "db_password": "S3cr3t..." }:
// the key holds a credential word as a whole word (camelCase split, so "apiKey" counts) and
// the value passes the same value test as the secret-assignment rule.
const KEY_WORD = new RegExp(`(?:^|[^a-z0-9])${CRED_WORD}(?:$|[^a-z0-9])`);
const VALUE_START = new RegExp(`^(?:['"]?${CRED_VALUE}|${QUOTED_VALUE}$)`, "i");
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
    const r = redactSecrets(v, acc.token);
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

// Exact resolved-token occurrences anywhere in a decoded payload: every key and value is
// walked (a serialized substring test misses tokens JSON would escape, e.g. ones with ").
// Strict by default: caller text is never trusted. Only where our own redaction ran
// (exemptLabels) are labels built from the fixed kind list skipped (replaced by a space, so
// no text is joined), because a short token such as "tok" would match "[redacted:bearer-token]".
// A caller-written "[redacted:<token>]" is never a fixed-kind label, so it never hides the token.
const KIND_ALT = [...ORDER.keys()].join("|");
const LABEL = new RegExp(`\\[redacted:(?:${KIND_ALT})(?:\\+(?:${KIND_ALT}))*\\]`, "g");
export function containsToken(v, token, opts = {}) {
  if (!token) return false;
  if (typeof v === "string") return (opts.exemptLabels ? v.replace(LABEL, " ") : v).includes(token);
  if (Array.isArray(v)) return v.some((x) => containsToken(x, token, opts));
  if (v && typeof v === "object") return Object.entries(v).some(([k, x]) => k.includes(token) || containsToken(x, token, opts));
  return v != null && String(v).includes(token);
}
