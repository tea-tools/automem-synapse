import { test } from "node:test";
import assert from "node:assert/strict";
import { scanForSecrets, redactSecrets, scanPayload, isCredentialPair } from "../scripts/lib/secret-scan.mjs";

const hasSecrets = (text) => scanForSecrets(text).length > 0;

test("detects a bearer token and redacts the match", () => {
  const f = scanForSecrets("Authorization: Bearer abcdef0123456789ABCDEF");
  assert.equal(f.length >= 1, true);
  assert.equal(f[0].kind, "bearer-token");
  assert.doesNotMatch(f[0].match, /abcdef0123456789ABCDEF/); // redacted
});

// Provider-shaped fixtures below are split with `+` so the literal token never
// appears contiguous in source — this keeps GitHub/gitleaks push-protection from
// flagging this test file. `scanForSecrets` still receives the full joined string,
// so detection is tested exactly as before.
test("detects openai key, aws key, private key header, connection string", () => {
  assert.equal(hasSecrets("sk-" + "abcdefghijklmnopqrstuvwx"), true);
  assert.equal(hasSecrets("AKIA" + "1234567890ABCD12"), true);
  assert.equal(hasSecrets("-----BEGIN RSA PRIVATE KEY-----"), true);
  assert.equal(hasSecrets("postgres://user:pw@host:5432/db"), true);
});

test("clean text has no findings", () => {
  assert.equal(hasSecrets("User prefers Vitest over Jest"), false);
});

test("anthropic key is labeled anthropic-key, not double-counted as openai", () => {
  const f = scanForSecrets("sk-ant-" + "api03abcdefghijklmnopqrstuvwx");
  const kinds = f.map((x) => x.kind);
  assert.deepEqual(kinds, ["anthropic-key"]);
});

test("detects JWT, Google API key, Slack token, Stripe live key", () => {
  assert.equal(hasSecrets("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9." + "eyJzdWIiOiIxMjM0NSJ9.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c"), true, "JWT");
  assert.equal(hasSecrets("key AIza" + "SyA1234567890abcdefghijklmnopqrstuvw"), true, "Google API key");
  assert.equal(hasSecrets("xoxb" + "-1234567890-abcdefghijklmnop"), true, "Slack bot token");
  assert.equal(hasSecrets("sk_live" + "_abcdefghijklmnopqrstuvwx"), true, "Stripe live key");
});

test("detects a short secret assignment (under 20 chars)", () => {
  assert.equal(hasSecrets('password = "S3cr3tPass2024"'), true);
});

test("does not flag ordinary prose with the word password", () => {
  assert.equal(hasSecrets("Remember to rotate the password next quarter"), false);
});

// ── secret-assignment: catch credentials, not prose about them ────────────────
// This rule is the only one keyed on a WORD rather than the value's shape, so it is
// the only one that can fire on ordinary writing. That matters here more than in a
// scanner over source files: this plugin stores memories about engineering work, and
// "never put password = anything in a tracked file" is exactly the sort of thing worth
// remembering. Measured 2026-08-02 over 7 weeks of real gate decisions, 129 of 184
// denials were the scanner, and the pre-narrowing rule blocked 5 of 7 representative
// prose samples. Both directions are asserted so neither can regress silently.

test("secret-assignment blocks real credential assignments", () => {
  for (const s of [
    "api_key: 7f3a9c2e5b8d1f4a6c0e2b7d9",
    'password="hunter2correcthorsebattery"',
    "credential = aGVsbG93b3JsZGZvb2JhcjEyMzQ1Ng==",
    "token: ghs_AbCdEfGhIjKlMnOpQrStUvWxYz012345",
  ]) {
    const kinds = scanForSecrets(s).map((f) => f.kind);
    assert.ok(kinds.length > 0, `expected a finding for: ${s}`);
  }
});

test("secret-assignment does NOT fire on prose or placeholders", () => {
  for (const s of [
    "Never put password = anything into a tracked file; use the vault",
    "Set token: <your-token-here> in the config before first run",
    "api_key: your-key-here goes in keys.env",
    "secret: example-value-not-real",
    "password: abc123",                                     // too short to be a credential
    "The loader reads api_key: from keys.env at runtime",   // no value at all
    "token: {{TOKEN}}",                                     // template placeholder
  ]) {
    assert.deepEqual(
      scanForSecrets(s).filter((f) => f.kind === "secret-assignment"),
      [],
      `secret-assignment should not fire on: ${s}`,
    );
  }
});

