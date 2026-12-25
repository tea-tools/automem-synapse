import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runHook, expectOk } from "./fixtures/run-hook.mjs";

async function script(body) {
  const p = join(await mkdtemp(join(tmpdir(), "amsyn-rh-")), "s.mjs");
  await writeFile(p, body);
  return p;
}

test("signal-killed child is not exit 0", async () => {
  const r = await runHook(await script('process.kill(process.pid, "SIGKILL");'), {});
  // Windows has no signals: Node reports a killed child as exit code 1.
  assert.deepEqual([r.code, r.signal], process.platform === "win32" ? [1, null] : [null, "SIGKILL"]);
  assert.throws(() => expectOk(r));
});

test("non-zero exit is reported", async () => {
  const r = await runHook(await script("process.exit(3);"), {});
  assert.equal(r.code, 3);
  assert.equal(r.signal, null);
  assert.throws(() => expectOk(r));
});

test("clean exit passes expectOk and captures stdout", async () => {
  const r = await runHook(await script('process.stdout.write("hi");'), {});
  expectOk(r);
  assert.equal(r.stdout, "hi");
});

test("isolated by default; merge:false and isolate:false pass env as given", async () => {
  const p = await script("process.stdout.write(JSON.stringify([process.env.AUTOMEM_API_KEY ?? null, Boolean(process.env.AUTOMEM_CONFIG_PATH), process.env.AMSYN_FROM_PARENT ?? null]));");
  const prev = process.env.AUTOMEM_API_KEY;
  process.env.AUTOMEM_API_KEY = "leak";
  process.env.AMSYN_FROM_PARENT = "yes"; // not PATH: Windows always gives a child that one
  try {
    assert.deepEqual(JSON.parse((await runHook(p, "")).stdout), [null, true, "yes"]);
    assert.equal(JSON.parse((await runHook(p, "", { AUTOMEM_API_KEY: "mine" })).stdout)[0], "mine");
    assert.deepEqual(JSON.parse((await runHook(p, "", {}, { merge: false })).stdout), [null, true, null]);
    assert.deepEqual(JSON.parse((await runHook(p, "", {}, { isolate: false })).stdout).slice(0, 1), ["leak"]);
  } finally {
    delete process.env.AMSYN_FROM_PARENT;
    if (prev === undefined) delete process.env.AUTOMEM_API_KEY; else process.env.AUTOMEM_API_KEY = prev;
  }
});

test("child that never reads stdin does not crash the runner", async () => {
  const r = await runHook(await script("process.exit(0);"), "x".repeat(5_000_000));
  assert.equal(r.signal, null);
});
