import { type App, Notice, PluginSettingTab, type SettingDefinitionGroup, type SettingDefinitionItem } from 'obsidian';
import type { ApprovalSetting, Harness } from 'yami/agent';
import { HARNESS_COLORS } from 'yami/obsidian';
import { installAgentHooks, uninstallAgentHooks } from './live/hook-installer.ts';
import { DEFAULT_LIVE_COLORS } from './live/protocol.ts';
import type DuetPlugin from './main.ts';

export interface LiveSettings {
  /** Enable the local HTTP bridge and live presence tracking for external coding agents. */
  enabled: boolean;
  /** Preferred loopback port (127.0.0.1). Falls back to an ephemeral port if another vault uses it. */
  port: number;
  /** Highlight actively edited and recently edited files (and parent folders) in the file explorer sidebar. */
  sidebarHighlights: boolean;
  /** Show a subtle GitHub icon badge on folders backed by a GitHub repository. */
  githubBadges: boolean;
  /** Show persistent Google Docs-style diff highlights and line bars in open notes. */
  editorHighlights: boolean;
  /** Render a compact inline strikethrough chip where an agent removed or replaced text. */
  showDeletedInline: boolean;
  /** How long inline diff highlights remain visible after an edit (seconds). */
  highlightSeconds: number;
  /** How long finished files keep a calm badge in the sidebar (seconds). */
  sidebarLingerSeconds: number;
  /** Detect external file edits even when agent hooks are not configured. */
  watchUnhookedEdits: boolean;
  colors: {
    antigravity: string;
    claude: string;
    codex: string;
    external: string;
  };
}

export const DEFAULT_LIVE_SETTINGS: LiveSettings = {
  enabled: true,
  port: 27124,
  sidebarHighlights: true,
  githubBadges: true,
  editorHighlights: true,
  showDeletedInline: true,
  highlightSeconds: 45,
  sidebarLingerSeconds: 30,
  watchUnhookedEdits: true,
  colors: { ...DEFAULT_LIVE_COLORS },
};

export interface AgentProfile {
  /** The tag without `@`. */
  name: string;
  harness: Harness;
  /** Empty: find the binary on the login shell PATH. */
  executablePath: string;
  /** Extra environment variables, one KEY=VALUE per line. */
  env: string;
  /** Empty: the harness default. */
  model: string;
  /** Empty: the model's default. */
  effort: string;
  approval: ApprovalSetting;
  /** Claude Code only: load the user's own MCP servers and plugins. */
  userTools: boolean;
  /** Color of the agent's cursor and highlights. */
  color: string;
}

export interface DuetSettings {
  profiles: AgentProfile[];
  /** Minutes before an idle agent process closes. Its conversation resumes on the next message. */
  idleMinutes: number;
  /** Folder for new conversation notes. */
  conversationFolder: string;
  /** Agents type their edits into open notes. Off: edits appear at once. */
  animate: boolean;
  /** The contribution lens marks the text that Duet agents wrote. */
  lens: boolean;
  /** The highlight color of the person's comments. A passage that an agent changed takes the agent's color. */
  commentColor: string;
  /** Every SKILL.md and AGENT.md in a named folder of the vault is a skill or an agent of the agents. */
  vaultSkills: boolean;
  /** Live presence and sidebar highlighting for external agents (Antigravity, Claude Code, Codex). */
  live: LiveSettings;
}

/** The highlight color of comments until the person picks one. */
export const DEFAULT_COMMENT_COLOR = '#f2c94c';

export const DEFAULT_SETTINGS: DuetSettings = {
  profiles: [
    { name: 'claude', harness: 'claude', executablePath: '', env: '', model: '', effort: '', approval: 'ask', userTools: false, color: HARNESS_COLORS.claude },
    { name: 'codex', harness: 'codex', executablePath: '', env: '', model: '', effort: '', approval: 'ask', userTools: false, color: HARNESS_COLORS.codex },
  ],
  idleMinutes: 15,
  conversationFolder: 'conversations',
  animate: true,
  lens: false,
  commentColor: DEFAULT_COMMENT_COLOR,
  vaultSkills: false,
  live: structuredClone(DEFAULT_LIVE_SETTINGS),
};

