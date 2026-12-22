<div align="center">

![automem-synapse](assets/banner.png)

</div>

# automem-synapse

> **AutoMem is the memory. This plugin makes Claude Code actually use it.**

[![GitHub release](https://img.shields.io/github/v/release/tea-tools/automem-synapse)](https://github.com/tea-tools/automem-synapse/releases)
[![license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

A Claude Code plugin that recalls your AutoMem memories automatically: when a session starts, before every turn, and for each subagent. It also checks every memory before it's saved, and redacts the secrets it finds. Works on Windows and macOS, in the terminal or the Claude desktop app.

---

## Why

Claude Code can call AutoMem tools, but it won't reach for them unprompted. Without automation, recall is a manual chore and writes go unchecked. automem-synapse closes that gap:

- **Startup recall** — your working style, environment, and active projects are injected into the system prompt before the first message.
- **Per-turn recall** — relevant memories are silently surfaced before each prompt, so the model stays oriented without being told to look.
- **Subagent recall** — subagents start with an empty context, so they get a small recall of their own.
- **Desktop app support** — on macOS, the desktop app doesn't pass your shell's environment variables to plugins, so the token can come from 1Password or the macOS Keychain instead. See [Desktop app (macOS)](#desktop-app-macos).
- **Fail-closed write gate** — every `store_memory` passes through redact → normalize → secret-scan → policy → dedupe before it reaches AutoMem; `update_memory`, `delete_memory` and `associate_memories` get the lighter checks described in [Write policy](#write-policy). Secrets are redacted before the memory is stored (and you are told which kinds); duplicates are flagged; sensitive categories require confirmation.
- **Correction provenance** — the usage skill guides Claude to link superseded memories with `associate_memories(EVOLVED_INTO)` rather than silently overwriting.

---

## How it works

The plugin wires six Claude Code hooks:

| Hook | What it does |
|---|---|
| `SessionStart` | Runs startup recall queries; injects results into the system prompt. |
| `SubagentStart` | Runs recall for a subagent as it starts and injects the results into its context. See [Subagent recall](#subagent-recall). |
| `UserPromptSubmit` | Runs per-turn recall before each prompt; injects relevant memories as additional context. |
| `PreToolUse` | Intercepts `mcp__automem__store_memory`, `update_memory`, `delete_memory`, and `associate_memories`; runs the write gate; returns `allow`, `ask` (with reason), or `deny`. |
| `PostToolUse` | Records that a gated write actually succeeded. Logs the outcome only — never the stored content. |
| `PostToolUseFailure` | Records that a gated write failed after clearing the gate (timeout, 5xx, expired token), with a fixed error class (`timeout`, `http-<status>`, `network`, `other`), never the error text. |

The gate's `allow` is a record of permission, not of persistence. The two `PostTool*` hooks close that loop so `/automem-status` can report writes that passed the gate and then failed — or that were never confirmed at all — instead of showing a clean log while memories silently fail to save.

All six run as local `node` commands — no separate process to keep alive, no network calls except to your AutoMem instance. The two outcome hooks share the write gate's narrow matcher, so they fire only on AutoMem write calls, never on every tool use.

---

## Before you begin

This plugin connects Claude Code to your existing AutoMem stack. You need both running first:

1. **[AutoMem](https://github.com/verygoodplugins/automem)** — the graph-vector memory service (self-hosted or Railway).
2. **[mcp-automem](https://github.com/verygoodplugins/mcp-automem)** — the MCP sidecar that exposes AutoMem's tools to Claude Code.

Confirm your mcp-automem sidecar is registered in Claude Code under a server named `automem` (or see the warning in [Configure](#configure) if you use a different name).

---

## Install

```bash
claude plugin marketplace add tea-tools/automem-synapse
claude plugin install automem-synapse@vaniteav-marketplace
```

Or point `claude plugin` at a local path during development:

```bash
claude plugin marketplace add ./
claude plugin install automem-synapse@vaniteav-marketplace
```

The plugin registers the six hooks and two commands automatically. Nothing recalls yet — it has no token to talk to your server.

---

## Configure

Create `~/.claude/automem-synapse.json`. At minimum:

```json
{
  "server": {
    "url": "https://your-mcp-automem-host/mcp",
    "tokenEnv": "AUTOMEM_API_KEY"
  }
}
```

Then export your token in your shell profile:

```sh
export AUTOMEM_API_KEY="your-token-here"
```

**Never inline the token value in the JSON file** — `tokenEnv` is the key name of an environment variable; the plugin reads the token from the environment at runtime. This keeps credentials out of config files that might end up in version control.

> **Renaming the MCP server?** The `PreToolUse` matcher in `hooks/hooks.json` is server-agnostic (`mcp__.*__store_memory|…`), so the write gate fires for any `mcpServerName` — the hook itself filters to your configured server name(s). `/automem-status` independently verifies the matcher would fire for your server and warns if a custom edit ever breaks that.

### Desktop app (macOS)

Hooks started by the Claude desktop app do not inherit your shell profile, so an exported `AUTOMEM_API_KEY` never reaches them. Set `server.tokenCommand` to a program whose stdout is the token:

```json
{
  "server": {
    "url": "https://your-mcp-automem-host/mcp",
    "tokenCommand": ["/opt/homebrew/bin/op", "read", "op://<vault>/<item>/credential"]
  }
}
```

The macOS Keychain works the same way: `["/usr/bin/security", "find-generic-password", "-s", "automem", "-w"]`.

- **Resolution order:** the `tokenEnv` env var, then `tokenCommand`. When the `tokenCommand` key is present, a plaintext `server.token` is ignored. When there is no `tokenCommand` key, nothing changes: env var, then `server.token`, and with neither, recall stays off and dedupe runs anonymously, as before.
- **1Password asks once.** The first time `op` runs from a new app, 1Password shows an approval prompt, and that call can take about 30 s while it waits. After you approve, a call takes about 1–2 s.
- **An argument list, not a shell string.** The command runs without a shell (no pipes, `~`, or `$VARS`), so use absolute paths.
- **Limits:** it must finish within `tokenCommandTimeoutMs` (default `5000`), and always before the hook's own timeout. Stdout and stderr are each capped at 8 KB, and more on either counts as a failure. The output must be a single line of token characters (letters, digits, `._~+/=-`).
- **Failures stay quiet.** Recall is skipped, dedupe degrades open, the log records `{"token":"command-failed","reason":…}` without the command's output, and `/automem-status` reports `tokenSource` and `tokenError`.
- **Failures back off.** After a `timeout`, `exit`, `empty`, `malformed` or `not-found` failure, no hook runs the command again for `tokenCommandBackoffMs` (default `300000`, 5 minutes; `0` disables). Those hooks log reason `backoff` and skip it, so a broken or slow credential command doesn't stall every hook. The backoff is recorded in a marker file next to the log, `<observability.logFile>.token-backoff.json`, which holds only `until` (ms epoch) and `reason`. An env-var token is never blocked by it. Without an env-var token, `/automem-status` always runs the command, and a success there (or in any hook) deletes the marker. With an env-var token present, status reports `tokenSource: "env-or-config"` and does not run the command, retry it, or clear a marker; remove the env var to see the command's own state. To retry at once, run `/automem-status` (with no env-var token set) or delete the file. A timeout cut short by a hook's own time budget also arms the backoff, so don't set `tokenCommandTimeoutMs` above about 8 s expecting it to cover a first-time approval prompt (such as 1Password's); approve it once, then run `/automem-status`, which retries and clears the backoff.
- **Trust boundary:** the config file, and any file `AUTOMEM_CONFIG_PATH` points to, is now executable configuration. Anyone who can write it can run a program as you.
- The smoke tests stay env-only. Both are skipped unless `AUTOMEM_API_KEY` is set, and neither runs `tokenCommand`: `live-recall` reads only the env token, and `live-gate-dedupe` runs the gate on its own temp config (endpoint from `AUTOMEM_SMOKE_URL`, default the built-in URL; a temp log; env-only auth), never on yours.

Any key you omit falls back to its default. Three ready-to-edit starting points are in `examples/`:

- **`config.minimal.json`** — the smallest useful config.
- **`config.advanced.json`** — every option, filled in with sensible defaults. Copy it, trim what you don't need.
- **`config.desktop-app.json`** — the Claude desktop app settings only (`mcpServerName` with your connector ID, and `server.tokenCommand`). It contains `<...>` placeholders and **must be edited before use**: replace `<desktop-connector-id>` and the `op://<vault>/<item>/credential` reference. Unedited, it will not work.

Config problems never stop a recall hook. `/automem-status` lists them under `configWarnings` (default `[]`), naming the field but never its value: dropped `mcpServerName` entries (names are also trimmed), an invalid `server.tokenCommand` or `tokenCommandTimeoutMs`, and an unknown `writePolicy.secretAction`. A missing config file just means defaults. A config file that exists but can't be read, isn't valid JSON, or isn't a JSON object gives the fixed warning `config: unreadable or invalid JSON` (no path, no content), and then the write gate **denies** every `mcp__<name>__store_memory`, `update_memory`, `delete_memory` and `associate_memories` call, whatever the server name, with the reason `config unreadable or invalid JSON`: without the config it can't tell a desktop alias from another server, so it fails closed. Recall hooks keep running on defaults. `serverUrl` in the status output is only the URL's origin (`scheme://host[:port]`), with any userinfo, path, query and fragment removed, or `<invalid url>`. It also reports `memoryCount` as a number, or `null` when the server's health response has no numeric count, and `subagentRecall` (whether the `SubagentStart` hook is enabled). The environment variable `AUTOMEM_SYNAPSE_HOOKS_PATH` (default: unset) is for tests only: it points status at a different `hooks.json`. Logged errors are fixed classes, never error text: `timeout`, `http-<status>`, `network`, `other`, or `gate-error` (a local failure inside the write gate). `/automem-status` applies the same classes to older log lines, so text logged before this change is not printed.

### Config reference

| Section | Purpose |
|---|---|
| `mcpServerName` | MCP server name, or a list of names, the write gate governs (default: `"automem"`). In the Claude desktop app the AutoMem connector's tools are named `mcp__<id>__…`, so add that ID, e.g. `["automem", "<id>"]`. Read it from any AutoMem tool name in a session. |
| `server.url` | URL of your mcp-automem sidecar |
| `server.tokenEnv` | Name of the env var holding the bearer token |
| `server.tokenCommand` | Argument list run (no shell) when the env var is empty; its stdout is the token. See [Desktop app (macOS)](#desktop-app-macos) |
| `server.tokenCommandTimeoutMs` | Time limit for `tokenCommand` in ms (default `5000`) |
| `server.tokenCommandBackoffMs` | After a `tokenCommand` failure, how long in ms hooks skip it (default `300000`; `0` disables). See [Desktop app (macOS)](#desktop-app-macos) |
| `startupRecall` | Queries, tags, byte budget, and timeout for session-start recall |
| `subagentRecall` | Recall for subagents: `enabled` (`true`), `queries` (the three `startupRecall` queries), `tags` (`[]`), `tagMode` (`"any"`), `limit` (`3`), `maxBytes` (`2000`), `timeoutMs` (`7000`). See [Subagent recall](#subagent-recall) |
| `turnRecall` | Per-prompt recall: limits, memory types, relation/entity expansion, timeout |
| `projectDetection` | Map folder names to project tags for scoped recall |
| `projectOverrides` | Per-project overrides for recall limits and filters |
| `writePolicy` | Write mode, auto/confirm/blocked categories, importance threshold, dedupe |
| `writePolicy.secretAction` | What the gate does with a secret in a memory write (default `"redact"`): `"redact"` replaces each secret with `[redacted:<kind>]` and stores the rest; `"deny"` blocks the whole write. Under both, the whole-payload scan and the `delete_memory`/`associate_memories` ID scans still deny, so `"deny"` is stricter than the pre-redaction gate, not identical to it |
| `behavior` | Content-length limits: `preferredContentLength` (default `500`, an advisory only) and `maxContentLength` (default `2000`, a hard block) |
| `observability.logFile` | Path to the JSONL log of gate decisions **and** write outcomes (default: `~/.claude/automem-synapse.log`). `/automem-status` correlates the two over a bounded recent window; log lines written before write-outcome recording existed carry no correlation key and are reported separately rather than counted as failures |
| `configWarnings` (status output, not a setting) | Default `[]`. Messages naming an ignored or invalid config field, never its value. Shown by `/automem-status` |

---

### Subagent recall

A subagent starts with an empty context, so it does not see the memories recalled for the main session. The `SubagentStart` hook runs the `subagentRecall` queries and injects the results into the subagent. Claude Code gives this hook the agent's id and type but not its task, so it uses fixed queries (by default the same three as startup recall) rather than anything task-specific. The budget is smaller than for startup recall (`limit` 3, `maxBytes` 2000) because several subagents can start in one session. It cannot block a subagent from starting, and any failure leaves the subagent running without memories. It does not touch the main session's record of injected memories. Set `"subagentRecall": { "enabled": false }` to turn it off.

All recall output (startup, per-turn, subagent and `/automem-recall`) is scrubbed with the write gate's secret scanner before it reaches the model. Secrets become `[redacted:<kind>]`, and every exact occurrence of the resolved token becomes `[redacted:token]` (found alongside the other rules on the original text, so it never hides one). A memory containing an unterminated private key is dropped, and only that memory; a `Found N memories` or plain-text result with ambiguous overlapping credential text (see [Write policy](#write-policy)) is withheld whole, while in a JSON array only that record is dropped; in unstructured text, where records can't be told apart, the whole result is dropped. `/automem-recall` withholds its whole output for any non-JSON result with an unterminated key, `Found N memories` text included. JSON results are decoded and each record is scrubbed on its decoded strings, never on the escaped wire text; a non-JSON-array result whose object keys hold a secret or the token is withheld whole; `/automem-recall` prints them one per line and says how many records it withheld. A memory ID is kept only when it is 1–128 characters of `A-Z a-z 0-9 . _ : -`, isn't credential-shaped and isn't the token; any other ID is dropped from recall results, the duplicate prompt, the log and the session cache. If `/automem-recall` fails, it prints only a fixed error class (`timeout`, `http-<status>`, `network` or `other`), or the token-command reason, never the error text.

## Commands

| Command | What it does |
|---|---|
| `/automem-status` | Health check — connectivity, active config summary, log file path, and a recent write-outcome summary (confirmed / failed downstream / allowed-but-never-confirmed) |
| `/automem-recall <query>` | Run a manual recall query — useful for debugging what the hook would inject |

---

## Write policy

A `store_memory` is routed through: **redact secrets → normalize → policy check → dedupe → confirm or auto-store**. The other write tools take a shorter path:

| Tool | What the gate does |
|---|---|
| `store_memory` | The full pipeline above. |
| `update_memory` | Redacts secrets, then checks secrets, the hard length cap and blocked/confirm categories. No normalization, importance threshold or dedupe. |
| `associate_memories` | Secret scan of every field and key only. No normalization, category policy or dedupe; a clean payload is allowed. |
| `delete_memory` | Secret scan only; a clean payload gets no opinion, so the normal permission prompt decides. |

The gate is fail-closed for local work: an error while reading the event or evaluating policy denies the write. Dedupe is the exception: it is a network call made after local policy has passed, so if it fails (timeout, server error, no token) the write proceeds and the log records `dedupe: "degraded"` with a fixed error class, or `token: "command-failed"` with the token reason (such as `backoff`) when no token could be resolved.

**Secrets are redacted, not blocked** (`writePolicy.secretAction`, default `"redact"`). Every secret the scanner recognizes in a `store_memory` or `update_memory` call's content, tags or metadata (nested values included) is replaced with `[redacted:<kind>]`, for example `[redacted:anthropic-key]`, and the rest of the memory is stored. A whole private-key block becomes one `[redacted:private-key]`. When two rules match overlapping text, the span gets one label naming both kinds, joined with `+`, for example `[redacted:bearer-token+secret-assignment]`. A quoted value is redacted through its closing quote: an escaped quote (`\"`) doesn't end it, it may span lines, and with no closing quote it is redacted to the end of the text, so no tail is left. An assignment written with JSON-escaped quotes (`\"password\":\"…\"`) is detected too; its value runs to the next unescaped quote or the end of the text. A JWT that starts inside another JWT is found and merged with it. If the token is known, each exact occurrence of it in a store or update becomes `[redacted:token]`; under `"deny"`, and in `delete_memory`/`associate_memories` payloads or fields the redactor doesn't rewrite, it denies instead. An env-var or config token is always known. A `tokenCommand` token is known only for `store_memory` with `dedupeBeforeWrite` on (the default), where the command runs before the scan; if it fails, the token can't be looked for. The other write tools never run the command. A credential split across a metadata key and its value, such as `{"db_password": "S3cr3t…"}`, is caught too: the key stays and the value becomes `[redacted:secret-assignment]`. The gate announces it: an auto-approved write shows `automem-synapse redacted N secret(s) (kinds) before storing`, and a write that needs your confirmation says the same in its reason. Only kinds and counts are shown or logged, never the values. The dedupe query uses the redacted text. The write is still denied when redaction can't be trusted: a private-key header with no END line of its own type (nested, repeated or mismatched headers included, and even when another match overlaps the header), credential text where a `Bearer` or assignment head starts inside another match without its own rule matching there (`Bearer Bearer x`), or a secret left anywhere in the payload that would be forwarded (including fields the redactor doesn't rewrite, and a secret in a metadata key, which the redactor keeps). `delete_memory` and `associate_memories` have nothing to redact, so a secret in any of their fields, IDs included, still denies. Set `"secretAction": "deny"` to block any write that contains a secret instead of redacting it. The whole-payload scan and the delete/associate ID scans apply under both settings, so `"deny"` is stricter than the gate was before redaction existed. Only labels the redactor built itself are exempt from the token check; a caller-written `[redacted:…]` is not.

Redaction covers unambiguous cases; ambiguous or overlapping credential text is denied (writes) or withheld (recall). It is hygiene against accidental secrets, not a guarantee against deliberately crafted input.

```json
{
  "writePolicy": {
    "mode": "safe-auto",
    "autoWriteCategories": ["technical-decision", "agent-pattern", "bug-fix", "tooling-lesson"],
    "confirmCategories": ["personal", "financial", "private", "identity"],
    "blockedCategories": ["secret", "credential", "api-key", "raw-transcript"],
    "minImportanceToWrite": 0.7,
    "dedupeBeforeWrite": true,
    "dedupeMinScore": 0.85,
    "alwaysTag": ["agent:claude-code"],
    "secretAction": "redact"
  }
}
```

| Mode | Behavior |
|---|---|
| `safe-auto` | Auto-write configured low-risk categories; confirm everything else. **Default.** |
| `confirm-all` | Confirm every write individually. |
| `off` | Block all writes. |

When the gate returns `ask` with "possible duplicate of memory `<id>`", prefer `mcp__automem__update_memory` on that ID over creating a near-identical memory. If the matched ID isn't safe to show (see [Subagent recall](#subagent-recall) for the ID rule), the prompt says "possible duplicate of an existing memory" and the log omits `dup`. See the usage skill for full correction guidance.

---

## Development

```bash
git clone https://github.com/tea-tools/automem-synapse.git
cd automem-synapse
npm test            # offline unit + hook tests, no server needed
npm run test:smoke  # live round-trip (needs AUTOMEM_API_KEY + a running AutoMem; AUTOMEM_SMOKE_URL picks the endpoint for the gate probe)
```

Node >= 20 required. Zero runtime dependencies.

---

## Credits

- **[AutoMem](https://github.com/verygoodplugins/automem)** by [Very Good Plugins](https://github.com/verygoodplugins) — the graph-vector memory service powering recall and storage.
- **[mcp-automem](https://github.com/verygoodplugins/mcp-automem)** by [Very Good Plugins](https://github.com/verygoodplugins) — the MCP sidecar this plugin communicates through.
- **[pi-automem-bridge](https://github.com/tea-tools/pi-automem-bridge)** — sibling package; same recall-and-gate pattern for the pi agent.

---

## License

MIT — [vaniteav](https://github.com/vaniteav)
