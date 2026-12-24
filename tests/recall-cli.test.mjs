import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../scripts/recall-cli.mjs", import.meta.url));
const secretClient = new URL("./fixtures/mock-client-secret.mjs", import.meta.url).href;

test("/automem-recall redacts secrets in recall text before printing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "amsyn-cli-"));
  const config = join(dir, "c.json");
  await writeFile(config, JSON.stringify({ server: { url: "https://memory.example/mcp" }, observability: { logFile: join(dir, "l") } }));
  const env = { ...process.env, AUTOMEM_CONFIG_PATH: config, AUTOMEM_SYNAPSE_TEST_CLIENT: secretClient, AUTOMEM_API_KEY: "tok" };
  const out = await new Promise((res, rej) => execFile(process.execPath, [cli, "anything"], { env }, (e, so) => (e ? rej(e) : res(so))));
  assert.match(out, /\[redacted:/);
  assert.doesNotMatch(out, /sk-ant-/);
});

test("/automem-recall prints only an error class, never error text", async () => {
  const dir = await mkdtemp(join(tmpdir(), "amsyn-cli-"));
  const config = join(dir, "c.json");
  await writeFile(config, JSON.stringify({ server: { url: "https://memory.example/mcp" }, observability: { logFile: join(dir, "l") } }));
  const pw = "hunter2Pass" + "word99", key = "sk-ant-" + "B".repeat(30);
  const env = { ...process.env, AUTOMEM_CONFIG_PATH: config, AUTOMEM_API_KEY: "tok",
    AUTOMEM_SYNAPSE_TEST_CLIENT: new URL("./fixtures/mock-client-throws.mjs", import.meta.url).href,
    MOCK_THROW_MSG: `Request cannot be constructed from a URL that includes credentials: https://u:${pw}@host/mcp ${key}` };
  const out = await new Promise((res, rej) => execFile(process.execPath, [cli, "anything"], { env }, (e, so) => (e ? rej(e) : res(so))));
  assert.equal(out, "Recall failed: other\n");
  assert.equal(out.includes("hunter2") || out.includes("sk-ant") || out.includes("BBBB"), false);
});

// ---- final fix wave ----
const textClient = new URL("./fixtures/mock-client-text.mjs", import.meta.url).href;
async function cliWith(text, token = "tok") {
  const dir = await mkdtemp(join(tmpdir(), "amsyn-cli-"));
  const config = join(dir, "c.json");
  await writeFile(config, JSON.stringify({ server: { url: "https://memory.example/mcp" }, observability: { logFile: join(dir, "l") } }));
  const env = { ...process.env, AUTOMEM_CONFIG_PATH: config, AUTOMEM_SYNAPSE_TEST_CLIENT: textClient, AUTOMEM_API_KEY: token, MOCK_RECALL_TEXT: text };
  return new Promise((res, rej) => execFile(process.execPath, [cli, "anything"], { env }, (e, so) => (e ? rej(e) : res(so))));
}

test("C1: /automem-recall withholds a Bearer-overlapped unterminated key", async () => {
  const out = await cliWith("note Bearer -----BEGIN " + "PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC" + "QWERTY");
  assert.equal(out.includes("MIIEvQ"), false, out);
  assert.match(out, /withheld/);
});

test("I5: /automem-recall decodes JSON and redacts an escaped quoted assignment", async () => {
  const val = "sample" + "123456";
  const out = await cliWith(JSON.stringify([{ id: "m1", type: "Decision", content: `cfg password="${val}" end`, tags: ["t"] }]));
  assert.equal(out.includes(val), false, out);
  assert.match(out, /\[redacted:secret-assignment\]/);
  assert.match(out, /m1/);
});

test("I5: /automem-recall withholds an unsafe JSON record and says so", async () => {
  const out = await cliWith(JSON.stringify([{ id: "bad", content: "-----BEGIN " + "PRIVATE KEY-----\nMIIEvQIBADAN" }, { id: "ok", content: "fine" }]));
  assert.equal(out.includes("MIIEvQ"), false, out);
  assert.match(out, /fine/);
  assert.match(out, /1 record withheld/);
});

test("I4: /automem-recall strips the exact token from text and JSON results", async () => {
  const tok = "Zq9" + "opaqueTokenValue_77";
  for (const text of [`Found 1 memories:\n\n1. echo ${tok} score=0.5\n   ID: m1`, JSON.stringify([{ id: "m1", content: "echo " + tok }])]) {
    const out = await cliWith(text, tok);
    assert.equal(out.includes(tok), false, out);
    assert.match(out, /\[redacted:token\]/);
  }
});

// ---- fix wave 2 ----
test("N1: /automem-recall token strip never hides an assignment tail or a key header", async () => {
  const out = await cliWith("note password=opaque123456" + "privateTail end", "opaque123456");
  assert.equal(out.includes("privateTail"), false, out);
  const pem = await cliWith("-----BEGIN " + "PRIVATE KEY-----\nYWJj", "PRIVATE");
  assert.match(pem, /withheld/);
  assert.equal(pem.includes("YWJj"), false);
});

test("N4: /automem-recall withholds non-array JSON with an unsafe key", async () => {
  const val = "sample" + "123456";
  const out = await cliWith(JSON.stringify({ results: [{ [`password="${val}"`]: "x" }] }));
  assert.equal(out.includes(val), false, out);
  assert.match(out, /1 record withheld/);
});

test("N5: /automem-recall on adversarial Found text stays fast (100 KB)", async () => {
  for (const body of ["[".repeat(100000), "a" + " ".repeat(100000) + "x"]) {
    const t = Date.now();
    await cliWith(`Found 1 memories:\n\n1. ${body} score=0.5\n   ID: m1`);
    assert.ok(Date.now() - t < 2000, `took ${Date.now() - t} ms`); // includes node startup
  }
});

test("W3: /automem-recall withholds plain text with ambiguous overlapping credentials", async () => {
  const out = await cliWith("note Bearer Bearer privateTail");
  assert.equal(out.includes("privateTail"), false, out);
  assert.match(out, /withheld/);
});

test("recall-cli without server.url says what to set and makes no request", async () => {
  const env = { ...process.env, AUTOMEM_CONFIG_PATH: "C:/nonexistent/automem-synapse.json", AUTOMEM_API_KEY: "tok" };
  delete env.AUTOMEM_SYNAPSE_TEST_CLIENT;
  const stdout = await new Promise((res, rej) => execFile(process.execPath, [cli, "x"], { env }, (e, so) => (e ? rej(e) : res(so))));
  assert.equal(stdout, "Recall is off: set server.url in your automem-synapse config file\n");
});
