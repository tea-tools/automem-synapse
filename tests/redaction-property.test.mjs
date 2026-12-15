// Seeded planted-marker property test (fix wave 3). Every generated case plants unique
// markers inside credential values. For every sink the result must be fail-closed (fatal,
// blocked, withheld) OR carry no marker and no known token anywhere in its output.
import { test } from "node:test";
import assert from "node:assert/strict";
import { redactSecrets } from "../scripts/lib/secret-scan.mjs";
import { evaluateWritePolicy } from "../scripts/lib/write-policy.mjs";
import { parseRecall } from "../scripts/lib/recall.mjs";

const TOKEN = "opaque" + "synthetic" + "secret";
const BASE = {
  writePolicy: { mode: "safe-auto", autoWriteCategories: ["technical-decision"], minImportanceToWrite: 0.7, secretAction: "redact" },
  behavior: { preferredContentLength: 500, maxContentLength: 20000 },
  server: { token: TOKEN },
};
const DENY = { ...BASE, writePolicy: { ...BASE.writePolicy, secretAction: "deny" } };

// mulberry32: fixed seed, so every run sees the same cases.
function prng(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = ["api_key", "apikey", "api-key", "token", "tokens", "secret", "password", "passwd", "credential", "db_password", "AWS_SECRET"];
const ASSIGN = ["=", ": ", " = ", ":"];
const SEPS = [" ", ",", "/", ";", '"', '\\"', "\n", ", "];
const BEGIN = "-----BEGIN " + "PRIVATE KEY-----", END = "-----END " + "PRIVATE KEY-----";
const JWT_HEAD = "eyJhbGciOiJIUzI1NiJ9.";

// One credential unit; every value is credential-shaped on its own (>= 10 chars with a digit),
// with the marker inside the value or its quoted tail.
function unit(rnd, mk) {
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const w = pick(WORDS), a = pick(ASSIGN);
  switch (Math.floor(rnd() * 9)) {
    case 0: return `${w}${a}a1b2c3d4e5${mk}`;
    case 1: return `${w}${a}"a1b2c3d4e5 ${mk}"`;
    case 2: return `${w}${a}'a1b2c3d4e5 ${mk}'`;
    case 3: return `${w}\\":\\"a1b2c3d4e5 ${mk}\\"`;
    case 4: return `Bearer a1b2c3${mk}`;
    case 5: return `${BEGIN}\n${mk}QUJD\n${END}`;
    case 6: return `${JWT_HEAD}eyJ${mk}x.sig${mk}`;
    case 7: return `${w}${a}${TOKEN}`;
    default: return `${TOKEN}`;
  }
}
// Nested / overlapping: an anchor head wrapping another unit, no separator in between.
const HEADS = ["Bearer ", "password=", 'token="', 'api_key\\":\\"', "secret=a1b2c3d4e5/password="];

function generate(n) {
  const rnd = prng(0x5eed2026);
  const cases = [];
  let m = 0;
  for (let i = 0; i < n; i++) {
    const parts = [];
    const k = 1 + Math.floor(rnd() * 4);
    for (let j = 0; j < k; j++) {
      let u = unit(rnd, `MARKER${m++}`);
      const depth = Math.floor(rnd() * 3); // 0–2 wrapping heads
      for (let d = 0; d < depth; d++) u = HEADS[Math.floor(rnd() * HEADS.length)] + u;
      if (rnd() < 0.2) u = u + SEPS[Math.floor(rnd() * SEPS.length)] + u.replace(/MARKER(\d+)/g, (_, x) => `MARKER${x}r`); // repeated
      parts.push(u);
    }
    let s = parts[0];
    for (let j = 1; j < parts.length; j++) s += SEPS[Math.floor(rnd() * SEPS.length)] + parts[j];
    cases.push(s);
  }
  return cases;
}

// Every Codex repro from the three reviews (final-review, final-rereview, final-rereview2),
// with its leaking suffix renamed to a marker. "PRIVATE" / "opaque123456" were the known
// tokens in two of them; here the token is TOKEN, so they appear as plain overlap cases.
const REPROS = [
  `Bearer ${BEGIN}\nMARKERr1\n`,
  '{"password":"sample123456\\"MARKERr2"}',
  'password="sample123456\nMARKERr3"',
  `password="sample123456"`,
  `${BEGIN}\nMARKERr4`,
  `password=${TOKEN}MARKERr5`,
  'password=sample123456,password="second123456 MARKERr6"',
  "Bearer abc,Bearer MARKERr7",
  "-eyJhbGciOiJIUzI1NiJ9." + "eyJzdWIiOiIxMjMifQ.abc123MARKERr8",
  "Bearer Bearer MARKERr9",
  'password=sample123456/password="second123456 MARKERr10"',
  `[redacted:${TOKEN}] ok`, // N6: the token itself is the planted value
];

const leaks = (out) => /MARKER/.test(out) || out.includes(TOKEN);
const recallShapes = (s) => [
  JSON.stringify([{ id: "m1", content: s, tags: ["t"], score: 0.9 }]),
  JSON.stringify({ result: s }),
  `Found 1 memories:\n\n1. ${s} [t] score=0.5\n   ID: m1`,
  s,
];

function check(s) {
  const r = redactSecrets(s, TOKEN);
  if (!r.fatal) assert.ok(!leaks(r.text), `redactSecrets leaked: ${JSON.stringify(s)} -> ${JSON.stringify(r.text)}`);
  for (const cfg of [BASE, DENY]) {
    const d = evaluateWritePolicy({ content: s, type: "Decision", tags: ["technical-decision"], importance: 0.9 }, cfg);
    if (d.action !== "block") assert.ok(!leaks(JSON.stringify(d.normalized)), `write (${cfg.writePolicy.secretAction}) leaked: ${JSON.stringify(s)}`);
  }
  for (const raw of recallShapes(s)) {
    const p = parseRecall(raw, TOKEN);
    assert.ok(!leaks(JSON.stringify(p.memories)), `recall leaked: ${JSON.stringify(raw)}`);
  }
}

test("W3 property: seeded Codex repros fail closed or leave no marker", () => {
  for (const s of REPROS) check(s);
});

test("W3 property: 400 seeded planted-marker cases fail closed or leave no marker", () => {
  const cases = generate(400);
  assert.equal(new Set(cases).size > 350, true, "generator produces distinct cases");
  for (const s of cases) check(s);
});

test("W3 property is not vacuous: single detectable units redact cleanly and are not denied", () => {
  const rnd = prng(7);
  for (let i = 0; i < 60; i++) {
    const s = `note ${unit(rnd, `MARKER${i}`)} end`;
    const r = redactSecrets(s, TOKEN);
    assert.equal(r.fatal, null, s);
    assert.ok(!leaks(r.text), `${s} -> ${r.text}`);
    assert.notEqual(evaluateWritePolicy({ content: s, type: "Decision", tags: ["technical-decision"], importance: 0.9 }, BASE).action, "block", s);
  }
});

test("W3 property inputs stay linear (100 KB)", () => {
  const big = generate(400).join("\n");
  const s = big.repeat(Math.ceil(100_000 / big.length)).slice(0, 100_000);
  const t = Date.now();
  redactSecrets(s, TOKEN);
  assert.ok(Date.now() - t < 1000, `took ${Date.now() - t} ms`);
});