test("narrowing secret-assignment did not weaken the shape-based rules", () => {
  // The trade for narrowing was accepting lower recall on unknown SHORT formats. Every
  // known token format must still be caught regardless of assignment syntax — otherwise
  // the narrowing bought a real hole rather than a false-positive fix.
  const mustStillCatch = {
    "anthropic-key": "sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAA",
    "github-token": "ghp_AbCdEfGhIjKlMnOpQrStUvWxYz012345",
    "aws-access-key": "AKIAIOSFODNN7EXAMPLE",
    "private-key": "-----BEGIN RSA PRIVATE KEY-----",
    "connection-string": "postgres://user:pass@localhost/db",
    "jwt": "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc123",
  };
  for (const [kind, sample] of Object.entries(mustStillCatch)) {
    const kinds = scanForSecrets(`some prose ${sample} more prose`).map((f) => f.kind);
    assert.ok(kinds.includes(kind), `${kind} must still be detected in prose`);
  }
});

test("secret-assignment catches short-but-high-entropy values (regression)", () => {
  // A flat >=16 length floor was tried first and made this a false NEGATIVE. The repo's
  // own "detects a short secret assignment" test caught it. Short-with-digits and
  // long-without-digits are both real password shapes; keep both covered here so the
  // two-branch value test cannot be simplified back into a single length floor.
  assert.equal(hasSecrets('password = "S3cr3tPass2024"'), true, "14 chars, has digits");
  assert.equal(hasSecrets("password: correcthorsebattery"), true, "19 chars, no digits");
  assert.equal(hasSecrets("password = anything more prose"), false, "8 chars, all lowercase");
});

// ── redactSecrets (#6): redact instead of blocking ────────────────────────────
const GH = () => "ghp_" + "AbCdEfGhIjKlMnOpQrStUvWx";
const ANT = () => "sk-ant-" + "api03abcdefghijklmnopqrstuvwx";

test("redactSecrets replaces every occurrence", () => {
  const r = redactSecrets(`first ${GH()} then ${GH()}z end`);
  assert.equal(r.text.includes("ghp_"), false, r.text);
  assert.equal(r.count, 2);
  assert.deepEqual(r.kinds, ["github-token"]);
  assert.equal(r.fatal, null);
  assert.match(r.text, /^first \[redacted:github-token\] then \[redacted:github-token\] end$/);
});

test("redacts a whole private key block", () => {
  const key = "-----BEGIN RSA " + "PRIVATE KEY-----\nMIIEowIBAAKCAQEA1234567890abcdef\nQWERTYUIOPasdfghjkl==\n-----END RSA " + "PRIVATE KEY-----";
  const r = redactSecrets(`before\n${key}\nafter`);
  assert.equal(/BEGIN|MIIE|QWERTY|END RSA/.test(r.text), false, r.text);
  assert.deepEqual(r.kinds, ["private-key"]);
  assert.equal(r.fatal, null);
  assert.equal(r.text, "before\n[redacted:private-key]\nafter");
});

test("unterminated private key is fatal", () => {
  const r = redactSecrets("-----BEGIN OPENSSH " + "PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAA");
  assert.equal(r.fatal, "private-key-unterminated");
});

test("redacted output re-scans clean", () => {
  const r = redactSecrets(`password = "S3cr3tPass2024" and ${ANT()} done`);
  assert.deepEqual(scanForSecrets(r.text), [], r.text);
  assert.deepEqual([...r.kinds].sort(), ["anthropic-key", "secret-assignment"]);
  assert.equal(r.count, 2);
});

test("clean text is unchanged", () => {
  const s = "User prefers Vitest over Jest; never put password = anything in a file";
  assert.deepEqual(redactSecrets(s), { text: s, kinds: [], count: 0, fatal: null });
});

