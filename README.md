# Duet Live

> Public fork of [nathanaday/obsidian-duet](https://github.com/nathanaday/obsidian-duet) adding real-time Google Docs-style presence, inline diffs, and File Explorer sidebar highlighting for external terminal/IDE coding agents (**Antigravity (`agy`)**, **Claude Code**, and **Codex**).

Watch your coding agents edit your Obsidian vault in real time without switching away from your notes:

- **Google Docs-style live co-editing:** External `agy`, Claude Code, and Codex edits merge straight into open Obsidian notes through Yjs CRDTs (`yami`), with gliding per-agent colored carets, name flags (`Antigravity`, `Claude Code`, `Codex`), and zero lost user keystrokes.
- **Inline live diffs + deleted text chips:** Recently edited spans stay softly highlighted in the agent's color with a crisp left-edge line bar, hover attribution, and optional inline strikethrough chips showing removed text (like Google Docs Suggesting mode).
- **File Explorer sidebar highlights:** Files currently being edited light up in the sidebar with a colored left accent bar, soft wash, and pulsing agent badge (`agy`, `claude`, `codex`). Ancestor folders show a live rollup dot even when collapsed.
- **Status bar + one-click jump:** A compact status-bar pill (`● Codex +1 editing`) jumps directly to the active file and edit position on click, or clears badges on right-click.
- **Zero-config fallback:** Even before installing agent hooks, unhooked external disk writes on vault notes are detected and highlighted automatically (while ignoring your own typing and Obsidian auto-saves).
- **Full upstream Duet feature set preserved:** Includes inline `@claude` / `@codex` mentions, conversation notes, passage comments, vault skills, and the Contribution Lens.

![Duet Live showing Antigravity editing Welcome.md inline with Google Docs caret, diff highlight, deleted text chip, and simultaneous Claude Code and Codex badges in the File Explorer sidebar](docs/images/live-presence.png)

---

## Quickstart

### Prerequisites

- Obsidian **1.13+** on desktop (tested on Obsidian 1.15.1 on macOS).
- Node.js **20+** (for the lightweight observer hook script).
- Any combination of **Antigravity (`agy`)**, **Claude Code (`claude`)**, or **Codex (`codex`)**.

### 1. Install the Plugin

#### Option A: Build & install directly into your vault

```bash
git clone https://github.com/kvngnsn/obsidian-duet-live.git
cd obsidian-duet-live
npm install
node scripts/plugin.mjs --vault "/path/to/your/vault"
```

Then open **Settings → Community plugins** in Obsidian, disable restricted mode if needed, and enable **Duet Live**.

#### Option B: Download a GitHub Release

Download `main.js`, `manifest.json`, and `styles.css` from the [latest release](https://github.com/kvngnsn/obsidian-duet-live/releases/latest) into `<your-vault>/.obsidian/plugins/duet-live/`, then enable **Duet Live** in **Settings → Community plugins**.

### 2. Connect Antigravity (`agy`), Claude Code, and Codex Hooks

#### One-click inside Obsidian

Open **Settings → Duet Live → Live external agents** and click **Install agent hooks** (or run the command palette action **Duet Live: Install hooks for Antigravity, Claude Code, and Codex**).

#### Or from the terminal

```bash
npm run hooks:install
```

This copies `scripts/agent-hook.mjs` to `~/.obsidian-duet-live/agent-hook.mjs` and **non-destructively merges** observer hooks into:

| Agent | Config file | Hook events |
| :--- | :--- | :--- |
| **Antigravity (`agy`)** | `~/.gemini/config/hooks.json` (`obsidian-duet-live` key) | `PreToolUse` (file edit tools), `PostToolUse` (file edit + `run_command`), `Stop` |
| **Claude Code (`claude`)** | `~/.claude/settings.json` (`hooks`) | `PreToolUse`, `PostToolUse`, `Stop` (`Edit\|Write\|MultiEdit\|NotebookEdit\|Bash`) |
| **Codex (`codex`)** | `~/.codex/hooks.json` (`hooks`) | `PreToolUse`, `PostToolUse`, `Stop` (`apply_patch\|Edit\|Write\|Bash\|shell`) |

Existing hooks in all three config files are preserved untouched. Remove Duet Live hooks anytime with:

```bash
npm run hooks:uninstall
```

---

## How It Works

1. **Loopback Bridge (`127.0.0.1`):** When enabled, Duet Live binds a tiny local HTTP server (default port `27124`, automatically falling back to an ephemeral port if another Obsidian vault window is already open) and registers `{ vaultPath, port, pid }` in `~/.obsidian-duet-live/instances.json`.
2. **Pre-write preparation (`PreToolUse`):** Before `agy`, Claude Code, or Codex writes to a vault file, `agent-hook.mjs` forwards the event to the matching Obsidian window (<20ms, hard 280ms timeout, silently no-ops if Obsidian is closed). Duet Live acquires the note in `yami`'s `CollabHub`, places the agent's colored Google Docs caret on the target snippet, and lights up the file (and parent folders) in the File Explorer sidebar.
3. **Live CRDT merge & diff overlay (`PostToolUse` / disk write):** When the write lands on disk, `CollabHub` merges the diff into the open editor via `AgentPeer` without clobbering your unsaved typing, animates the edit, records it in Duet's Contribution Ledger, and keeps the changed lines/spans highlighted with optional inline deleted-text chips.
4. **Zero-config fallback:** If a script or unhooked agent modifies a vault note directly on disk, Duet Live diffs against the last known buffer snapshot, updates open editors even while Obsidian is unfocused, and highlights the note in both the editor and sidebar.

### Manual Smoke Test (`curl`)

While Obsidian is open with Duet Live enabled:

```bash
curl -s http://127.0.0.1:27124/health

curl -s -X POST http://127.0.0.1:27124/event \
  -H "Content-Type: application/json" \
  -d '{
    "event": "edit_start",
    "agent": "antigravity",
    "filePath": "Welcome.md",
    "status": "Editing…"
  }'
```

---

## Commands & Settings

### New Commands

- **Duet Live: Jump to active agent edit** — opens the most recently active file and scrolls directly to the edit offset.
- **Duet Live: Clear live edit highlights and sidebar badges** — dismisses all active highlights and sidebar badges.
- **Duet Live: Toggle inline deleted text in live diffs** — toggles Google Docs Suggesting-style strikethrough chips.
- **Duet Live: Install hooks for Antigravity, Claude Code, and Codex** — wires up all three CLIs in one click.

### Live External Agents Settings

All configurable under **Settings → Duet Live → Live external agents**:

- **Watch external agents** (toggle, default ON)
- **Highlight active files in sidebar** (toggle, default ON)
- **Show live diff highlights in editor** (toggle, default ON)
- **Show deleted text inline** (toggle, default ON)
- **Detect unhooked external edits** (toggle, default ON)
- **Editor highlight duration (seconds)** (default `45`)
- **Sidebar badge linger (seconds)** (default `30`)
- **Local bridge port** (default `27124`)
- **Per-agent colors** for **Antigravity** (`#6366f1`), **Claude Code** (`#d97757`), and **Codex** (`#10a37f`)

---

## Development & Testing

```bash
npm install
npm run typecheck      # TypeScript check across plugin, scripts, and tests
npm run lint           # Official eslint-plugin-obsidianmd rules (--max-warnings 0)
npm test               # Fast unit test suite (79 tests)
npm run plugin:build   # Builds plugin/dist/{main.js,manifest.json,styles.css}
npm run test:live      # Isolated Playwright E2E tests inside real desktop Obsidian
```

---

## Upstream Credit & License

Forked from [nathanaday/obsidian-duet](https://github.com/nathanaday/obsidian-duet) and built on [yami](https://github.com/nathanaday/yami). Licensed under the **MIT License** — see [LICENSE](LICENSE).
