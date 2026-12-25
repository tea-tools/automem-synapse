import { loadConfig } from "./lib/config.mjs";
import { getClientFactory } from "./lib/runtime.mjs";
import { redactSecrets } from "./lib/secret-scan.mjs";
import { parseRecall } from "./lib/recall.mjs";
import { resolveToken, hookDeadline } from "./lib/token.mjs";
import { classifyError } from "./lib/error-class.mjs";

(async () => {
  const query = process.argv.slice(2).join(" ").trim();
  if (!query) { process.stdout.write("Usage: recall-cli <query>\n"); return; }
  const config = loadConfig();
  if (config.configInvalid) { process.stdout.write("Recall is off: the automem-synapse config can't be read or is invalid JSON\n"); return; }
  if (!config.server.url) { process.stdout.write("Recall is off: set server.url in your automem-synapse config file\n"); return; }
  try {
    // shortcut: no host timeout applies to the CLI; mirrors status.mjs's 10 s budget.
    const tok = await resolveToken(config.server, hookDeadline(10));
    if (tok.error) { process.stdout.write(`Recall failed: token command failed (${tok.error})\n`); return; }
    const safe = redactSecrets(query, tok.token);
    if (safe.fatal) { process.stdout.write("Recall not sent: the query contains credential text that could not be safely redacted.\n"); return; }
    const createClient = await getClientFactory();
    const client = createClient({ url: config.server.url, token: tok.token, timeoutMs: config.startupRecall.timeoutMs });
    const { text } = await client.recall(safe.text, { limit: config.turnRecall.limit });
    // Recall output goes to the model's context via the slash command. JSON is decoded and
    // sanitized per record by the hooks' own path; plain text keeps its layout (IDs, scores),
    // with the exact token stripped and secrets redacted.
    let structured = true;
    try { JSON.parse(text); } catch { structured = false; } // plain text is never parsed as records
    if (structured) {
      const p = parseRecall(text, tok.token);
      const lines = p.memories.map((m, i) => `${i + 1}. [${m.type}] ${m.content}${m.tags.length ? " [" + m.tags.join(", ") + "]" : ""}${m.id ? "\n   ID: " + m.id : ""}`);
      if (p.withheld) lines.push(`(${p.withheld} record${p.withheld === 1 ? "" : "s"} withheld: unsafe to print)`);
      process.stdout.write(lines.length ? lines.join("\n") + "\n" : "No memories found.\n");
      return;
    }
    const r = redactSecrets(text || "", tok.token); // token spans found alongside every other rule
    process.stdout.write(r.fatal ? "Recall output withheld: it contained credential text that could not be safely redacted.\n" : r.text || "No memories found.\n");
  } catch (e) {
    // Error text can carry URL userinfo, a token or echoed content: print only its class.
    process.stdout.write("Recall failed: " + classifyError(e) + "\n");
  }
})();
