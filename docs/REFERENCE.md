# automem-synapse reference

Setup is in the [README](../README.md). This page covers every setting and the exact rules.

- [Settings](#settings)
- [Token command](#token-command)
- [Config problems](#config-problems)
- [Recall](#recall)
- [Redaction](#redaction)
- [How a memory is rated](#how-a-memory-is-rated)
- [When a write is denied](#when-a-write-is-denied)
- [Log and status](#log-and-status)

## Settings

The config file is `~/.claude/automem-synapse.json`. Set `AUTOMEM_CONFIG_PATH` to use a different file.

| Section | Purpose |
|---|---|
| `mcpServerName` | MCP server name, or a list of names, the write gate governs (default: `"automem"`). In the Claude desktop app the AutoMem connector's tools are named `mcp__<id>__…`, so add that ID, e.g. `["automem", "<id>"]`. Read it from any AutoMem tool name in a session. |
| `server.url` | HTTP MCP address of your AutoMem server, ending in `/mcp`. No default; recall and the duplicate check are off until it is set |
| `server.tokenEnv` | Name of the env var holding the bearer token |
| `server.tokenCommand` | Argument list run (no shell) when the env var is empty; its stdout is the token. See [Token command](#token-command) |
| `server.tokenCommandTimeoutMs` | Time limit for `tokenCommand` in ms (default `5000`) |
| `server.tokenCommandBackoffMs` | After a `tokenCommand` failure, how long in ms hooks skip it (default `300000`; `0` disables). See [Token command](#token-command) |
| `startupRecall` | Queries, tags, byte budget, and timeout for session-start recall |
| `subagentRecall` | Recall for subagents: `enabled` (`true`), `queries` (the three `startupRecall` queries), `tags` (`[]`), `tagMode` (`"any"`), `limit` (`3`), `maxBytes` (`2000`), `timeoutMs` (`7000`). See [Subagent recall](#subagent-recall) |
| `turnRecall` | Per-prompt recall: limits, memory types, relation/entity expansion, timeout |
| `projectDetection` | Map a piece of text to a project tag. If the text appears in the folder path, or else in your prompt, per-turn recall is limited to that tag, e.g. `{ "my-app": "project:my-app" }` |
| `projectOverrides` | Per-turn recall settings for one project, keyed by its tag, e.g. `{ "project:my-app": { "limit": 10 } }`. `"enabled": false` stops a prompt from being sent when its folder or text matches that project, even if another project matches too. `timeoutMs` can't be set per project |
| `writePolicy` | Write mode, auto/confirm/blocked categories, importance threshold, dedupe |
| `writePolicy.secretAction` | What the gate does with a secret in a memory write (default `"redact"`): `"redact"` replaces each secret with `[redacted:<kind>]` and stores the rest; `"deny"` blocks the whole write. Under both, the whole-payload scan and the `delete_memory`/`associate_memories` ID scans still deny, so `"deny"` is stricter than the pre-redaction gate, not identical to it |
| `behavior` | Content-length limits: `preferredContentLength` (default `500`, an advisory only) and `maxContentLength` (default `2000`, a hard block) |
| `observability.logFile` | Path to the JSONL log of gate decisions **and** write outcomes (default: `~/.claude/automem-synapse.log`). `/automem-status` correlates the two over a bounded recent window; log lines written before write-outcome recording existed carry no correlation key and are reported separately rather than counted as failures |
| `configWarnings` (status output, not a setting) | Empty when there are no problems. Messages naming an ignored or invalid config field, never its value. Shown by `/automem-status` |

## Token command

`server.tokenCommand` is an argument list for a program whose output is the token.

- **Resolution order:** the `tokenEnv` env var, then `tokenCommand`. When the `tokenCommand` key is present, a plaintext `server.token` is ignored. When there is no `tokenCommand` key, nothing changes: env var, then `server.token`, and with neither, automatic recall is off. `/automem-recall` and the duplicate check can still send text to your server without a token.
- **1Password asks once.** The first time `op` runs from a new app, 1Password shows an approval prompt, and that call can take about 30 s while it waits. After you approve, a call takes about 1–2 s.
- **An argument list, not a shell string.** The command runs without a shell (no pipes, `~`, or `$VARS`), so use absolute paths.
- **Limits:** it must finish within `tokenCommandTimeoutMs` (default `5000`), and always before the hook's own timeout. Stdout and stderr are each capped at 8 KB, and more on either counts as a failure. The output must be a single line of token characters (letters, digits, `._~+/=-`).
- **Failures stay quiet.** Recall is skipped, dedupe degrades open, the log records `{"token":"command-failed","reason":…}` without the command's output, and `/automem-status` reports `tokenSource` and `tokenError`.
- **Failures back off.** After a `timeout`, `exit`, `empty`, `malformed` or `not-found` failure, no hook runs the command again for `tokenCommandBackoffMs` (default `300000`, 5 minutes; `0` disables). Those hooks log reason `backoff` and skip it, so a broken or slow credential command doesn't stall every hook. The backoff is recorded in a marker file next to the log, `<observability.logFile>.token-backoff.json`, which holds only `until` (ms epoch) and `reason`. An env-var token is never blocked by it. Without an env-var token, `/automem-status` always runs the command, and a success there (or in any hook) deletes the marker. With an env-var token present, status reports `tokenSource: "env-or-config"` and does not run the command, retry it, or clear a marker; remove the env var to see the command's own state. To retry at once, run `/automem-status` (with no env-var token set) or delete the file. A timeout cut short by a hook's own time budget also arms the backoff, so don't set `tokenCommandTimeoutMs` above about 8 s expecting it to cover a first-time approval prompt (such as 1Password's); approve it once, then run `/automem-status`, which retries and clears the backoff.
- **Trust boundary:** the config file, and any file `AUTOMEM_CONFIG_PATH` points to, is now executable configuration. Anyone who can write it can run a program as you.
- The smoke tests stay env-only. Both are skipped unless `AUTOMEM_API_KEY` and `AUTOMEM_SMOKE_URL` are set. Neither reads your config or runs `tokenCommand`.

## Config problems

`/automem-status` lists problems under `configWarnings`, naming the field but never its value:

- `server.url` isn't set
- dropped `mcpServerName` entries (names are also trimmed), or no valid name at all
- an invalid `server.tokenCommand` or `tokenCommandTimeoutMs`
- an unknown `writePolicy.secretAction`
- an unknown `writePolicy.mode`, or a `writePolicy` that isn't an object, which blocks memory writes until it's fixed
- a category list in `writePolicy` that isn't a list of text values, or a score or length limit that isn't a number, which also blocks memory writes
- a `startupRecall`, `subagentRecall` or `turnRecall` that isn't an object, which turns that recall off
- a badly formed `projectOverrides`, which turns per-turn recall off
- an `enabled`, `expandRelations`, `expandEntities` or `dedupeBeforeWrite` that isn't `true` or `false`, which counts as `false`

**A missing file** means defaults. **A file that can't be read, isn't valid JSON, or isn't a JSON object** gives the warning `config: unreadable or invalid JSON`. Until it's fixed, every `mcp__<name>__store_memory`, `update_memory`, `delete_memory` and `associate_memories` call is denied, whatever the server name. Without the config, the plugin can't tell an AutoMem connector from another server with the same tool names. A `mcpServerName` that is present but holds no valid name (`[]`, `""`, a number) blocks them the same way. Leaving the setting out means `"automem"`.

## Recall

### What is sent

Per-turn recall sends your prompt, plus the project label when one matches. `/automem-recall` sends your query. Secrets and your AutoMem token are redacted from both first, and nothing is sent when they can't be redacted safely. Without `server.url`, nothing is sent and `tokenCommand` isn't run for recall.

Project detection narrows per-turn recall only. Startup, subagent and manual recall and the duplicate check search everything, so it doesn't keep projects apart.

Startup recall skips resumed and forked sessions, which already have their context. IDs of memories already shown are kept in an `automem-synapse` folder in the system temp directory, so they aren't repeated. The list starts over after a compact or `/clear`, when those memories may no longer be in the conversation. Files older than seven days are removed at a later session start.

### Subagent recall

A subagent starts with an empty context, so it does not see the memories recalled for the main session. The `SubagentStart` hook runs the `subagentRecall` queries and injects the results into the subagent. Claude Code gives this hook the agent's id and type but not its task, so it uses fixed queries (by default the same three as startup recall) rather than anything task-specific. The budget is smaller than for startup recall (`limit` 3, `maxBytes` 2000) because several subagents can start in one session. It cannot block a subagent from starting, and any failure leaves the subagent running without memories. It does not touch the main session's record of injected memories. Set `"subagentRecall": { "enabled": false }` to turn it off.

### What is removed from recalled memories

Startup, per-turn, subagent and `/automem-recall` output all go through the secret scanner before Claude sees them.

- Secrets become `[redacted:<kind>]`. Exact copies of your AutoMem token become `[redacted:token]`.
- A memory containing a private key with no END line is dropped. In unstructured text, where memories can't be told apart, the whole result is dropped.
- When credential text overlaps ambiguously, a text result is withheld whole. In a JSON list, only that record is dropped.
- A JSON result that isn't a list is withheld whole if one of its keys holds a secret or the token.
- `/automem-recall` prints JSON results one per line and says how many it withheld. It withholds all of a non-JSON result that contains a private key with no END line.
- A memory ID is kept only if it is 1–128 characters of `A-Z a-z 0-9 . _ : -`, doesn't look like a credential and isn't the token. Other IDs are left out of recall, the duplicate prompt, the log and the session cache. `/automem-recall` prints a plain-text result as the server laid it out, so there IDs are only redacted.

## Redaction

With `writePolicy.secretAction: "redact"` (the default), secrets in the content, tags and metadata of `store_memory` and `update_memory` calls are replaced, and the rest is saved.

- **Labels:** each secret becomes `[redacted:<kind>]`. Overlapping matches get one label naming both, such as `[redacted:bearer-token+secret-assignment]`. A whole private-key block becomes `[redacted:private-key]`.
- **Quoted values** are redacted through the closing quote. An escaped quote (`\"`) doesn't end the value, and with no closing quote it's redacted to the end of the text.
- **JSON-escaped assignments** (`\"password\":\"…\"`) are detected too.
- **Metadata pairs** such as `{"db_password": "S3cr3t…"}` keep the key, and the value becomes `[redacted:secret-assignment]`.
- **Your AutoMem token** becomes `[redacted:token]` wherever the plugin knows it. A token from an environment variable or the config is always known. A `tokenCommand` token is known only for `store_memory`, when `dedupeBeforeWrite` is on (the default) and the command works.
- **You're told** the number and kinds of secrets. Values are never shown or logged. The duplicate check uses the redacted text.

## How a memory is rated

When Claude leaves out the importance or category, they come from the memory's type:

| Type | Importance | Category |
|---|---|---|
| `Decision` | 0.90 | `technical-decision` |
| `Preference` | 0.85 | `preference` |
| `Pattern` | 0.80 | `agent-pattern` |
| `Insight` | 0.80 | `tooling-lesson` |
| `Style` | 0.70 | `context` |
| `Habit` | 0.65 | `context` |
| `Context` (also used when there's no type) | 0.60 | `context` |

Tags can change the category. With the default threshold of 0.7, a `Habit` or `Context` memory needs an explicit importance to be saved.

Blocked and confirm categories are matched against `category`, `metadata.category` and the tags, and the strictest match wins. The memory's text isn't read for this.

A memory that is approved automatically is saved with its text on one line, tags lowercased, numbers brought into range, a source and category added, and unknown fields dropped. When you're asked first and nothing was redacted, it's saved as Claude wrote it.

## When a write is denied

These are denied under both `"redact"` and `"deny"`:

- a private-key header with no END line of its own type
- credential text that overlaps in a way that can't be separated, such as `Bearer Bearer x`
- a secret left anywhere in what would be sent, including in a metadata key
- a secret in any field of `delete_memory` or `associate_memories`, IDs included
- an error while reading the call or applying the policy

With `"deny"`, any secret in a save or edit also denies it.

The duplicate check is the exception. If it fails, the other checks still decide, including whether you're asked, and the log records `dedupe: "degraded"` with the reason.

If the matched memory's ID isn't safe to show, the prompt says "possible duplicate of an existing memory" without the ID.

## Log and status

- The log holds decisions, outcomes, timings and byte counts. It never holds memory content.
- `/automem-status` checks your server's `/health` address, next to `/mcp`. The plugin doesn't follow redirects, so `server.url` must be the final address.
- Errors are logged only as `timeout`, `http-<status>`, `network`, `other`, or `gate-error` (a failure inside the plugin's own check). `/automem-status` applies the same rule to older log lines.
- `serverUrl` in the status output is only the address's origin, such as `https://your-server`, or `<invalid url>` when it's missing or malformed.
- `memoryCount` is a number, or `null` if the server doesn't report one.
- An `allow` in the log means a write was permitted, not that it was saved. `writeOutcomes` shows which ones were confirmed, failed, or never confirmed.
- `AUTOMEM_SYNAPSE_HOOKS_PATH` is for the plugin's own tests: it points status at a different `hooks.json`.
