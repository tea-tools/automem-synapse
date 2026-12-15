import { loadConfig } from "./lib/config.mjs";
import { getClientFactory } from "./lib/runtime.mjs";
import { redactSecrets } from "./lib/secret-scan.mjs";
import { resolveToken, hookDeadline } from "./lib/token.mjs";
import { classifyError } from "./lib/error-class.mjs";

(async () => {
  const query = process.argv.slice(2).join(" ").trim();
  if (!query) { process.stdout.write("Usage: recall-cli <query>\n"); return; }
  const config = loadConfig();
  try {
    // shortcut: no host timeout applies to the CLI; mirrors status.mjs's 10 s budget.
    const tok = await resolveToken(config.server, hookDeadline(10));
    if (tok.error) { process.stdout.write(`Recall failed: token command failed (${tok.error})\n`); return; }
    const createClient = await getClientFactory();
    const client = createClient({ url: config.server.url, token: tok.token, timeoutMs: config.startupRecall.timeoutMs });
    const { text } = await client.recall(query, { limit: config.turnRecall.limit });
    // Raw recall text goes to the model's context via the slash command: redact it first.
    const r = redactSecrets(text || "");
    process.stdout.write(r.fatal ? "Recall output withheld: it contained an unterminated private key.\n" : r.text || "No memories found.\n");
  } catch (e) {
    // Error text can carry URL userinfo, a token or echoed content: print only its class.
    process.stdout.write("Recall failed: " + classifyError(e) + "\n");
  }
})();
