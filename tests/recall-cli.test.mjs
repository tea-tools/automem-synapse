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
  await writeFile(config, JSON.stringify({ observability: { logFile: join(dir, "l") } }));
  const env = { ...process.env, AUTOMEM_CONFIG_PATH: config, AUTOMEM_SYNAPSE_TEST_CLIENT: secretClient, AUTOMEM_API_KEY: "tok" };
  const out = await new Promise((res, rej) => execFile(process.execPath, [cli, "anything"], { env }, (e, so) => (e ? rej(e) : res(so))));
  assert.match(out, /\[redacted:/);
  assert.doesNotMatch(out, /sk-ant-/);
});