test("overlapping matches merge into one span (no credential fragment survives)", () => {
  const s = "token=abc-" + GH() + ".tail";
  const r = redactSecrets(s);
  assert.equal(r.text, "[redacted:github-token+secret-assignment]");
  assert.equal(r.count, 1);
  assert.deepEqual(scanForSecrets(r.text), []);
});

test("scanPayload sees keys, nested values, and quoted assignments JSON escaping hides", () => {
  assert.deepEqual(scanPayload({ a: [{ b: "clean" }], c: 1 }), []);
  assert.ok(scanPayload({ a: [{ b: ANT() }] }).length > 0, "nested value");
  assert.ok(scanPayload({ [GH()]: 1 }).length > 0, "object key");
  const quoted = 'password = "S3cr3tPass2024"';
  assert.ok(scanForSecrets(JSON.stringify({ t: quoted })).length > 0, "W3: JSON-escaped quotes no longer defeat the pattern");
  assert.ok(scanPayload({ t: quoted }).length > 0, "recursive scan still catches it");
});

test("secret-assignment redaction takes the whole value, not just the charset prefix", () => {
  for (const [input, want] of [
    ["api_key: abcd1234" + "efgh5678#ijkl9012 next", "[redacted:secret-assignment] next"],
    ["secret=AbCdEf1234" + "56:GhIjKl789012", "[redacted:secret-assignment]"],
    ['password = "S3cr3tPass' + '2024!x y" end', '[redacted:secret-assignment]" end'],
  ]) {
    const r = redactSecrets(input);
    assert.equal(r.text, want, input);
    assert.deepEqual(scanForSecrets(r.text), []);
  }
});

// ── credential as an object key/value pair ────────────────────────────────────
const PW = () => "S3cr3tPass" + "2024";
test("isCredentialPair: credential word in the key, credential-shaped value", () => {
  assert.equal(isCredentialPair("password", PW()), true);
  assert.equal(isCredentialPair("db_password", PW()), true);
  assert.equal(isCredentialPair("apiKey", "abcdEFGH" + "12345678"), true);
  assert.equal(isCredentialPair("API_TOKENS", "correcthorse" + "batterystaple"), true);
  assert.equal(isCredentialPair("password", "your-password"), false, "placeholder");
  assert.equal(isCredentialPair("token_count", "12"), false, "too short");
  assert.equal(isCredentialPair("note", PW()), false, "key is not a credential word");
  assert.equal(isCredentialPair("passwordless", PW()), false, "word must be whole");
  assert.equal(isCredentialPair("password", 12345678901234), false, "non-string value");
});

test("scanPayload finds a key/value credential, nested and in arrays", () => {
  assert.deepEqual([...new Set(scanPayload({ password: PW() }).map((f) => f.kind))], ["secret-assignment"]); // pair + serialized form
  assert.ok(scanPayload({ db: { apiKey: "abcdEFGH" + "12345678" } }).length > 0);
  assert.ok(scanPayload({ list: [{ secret: PW() }] }).length > 0);
  assert.deepEqual(scanPayload({ password: "your-password", token_count: "12" }), []);
});

// ── review fix round 1 ────────────────────────────────────────────────────────
test("JSON-style content: a quoted credential key is caught and its value redacted", () => {
  const s = '{"api_key": "S3cr3tPass' + '2024", "note": "ok"}';
  assert.ok(scanForSecrets(s).some((f) => f.kind === "secret-assignment"));
  const r = redactSecrets(s);
  assert.equal(r.text, '{"[redacted:secret-assignment]", "note": "ok"}');
  assert.ok(scanForSecrets(JSON.stringify({ api_key: "S3cr3tPass" + "2024" })).length > 0, "serialized object key/value");
});

test("bearer-token redaction takes the whole token, tail included", () => {
  const r = redactSecrets("Authorization: Bearer abcdef0123" + "456789#tailSECRET next");
  assert.equal(r.text, "Authorization: [redacted:bearer-token] next");
});

