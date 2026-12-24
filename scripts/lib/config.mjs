import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { validCommand } from "./token.mjs";

// shortcut: tokenCommandBackoffMs 300000 (5 min) is a judgement call between hook stalls and recovery delay; tune if real failures show a better period.
export const DEFAULTS = {
  mcpServerName: "automem",
  server: { url: "", tokenEnv: "AUTOMEM_API_KEY", token: "", tokenCommandBackoffMs: 300000 },
  startupRecall: { enabled: true, queries: ["user preferences working style", "current environment", "active projects and recent decisions"], tags: [], tagMode: "any", limit: 5, maxBytes: 4000, timeoutMs: 12000 },
  subagentRecall: { enabled: true, queries: ["user preferences working style", "current environment", "active projects and recent decisions"], tags: [], tagMode: "any", limit: 3, maxBytes: 2000, timeoutMs: 7000 },
  turnRecall: { enabled: true, limit: 5, maxBytes: 3000, timeoutMs: 7000, contextTypes: [], expandRelations: false, expandEntities: false },
  projectDetection: {},
  projectOverrides: {},
  writePolicy: {
    mode: "safe-auto",
    autoWriteCategories: ["technical-decision", "agent-pattern", "bug-fix", "tooling-lesson"],
    confirmCategories: ["personal", "financial", "private", "identity"],
    blockedCategories: ["secret", "credential", "api-key", "raw-transcript"],
    minImportanceToWrite: 0.7,
    dedupeBeforeWrite: true,
    dedupeMinScore: 0.85,
    alwaysTag: ["agent:claude-code"],
    defaultSource: "claude-code-session",
    secretAction: "redact", // "deny" restores the pre-#6 whole-write block
  },
  behavior: { preferredContentLength: 500, maxContentLength: 2000 },
  observability: { logFile: join(homedir(), ".claude", "automem-synapse.log") },
};

// A string or an array of strings; blank/non-string entries dropped (and counted); trimmed; never empty.
function normalizeServerNames(v) {
  const all = Array.isArray(v) ? v : [v];
  const names = all.filter((n) => typeof n === "string" && n.trim()).map((n) => n.trim());
  return { names: names.length ? names : [DEFAULTS.mcpServerName], dropped: all.length - names.length };
}

export function defaultConfigPath() {
  return process.env.AUTOMEM_CONFIG_PATH || join(homedir(), ".claude", "automem-synapse.json");
}

function mergeSection(def, user) {
  // Always return a fresh object — never hand back the shared DEFAULTS reference,
  // or later `cfg.server.token = …` would mutate DEFAULTS across calls.
  return { ...def, ...(user && typeof user === "object" && !Array.isArray(user) ? user : {}) };
}

const EXPAND = ["expandRelations", "expandEntities"];
const wrongType = (v) => v !== undefined && !(v && typeof v === "object" && !Array.isArray(v));