/** Fills in settings that older versions of the plugin did not save. */
export function upgradeSettings(saved: Partial<DuetSettings> | undefined): DuetSettings {
  const settings = { ...structuredClone(DEFAULT_SETTINGS), ...saved };
  settings.live = {
    ...structuredClone(DEFAULT_LIVE_SETTINGS),
    ...saved?.live,
    colors: {
      ...DEFAULT_LIVE_SETTINGS.colors,
      ...saved?.live?.colors,
    },
  };
  settings.profiles = settings.profiles.map((profile) => ({
    ...DEFAULT_SETTINGS.profiles[0]!,
    ...profile,
    color: profile.color || HARNESS_COLORS[profile.harness],
  }));
  return settings;
}

const HARNESS_NAMES: Record<Harness, string> = { claude: 'Claude Code', codex: 'Codex' };

const APPROVALS: Record<Harness, Partial<Record<ApprovalSetting, string>>> = {
  claude: { ask: 'Ask before edits and commands', 'accept-edits': 'Allow edits, ask before commands', auto: 'Let Claude Code decide what is safe', plan: 'Plan only' },
  codex: { ask: 'Ask before every command', sandbox: 'Ask only outside the sandbox' },
};

export function parseEnv(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    const index = trimmed.indexOf('=');
    if (!trimmed || trimmed.startsWith('#') || index < 1) continue;
    env[trimmed.slice(0, index).trim()] = trimmed.slice(index + 1).trim().replace(/^~(?=\/)/, process.env.HOME ?? '~');
  }
  return env;
}

/** The profile with a tag, in any letter case. */
export function profileNamed(profiles: AgentProfile[], name: string): AgentProfile | undefined {
  const tag = name.replace(/^@/, '').toLowerCase();
  return profiles.find((profile) => profile.name.toLowerCase() === tag);
}

export function displayName(profile: { name: string }): string {
  return profile.name.charAt(0).toUpperCase() + profile.name.slice(1);
}

type AgentField = keyof AgentProfile;

/** Settings controls of an agent use the key `agent.<index>.<field>`. */
const agentKey = (index: number, field: AgentField) => `agent.${index}.${field}`;

export class DuetSettingTab extends PluginSettingTab {
  private readonly waitingForBlur = new WeakSet<HTMLInputElement>();

  constructor(
    app: App,
    private readonly plugin: DuetPlugin,
  ) {
    super(app, plugin);
  }

  getSettingDefinitions(): SettingDefinitionItem[] {
    const { profiles } = this.plugin.settings;
    return [
      {
        name: 'Ask an agent',
        desc: 'Write @name followed by a request on a line of a note, then press Enter. The agent replies in a callout under the line and can edit that note while you keep typing. For a longer exchange, start a conversation note from the command palette.',
      },
      {
        name: 'Conversation folder',
        desc: 'Where new conversation notes go.',
        control: { type: 'folder', key: 'conversationFolder', placeholder: 'conversations', includeRoot: true },
      },
      {
        name: 'Show agents typing',
        desc: 'Agents type their edits into open notes, with a live cursor. Off: edits appear at once, and the cursor still shows where the agent works.',
        control: { type: 'toggle', key: 'animate' },
      },
      {
        name: 'Comment color',
        desc: 'The highlight of a passage that you commented on. Select text in a note and choose Add comment. A passage that an agent changed takes the agent\'s color.',
        control: { type: 'color', key: 'commentColor' },
      },
      {
        name: 'Close idle agents after',
        desc: 'Minutes without activity before an agent process stops. The next message continues the same conversation.',
        control: {
          type: 'number',
          key: 'idleMinutes',
          min: 1,
          validate: (minutes) => (Number.isFinite(minutes) && minutes > 0 ? undefined : 'Enter a number of minutes greater than 0.'),
        },
      },
      {
        name: 'Use the skills and agents in this vault',
        desc: 'A SKILL.md or AGENT.md in a named folder of the vault becomes a skill or an agent of every Duet agent. A skill is /vault:<folder> in a conversation, and @claude/<folder> in a note. An agent runs as a subagent of Claude Code.',
        control: { type: 'toggle', key: 'vaultSkills' },
      },
      {
        name: 'Recognized in this vault',
        desc: this.recognized(),
        visible: () => this.plugin.settings.vaultSkills,
      },
      this.liveGroup(),
      ...profiles.map((profile, index) => this.agentGroup(profile, index)),
      {
        name: 'Add agent',
        desc: 'Another agent with its own tag and settings, for example a second Claude account.',
        action: () => void this.addAgent(),
      },
    ];
  }

