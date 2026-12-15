---
description: Show automem-synapse health, AutoMem connectivity, active config, and whether recent memory writes actually landed.
---
Run the status reporter and summarize the result for the user (health, server URL, token presence and source, write-policy mode, recall toggles (`startupRecall`, `turnRecall`, `subagentRecall`), last hook result/failure, any matcher mismatch warning, and `configWarnings`):

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/status.mjs"`

Token fields: `tokenPresent` says whether a token was resolved. `tokenSource` is `env-or-config` (env var or config), `command` (`server.tokenCommand`), or `none` (no token configured; anonymous). `tokenError` is null on success, or a reason code when the token command failed: `timeout`, `exit` (non-zero exit, or more than 8 KB of output), `empty`, `malformed` (not a single-line token), `invalid` (bad `tokenCommand` or `tokenCommandTimeoutMs` value), or `not-found` (the program path doesn't exist). On a failure, tell the user recall is off and dedupe is degraded until it's fixed. A `token: "command-failed"` entry in `lastFailure` is the same failure as seen by a hook. Its `reason` can also be `backoff`: the command failed recently and hooks are skipping it until the backoff passes (`server.tokenCommandBackoffMs`, default 5 minutes). Status itself always retries the command, so `tokenError` is never `backoff`, and a success here ends the backoff.

`configWarnings` is an array (empty when the config is fine) of messages naming a config field that was ignored or invalid (dropped `mcpServerName` entries, bad `server.tokenCommand` or `tokenCommandTimeoutMs`, unknown `writePolicy.secretAction`). Values are never included. List each one and tell the user which field to fix. `memoryCount` is a number, or null when the server did not report one.

Then report the `writeOutcomes` block in plain language. It correlates gate decisions against what each write actually did, over the last `window` log lines. The gate's `allow` is logged before the write runs, so `allowed` alone never means a memory was saved — say what happened to those writes:

- `confirmed` — allowed and confirmed saved. This is the healthy case.
- `failedDownstream` — cleared the gate, then did not land (timeout, 5xx, expired token, or an aborted call, which the record marks `interrupted: true`). **Call this out even when `healthy` is true**: the server can be reachable now and still have dropped writes. Quote `lastFailure`'s `error` class (`timeout`, `http-<status>`, `network`, `other`, or `gate-error`; error text is never logged), and if it was an interrupt say so — that is a cancelled call, not a broken server.
- `unconfirmed` — allowed, but nothing ever recorded an outcome. Expect a small number (a write in flight when the command ran); a persistent or growing count is the silent-failure case worth investigating.
- `orphanOutcomes` — a write outcome with no matching gate decision, i.e. a write the gate never saw. Usually harmless (the log window cut the pair apart, or the log was rotated), but if it is large relative to `window`, say the gate may not be firing for this server and point at the `matcherMismatch` warning.
- `uncorrelatable` — log lines predating write-outcome recording. These carry no correlation key, so nothing can be concluded about them. Say so; do not present them as failures.

If `writeOutcomes` is null the log file is missing or unreadable — mention it rather than reporting zero writes.
