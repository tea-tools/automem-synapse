---
name: automem-synapse
description: How to use automem-synapse — automatic AutoMem recall and the fail-closed write gate. Use when storing memories, recording corrections, or debugging recall/gate behavior in Claude Code.
---

# automem-synapse

This plugin recalls AutoMem memories automatically (session start, each prompt, and each subagent) and checks memory writes made through the server names in `mcpServerName`.

## Storing a memory
Just call AutoMem's `store_memory` tool as normal. The tool names below are short: use the full name this session lists, such as `mcp__automem__store_memory`. The PreToolUse gate will:
- **redact** secrets (API keys, tokens, private keys, credential assignments) to `[redacted:<kind>]` and store the rest; it tells you which kinds it redacted. It still **denies** blocked categories, a secret it cannot safely redact (such as a private key with no END line), and any secret in `delete_memory`/`associate_memories`. With `writePolicy.secretAction: "deny"` any secret blocks the whole write,
- **ask** you to confirm sensitive categories or likely duplicates (it returns the existing memory's ID),
- **allow** routine writes, transparently normalizing tags/importance/type first.

## Recording a correction (provenance)
When a memory is wrong or outdated, do NOT just overwrite silently:
1. Store (or update) the corrected memory.
2. Link old → new with `associate_memories` using a relationship type of `EVOLVED_INTO` (superseded) or `CONTRADICTS` (conflicting). This preserves history (archive-never-delete).

## Duplicates
If the gate says `ask` with "possible duplicate of memory <id>", prefer `update_memory` on that ID over creating a near-identical memory. If it says "possible duplicate of an existing memory" (no ID: the matched ID wasn't safe to show), recall the topic first to find the memory to update.

## Debugging
- `/automem-status` — health, connectivity, active config, log file.
- `/automem-recall <query>` — see what recall returns for a query.
- Logs: the JSONL file in `observability.logFile` records each hook's decision, latency, and byte count — **and, for every gated write, what the write actually did afterwards** (`outcome: "success"` or `"failure"`, with the error and duration on a failure). The gate's `allow` line is written before the write executes, so it alone never proves a memory was saved; `/automem-status` joins the two by `toolUseId` and reports writes that failed downstream or were allowed but never confirmed. Outcomes and error kinds are logged; memory content never is.
