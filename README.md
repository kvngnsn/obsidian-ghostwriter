# Obsidian Ghostwriter

> Public fork of [nathanaday/obsidian-duet](https://github.com/nathanaday/obsidian-duet) adding real-time Google Docs-style editing, inline diffs, File Explorer sidebar presence, symlink-mirror vault support, and GitHub repo folder badges for **Antigravity (`agy`)**, **Claude Code**, and **Codex**.

Watch your coding agents edit your Obsidian vault in real time without switching away from your notes:

- **Google Docs-style live co-editing:** External `agy`, Claude Code, and Codex edits merge straight into open Obsidian notes through Yjs CRDTs (`yami`), with gliding per-agent colored carets, name flags (`Antigravity`, `Claude Code`, `Codex`), and zero lost user keystrokes.
- **Inline live diffs + deleted text chips:** Recently edited spans stay softly highlighted in the agent's color with a crisp left-edge line bar, hover attribution, and optional inline strikethrough chips showing removed text (like Google Docs Suggesting mode).
- **File Explorer sidebar highlights:** Files currently being edited light up in the sidebar with a colored left accent bar, soft wash, and pulsing agent badge (`agy`, `claude`, `codex`). Ancestor folders show a live rollup dot even when collapsed.
- **GitHub repository folder badges:** Any folder backed by a GitHub remote (`.git/config` pointing to `github.com`, directly or through a symlink-mirror vault) displays a subtle GitHub icon right on the folder row so you know at a glance which folders are published repos.
- **Symlink-mirror vault support:** Works seamlessly on fast `.md`-only mirror vaults (via `.ghostwriter-mirror.json` or individual symlinks): edits made by agents to real project files route straight into the mirrored note in Obsidian, and newly created `.md` files auto-link on the fly.
- **Zero-config fallback:** Even before installing agent hooks, unhooked external disk writes on vault notes are detected, synced into unfocused Obsidian editors, and highlighted automatically (while ignoring your own typing and Obsidian auto-saves).
- **Full upstream Duet feature set preserved:** Includes inline `@claude` / `@codex` mentions, conversation notes, passage comments, vault skills, and the Contribution Lens.

![Obsidian Ghostwriter showing Antigravity editing Welcome.md inline with Google Docs caret, diff highlight, deleted text chip, GitHub repo icon on Meetings folder, and simultaneous Claude Code and Codex badges in the File Explorer sidebar](docs/images/live-presence.png)

---

## Quickstart

### Prerequisites

- Obsidian **1.13+** on desktop (tested on Obsidian 1.15.1 on macOS).
- Node.js **20+** (for the lightweight observer hook script).
- Any combination of **Antigravity (`agy`)**, **Claude Code (`claude`)**, or **Codex (`codex`)**.

### 1. Install the Plugin

#### Option A: Build & install directly into your vault

```bash
git clone https://github.com/kvngnsn/obsidian-ghostwriter.git
cd obsidian-ghostwriter
npm install
node scripts/plugin.mjs --vault "/path/to/your/vault"
```

Then open **Settings → Community plugins** in Obsidian, disable restricted mode if needed, and enable **Obsidian Ghostwriter**.

#### Option B: Download a GitHub Release

Download `main.js`, `manifest.json`, and `styles.css` from the [latest release](https://github.com/kvngnsn/obsidian-ghostwriter/releases/latest) into `<your-vault>/.obsidian/plugins/obsidian-ghostwriter/`, then enable **Obsidian Ghostwriter** in **Settings → Community plugins**.

### 2. Connect Antigravity (`agy`), Claude Code, and Codex Hooks

#### One-click inside Obsidian

Open **Settings → Obsidian Ghostwriter → Live external agents** and click **Install agent hooks** (or run **Obsidian Ghostwriter: Install hooks for Antigravity, Claude Code, and Codex** from the command palette).

#### Or from the terminal

```bash
npm run hooks:install
```

This copies `scripts/agent-hook.mjs` to `~/.obsidian-ghostwriter/agent-hook.mjs` and **non-destructively merges** observer hooks into:

| Agent | Config file | Hook events |
| :--- | :--- | :--- |
| **Antigravity (`agy`)** | `~/.gemini/config/hooks.json` (`obsidian-ghostwriter` key) | `PostToolUse` (file edit + `run_command`), `Stop` (observer-only; never overrides permissions) |
| **Claude Code (`claude`)** | `~/.claude/settings.json` (`hooks`) | `PreToolUse`, `PostToolUse`, `Stop` (`Edit\|Write\|MultiEdit\|NotebookEdit\|Bash`) |
| **Codex (`codex`)** | `~/.codex/hooks.json` (`hooks`) | `PreToolUse`, `PostToolUse`, `Stop` (`apply_patch\|Edit\|Write\|Bash\|shell`) |

Existing hooks in all three config files are preserved untouched. Remove Ghostwriter hooks anytime with:

```bash
npm run hooks:uninstall
```

---

## Symlink-Mirror Vaults (`.ghostwriter-mirror.json`)

To browse `.md` files across massive code workspaces without Obsidian crawling `node_modules` or build folders, drop a `.ghostwriter-mirror.json` file at the root of your symlink-mirror vault:

```json
{
  "sourceRoot": "/Users/you/Projects",
  "excludeDirs": ["Law/data", "000_Skills"],
  "extensions": [".md"]
}
```

Obsidian Ghostwriter registers `sourceRoot` alongside your vault in `~/.obsidian-ghostwriter/instances.json`, routes agent edits from `/Users/you/Projects/...` into the mirrored vault live, auto-symlinks brand-new `.md` files created by agents, and resolves GitHub folder badges back to the real project repos.

---

## Development & Testing

```bash
npm install
npm run typecheck      # TypeScript check across plugin, scripts, and tests
npm run lint           # Official eslint-plugin-obsidianmd rules (--max-warnings 0)
npm test               # Unit test suite
npm run plugin:build   # Builds plugin/dist/{main.js,manifest.json,styles.css}
npm run test:live      # Isolated Playwright E2E tests inside real desktop Obsidian
```

---

## Upstream Credit & License

Forked from [nathanaday/obsidian-duet](https://github.com/nathanaday/obsidian-duet) and built on [yami](https://github.com/nathanaday/yami). Licensed under the **MIT License** — see [LICENSE](LICENSE).