  getControlValue(key: string): unknown {
    if (key.startsWith('live.')) return this.getLiveValue(key.slice('live.'.length));
    const agent = parseAgentKey(key);
    if (agent) return this.plugin.settings.profiles[agent.index]?.[agent.field];
    return this.plugin.settings[key as keyof DuetSettings];
  }

  async setControlValue(key: string, value: unknown): Promise<void> {
    const { settings } = this.plugin;
    if (key.startsWith('live.')) {
      this.setLiveValue(key.slice('live.'.length), value);
      await this.plugin.saveSettings();
      if (key === 'live.enabled' || key === 'live.port') this.update();
      return;
    }
    const agent = parseAgentKey(key);
    if (!agent) {
      if (key === 'conversationFolder') settings.conversationFolder = String(value).trim().replace(/^\/+|\/+$/g, '');
      else if (key === 'animate') settings.animate = Boolean(value);
      else if (key === 'idleMinutes') settings.idleMinutes = Number(value);
      else if (key === 'commentColor') settings.commentColor = String(value) || DEFAULT_COMMENT_COLOR;
      else if (key === 'vaultSkills') settings.vaultSkills = Boolean(value);
      await this.plugin.saveSettings();
      return;
    }
    const profile = settings.profiles[agent.index];
    if (!profile) return;
    switch (agent.field) {
      case 'name':
        profile.name = String(value).trim().replace(/^@/, '');
        break;
      case 'harness':
        profile.harness = value as Harness;
        if (!APPROVALS[profile.harness][profile.approval]) profile.approval = 'ask';
        break;
      case 'approval':
        profile.approval = value as ApprovalSetting;
        break;
      case 'effort':
        profile.effort = String(value).trim().toLowerCase();
        break;
      case 'model':
      case 'executablePath':
        profile[agent.field] = String(value).trim();
        break;
      case 'env':
      case 'color':
        profile[agent.field] = String(value);
        break;
      case 'userTools':
        profile.userTools = Boolean(value);
        break;
    }
    await this.plugin.saveSettings();
    // The heading shows the tag, and the program decides which approvals and options the agent offers.
    if (agent.field === 'harness') this.update();
    if (agent.field === 'name') this.updateAfterTyping();
  }

  /** The skills and agents that Duet found in the vault, and what it could not use, as one text. */
  private recognized(): string {
    const { skills, agents, problems } = this.plugin.vaultSkills;
    const parts = [
      skills.length ? `Skills: ${skills.map((skill) => skill.name).join(', ')}.` : 'No skill: no folder with a SKILL.md yet.',
      agents.length ? `Agents: ${agents.map((agent) => agent.name).join(', ')}.` : 'No agent: no folder with an AGENT.md yet.',
      ...problems.map((problem) => `Not used: ${problem}`),
    ];
    return parts.join(' ');
  }

  /** Refreshes the tab when the field that has focus loses it. A refresh while the user types would take the focus. */
  private updateAfterTyping(): void {
    const field = this.containerEl.doc.activeElement;
    if (!field?.instanceOf(HTMLInputElement)) {
      this.update();
      return;
    }
    if (this.waitingForBlur.has(field)) return;
    this.waitingForBlur.add(field);
    const blurred = () => {
      // The window lost the focus. The field keeps it for when the window gets it back.
      if (field.doc.activeElement === field) return;
      field.removeEventListener('blur', blurred);
      this.waitingForBlur.delete(field);
      this.update();
    };
    field.addEventListener('blur', blurred);
  }