test("encrypted and DSA private keys are detected and redacted", () => {
  for (const t of ["ENCRYPTED", "DSA"]) {
    const head = `-----BEGIN ${t} ` + "PRIVATE KEY-----";
    assert.deepEqual(scanForSecrets(head).map((f) => f.kind), ["private-key"], t);
    const r = redactSecrets(`${head}\nMIIFHDBOBgkqhkiG9w0BBQ0w\n-----END ${t} ` + "PRIVATE KEY-----");
    assert.equal(r.text, "[redacted:private-key]", t);
    assert.equal(redactSecrets(head + "\nMIIF").fatal, "private-key-unterminated", t);
  }
});

// ── underscore/dash/dot-joined credential keys in content ─────────────────────
test("credential word at the end of a joined identifier is caught and its value redacted", () => {
  for (const [input, value] of [
    ["db_password: S3cr3tPass" + "2024", "S3cr3tPass2024"],
    ["AWS_SECRET=abcd1234" + "efgh5678", "abcd1234efgh5678"],
    ['my-api-token: "S3cr3tToken' + '99"', "S3cr3tToken99"],
    ["cfg.db.password = S3cr3tPass" + "2024", "S3cr3tPass2024"],
  ]) {
    const r = redactSecrets(`set ${input} today`);
    assert.match(r.text, /\[redacted:secret-assignment\]/, input);
    assert.equal(r.text.includes(value), false, r.text);
    assert.deepEqual(scanForSecrets(r.text), [], r.text);
  }
});

test("a credential word that does not END the identifier stays clean", () => {
  for (const s of [
    "password_reset: enabled1234",
    "token_count: 1234567890",
    "the token_count is 12",
    "the password_reset flow",
    'see the "credentials" doc',
  ]) {
    assert.deepEqual(scanForSecrets(s), [], s);
    assert.equal(redactSecrets(s).text, s, s);
  }
  assert.ok(scanForSecrets("--password=S3cr3tPass" + "2024").length > 0, "CLI flag form still caught");
});

test("joined-identifier matching stays linear on long underscore runs", () => {
  const t = Date.now();
  redactSecrets("a_".repeat(50000));
  redactSecrets("ab-".repeat(30000) + "password: S3cr3tPass" + "2024");
  assert.ok(Date.now() - t < 1000, `took ${Date.now() - t} ms`);
});

// ---- final fix wave ----
const BODY = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC" + "QWERTYasdfgh1234567890zxcv";
const HDR = "-----BEGIN " + "PRIVATE KEY-----";
const FTR = "-----END " + "PRIVATE KEY-----";

test("C1: an unterminated private key is fatal even when a bearer span eats its header", () => {
  const r = redactSecrets("Bearer " + HDR + "\n" + BODY);
  assert.equal(r.fatal, "private-key-unterminated");
});

test("C1: nested, repeated, mismatched and unmatched private-key headers are fatal", () => {
  const enc = "-----BEGIN ENCRYPTED " + "PRIVATE KEY-----";
  for (const s of [
    HDR + "\n" + BODY,                                        // no footer
    HDR + "\n" + HDR + "\n" + BODY + "\n" + FTR,               // nested
    HDR + "\n" + BODY + "\n" + FTR + "\n" + HDR + "\n" + BODY, // second block unterminated
    enc + "\n" + BODY + "\n" + FTR,                            // END of another type
    "-----BEGIN DSA " + "PRIVATE KEY-----\n" + BODY,
  ]) assert.equal(redactSecrets(s).fatal, "private-key-unterminated", s);
  assert.equal(redactSecrets(HDR + "\n" + BODY + "\n" + FTR).fatal, null);
  assert.equal(redactSecrets(FTR).fatal, null, "a lone END is not a key");
});

test("C2: an escaped quote does not end a quoted assignment value", () => {
  const r = redactSecrets('{"password":"sample123456\\"privateTail"} after');
  assert.equal(r.text.includes("privateTail"), false, r.text);
  assert.ok(r.text.endsWith("} after") || r.text.endsWith('"} after'), r.text);
});

test("C2: a quoted value with no closing quote is redacted through the end, no tail", () => {
  const r = redactSecrets('note password="sample123456 privateTail');
  assert.equal(r.text.includes("privateTail"), false, r.text);
});

test("C2: a multiline quoted value is redacted through its closing quote", () => {
  const r = redactSecrets('password="sample123456\nsecondLineTail" done');
  assert.equal(r.text.includes("secondLineTail"), false, r.text);
  assert.ok(r.text.includes("done"), r.text);
});

