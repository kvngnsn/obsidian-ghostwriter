import type { EditorView } from '@codemirror/view';
import { MarkdownView, Notice, Plugin, type TFile } from 'obsidian';
import { createYami, type ObsidianYami, type SessionIds, vaultRoot } from 'yami/obsidian';
import { ProfileAgents } from './agents.ts';
import type { DuetApi } from './api.ts';
import { Comments } from './comments/comments.ts';
import { ContributionLedger } from './contributions/ledger.ts';
import { ContributionLens } from './contributions/lens.ts';
import { enterTrigger } from './enter-trigger.ts';
import { LiveActivityTracker } from './live/activity.ts';
import { ExternalAgentBridge } from './live/bridge.ts';
import { LiveEditOverlay } from './live/editor-overlay.ts';
import { GitHubRepoDetector } from './live/github-badges.ts';
import { installAgentHooks } from './live/hook-installer.ts';
import { VaultMirrorIndex } from './live/mirror.ts';
import { SidebarHighlighter } from './live/sidebar.ts';
import { LiveStatusBar } from './live/status-bar.ts';
import { mentionTags, tagPostProcessor, type TagStyle } from './mention-tags.ts';
import { MentionAgents } from './mentions.ts';
import { displayName, type DuetSettings, DuetSettingTab, profileNamed, upgradeSettings } from './settings.ts';
import { SkillSuggest } from './skills/suggest.ts';
import { VaultSkills } from './skills/vault-skills.ts';

interface PluginData {
  settings: DuetSettings;
  sessions: SessionIds;
}

export default class DuetPlugin extends Plugin {
  declare settings: DuetSettings;
  yami!: ObsidianYami;
  agents!: ProfileAgents;
  mentions!: MentionAgents;
  ledger!: ContributionLedger;
  lens!: ContributionLens;
  comments!: Comments;
  vaultSkills!: VaultSkills;
  liveActivity!: LiveActivityTracker;
  liveOverlay!: LiveEditOverlay;
  mirrorIndex!: VaultMirrorIndex;
  githubDetector!: GitHubRepoDetector;
  sidebarHighlighter!: SidebarHighlighter;
  liveStatusBar!: LiveStatusBar;
  bridge!: ExternalAgentBridge;
  private settingTab!: DuetSettingTab;
  private stopActivityOverlaySync?: () => void;
  /** For other plugins: `app.plugins.getPlugin('duet')?.api`. */
  api!: DuetApi;
  private sessions: SessionIds = {};
  private lensButton!: HTMLElement;

