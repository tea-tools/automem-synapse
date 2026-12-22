<div align="center">

![automem-synapse](assets/banner.png)

</div>

# automem-synapse

> **AutoMem is the memory. This plugin makes Claude Code actually use it.**

[![GitHub release](https://img.shields.io/github/v/release/tea-tools/automem-synapse)](https://github.com/tea-tools/automem-synapse/releases)
[![license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

A Claude Code plugin that recalls your AutoMem memories automatically: when a session starts, before every turn, and for each subagent. It also checks the memories Claude saves, and redacts the secrets it finds. Works on Windows and macOS, in the terminal or the Claude desktop app.

---

## Why

Claude Code can call AutoMem's tools, but it often won't unless you ask. automem-synapse does it for you:

- **Startup recall** — your working style, environment and active projects are added to the conversation when a session starts.
- **Per-turn recall** — memories related to your prompt are added before Claude answers.
- **Subagent recall** — subagents start with an empty context, so they get a small recall of their own.
- **Checks before saving** — secrets are redacted, likely duplicates are flagged, and sensitive categories need your OK. If the secret or policy check breaks, the memory isn't saved.
- **Corrections keep their history** — the included skill tells Claude to link an outdated memory to its replacement instead of overwriting it.

---

## Requirements

- **Node.js 20 or newer**, available as `node`. The hooks run on it.
- **An AutoMem server with a web (HTTP) MCP address**, such as `https://your-server/mcp`. On Railway, that's the public domain of the `mcp-automem` service with `/mcp` added. If you only have the local `npx @verygoodplugins/mcp-automem` setup, you also need [AutoMem's HTTP bridge](https://github.com/verygoodplugins/automem/blob/main/docs/MCP_SSE.md).
- **Your AutoMem API token**: the value of `AUTOMEM_API_TOKEN` on your AutoMem server. On Railway, it's under the `automem` service's **Variables**.
- **AutoMem's tools connected to Claude Code**, so Claude can save memories. See [AutoMem's install guide](https://github.com/verygoodplugins/mcp-automem/blob/main/INSTALLATION.md#claude-code).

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

**Set `mcpServerName` to match how AutoMem is connected.** The plugin only checks memories saved through the names listed here. Any other name is not checked. Look at an AutoMem tool name in Claude Code: the name is the part between `mcp__` and `__store_memory`.

| How AutoMem is connected | `mcpServerName` |
|---|---|
| Added by hand as `automem` | `"automem"` (the default) |
| AutoMem's own Claude Code plugin | `"plugin_automem_memory"` |
| AutoMem's CLI installer | `"memory"` |
| A connector in the Claude desktop app | The connector's ID |

To cover more than one, use a list: `["automem", "<connector-id>"]`.

### 3. Add your token

Store the token in an environment variable, not in the config file.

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

Quit Claude Code (or the desktop app) completely, open it from a new terminal, then:

1. Run `/automem-status`. You want `healthy: true`, `tokenPresent: true` and an empty `configWarnings`.
2. Run `/automem-recall working style`. It should return memories, or say none were found. An error here usually means the token is wrong.
3. Ask Claude to remember something, then run `/automem-status` again. The `confirmed` count under `writeOutcomes` should go up. If it doesn't, check `mcpServerName`.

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

That example uses 1Password. For the macOS Keychain, use `["/usr/bin/security", "find-generic-password", "-s", "automem", "-w"]`.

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

Restart Claude Code afterwards. Check the [changelog](CHANGELOG.md) for changes to defaults.

To remove it:

```bash
claude plugin uninstall automem-synapse@vaniteav-marketplace
```

---

## Commands

| Command | What it does |
|---|---|
| `/automem-status` | Shows the connection, active settings, config problems, and whether recent memories were actually saved |
| `/automem-recall <query>` | Runs a recall by hand, to see what AutoMem returns |

---

## What happens when Claude saves a memory

| Action | What the plugin does |
|---|---|
| **Save** (`store_memory`) | Redacts secrets, tidies the fields, applies your [write policy](#write-policy), then looks for a duplicate |
| **Edit** (`update_memory`) | Redacts secrets, then checks length and categories. Asks first for sensitive categories |
| **Link** (`associate_memories`) | Blocks it if it contains a secret; otherwise allows it |
| **Delete** (`delete_memory`) | Blocks it if it contains a secret; otherwise Claude Code's normal permission prompt decides |

A redacted secret is replaced with a label such as `[redacted:anthropic-key]`, and you're told what kind was found. If a secret can't be redacted safely, the memory isn't saved. To block the whole memory whenever a secret is found, set `"secretAction": "deny"`.

If the duplicate check can't reach your server, the memory is still allowed, because the other checks have already passed.

**Limits:** redaction is there to catch accidents. It recognizes common secret formats, and it isn't a guarantee. It doesn't look for personal data such as email addresses. A token that comes from `tokenCommand` is recognized in new memories, but not in edits.

### Write policy

These are the defaults:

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
| `safe-auto` | Saves the `autoWriteCategories` without asking, and asks about everything else. **Default.** |
| `confirm-all` | Asks about every save and edit. |
| `off` | Blocks every save, edit, link and delete. |

---

## Configuration

Any setting you leave out uses its default. Examples to copy from [`examples/`](examples):

- **`config.minimal.json`** — just the server and token variable.
- **`config.advanced.json`** — the common settings, filled in. Replace the example project names.
- **`config.desktop-app.json`** — the macOS desktop app. Replace the `<...>` placeholders before using it.

Every setting is listed in the [reference](docs/REFERENCE.md), along with log details and the exact redaction rules.

---

## How it works

| Hook | What it does |
|---|---|
| `SessionStart` | Runs the startup recall queries when a session starts, or after `/clear` or a compact |
| `SubagentStart` | Runs a smaller recall for each subagent |
| `UserPromptSubmit` | Recalls memories related to your prompt |
| `PreToolUse` | Checks AutoMem saves, edits, links and deletes before they run |
| `PostToolUse` / `PostToolUseFailure` | Record whether the write succeeded, never what it contained |

Each hook is a short-lived `node` command with no dependencies. The plugin's only network calls go to the `server.url` you set. If recall fails or is slow, your session carries on without it.

---

## Development

```bash
git clone https://github.com/tea-tools/automem-synapse.git
cd automem-synapse
npm test            # offline tests, no server needed
npm run test:smoke  # live tests
```

The live tests need `AUTOMEM_API_KEY`. The recall test uses the server in your own config; the write-check test runs only when `AUTOMEM_SMOKE_URL` is set.

To install from your local copy, run `claude plugin marketplace add ./` in the repo, then the same install command as above.

---

## Credits

- **[AutoMem](https://github.com/verygoodplugins/automem)** by [Very Good Plugins](https://github.com/verygoodplugins) — the graph-vector memory service powering recall and storage.
- **[mcp-automem](https://github.com/verygoodplugins/mcp-automem)** by [Very Good Plugins](https://github.com/verygoodplugins) — the MCP sidecar this plugin communicates through.
- **[pi-automem-bridge](https://github.com/tea-tools/pi-automem-bridge)** — sibling package; same recall-and-gate pattern for the pi agent.

---

## License

MIT — [vaniteav](https://github.com/vaniteav)