// 400 KB, not 100: at 100 KB the old quadratic paths still finished in ~150 ms.
test("I6: repeated private-key headers without a footer stay linear (400 KB)", () => {
  const s = (HDR + "\n").repeat(Math.ceil(400000 / (HDR.length + 1)));
  const t = Date.now();
  assert.equal(redactSecrets(s).fatal, "private-key-unterminated");
  assert.ok(Date.now() - t < 1000, `took ${Date.now() - t} ms`);
});

test("I6: comma-joined unquoted assignments stay linear (400 KB)", () => {
  const s = ("db_password=abcd123456" + "x,").repeat(17000);
  const t = Date.now();
  const r = redactSecrets(s);
  assert.ok(Date.now() - t < 1000, `took ${Date.now() - t} ms`);
  assert.equal(r.text.includes("abcd123456"), false);
});

test("I6: unclosed quotes and backslashes stay linear (400 KB)", () => {
  const t = Date.now();
  redactSecrets('password="abcd1234567\\'.repeat(18000));
  redactSecrets(('password="abcd1234567' + "\\\\").repeat(18000));
  redactSecrets('x password="abcd1234567 ' + "password=abcd1234567 ".repeat(18000));
  redactSecrets("Bearer abc,".repeat(9000));
  assert.ok(Date.now() - t < 1000, `took ${Date.now() - t} ms`);
});

test("I6: dash-joined eyJ runs stay linear in the JWT rule (100 KB)", () => {
  const s = "eyJ-".repeat(25000);
  const t = Date.now();
  redactSecrets(s);
  scanForSecrets(s);
  assert.ok(Date.now() - t < 1000, `took ${Date.now() - t} ms`);
  assert.ok(hasSecrets("x eyJhbGciOiJIUzI1NiJ9." + "eyJzdWIiOiIxIn0.abc_DEF-123"), "a real JWT is still caught");
});

// ---- fix wave 2 (Codex re-review N1-N3) ----
test("N1: token spans are computed on the original text and never hide another detector", () => {
  const pem = redactSecrets("-----BEGIN " + "PRIVATE KEY-----\nYWJj", "PRIVATE");
  assert.equal(pem.fatal, "private-key-unterminated");
  const a = redactSecrets("password=opaque123456" + "privateTail done", "opaque123456");
  assert.equal(a.text.includes("privateTail"), false, a.text);
  assert.ok(a.text.endsWith(" done"), a.text);
  assert.ok(a.kinds.includes("token") && a.kinds.includes("secret-assignment"), a.kinds.join());
  assert.equal(redactSecrets("x tok y tok", "tok").text, "x [redacted:token] y [redacted:token]");
});

test("N2: a match starting inside an extended tail still extends coverage", () => {
  for (const s of ['password=sample123456,password="second123456 privateTail" end', "Bearer abc,Bearer privateTail end"]) {
    const r = redactSecrets(s);
    assert.equal(r.text.includes("privateTail"), false, r.text);
    assert.ok(r.text.endsWith(" end"), r.text);
  }
});

test("N3: a JWT right after '-' is caught again", () => {
  const jwt = "-eyJhbGciOiJIUzI1NiJ9." + "eyJzdWIiOiIxMjMifQ.abc123";
  assert.ok(hasSecrets(jwt));
  assert.equal(redactSecrets(jwt).text, "-[redacted:jwt]");
  assert.ok(hasSecrets("a_b eyJhbGciOiJIUzI1NiJ9." + "eyJzdWIiOiIxMjMifQ.abc123"));
  assert.equal(hasSecrets("x_eyJhbGciOiJIUzI1NiJ9." + "eyJzdWIiOiIxMjMifQ.abc123"), false, "\\b semantics: no start after a word char");
  assert.ok(hasSecrets("eyJ-eyJa.eyJb." + "c"), "a later start in the same run");
});