  async onload(): Promise<void> {
    const data = ((await this.loadData()) ?? {}) as Partial<PluginData>;
    this.settings = upgradeSettings(data.settings);
    this.sessions = data.sessions ?? {};

    this.vaultSkills = new VaultSkills(this.app, {
      enabled: () => this.settings.vaultSkills,
      exclude: () => [this.settings.conversationFolder],
      onChange: () => this.vaultSkillsChanged(),
    });
    this.agents = new ProfileAgents(
      this.app,
      () => this.settings.profiles,
      (profile) => ({ key: this.vaultSkills.key, sdkOptions: this.vaultSkills.sdkOptions(profile) }),
    );
    // Duet does one thing, the conversations. The wiki is Yami Wiki's and threads is Yami Threads'; each
    // runs on its own Yami beside Duet, and keeps its own conversation notes by the note's `plugin`.
    this.yami = createYami(this, {
      agents: this.agents.entries(),
      conversationFolder: () => this.settings.conversationFolder,
      idleMinutes: () => this.settings.idleMinutes,
      animate: () => this.settings.animate,
      wikiModule: false,
      threads: false,
      commands: { sessions: false, wiki: false, modules: false },
      folderColors: false,
    });

    this.ledger = new ContributionLedger(this.app);
    this.ledger.install(this);
    this.yami.hub.observe(this.ledger);
    this.lens = new ContributionLens(this.app, this.ledger, () => this.settings.lens);
    this.ledger.onChange((path) => this.lens.refresh(path));

    this.liveActivity = new LiveActivityTracker({
      lingerMs: () => Math.max(0, this.settings.live.sidebarLingerSeconds) * 1000,
    });
    this.liveOverlay = new LiveEditOverlay(this.app, {
      enabled: () => this.settings.live.enabled && this.settings.live.editorHighlights,
      showDeletedInline: () => this.settings.live.showDeletedInline,
      highlightMs: () => Math.max(0, this.settings.live.highlightSeconds) * 1000,
      activity: this.liveActivity,
      onDocOpened: (path, text) => this.bridge?.recordDocOpened(path, text),
      onUserDocChange: (path, text) => this.bridge?.recordUserDocChange(path, text),
    });
    this.stopActivityOverlaySync = this.liveActivity.subscribe(() => this.liveOverlay.refreshBanners());
    const rootPath = vaultRoot(this.app);
    this.mirrorIndex = new VaultMirrorIndex(rootPath, this.app.vault.configDir);
    this.githubDetector = new GitHubRepoDetector(rootPath, this.mirrorIndex);
    this.sidebarHighlighter = new SidebarHighlighter(this.app, this.liveActivity, {
      showActivity: () => this.settings.live.enabled && this.settings.live.sidebarHighlights,
      showGitHubBadges: () => this.settings.live.githubBadges,
      githubDetector: this.githubDetector,
    });
    this.sidebarHighlighter.install(this);
    this.bridge = new ExternalAgentBridge(this.app, this.yami.hub, this.liveActivity, this.liveOverlay, {
      enabled: () => this.settings.live.enabled,
      port: () => this.settings.live.port,
      animate: () => this.settings.animate,
      watchUnhookedEdits: () => this.settings.live.watchUnhookedEdits,
      colors: () => this.settings.live.colors,
      mirror: this.mirrorIndex,
    });
    this.bridge.install(this);
    this.liveStatusBar = new LiveStatusBar(this, this.liveActivity, {
      onJump: () => void this.bridge.jumpToActiveEdit(),
      onClear: () => this.bridge.clearAll(),
    });

    this.registerEditorExtension([this.lens.extension(), this.liveOverlay.extension(), mentionTags(() => this.tagStyles())]);
    this.registerMarkdownPostProcessor(this.lens.postProcessor);
    this.registerMarkdownPostProcessor(tagPostProcessor(() => this.tagStyles()));

    const { conversations } = this.yami;
    this.api = {
      version: 2,
      newConversation: async ({ agent: name, ...options }) => {
        if ('profile' in options) throw new Error('Duet API version 2 renamed the option `profile` to `agent`.');
        const agent = name === undefined ? undefined : profileNamed(this.settings.profiles, name);
        if (name !== undefined && !agent) {
          throw new Error(`Duet has no agent named ${name}. Agents: ${this.settings.profiles.map((p) => p.name).join(', ')}.`);
        }
        return { path: (await conversations.start({ ...options, agent: agent?.name })).path };
      },
      conversationStatus: (path) => conversations.status(path),
      onTurnEnd: (path, callback) => conversations.onTurnEnd(path, callback),
    };

    this.comments = new Comments(this, () => this.mentions);
    this.comments.install();
    this.mentions = new MentionAgents(this.yami, {
      ids: this.sessions,
      save: (ids) => {
        this.sessions = ids;
        return this.persist();
      },
      profile: (name) => this.profile(name),
      comments: this.comments.store,
      skills: this.vaultSkills,
    });
    this.vaultSkills.install(this);
    this.registerEditorSuggest(new SkillSuggest(this.app, this.vaultSkills, () => this.settings.profiles));

    this.lensButton = this.addRibbonIcon('highlighter', 'Toggle contribution lens', () => void this.toggleLens());
    this.lensButton.addClass('duet-lens-toggle');
    this.lensButton.toggleClass('is-active', this.settings.lens);
    this.addCommand({
      id: 'toggle-lens',
      name: 'Toggle contribution lens',
      callback: () => void this.toggleLens(),
    });

    this.registerEditorExtension(
      enterTrigger(
        () => this.settings.profiles.map((profile) => profile.name),
        (name) => {
          const profile = this.profile(name);
          return profile ? displayName(profile) : name;
        },
        (mention) => {
          const profile = this.profile(mention.name);
          if (profile) void this.mentions.ask({ ...mention, profile });
        },
      ),
    );

    this.addCommand({
      id: 'forget-mentions',
      name: 'Forget the mention conversation in this note',
      checkCallback: (checking) => {
        const file = this.activeFile();
        if (!file) return false;
        if (!checking) {
          void this.mentions.forget(file).then(() => new Notice('The next mention in this note starts a new conversation.'));
        }
        return true;
      },
    });

    this.addCommand({
      id: 'jump-to-active-edit',
      name: 'Jump to active agent edit',
      callback: async () => {
        const jumped = await this.bridge.jumpToActiveEdit();
        if (!jumped) new Notice('No active or recent agent edits to jump to.');
      },
    });

    this.addCommand({
      id: 'clear-live-highlights',
      name: 'Clear live edit highlights and sidebar badges',
      callback: () => {
        this.bridge.clearAll();
      },
    });

    this.addCommand({
      id: 'toggle-live-deleted-inline',
      name: 'Toggle inline deleted text in live diffs',
      callback: async () => {
        this.settings.live.showDeletedInline = !this.settings.live.showDeletedInline;
        await this.saveSettings();
        new Notice(this.settings.live.showDeletedInline ? 'Showing inline deleted text in live diffs.' : 'Hiding inline deleted text in live diffs.');
      },
    });

    this.addCommand({
      id: 'install-agent-hooks',
      name: 'Install hooks for Antigravity, Claude Code, and Codex',
      callback: async () => {
        try {
          const report = await installAgentHooks();
          new Notice(`Installed Obsidian Ghostwriter hooks (${report.updated.length} agent configs updated).`);
        } catch (error) {
          new Notice(`Could not install agent hooks: ${(error as Error).message}`);
        }
      },
    });

    this.addCommand({
      id: 'refresh-mirror-and-badges',
      name: 'Refresh symlink mirror index and GitHub repo badges',
      callback: async () => {
        await this.bridge.refreshMirrorIndex();
        this.sidebarHighlighter.refresh();
        new Notice('Refreshed symlink mirror index and GitHub repo badges.');
      },
    });

    this.settingTab = new DuetSettingTab(this.app, this);
    this.addSettingTab(this.settingTab);
  }

