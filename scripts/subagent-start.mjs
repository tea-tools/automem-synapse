import { loadConfig } from "./lib/config.mjs";
import { startupRecall } from "./lib/recall.mjs";
import { appendLog } from "./lib/log.mjs";
import { getClientFactory, readStdin } from "./lib/runtime.mjs";
import { resolveToken, hookDeadline } from "./lib/token.mjs";

// SubagentStart input carries agent_id/agent_type but no task text, so this reuses the
// startup queries. It never touches the parent's injected-id cache: the subagent starts
// with an empty context, so it needs the memories the parent already has.
(async () => {
  const start = Date.now();
  const deadline = hookDeadline(10); // hooks.json SubagentStart timeout
  try {
    const event = JSON.parse(await readStdin());
    const config = loadConfig();
    const sc = config.subagentRecall;
    if (!config.server.url || !sc.enabled || !Array.isArray(sc.queries) || !sc.queries.length) return process.exit(0);
    const tok = await resolveToken(config.server, deadline);
    if (tok.error) appendLog(config.observability.logFile, { hook: "SubagentStart", session: event.session_id, token: "command-failed", reason: tok.error });
    if (!tok.token) return process.exit(0);
    const timeoutMs = Math.min(sc.timeoutMs, deadline - Date.now());
    if (timeoutMs <= 0) return process.exit(0);
    const createClient = await getClientFactory();
    const client = createClient({ url: config.server.url, token: tok.token, timeoutMs });
    const result = await startupRecall(client, config, sc, tok.token);
    if (!result.text) return process.exit(0);
    appendLog(config.observability.logFile, { hook: "SubagentStart", session: event.session_id, agent: event.agent_type, count: result.count, bytes: Buffer.byteLength(result.text), ms: Date.now() - start });
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "SubagentStart", additionalContext: result.text } }));
    process.exit(0);
  } catch {
    process.exit(0); // fail-safe: recall must never block a subagent
  }
})();