test("N2/N3/N1: touched paths stay linear (100 KB each)", () => {
  const cases = [
    ("password=sample123456," + 'password="x').repeat(3500),
    ("Bearer abc,").repeat(9000),
    "eyJ-".repeat(25000),
    ("eyJa.eyJb-").repeat(10000),
    "eyJa." + "eyJ-".repeat(25000),
    ("tok ").repeat(25000),
  ];
  for (const s of cases) {
    const t = Date.now();
    redactSecrets(s, "tok");
    scanForSecrets(s);
    assert.ok(Date.now() - t < 1000, `took ${Date.now() - t} ms on ${s.slice(0, 20)}`);
  }
});

test("containsToken ignores redaction labels but walks decoded keys and values", async () => {
  const { containsToken } = await import("../scripts/lib/secret-scan.mjs");
  assert.equal(containsToken({ c: "x [redacted:bearer-token] y" }, "tok", { exemptLabels: true }), false);
  assert.equal(containsToken({ c: "x tok y" }, "tok"), true);
  assert.equal(containsToken({ ['k a"b']: 1 }, 'a"b'), true);
  const t = Date.now();
  containsToken({ c: "[redacted:x]".repeat(9000) }, "tok");
  assert.ok(Date.now() - t < 1000);
});

// ---- fix wave 3: fail closed on ambiguous overlap (N2 residual), N6 ----
test("W3: a credential anchor starting inside a span whose value reaches past it is fatal", () => {
  for (const s of ["Bearer Bearer privateTail", 'password=sample123456/password="second123456 privateTail"']) {
    const r = redactSecrets(s);
    assert.equal(r.fatal, "ambiguous-overlap", s); // the sinks deny / withhold; asserted in the gate and recall tests
  }
});

test("W3: prose anchors and fully covered nested anchors are not fatal", () => {
  const jwt = "eyJhbGciOiJIUzI1NiJ9." + "eyJzdWIiOiIxMjMifQ.abc123";
  for (const s of [
    "the password: see vault", "Bearer of bad news", "rotate the token: soon",
    `token=${jwt} done`, `jwt ${jwt}. Next sentence`, `"token": "Bearer abc123def456"`,
    "postgres://u:p@h/db?token=abcdef123456 x", '{"password":"S3cr3tPass2024","api_key":"abc123456789"}',
  ]) assert.equal(redactSecrets(s).fatal, null, s);
});

test("W3: escaped-quote JSON assignments are detected and fully redacted", () => {
  const r = redactSecrets('{\\"password\\":\\"a1b2c3d4e5 MARKER1\\"} end');
  assert.equal(r.text.includes("MARKER1") || r.text.includes("a1b2c3d4e5"), false, r.text);
});

test("N6: label-shaped caller text never exempts the token", async () => {
  const { containsToken } = await import("../scripts/lib/secret-scan.mjs");
  const tok = "opaquesynthetic" + "secret";
  assert.equal(containsToken(`[redacted:${tok}]`, tok), true);
  assert.equal(containsToken(`[redacted:${tok}]`, tok, { exemptLabels: true }), true, "only fixed-kind labels are exempt");
  assert.equal(containsToken("x [redacted:bearer-token] y", "tok", { exemptLabels: true }), false);
  assert.equal(containsToken("x [redacted:bearer-token] y", "tok"), true, "no exemption unless asked (deny mode, raw input)");
});

test("W3: the anchor pass stays linear (100 KB)", () => {
  const cases = ["Bearer ".repeat(15000), ("password=" + "a1b2c3d4e5f6/").repeat(4500), ("token=eyJ-").repeat(10000), ('x password="a1b2c3d4e5 ').repeat(4000), "eyJa.".repeat(20000) + "eyJb", ("password=a1b2c3d4e5\\\"").repeat(4500)];
  for (const s of cases) {
    const t = Date.now();
    redactSecrets(s, "tok");
    assert.ok(Date.now() - t < 1000, `took ${Date.now() - t} ms on ${s.slice(0, 16)}`);
  }
});

test("W3: a JWT starting inside the previous JWT match is found and merged", () => {
  const h = "eyJhbGciOiJIUzI1NiJ9.";
  for (const s of [h + h + "eyJzdWIiOiIxMjMifQ.MARKERsig", h + h + h + "eyJzdWIiOiIxMjMifQ.MARKERsig"]) {
    const r = redactSecrets(s);
    assert.equal(r.text.includes("MARKER"), false, r.text);
  }
});
