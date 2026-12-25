// Shared setup for hook tests that resolve the token from the stub command.
// Never a real credential provider; AUTOMEM_API_KEY is always removed from the child env.
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const tokenStub = fileURLToPath(new URL("./token-cmd.mjs", import.meta.url));
export const tokenClient = new URL("./mock-client-token.mjs", import.meta.url).href;

// mode: stub mode args, e.g. ["ok", "cmdtok"]. extra: config sections merged on top.
export async function tokenFixture(mode, extra = {}) {
  const dir = await mkdtemp(join(tmpdir(), "amsyn-tokhook-"));
  const f = { dir, sentinel: join(dir, "ran"), log: join(dir, "log.jsonl"), tokenOut: join(dir, "token-out"), config: join(dir, "c.json") };
  const { server, ...rest } = extra;
  await writeFile(f.config, JSON.stringify({
    server: { url: "http://127.0.0.1:9/mcp", tokenCommand: [process.execPath, tokenStub, f.sentinel, ...mode], ...server },
    observability: { logFile: f.log },
    ...rest,
  }));
  const env = { ...process.env, AUTOMEM_SYNAPSE_TEST_CLIENT: tokenClient, AUTOMEM_CONFIG_PATH: f.config, MOCK_TOKEN_OUT: f.tokenOut };
  delete env.AUTOMEM_API_KEY;
  delete env.MOCK_THROW_WITH_TOKEN;
  f.env = env;
  return f;
}