  private liveGroup(): SettingDefinitionGroup {
    const port = this.plugin.bridge.port;
    const statusDesc = !this.plugin.settings.live.enabled
      ? 'Local bridge is turned off.'
      : port
        ? `Listening on http://127.0.0.1:${port}/event. External edits from Antigravity, Claude Code, and Codex stream live into open notes and highlight active files in the sidebar.`
        : 'Starting local bridge server…';

    return {
      type: 'group',
      heading: 'Live external agents',
      items: [
        {
          name: 'Watch external agents',
          desc: statusDesc,
          control: { type: 'toggle', key: 'live.enabled' },
        },
        {
          name: 'Install agent hooks',
          desc: 'Writes ~/.obsidian-ghostwriter/agent-hook.mjs and merges non-destructive observer hooks into Antigravity (~/.gemini/config/hooks.json), Claude Code (~/.claude/settings.json), and Codex (~/.codex/hooks.json).',
          action: () => void this.installHooks(),
        },
        {
          name: 'Remove agent hooks',
          desc: 'Removes Obsidian Ghostwriter observer entries from Antigravity, Claude Code, and Codex without touching your other hooks.',
          action: () => void this.uninstallHooks(),
        },
        {
          name: 'Highlight active files in sidebar',
          desc: 'Shows a live colored badge on files currently being edited and a dot on parent folders in the file explorer.',
          control: { type: 'toggle', key: 'live.sidebarHighlights' },
        },
        {
          name: 'Show GitHub repo icon on folders',
          desc: 'Displays a subtle GitHub icon on sidebar folders whose Git config points to a GitHub repository (also works in symlink-mirror vaults).',
          control: { type: 'toggle', key: 'live.githubBadges' },
        },
        {
          name: 'Show live diff highlights in editor',
          desc: 'Keeps recently changed spans highlighted in the agent color with a left-edge line bar.',
          control: { type: 'toggle', key: 'live.editorHighlights' },
        },
        {
          name: 'Show deleted text inline',
          desc: 'Displays a compact strikethrough chip where an agent removed or replaced text, similar to suggesting mode.',
          visible: () => this.plugin.settings.live.editorHighlights,
          control: { type: 'toggle', key: 'live.showDeletedInline' },
        },
        {
          name: 'Detect unhooked external edits',
          desc: 'Also highlight disk edits made by external scripts or agents whose hooks are not installed yet.',
          control: { type: 'toggle', key: 'live.watchUnhookedEdits' },
        },
        {
          name: 'Editor highlight duration (seconds)',
          desc: 'How long inline diff highlights stay visible before fading out.',
          control: {
            type: 'number',
            key: 'live.highlightSeconds',
            min: 0,
            validate: (sec) => (Number.isFinite(sec) && sec >= 0 ? undefined : 'Enter 0 or a positive number of seconds.'),
          },
        },
        {
          name: 'Sidebar badge linger (seconds)',
          desc: 'How long a finished file keeps a calm badge in the sidebar after the edit ends.',
          control: {
            type: 'number',
            key: 'live.sidebarLingerSeconds',
            min: 0,
            validate: (sec) => (Number.isFinite(sec) && sec >= 0 ? undefined : 'Enter 0 or a positive number of seconds.'),
          },
        },
        {
          name: 'Local bridge port',
          desc: 'Loopback port on 127.0.0.1. If another Obsidian vault already uses this port, an ephemeral port is chosen automatically.',
          control: {
            type: 'number',
            key: 'live.port',
            min: 1024,
            max: 65535,
            validate: (value) => (Number.isInteger(value) && value >= 1024 && value <= 65535 ? undefined : 'Enter a port between 1024 and 65535.'),
          },
        },
        {
          name: 'Antigravity color',
          desc: 'Cursor, diff highlight, and sidebar badge color for Antigravity (agy).',
          control: { type: 'color', key: 'live.colors.antigravity' },
        },
        {
          name: 'Claude Code color',
          desc: 'Cursor, diff highlight, and sidebar badge color for external Claude Code sessions.',
          control: { type: 'color', key: 'live.colors.claude' },
        },
        {
          name: 'Codex color',
          desc: 'Cursor, diff highlight, and sidebar badge color for external Codex sessions.',
          control: { type: 'color', key: 'live.colors.codex' },
        },
      ],
    };
  }

  private getLiveValue(field: string): unknown {
    const { live } = this.plugin.settings;
    if (field.startsWith('colors.')) {
      const colorKey = field.slice('colors.'.length) as keyof LiveSettings['colors'];
      return live.colors[colorKey];
    }
    return live[field as keyof LiveSettings];
  }

  private setLiveValue(field: string, value: unknown): void {
    const { live } = this.plugin.settings;
    if (field.startsWith('colors.')) {
      const colorKey = field.slice('colors.'.length) as keyof LiveSettings['colors'];
      live.colors[colorKey] = String(value) || DEFAULT_LIVE_SETTINGS.colors[colorKey];
      return;
    }
    switch (field) {
      case 'enabled':
      case 'sidebarHighlights':
      case 'githubBadges':
      case 'editorHighlights':
      case 'showDeletedInline':
      case 'watchUnhookedEdits':
        live[field] = Boolean(value);
        break;
      case 'port':
      case 'highlightSeconds':
      case 'sidebarLingerSeconds':
        live[field] = Number(value);
        break;
    }
  }

