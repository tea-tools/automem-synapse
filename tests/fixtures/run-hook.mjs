// Shared hook runner. Reports the child's real outcome: a signal-killed child is
// { code: null, signal }, never 0. Isolated by default so no test can read the user's
// ~/.claude/automem-synapse.json (its tokenCommand may run a real credential tool).
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";

// Hooks prune and clear session lists in the system temp folder. Give this test process and
// its hooks their own (os.tmpdir() reads these on every call), removed when the tests end.
const tmp = mkdtempSync(join(tmpdir(), "amsyn-tests-"));
const tempEnv = { TMPDIR: tmp, TEMP: tmp, TMP: tmp };
Object.assign(process.env, tempEnv);
process.on("exit", () => { try { rmSync(tmp, { recursive: true, force: true }); } catch { /* best-effort */ } });

// merge: spread process.env under env. isolate: temp config + log unless env names a config.
export async function runHook(script, input, env = {}, { merge = true, isolate = true } = {}) {
  const childEnv = merge ? { ...process.env, ...env } : { ...tempEnv, ...env };
  if (isolate) {
    if (!("AUTOMEM_API_KEY" in env)) delete childEnv.AUTOMEM_API_KEY;
    if (!env.AUTOMEM_CONFIG_PATH) {
      const dir = await mkdtemp(join(tmpdir(), "amsyn-run-"));
      childEnv.AUTOMEM_CONFIG_PATH = join(dir, "automem-synapse.json");
      await writeFile(childEnv.AUTOMEM_CONFIG_PATH, JSON.stringify({ server: { url: "https://memory.example/mcp" }, observability: { logFile: join(dir, "synapse.log") } }));
    }
  }
  return new Promise((resolve) => {
    const cp = execFile(process.execPath, [script], { env: childEnv }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === "number" ? err.code : null) : 0, signal: err?.signal ?? null, stdout, stderr });
    });
    cp.stdin.on("error", () => {}); // child may exit before reading: EPIPE must not crash the runner
    cp.stdin.end(typeof input === "string" ? input : JSON.stringify(input));
  });
}

export function expectOk(r) {
  assert.ok(r.code === 0 && r.signal === null, `expected exit 0, got code=${r.code} signal=${r.signal} stderr=${r.stderr}`);
}
