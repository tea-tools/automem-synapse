<div align="center">

![automem-synapse](assets/banner.png)

</div>

# automem-synapse

> **AutoMem is the memory. This plugin makes Claude Code actually use it.**

[![GitHub release](https://img.shields.io/github/v/release/tea-tools/automem-synapse)](https://github.com/tea-tools/automem-synapse/releases)
[![license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

[AutoMem](https://github.com/verygoodplugins/automem) stores your memories. Its own plugin reminds Claude to search them. automem-synapse does the searching itself, with every prompt, so related memories are there before Claude answers. It also checks memories before they're saved through the AutoMem connections you list.

Works on Windows and macOS, in the terminal or the Claude desktop app.

---

## Have Claude install it

Check the [Requirements](#requirements) first. Then paste this into Claude Code:

```text
Install the automem-synapse plugin for me. Read the README at https://github.com/tea-tools/automem-synapse and follow its Requirements and Setup sections.

- Before installing, tell me what the plugin sends to my server.
- Ask me for my AutoMem web address (like https://your-server/mcp, with no @ sign and nothing after /mcp), and whether I use the terminal or the desktop app.
- Never ask for my token, and don't read or print it. Show me how to store it myself without leaving it in my shell history. For the desktop app on a Mac, use tokenCommand.
- If I already have a config file, keep my settings. Ask before changing the server, or replacing a token that's already stored.
- Set mcpServerName from the names of the AutoMem tools you can see. If you can't see any, stop and help me connect AutoMem first.
- When you're done, tell me how to restart and which checks to run.
```

To do it yourself, follow [Setup](#setup).

---

## What it adds to AutoMem

AutoMem has its own Claude Code plugin, which asks Claude to use your memories. automem-synapse does it for Claude:

| | AutoMem's Claude Code plugin | With automem-synapse |
|---|---|---|
| **Starting a session** | Asks Claude to search | Searches for your working style, environment and active projects |
| **Each prompt** | Asks Claude to search again only when it's needed, such as when the topic changes | Searches every time, and adds the few most related memories it finds |
| **After a compact** | Nothing runs | Searches again, so memories lost in the compact can come back |
| **Subagents** | Nothing runs | Each one gets a small recall of its own |
| **Saving a memory** | Tells Claude not to save secrets | Redacts the secrets it finds, flags likely duplicates, and asks you first when a memory is labeled personal, financial, private or identity |
| **Windows** | Hooks need Bash, such as Git Bash | Hooks need only Node.js |

<sub>Compared with mcp-automem 0.19.3, December 2026.</sub>

- **It works with AutoMem, not instead of it.** You still need an AutoMem server, and AutoMem's tools connected to Claude Code. AutoMem's plugin is one way to connect them. If you use both, Claude is still asked to search when a session starts.
- **If the secret or policy check breaks, the memory isn't saved.**

---

## What it sends, and where

Recall works by searching your AutoMem server, so text leaves your computer automatically:

- **Your prompts.** Each prompt you send is used as a search. Secrets it recognizes are redacted first, and a prompt that can't be safely redacted isn't sent. Everything else is sent as written. If you set up project detection, the project's label is sent too.
- **New memories.** Before a memory is saved, its text is sent to look for a duplicate, with secrets redacted. This happens before you're asked to approve it.
- **Fixed searches.** By default, three run when a session starts, and three for each subagent.

All of it goes to the one server you set, and the memories that come back become part of Claude's context. To turn any of it off, see [Turning things off](#turning-things-off).

---

## Requirements

- **Claude Code, with the `claude` command** available in your terminal. The install steps use it.
- **Node.js 20 or newer**, available as `node`. The hooks run on it.
- **An AutoMem server with a web (HTTP) MCP address**, such as `https://your-server/mcp`. On Railway, that's the public domain of the `mcp-automem` service with `/mcp` added. If you only have the local `npx @verygoodplugins/mcp-automem` setup, you also need [AutoMem's HTTP bridge](https://github.com/verygoodplugins/automem/blob/main/docs/MCP_SSE.md).
- **Your AutoMem API token**: the value of `AUTOMEM_API_TOKEN` on your AutoMem server. On Railway, it's under the `automem` service's **Variables**.
- **AutoMem's tools connected to Claude Code**, so Claude can save memories. The plugin's own connection only searches. See [AutoMem's install guide](https://github.com/verygoodplugins/mcp-automem/blob/main/INSTALLATION.md#claude-code).

---

## Setup

### 1. Install

```bash
claude plugin marketplace add tea-tools/automem-synapse
claude plugin install automem-synapse@vaniteav-marketplace
```

### 2. Add your server address

Create `~/.claude/automem-synapse.json` (on Windows, `%USERPROFILE%\.claude\automem-synapse.json`):

```json
{
  "mcpServerName": "automem",
  "server": {
    "url": "https://your-server/mcp",
    "tokenEnv": "AUTOMEM_API_KEY"
  }
}
```

There is no default server. Until `server.url` is set, recall and the duplicate check stay off.

**Set `mcpServerName` to match how AutoMem is connected.** The plugin only checks memories saved through the names listed here. Any other name is not checked. Look at an AutoMem tool name in Claude Code: the name is the part between `mcp__` and `__store_memory`. If the setting is there but holds no usable name, memory writes are blocked until you fix it.

| How AutoMem is connected | `mcpServerName` |
|---|---|
| Added by hand as `automem` | `"automem"` (the default) |
| AutoMem's own Claude Code plugin | `"plugin_automem_memory"` |
| AutoMem's CLI installer | `"memory"` |
| A connector in the Claude desktop app | The connector's ID |

To cover more than one, use a list: `["automem", "<connector-id>"]`. They all share one `server.url`, so only list names that lead to the same AutoMem server.

### 3. Add your token

Store the token in an environment variable named `AUTOMEM_API_KEY`, not in the config file. It's the same value your server calls `AUTOMEM_API_TOKEN`. These commands can leave the token readable in your shell history or profile. To keep it in a password manager instead, use [`tokenCommand`](#desktop-app-macos).

**Windows (PowerShell):**

```powershell
setx AUTOMEM_API_KEY "your-token-here"
```

**macOS / Linux** — add this to your shell profile, such as `~/.zshrc`:

```sh
export AUTOMEM_API_KEY="your-token-here"
```

Using the desktop app on a Mac? Follow [Desktop app (macOS)](#desktop-app-macos) instead.

### 4. Restart and check

In the terminal, open a new window and start Claude Code there. In the desktop app, quit it completely and open it again. Then:

1. Run `/automem-status`. You want `healthy: true`, `tokenPresent: true` and an empty `configWarnings`. This shows the server is up and a token was found, not that the token is right.
2. Run `/automem-recall working style`. It should return memories, or say none were found. If you get an error, check the token first, then the server address.
3. Ask Claude to save a test memory as a `Decision` with importance 0.9, then run `/automem-status` again. The `confirmed` count under `writeOutcomes` should go up. If it doesn't, read the reason Claude was given, then check `mcpServerName`.
4. Start a new session and send a prompt about that memory. In `~/.claude/automem-synapse.log`, a new `SessionStart` or `UserPromptSubmit` line with a `count` means automatic recall is working.

### Desktop app (macOS)

On a Mac, the Claude desktop app doesn't pass your shell's environment variables to plugins. Use `server.tokenCommand` instead: a program that prints the token.

```json
{
  "mcpServerName": ["automem", "<connector-id>"],
  "server": {
    "url": "https://your-server/mcp",
    "tokenCommand": ["/opt/homebrew/bin/op", "read", "op://<vault>/<item>/credential"]
  }
}
```

That example uses 1Password and needs its `op` command installed. For the macOS Keychain, save the token as a password named `automem`, then use `["/usr/bin/security", "find-generic-password", "-s", "automem", "-w"]`.

- Use full paths. The command doesn't run in a shell, so `~`, pipes and `$VARS` don't work.
- 1Password asks for approval the first time, which can take longer than the plugin waits. Approve it, then run `/automem-status` to try again.
- Anyone who can edit this config file can run a program as you, so protect it like a script.

Time limits, retries and error codes are in the [reference](docs/REFERENCE.md#token-command).

---

## Update or remove

```bash
claude plugin marketplace update vaniteav-marketplace
claude plugin update automem-synapse@vaniteav-marketplace
```

Restart Claude Code afterwards.

**Coming from 0.1.x?**

- Set `server.url`. Earlier versions had a built-in server address, and if you never set your own, your prompts, token and memory text went there. In that case, replace your token.
- A secret used to block the whole memory. Now it's redacted and the rest is saved. To keep the old behavior, set `"secretAction": "deny"` under `writePolicy`.
- Subagent recall is new, and on by default.

The [changelog](CHANGELOG.md) has the rest.

To remove it:

```bash
claude plugin uninstall automem-synapse@vaniteav-marketplace
```

Your memories, your AutoMem connection and the token variable stay as they are. You can delete `~/.claude/automem-synapse.json` and the files starting with `automem-synapse.log` beside it.

---

## Commands

| Command | What it does |
|---|---|
| `/automem-status` | Shows the connection, active settings, config problems, and whether Claude Code reported recent memory writes as successful |
| `/automem-recall <query>` | Runs a recall by hand, to see what AutoMem returns |

---

## What happens when Claude saves a memory

| Action | What the plugin does |
|---|---|
| **Save** (`store_memory`) | Redacts secrets, applies your [write policy](#write-policy), then looks for a duplicate |
| **Edit** (`update_memory`) | Redacts secrets, then checks length and categories. Asks first if the edit itself is labeled sensitive |
| **Link** (`associate_memories`) | Blocks it if it contains a secret; otherwise allows it |
| **Delete** (`delete_memory`) | Blocks it if it contains a secret; otherwise Claude Code's normal permission prompt decides |

A redacted secret is replaced with a label such as `[redacted:anthropic-key]`, and you're told what kind was found. If a secret can't be redacted safely, the memory isn't saved. To block the whole memory whenever a secret is found, set `"secretAction": "deny"`.

The duplicate check can miss a memory saved moments ago. If it can't reach your server, it's skipped, and the other checks still decide.

**Limits:** redaction is there to catch accidents. It recognizes common secret formats, and it isn't a guarantee. It doesn't look for personal data such as email addresses. Sensitive memories are recognized by their category and tags, not by reading the text, and an edit isn't compared with the memory it changes. To review every save and edit yourself, use `confirm-all`. A token that comes from `tokenCommand` is recognized only in new memories, and only when the duplicate check is on and the command works.

### Write policy

These are the main defaults:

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
| `safe-auto` | Saves the `autoWriteCategories` without asking, unless a memory is labeled sensitive or looks like a duplicate. Asks about other new memories. Edits go through unless they're labeled sensitive. **Default.** |
| `confirm-all` | Asks about every save and edit. |
| `off` | Blocks every save, edit, link and delete. |

In every mode, blocked categories, text that's too long, and new memories below `minImportanceToWrite` are refused. Importance is filled in from the memory's type when Claude leaves it out, and for `Context` and `Habit` that falls below the default 0.7. See [how a memory is rated](docs/REFERENCE.md#how-a-memory-is-rated).

---

## Configuration

Any setting you leave out uses its default. Examples to copy from [`examples/`](examples):

- **`config.minimal.json`** — just the server and token variable.
- **`config.advanced.json`** — the common settings, filled in. Replace the example project names. Project tags narrow only the search for each prompt; other searches can return memories from any project.
- **`config.desktop-app.json`** — the macOS desktop app. Replace the `<...>` placeholders before using it.

The [reference](docs/REFERENCE.md) covers the settings, log details and redaction rules.

### Turning things off

| To stop | Set |
|---|---|
| Searching with your prompts | `"turnRecall": { "enabled": false }` |
| Recall when a session starts | `"startupRecall": { "enabled": false }` |
| Recall for subagents | `"subagentRecall": { "enabled": false }` |
| Sending new memories for the duplicate check | `"dedupeBeforeWrite": false` under `writePolicy` |

To stop everything, uninstall the plugin. Claude can still use your separate AutoMem connection, without this plugin's checks. `"mode": "off"` blocks memory writes but doesn't stop recall. Removing only the token stops automatic recall, but `/automem-recall` and the duplicate check can still send text.

---

## How it works

| Hook | What it does |
|---|---|
| `SessionStart` | Runs the startup recall queries when a session starts, or after `/clear` or a compact. Skips resumed sessions |
| `SubagentStart` | Runs a smaller recall for each subagent |
| `UserPromptSubmit` | Recalls memories related to your prompt |
| `PreToolUse` | Checks AutoMem saves, edits, links and deletes before they run |
| `PostToolUse` / `PostToolUseFailure` | Record whether the write succeeded, never what it contained |

Each hook is a short-lived `node` command with no dependencies. Its network calls go to the server in `server.url`. If you use `tokenCommand`, that program may make its own. If recall fails, your session carries on without it; a slow server can delay a prompt by a few seconds.

A log of decisions and results, without memory text, is kept in `~/.claude/automem-synapse.log`. It isn't trimmed automatically.

---

## Development

```bash
git clone https://github.com/tea-tools/automem-synapse.git
cd automem-synapse
npm test            # offline tests, no server needed
npm run test:smoke  # live tests
```

The live tests run only when `AUTOMEM_API_KEY` and `AUTOMEM_SMOKE_URL` (your server address) are both set. They don't save anything.

To install from your local copy, run `claude plugin marketplace add ./` in the repo, then the same install command as above.

---

## Credits

- **[AutoMem](https://github.com/verygoodplugins/automem)** by [Very Good Plugins](https://github.com/verygoodplugins) — the graph-vector memory service powering recall and storage.
- **[mcp-automem](https://github.com/verygoodplugins/mcp-automem)** by [Very Good Plugins](https://github.com/verygoodplugins) — the MCP sidecar this plugin communicates through.
- **[pi-automem-bridge](https://github.com/tea-tools/pi-automem-bridge)** — sibling package; same recall-and-gate pattern for the pi agent.

---

## License

MIT — [vaniteav](https://github.com/vaniteav)