  private async installHooks(): Promise<void> {
    try {
      const report = await installAgentHooks();
      new Notice(`Installed Obsidian Ghostwriter hooks for Antigravity, Claude Code, and Codex (${report.updated.length} configs updated).`);
    } catch (error) {
      new Notice(`Could not install agent hooks: ${(error as Error).message}`);
    }
  }

  private async uninstallHooks(): Promise<void> {
    try {
      const report = await uninstallAgentHooks();
      new Notice(`Removed Obsidian Ghostwriter hooks (${report.updated.length} configs cleaned).`);
    } catch (error) {
      new Notice(`Could not remove agent hooks: ${(error as Error).message}`);
    }
  }

  private agentGroup(profile: AgentProfile, index: number): SettingDefinitionGroup {
    return {
      type: 'group',
      heading: `@${profile.name}`,
      extraButtons: [
        (button) =>
          button
            .setIcon('trash')
            .setTooltip(`Remove @${profile.name}`)
            .onClick(() => void this.removeAgent(profile)),
      ],
      items: [
        {
          name: 'Tag',
          desc: 'The name you write after @. Letters, digits, - and _.',
          control: {
            type: 'text',
            key: agentKey(index, 'name'),
            validate: (value) => {
              const name = value.trim().replace(/^@/, '');
              if (!/^[\w-]+$/.test(name)) return 'Use only letters, digits, - and _.';
              if (this.nameTaken(name, index)) return `Another agent already has the tag @${name}.`;
            },
          },
        },
        { name: 'Color', desc: "The agent's cursor and highlights.", control: { type: 'color', key: agentKey(index, 'color') } },
        { name: 'Agent', control: { type: 'dropdown', key: agentKey(index, 'harness'), options: HARNESS_NAMES } },
        {
          name: 'Approvals',
          desc: 'For conversation notes. In a mention, the agent can change only the note it was asked in, without asking.',
          control: { type: 'dropdown', key: agentKey(index, 'approval'), options: APPROVALS[profile.harness] },
        },
        {
          name: 'Model',
          desc: 'Leave empty for the default model. A conversation note can choose its own.',
          control: { type: 'text', key: agentKey(index, 'model') },
        },
        {
          name: 'Effort',
          desc: 'How much the model reasons, for example low, medium or high. Leave empty for the default.',
          control: { type: 'text', key: agentKey(index, 'effort') },
        },
        {
          name: 'Program path',
          desc: `Leave empty to find ${profile.harness} on your shell's PATH.`,
          control: { type: 'text', key: agentKey(index, 'executablePath'), placeholder: `/usr/local/bin/${profile.harness}` },
        },
        {
          name: 'Environment variables',
          desc:
            profile.harness === 'claude'
              ? 'One KEY=VALUE per line. For example, CLAUDE_CONFIG_DIR=~/.claude-work uses a second Claude account.'
              : 'One KEY=VALUE per line. For example, CODEX_HOME=~/.codex-work uses a second Codex account.',
          control: { type: 'textarea', key: agentKey(index, 'env'), rows: 3 },
        },
        {
          name: 'Load my MCP servers and plugins',
          desc: 'Off: the agent uses only its built-in tools.',
          visible: () => this.plugin.settings.profiles[index]?.harness === 'claude',
          control: { type: 'toggle', key: agentKey(index, 'userTools') },
        },
      ],
    };
  }

  private async addAgent(): Promise<void> {
    this.plugin.settings.profiles.push({ ...DEFAULT_SETTINGS.profiles[0]!, name: this.unusedName() });
    await this.plugin.saveSettings();
    this.update();
  }

  /** By the profile, not its index: Obsidian keeps a group's buttons when the group above it goes. */
  private async removeAgent(profile: AgentProfile): Promise<void> {
    const { profiles } = this.plugin.settings;
    if (profiles.includes(profile)) profiles.splice(profiles.indexOf(profile), 1);
    await this.plugin.saveSettings();
    this.update();
  }

  private nameTaken(name: string, except: number): boolean {
    return this.plugin.settings.profiles.some(
      (profile, index) => index !== except && profile.name.toLowerCase() === name.toLowerCase(),
    );
  }

  private unusedName(): string {
    for (let n = 2; ; n++) if (!this.nameTaken(`agent${n}`, -1)) return `agent${n}`;
  }
}

function parseAgentKey(key: string): { index: number; field: AgentField } | undefined {
  const match = /^agent\.(\d+)\.(\w+)$/.exec(key);
  return match ? { index: Number(match[1]), field: match[2] as AgentField } : undefined;
}
