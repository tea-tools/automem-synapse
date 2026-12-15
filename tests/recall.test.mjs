import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSearchResults, formatMemoriesForContext, startupRecall, turnRecall } from "../scripts/lib/recall.mjs";

const SAMPLE = `Found 2 memories:\n\n1. User prefers warm direct comms [user, pref] score=0.81\n   ID: aaa\n2. Use TDD always [process] score=0.77\n   ID: bbb`;

test("parses AutoMem 'Found N memories' text", () => {
  const mems = parseSearchResults(SAMPLE);
  assert.equal(mems.length, 2);
  assert.equal(mems[0].id, "aaa");
  assert.equal(mems[0].tags.includes("user"), true);
  assert.equal(mems[0].score, 0.81);
});

test("byte budget truncates and flags", () => {
  const mems = parseSearchResults(SAMPLE);
  const r = formatMemoriesForContext(mems, 40);
  assert.equal(r.included <= 2, true);
  assert.equal(typeof r.text, "string");
});

test("startupRecall dedupes by id across queries (DI client)", async () => {
  const client = { recall: async () => ({ text: SAMPLE }) };
  const config = { startupRecall: { enabled: true, queries: ["a", "b"], limit: 5, tags: [], maxBytes: 4000, timeoutMs: 1000 } };
  const r = await startupRecall(client, config);
  assert.equal(r.count, 2); // 2 unique ids despite 2 queries
});

test("startupRecall runs its queries concurrently, not one-at-a-time", async () => {
  let active = 0, maxActive = 0;
  const client = {
    recall: async () => {
      active++; maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 30));
      active--;
      return { text: SAMPLE };
    },
  };
  const config = { startupRecall: { enabled: true, queries: ["a", "b", "c"], limit: 5, tags: [], maxBytes: 4000, timeoutMs: 1000 } };
  await startupRecall(client, config);
  assert.ok(maxActive >= 2, `expected concurrent queries, max in flight was ${maxActive}`);
});

test("startupRecall uses the given section", async () => {
  const seen = [];
  const client = { recall: async (q, o) => { seen.push([q, o.limit]); return { text: SAMPLE }; } };
  const config = {
    startupRecall: { enabled: true, queries: ["start"], limit: 5, tags: [], maxBytes: 4000 },
    subagentRecall: { enabled: true, queries: ["sub1", "sub2"], limit: 3, tags: [], tagMode: "any", maxBytes: 2000 },
  };
  await startupRecall(client, config, config.subagentRecall);
  assert.deepEqual(seen.sort(), [["sub1", 3], ["sub2", 3]]);
});

// --- recall sanitization (Codex rounds 1-2) ---
const ANT = () => "sk-ant-" + "api03abcdefghijklmnopqrstuvwx";
const PK = () => "-----BEGIN RSA " + "PRIVATE KEY-----";

test("recall output redacts secrets in content and tags (all formats)", () => {
  const found = parseSearchResults(`Found 1 memories:\n\n1. uses ${ANT()} here [t1, ${ANT()}] score=0.5\n   ID: m1`);
  const json = parseSearchResults(JSON.stringify([{ id: "j", type: "Context", content: "k " + ANT(), tags: [ANT()] }]));
  const plain = parseSearchResults("note " + ANT());
  for (const m of [...found, ...json, ...plain]) {
    const s = JSON.stringify(m);
    assert.match(s, /\[redacted:/);
    assert.doesNotMatch(s, /sk-ant-/);
  }
});

test("an unterminated private key drops that memory", () => {
  const text = `Found 2 memories:\n\n1. leak ${PK()}\nMIIEowIBAAKCAQEA1234\n   ID: bad\n2. fine memory [t] score=0.5\n   ID: ok`;
  const mems = parseSearchResults(text);
  assert.deepEqual(mems.map((m) => m.id), ["ok"]);
  assert.deepEqual(parseSearchResults(JSON.stringify([{ id: "x", content: PK() }])), []);
});

test("a key spanning lines in the plaintext fallback is redacted before the split", () => {
  const key = PK() + "\nMIIEowIBAAKCAQEA1234567890abcdef\n-----END RSA " + "PRIVATE KEY-----";
  const mems = parseSearchResults("before\n" + key + "\nafter");
  const all = JSON.stringify(mems);
  assert.doesNotMatch(all, /MIIE|BEGIN|END RSA/);
  assert.match(all, /redacted:private-key/);
  // unterminated key in plaintext: body lines must not leak
  assert.doesNotMatch(JSON.stringify(parseSearchResults("x\n" + PK() + "\nMIIEowIBAAKCAQEA1234")), /MIIE/);
});

test("sanitization applies to the injected text of startupRecall and turnRecall", async () => {
  const client = { recall: async () => ({ text: `Found 1 memories:\n\n1. key ${ANT()} score=0.5\n   ID: m1` }) };
  const cfg = { startupRecall: { enabled: true, queries: ["a"], limit: 1, tags: [], maxBytes: 4000 }, turnRecall: { enabled: true, limit: 1, maxBytes: 3000 } };
  for (const r of [await startupRecall(client, cfg), await turnRecall(client, "p", null, cfg)]) {
    assert.match(r.text, /\[redacted:/);
    assert.doesNotMatch(r.text, /sk-ant-/);
  }
});

test("recall redacts an underscore-joined credential key's value", () => {
  const mems = parseSearchResults("Found 1 memories:\n\n1. cfg db_password: S3cr3tPass" + "2024 [t] score=0.5\n   ID: m1");
  const all = JSON.stringify(mems);
  assert.match(all, /\[redacted:/);
  assert.equal(all.includes("S3cr3tPass2024"), false, all);
});
