// Compacting keeps the session ID but may drop earlier memories, so the list of memories
// already shown must start over. The hooks run for real, each test in its own temp folder.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runHook, expectOk } from "./fixtures/run-hook.mjs";
import { addInjectedIds, clearInjectedIds, getInjectedIds } from "../scripts/lib/session-cache.mjs";

const script = (name) => fileURLToPath(new URL(`../scripts/${name}.mjs`, import.meta.url));
const mock = (name) => new URL(`./fixtures/${name}.mjs`, import.meta.url).href;
const found = (...ids) => `Found ${ids.length} memories:\n\n` + ids.map((id, i) => `${i + 1}. memory ${id} [t] score=0.9\n   ID: ${id}`).join("\n\n");

async function session() {
  const tmp = await mkdtemp(join(tmpdir(), "amsyn-compact-"));
  const id = randomUUID(), base = join(tmp, "automem-synapse");
  const base_env = { TMPDIR: tmp, TEMP: tmp, TMP: tmp, AUTOMEM_API_KEY: "tok", AUTOMEM_SYNAPSE_TEST_CLIENT: mock("mock-client-text") };
  const run = async (name, event, env) => {
    const r = await runHook(script(name), { session_id: id, cwd: tmp, ...event }, { ...base_env, ...env });
    expectOk(r);
    return r.stdout;
  };
  return {
    tmp, id, base,
    shown: () => getInjectedIds(id, base).sort(),
    seed: (...ids) => { addInjectedIds(id, ids, base); assert.deepEqual(getInjectedIds(id, base), ids, "seeded"); },
    start: (source, env = {}) => run("session-start", { source }, { MOCK_RECALL_TEXT: found("B"), ...env }),
    prompt: (...ids) => run("user-prompt-submit", { prompt: "work on the gate" }, { MOCK_RECALL_TEXT: found(...ids) }),
    config(overrides) {
      const file = join(tmp, "config.json");
      writeFileSync(file, JSON.stringify({ server: { url: "https://memory.example/mcp" }, observability: { logFile: join(tmp, "synapse.log") }, ...overrides }));
      return { AUTOMEM_CONFIG_PATH: file };
    },
  };
}

test("clearInjectedIds forgets one session and leaves the others", async () => {
  const s = await session();
  clearInjectedIds(s.id, s.base); // nothing there yet
  s.seed("A");
  addInjectedIds("other", ["X"], s.base);
  clearInjectedIds(s.id, s.base);
  assert.deepEqual(s.shown(), []);
  assert.deepEqual(getInjectedIds("other", s.base), ["X"]);
  s.seed("C");
  assert.deepEqual(s.shown(), ["C"]);
});

test("a memory shown before a compact can be recalled after it", async () => {
  const s = await session();
  assert.match(await s.prompt("A"), /memory A/);
  assert.equal(await s.prompt("A"), "", "not repeated before the compact");
  assert.match(await s.start("compact"), /memory B/);
  const after = await s.prompt("A", "B");
  assert.match(after, /memory A/);
  assert.doesNotMatch(after, /memory B/, "startup recall just showed it");
  assert.equal(await s.prompt("A", "B"), "", "no repeats again from here");
});

for (const source of ["compact", "clear"]) {
  test(`${source} starts the list over with what startup recall shows`, async () => {
    const s = await session();
    s.seed("A");
    assert.match(await s.start(source), /memory B/);
    assert.deepEqual(s.shown(), ["B"]);
  });
}

for (const [why, env] of [
  ["startup recall is off", (s) => s.config({ startupRecall: { enabled: false } })],
  ["no server is set", (s) => s.config({ server: {} })],
  ["there is no token", () => ({ AUTOMEM_API_KEY: "" })],
  ["nothing matches", () => ({ AUTOMEM_SYNAPSE_TEST_CLIENT: mock("mock-client-empty") })],
  ["every query fails", () => ({ AUTOMEM_SYNAPSE_TEST_CLIENT: mock("mock-client-throws") })],
]) {
  test(`a compact clears the list even when ${why}`, async () => {
    const s = await session();
    s.seed("A");
    assert.equal(await s.start("compact", env(s)), "");
    assert.deepEqual(s.shown(), []);
  });
}

for (const source of ["resume", "fork", "startup", undefined]) {
  test(`source ${source} keeps the list`, async () => {
    const s = await session();
    s.seed("A");
    await s.start(source);
    assert.ok(s.shown().includes("A"));
  });
}

test("a list that can't be deleted never stops recall", async () => {
  const s = await session();
  mkdirSync(join(s.base, `session-${s.id}.json`), { recursive: true }); // a folder in the file's place
  clearInjectedIds(s.id, s.base);
  assert.match(await s.start("compact"), /memory B/);
});
