// The AutoMem tools this plugin treats as "a write", and the narrowing from a raw Claude
// Code tool name down to one of them.
//
// Shared by the PreToolUse gate and the PostToolUse/PostToolUseFailure outcome recorder ON
// PURPOSE. `/automem-status` joins gate decisions to write outcomes by `tool_use_id`; if the
// two hooks ever narrowed to different tool sets, the join would not fail loudly — every
// write one hook saw and the other did not would quietly surface as an unconfirmed write or
// an orphan outcome, which is exactly the class of silent wrongness this correlation exists
// to remove. One definition, one drift surface.
export const WRITE_SUFFIXES = ["store_memory", "update_memory", "delete_memory", "associate_memories"];

// First configured server name whose `mcp__<name>__` prefix + a write suffix matches, else null.
// Several names exist because the same AutoMem connector is `mcp__automem__*` in the CLI but
// `mcp__<uuid>__*` in the desktop app.
export function matchWriteTool(name, serverNames) {
  if (typeof name !== "string") return null;
  for (const server of serverNames) {
    const prefix = `mcp__${server}__`;
    if (name.startsWith(prefix) && WRITE_SUFFIXES.includes(name.slice(prefix.length))) return { server, suffix: name.slice(prefix.length) };
  }
  return null;
}

// Drift check: does the hooks.json matcher fire for each configured server's write tool?
// Tests the matcher directly rather than parsing a server name out of it, so it stays
// correct for a server-agnostic (mcp__.*__) matcher and for any rename. Lives here, not in
// status.mjs, because importing status.mjs runs its top-level health check.
export function matcherFires(matcher, serverName) {
  if (!matcher) return false;
  try { return new RegExp(matcher).test(`mcp__${serverName}__store_memory`); } catch { return false; }
}

export function matcherMismatch(matcher, names) {
  const missed = names.filter((n) => !matcherFires(matcher, n));
  if (!missed.length) return null;
  return `WARNING: hooks.json PreToolUse matcher does not fire for ${missed.map((n) => `"mcp__${n}__store_memory"`).join(", ")} — the write gate will NOT run for server(s) ${missed.map((n) => `"${n}"`).join(", ")}. Edit hooks/hooks.json.`;
}
