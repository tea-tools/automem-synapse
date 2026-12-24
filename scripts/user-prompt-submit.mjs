import { loadConfig } from "./lib/config.mjs";
import { turnRecall } from "./lib/recall.mjs";
import { detectProject } from "./lib/project-detect.mjs";
import { getInjectedIds, addInjectedIds } from "./lib/session-cache.mjs";
import { appendLog } from "./lib/log.mjs";
import { getClientFactory, readStdin } from "./lib/runtime.mjs";
import { resolveToken, hookDeadline } from "./lib/token.mjs";

(async () => {
  const start = Date.now();
  const deadline = hookDeadline(12); // hooks.json UserPromptSubmit timeout
  try {
    const event = JSON.parse(await readStdin());
    const prompt = (event.prompt || "").trim();
    if (!prompt) return process.exit(0);
    const config = loadConfig();
    if (!config.server.url || !config.turnRecall.enabled) return process.exit(0);
    const tok = await resolveToken(config.server, deadline);
    if (tok.error) appendLog(config.observability.logFile, { hook: "UserPromptSubmit", session: event.session_id, token: "command-failed", reason: tok.error });
    if (!tok.token) return process.exit(0);
    const timeoutMs = Math.min(config.turnRecall.timeoutMs, deadline - Date.now());
    if (timeoutMs <= 0) return process.exit(0);
    const project = detectProject(event.cwd, prompt, config);
    const createClient = await getClientFactory();
    const client = createClient({ url: config.server.url, token: tok.token, timeoutMs });
    const exclude = new Set(getInjectedIds(event.session_id));
    const result = await turnRecall(client, prompt, project, config, exclude, tok.token);
    if (!result.text) return process.exit(0);
    addInjectedIds(event.session_id, result.ids);
    appendLog(config.observability.logFile, { hook: "UserPromptSubmit", session: event.session_id, project: project.projectTag, count: result.count, bytes: Buffer.byteLength(result.text), ms: Date.now() - start });
    const label = project.projectLabel ? ` [${project.projectLabel}]` : "";
    process.stdout.write(`Relevant memories${label}:\n${result.text}\n`);
    process.exit(0);
  } catch {
    process.exit(0); // fail-safe
  }
})();