export function loadConfig(path = defaultConfigPath()) {
  // A MISSING file means defaults. A present file that can't be read or isn't a JSON object
  // is flagged instead: the gate can't trust the server aliases it would have named.
  let user = {}, configInvalid = false;
  try {
    const v = JSON.parse(readFileSync(path, "utf8"));
    if (v && typeof v === "object" && !Array.isArray(v)) user = v; else configInvalid = true;
  } catch (e) { configInvalid = e?.code !== "ENOENT"; }
  // Missing key is not a problem; present-but-bad entries are counted.
  const { names, dropped } = normalizeServerNames(user.mcpServerName);
  const cfg = {
    mcpServerNames: names,
    server: mergeSection(DEFAULTS.server, user.server),
    startupRecall: mergeSection(DEFAULTS.startupRecall, user.startupRecall),
    subagentRecall: mergeSection(DEFAULTS.subagentRecall, user.subagentRecall),
    turnRecall: mergeSection(DEFAULTS.turnRecall, user.turnRecall),
    projectDetection: mergeSection(DEFAULTS.projectDetection, user.projectDetection),
    projectOverrides: mergeSection(DEFAULTS.projectOverrides, user.projectOverrides),
    writePolicy: mergeSection(DEFAULTS.writePolicy, user.writePolicy),
    behavior: mergeSection(DEFAULTS.behavior, user.behavior),
    observability: mergeSection(DEFAULTS.observability, user.observability),
  };
  const tokenEnv = cfg.server.tokenEnv || "AUTOMEM_API_KEY";
  // A tokenCommand key (any value; validity is judged in token.mjs) suppresses the plaintext token.
  cfg.server.token = Object.hasOwn(cfg.server, "tokenCommand")
    ? process.env[tokenEnv] || ""
    : process.env[tokenEnv] || (typeof cfg.server.token === "string" ? cfg.server.token : "");
  // Internal, not a user setting: always derived, so a config value can't point it elsewhere.
  const logFile = cfg.observability.logFile;
  cfg.server.tokenBackoffFile = typeof logFile === "string" && logFile ? logFile + ".token-backoff.json" : undefined;
  // Field names only, never values: they may be secrets or paths.
  const w = configInvalid ? ["config: unreadable or invalid JSON"] : []; // fixed text: no path, no content
  if (!cfg.server.url && !configInvalid) w.push("server.url: not set; recall and the duplicate check are off");
  // Present but naming nothing: the default would leave the real server ungated, so the gate fails closed.
  cfg.serverNamesInvalid = user.mcpServerName !== undefined && !(Array.isArray(user.mcpServerName) ? user.mcpServerName : [user.mcpServerName]).some((n) => typeof n === "string" && n.trim());
  if (cfg.serverNamesInvalid) w.push("mcpServerName: no valid server name; memory writes are blocked");
  else if (user.mcpServerName !== undefined && dropped) w.push(`mcpServerName: ignored ${dropped} invalid ${dropped === 1 ? "entry" : "entries"}`);
  if (Object.hasOwn(cfg.server, "tokenCommand")) {
    if (!validCommand(cfg.server.tokenCommand)) w.push("server.tokenCommand: must be a non-empty array of non-empty strings; token command will not run");
    const t = cfg.server.tokenCommandTimeoutMs;
    if (t != null && !(typeof t === "number" && Number.isFinite(t) && t > 0)) w.push("server.tokenCommandTimeoutMs: must be a positive number");
  }
  if (!["redact", "deny"].includes(cfg.writePolicy.secretAction)) w.push('writePolicy.secretAction: unknown value; using "redact"');
  // "propose" is accepted but undocumented. An unknown mode may be a mistyped "off", so it blocks.
  if (!["safe-auto", "confirm-all", "propose", "off"].includes(cfg.writePolicy.mode)) {
    cfg.writePolicy.mode = "off";
    w.push("writePolicy.mode: unknown value; memory writes are blocked");
  }
  // Someone who wrote "writePolicy": "off" or "enabled": "false" meant off, so never fall back to on.
  const blockWrites = (field, want) => { cfg.writePolicy.mode = "off"; w.push(`${field}: must be ${want}; memory writes are blocked`); };
  if (wrongType(user.writePolicy)) blockWrites("writePolicy", "an object");
  for (const k of ["autoWriteCategories", "confirmCategories", "blockedCategories"]) {
    const v = cfg.writePolicy[k];
    if (!(Array.isArray(v) && v.every((x) => typeof x === "string"))) blockWrites(`writePolicy.${k}`, "a list of text values");
  }
  if (wrongType(user.behavior)) blockWrites("behavior", "an object");
  for (const [section, key] of [["writePolicy", "minImportanceToWrite"], ["writePolicy", "dedupeMinScore"], ["behavior", "maxContentLength"], ["behavior", "preferredContentLength"]]) {
    if (cfg[section][key] !== undefined && typeof cfg[section][key] !== "number") blockWrites(`${section}.${key}`, "a number");
  }
  const checkSwitch = (section, key, name) => {
    if (section[key] === undefined || typeof section[key] === "boolean") return;
    section[key] = false;
    w.push(`${name}.${key}: must be true or false; it is turned off`);
  };
  for (const k of ["startupRecall", "subagentRecall", "turnRecall"]) {
    if (wrongType(user[k])) { cfg[k].enabled = false; w.push(`${k}: must be an object; it is turned off`); }
    checkSwitch(cfg[k], "enabled", k);
    for (const x of EXPAND) checkSwitch(cfg[k], x, k);
  }
  checkSwitch(cfg.writePolicy, "dedupeBeforeWrite", "writePolicy");
  if (wrongType(user.projectOverrides) || Object.values(cfg.projectOverrides).some(wrongType)) {
    cfg.turnRecall.enabled = false;
    w.push("projectOverrides: must be an object of objects; per-turn recall is turned off");
  } else for (const o of Object.values(cfg.projectOverrides)) for (const x of ["enabled", ...EXPAND]) checkSwitch(o, x, "projectOverrides");
  cfg.configWarnings = w;
  cfg.configInvalid = configInvalid;
  return cfg;
}