  onunload(): void {
    this.stopActivityOverlaySync?.();
    this.liveStatusBar?.destroy();
    this.sidebarHighlighter?.destroy();
    this.liveActivity?.destroy();
    void this.bridge?.destroy();
    void this.ledger.flush();
    void this.comments.flush();
  }

  async saveSettings(): Promise<void> {
    await this.persist();
    this.applyAgents();
    this.comments.syncAgentCommands();
    this.comments.marks.refresh();
    this.refreshEditors();
    this.vaultSkills.refresh();
    this.liveOverlay.refreshSettings();
    this.sidebarHighlighter.refresh();
    await this.bridge.syncSettings();
  }

  /** The vault's skills or agents changed: the agents get new options, and the settings tab shows the list. */
  private vaultSkillsChanged(): void {
    this.applyAgents();
    if (this.settingTab.containerEl.isConnected) this.settingTab.update();
  }

  private applyAgents(): void {
    try {
      this.yami.setAgents(this.agents.entries());
    } catch (error) {
      new Notice(`Duet could not apply the agents: ${(error as Error).message}`);
    }
  }

  async toggleLens(): Promise<void> {
    this.settings.lens = !this.settings.lens;
    this.lensButton.toggleClass('is-active', this.settings.lens);
    this.lens.refresh();
    await this.persist();
  }

  private tagStyles(): TagStyle[] {
    return this.settings.profiles.map((profile) => ({ name: profile.name, color: profile.color }));
  }

  /** Lets editor extensions see changed settings, such as a new agent tag. */
  private refreshEditors(): void {
    this.app.workspace.iterateAllLeaves((leaf) => {
      if (leaf.view instanceof MarkdownView) (leaf.view.editor as unknown as { cm?: EditorView }).cm?.dispatch({});
    });
  }

  private persist(): Promise<void> {
    return this.saveData({ settings: this.settings, sessions: this.sessions } satisfies PluginData);
  }

  private profile(name: string) {
    return profileNamed(this.settings.profiles, name);
  }

  private activeFile(): TFile | undefined {
    return this.app.workspace.getActiveViewOfType(MarkdownView)?.file ?? undefined;
  }
}
