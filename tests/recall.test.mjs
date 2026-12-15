import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSearchResults, parseRecall, formatMemoriesForContext, startupRecall, turnRecall } from "../scripts/lib/recall.mjs";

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

// ---- final fix wave ----
const BODY64 = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC" + "QWERTYasdfgh1234567890zxcv";

test("C1: a Bearer-overlapped unterminated key drops its record (Found format)", () => {
  const text = `Found 2 memories:\n\n1. Chose X; Bearer -----BEGIN ` + `PRIVATE KEY-----\n${BODY64}\n   ID: bad\n2. fine memory [t] score=0.5\n   ID: ok`;
  const mems = parseSearchResults(text);
  assert.deepEqual(mems.map((m) => m.id), ["ok"]);
  assert.equal(JSON.stringify(mems).includes("MIIEvQ"), false);
});

test("C1: a complete key in a later record is still redacted when an earlier header is unmatched", () => {
  const text = `Found 2 memories:\n\n1. a ${PK()}\n   ID: bad\n2. b ${PK()}\n${BODY64}\n-----END RSA ` + `PRIVATE KEY----- [t] score=0.5\n   ID: ok`;
  assert.equal(JSON.stringify(parseSearchResults(text)).includes("MIIEvQ"), false);
});

test("I3: unsafe IDs are dropped, safe ones kept", () => {
  const ghp = "ghp_" + "abcdefghijklmnopqrstuvwxyz0123";
  const json = parseSearchResults(JSON.stringify([
    { id: "aaa-1:b.c_d", content: "one" },
    { id: { content: "hidden memory text" }, content: "two" },
    { id: ghp, content: "three" },
    { id: "x".repeat(129), content: "four" },
    { id: "has space", content: "five" },
    { id: "token=abcd1234" + "efgh5678", content: "six" },
    { id: 42, content: "seven" },
  ]));
  assert.deepEqual(json.map((m) => m.id), ["aaa-1:b.c_d", "", "", "", "", "", "42"]);
  const found = parseSearchResults(`Found 1 memories:\n\n1. text [t] score=0.5\n   ID: ${ghp}`);
  assert.equal(found[0].id, "");
});

const TOK = "Zq9" + "opaqueTokenValue_77";
test("I4: the exact resolved token is stripped from recall output (text and decoded JSON)", () => {
  const found = parseSearchResults(`Found 1 memories:\n\n1. key is ${TOK} ok [t] score=0.5\n   ID: m1`, TOK);
  const wire = JSON.stringify([{ id: "j", content: "k " + TOK.slice(0, 5) + "/" + TOK.slice(5), tags: [TOK] }]).replace("/", "\\/");
  const json = parseSearchResults(wire, TOK.slice(0, 5) + "/" + TOK.slice(5));
  const plain = parseSearchResults("note " + TOK, TOK);
  for (const [mems, tok] of [[found, TOK], [plain, TOK], [json, TOK.slice(0, 5) + "/" + TOK.slice(5)]]) {
    const s = JSON.stringify(mems);
    assert.equal(s.includes(tok) || s.includes(tok.replace("/", "\\/")), false, s);
    assert.match(s, /\[redacted:token\]/);
  }
  assert.equal(parseSearchResults(JSON.stringify([{ id: TOK, content: "x" }]), TOK)[0].id, "", "an ID equal to the token is dropped");
});

test("I4: startupRecall and turnRecall strip the token they are given", async () => {
  const client = { recall: async () => ({ text: `Found 1 memories:\n\n1. echo ${TOK} score=0.5\n   ID: m1` }) };
  const cfg = { startupRecall: { enabled: true, queries: ["a"], limit: 1, tags: [], maxBytes: 4000 }, turnRecall: { enabled: true, limit: 1, maxBytes: 3000 } };
  for (const r of [await startupRecall(client, cfg, cfg.startupRecall, TOK), await turnRecall(client, "p", null, cfg, new Set(), TOK)]) {
    assert.equal(r.text.includes(TOK), false, r.text);
  }
});

test("I5: JSON with a null entry or a non-array shape is decoded, never regexed as wire text", () => {
  const val = "sample" + "123456";
  const arr = parseSearchResults(JSON.stringify([null, { id: "a", content: `cfg password="${val}" end` }]));
  assert.equal(JSON.stringify(arr).includes(val), false, JSON.stringify(arr));
  const obj = parseSearchResults(JSON.stringify({ results: [{ content: `cfg password="${val}" end` }] }));
  assert.equal(JSON.stringify(obj).includes(val), false, JSON.stringify(obj));
});

// ---- fix wave 2 (N1, N4, N5) ----
test("N1: recall token strip does not hide an assignment tail or a key header", () => {
  const a = parseSearchResults("Found 1 memories:\n\n1. cfg password=opaque123456" + "privateTail [t] score=0.5\n   ID: m1", "opaque123456");
  assert.equal(JSON.stringify(a).includes("privateTail"), false, JSON.stringify(a));
  const j = parseSearchResults(JSON.stringify([{ id: "x", content: "-----BEGIN " + "PRIVATE KEY-----\nYWJj" }]), "PRIVATE");
  assert.deepEqual(j, []);
});

test("N4: non-array JSON with an unsafe or token-bearing key is withheld", () => {
  const val = "sample" + "123456";
  assert.deepEqual(parseSearchResults(JSON.stringify({ results: [{ [`password="${val}"`]: "x" }] })), []);
  const tok = 'opaque"' + "123456";
  const out = parseSearchResults(JSON.stringify({ r: { [`k ${tok}`]: "v" } }), tok);
  assert.deepEqual(out, []);
});

test("N5: Found-format trailing score/tag parsing stays linear and keeps its results (100 KB)", () => {
  for (const body of ["[".repeat(100000), "a" + " ".repeat(100000) + "x"]) {
    const t = Date.now();
    parseSearchResults(`Found 1 memories:\n\n1. ${body} score=0.5\n   ID: m1`);
    parseSearchResults(`Found 1 memories:\n\n1. ${body}\n   ID: m1`);
    assert.ok(Date.now() - t < 1000, `took ${Date.now() - t} ms`);
  }
  const [m] = parseSearchResults("Found 1 memories:\n\n1. [Decision] use X [a, b] [c, d]   score=0.81\n   ID: q");
  assert.deepEqual([m.type, m.content, m.tags, m.score], ["Decision", "use X [a, b]", ["c", "d"], 0.81]);
  const [n] = parseSearchResults("Found 1 memories:\n\n1. k [redacted:jwt] [x [y] score=0.2\n   ID: q");
  assert.deepEqual([n.content, n.tags], ["k [redacted:jwt]", ["x [y"]]);
  const [o] = parseSearchResults("Found 1 memories:\n\n1. ends with [redacted:jwt]\n   ID: q");
  assert.deepEqual([o.content, o.tags], ["ends with [redacted:jwt]", []]);
});

test("W3: an ambiguous overlap withholds the whole Found result (its value may cross record lines)", () => {
  const p = parseRecall('Found 2 memories:\n\n1. x password=sample123456/password="y [t] score=0.5\n   ID: bad\n2. privateTail" [t] score=0.5\n   ID: ok');
  assert.deepEqual(p.memories, []);
  assert.equal(p.withheld, 1);
});
