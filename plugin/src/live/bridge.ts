import path from 'node:path';
import { type App, MarkdownView, type Plugin, TFile } from 'obsidian';
import { deltaOps, diffOps, normalizeNewlines } from 'yami/document';
import { AgentPeer, type CollabHub, DISK_ORIGIN, type DiskWriter, type HubObserver, type NoteChange, type SharedNote, vaultRoot } from 'yami/obsidian';
import type * as Y from 'yjs';
import type { LiveActivityTracker } from './activity.ts';
import { hunksFromOps, locatePreviewRange } from './diff-state.ts';
import type { LiveEditOverlay } from './editor-overlay.ts';
import { InternalWriteTracker } from './internal-writes.ts';
import type { VaultMirrorIndex } from './mirror.ts';
import {
  type AgentColorOverrides,
  extractHookEvents,
  isIgnoredVaultPath,
  type LiveAgentMeta,
  type LiveEventPayload,
  normalizeAgent,
  resolveVaultPath,
} from './protocol.ts';
import { LiveBridgeServer } from './server.ts';

export interface ExternalBridgeOptions {
  enabled: () => boolean;
  port: () => number;
  animate: () => boolean;
  watchUnhookedEdits: () => boolean;
  colors: () => AgentColorOverrides;
  mirror?: VaultMirrorIndex;
}

const CARET_LINGER_MS = 2_800;
const WRITER_RELEASE_MS = 3_000;
const SHELL_ATTRIBUTION_MS = 12_000;

class ExternalAgentWriter implements DiskWriter {
  readonly peers = new Map<SharedNote, AgentPeer>();
  readonly paths = new Set<string>();
  readonly activeCalls = new Set<string>();
  stopWriter: (() => void) | undefined;
  releaseTimer: number | undefined;
  private readonly hideTimers = new Map<SharedNote, number>();

  constructor(
    public agent: LiveAgentMeta,
    private readonly animate: () => boolean,
  ) {}

  get name(): string {
    return this.agent.name;
  }

  writes(notePath: string): boolean {
    return this.paths.has(notePath);
  }

  peer(note: SharedNote): AgentPeer {
    let existing = this.peers.get(note);
    if (!existing) {
      existing = new AgentPeer(note, { name: this.agent.name, color: this.agent.color }, this.animate);
      this.peers.set(note, existing);
    }
    return existing;
  }

  cancelRelease(): void {
    if (this.releaseTimer !== undefined) {
      window.clearTimeout(this.releaseTimer);
      this.releaseTimer = undefined;
    }
  }

  cancelHideCursor(note: SharedNote): void {
    const timer = this.hideTimers.get(note);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      this.hideTimers.delete(note);
    }
  }

  scheduleHideCursor(note: SharedNote, delay = CARET_LINGER_MS): void {
    this.cancelHideCursor(note);
    const timer = window.setTimeout(() => {
      this.hideTimers.delete(note);
      const peer = this.peers.get(note);
      if (!peer) return;
      peer.setStatus(undefined);
      peer.hideCursor();
    }, delay);
    this.hideTimers.set(note, timer);
  }

  detachFromHub(): void {
    this.paths.clear();
    this.stopWriter?.();
    this.stopWriter = undefined;
  }

  dispose(): void {
    this.cancelRelease();
    for (const timer of this.hideTimers.values()) window.clearTimeout(timer);
    this.hideTimers.clear();
    for (const peer of this.peers.values()) peer.dispose();
    this.peers.clear();
    this.paths.clear();
    this.activeCalls.clear();
    this.stopWriter?.();
    this.stopWriter = undefined;
  }
}

interface ShellSessionHint {
  agent: LiveAgentMeta;
  cwd?: string;
  updatedAt: number;
  active: boolean;
}

/**
 * Connects external terminal/IDE agents (Antigravity `agy`, Claude Code, Codex) AND built-in
 * agents into one unified live presence pipeline across both direct vaults and symlink-mirror vaults.
 */
export class ExternalAgentBridge implements HubObserver {
  private readonly server: LiveBridgeServer;
  private readonly writers = new Map<string, ExternalAgentWriter>();
  private readonly shellSessions = new Map<string, ShellSessionHint>();
  /** Last known normalized text of notes, updated on open, user edits, and handled disk merges. */
  private readonly snapshots = new Map<string, string>();
  private readonly internalWrites = new InternalWriteTracker();
  private readonly vaultPath: string;
  private stopHubObserver: (() => void) | undefined;
  private stopVaultHooks: (() => void) | undefined;
  private runningPort: number | undefined;
  private readyAt = 0;

  constructor(
    private readonly app: App,
    private readonly hub: CollabHub,
    private readonly activity: LiveActivityTracker,
    private readonly overlay: LiveEditOverlay,
    private readonly options: ExternalBridgeOptions,
  ) {
    this.vaultPath = vaultRoot(this.app);
    this.server = new LiveBridgeServer({
      vaultPath: this.vaultPath,
      getMirrorRoots: () => this.options.mirror?.mirrorRoots ?? [],
      onEvent: (payload, hintAgent) => this.handleIncoming(payload, hintAgent),
      getSummary: () => {
        const items = this.activity.all();
        return {
          activeFiles: items.filter((item) => item.phase === 'editing').map((item) => item.path),
          recentFiles: items.filter((item) => item.phase === 'recent').map((item) => item.path),
        };
      },
    });
  }

  get port(): number | undefined {
    return this.server.port;
  }

  get listening(): boolean {
    return this.server.listening;
  }

  install(plugin: Plugin): void {
    this.readyAt = Date.now();
    this.stopHubObserver = this.hub.observe(this);
    this.stopVaultHooks = this.internalWrites.installVaultHooks(this.app.vault);

    // Captures every local editor mutation (Enter auto-list, Tab indent, Cmd+B/I, checkboxes, QuickAdd, autocorrect).
    plugin.registerEvent(
      this.app.workspace.on('editor-change', (editor, info) => {
        const filePath = info.file?.path;
        if (!filePath || this.overlay.isApplyingExternal) return;
        const normalized = normalizeNewlines(editor.getValue());
        this.snapshots.set(filePath, normalized);
        this.internalWrites.recordModify(filePath, normalized);
      }),
    );

    plugin.registerEvent(
      this.app.vault.on('modify', (file) => {
        if (file instanceof TFile) void this.onVaultModify(file);
      }),
    );
    plugin.registerEvent(
      this.app.vault.on('create', (file) => {
        if (file instanceof TFile) void this.onVaultCreate(file);
      }),
    );
    plugin.registerEvent(
      this.app.vault.on('rename', (file, oldPath) => {
        if (!(file instanceof TFile)) return;
        const snap = this.snapshots.get(oldPath);
        if (snap !== undefined) {
          this.snapshots.delete(oldPath);
          this.snapshots.set(file.path, snap);
        }
        this.internalWrites.rename(oldPath, file.path);
        this.activity.rename(oldPath, file.path);
      }),
    );
    plugin.registerEvent(
      this.app.vault.on('delete', (file) => {
        if (!(file instanceof TFile)) return;
        this.snapshots.delete(file.path);
        this.internalWrites.remove(file.path);
        this.activity.remove(file.path);
      }),
    );

    if (this.options.enabled()) {
      void this.startWithMirror();
    }
  }

  async syncSettings(): Promise<void> {
    if (!this.options.enabled()) {
      await this.stopServer();
      return;
    }
    const desired = this.options.port();
    if (!this.server.listening || (desired !== 0 && this.runningPort !== desired)) {
      await this.startWithMirror();
    }
  }

  async refreshMirrorIndex(): Promise<void> {
    if (!this.options.mirror) return;
    await this.options.mirror.refresh();
    await this.server.refreshRegistration();
  }

  async destroy(): Promise<void> {
    this.stopVaultHooks?.();
    this.stopVaultHooks = undefined;
    this.stopHubObserver?.();
    this.stopHubObserver = undefined;
    for (const writer of this.writers.values()) writer.dispose();
    this.writers.clear();
    this.shellSessions.clear();
    this.snapshots.clear();
    this.internalWrites.clear();
    await this.stopServer();
  }

  recordDocOpened(notePath: string, docText: string): void {
    this.snapshots.set(notePath, normalizeNewlines(docText));
  }

  recordUserDocChange(notePath: string, docText: string): void {
    const normalized = normalizeNewlines(docText);
    this.snapshots.set(notePath, normalized);
    this.internalWrites.recordModify(notePath, normalized);
  }

  async jumpToActiveEdit(): Promise<boolean> {
    const items = this.activity.all();
    const target = items[0];
    if (!target) return false;
    const file = this.app.vault.getFileByPath(target.path);
    if (!file) return false;

    const existing = this.app.workspace
      .getLeavesOfType('markdown')
      .find((leaf) => leaf.view instanceof MarkdownView && leaf.view.file?.path === file.path);
    const leaf = existing ?? this.app.workspace.getLeaf(false);
    await leaf.openFile(file);
    this.app.workspace.setActiveLeaf(leaf, { focus: true });
    if (target.lastOffset !== undefined) {
      window.setTimeout(() => this.overlay.scrollTo(file.path, target.lastOffset!), 40);
    }
    return true;
  }

  clearAll(): void {
    this.overlay.clear();
    this.activity.clear(true);
  }

  // --- HubObserver ---

  shared(note: SharedNote): () => void {
    let text = note.content;
    this.snapshots.set(note.path, text);
    const onTextChange = (event: Y.YTextEvent, tr: Y.Transaction) => {
      const before = text;
      text = note.content;
      if (tr.origin !== DISK_ORIGIN) return;
      if (!this.options.enabled() || !this.options.watchUnhookedEdits()) return;
      if (this.internalWrites.consumeModify(note.path, text)) return;
      const ops = deltaOps(event.delta);
      if (!ops.length) return;
      const agent = this.recentShellAgent() ?? normalizeAgent('external', this.options.colors());
      const { hunks, stats } = hunksFromOps(before, ops, agent);
      this.overlay.recordHunks(note.path, hunks, {
        pos: stats.lastOffset,
        agent,
        status: 'Edited',
      });
      this.activity.recordEdit(note.path, agent, {
        addedChars: stats.addedChars,
        removedChars: stats.removedChars,
        lastOffset: stats.lastOffset,
      });
    };
    note.text.observe(onTextChange);
    return () => {
      note.text.unobserve(onTextChange);
      this.snapshots.set(note.path, note.content);
    };
  }

  created(file: TFile, text: string, writer: DiskWriter): void {
    this.snapshots.set(file.path, normalizeNewlines(text));
    const agent = this.metaForHubAgent(writer.name);
    this.activity.recordEdit(file.path, agent, {
      addedChars: text.length,
      removedChars: 0,
      lastOffset: 0,
      status: 'Created',
    });
    if (text.length > 0) {
      const { hunks } = hunksFromOps('', [{ from: 0, to: 0, insert: text }], agent);
      this.overlay.recordHunks(file.path, hunks);
    }
  }

  changed({ note, path: notePath, ops, before, agent: hubAgent }: NoteChange): void {
    this.snapshots.set(notePath, note.content);
    if (!hubAgent || !ops.length) return;
    const meta = this.metaForHubAgent(hubAgent.name, hubAgent.color);
    const { hunks, stats } = hunksFromOps(before, ops, meta);
    this.overlay.recordHunks(notePath, hunks);
    this.activity.recordEdit(notePath, meta, {
      addedChars: stats.addedChars,
      removedChars: stats.removedChars,
      lastOffset: stats.lastOffset,
    });
  }

  // --- External HTTP hook ingestion ---

  async handleIncoming(rawPayload: unknown, hintAgent?: string): Promise<{ matched: boolean; paths: string[] }> {
    if (!this.options.enabled()) return { matched: false, paths: [] };
    const events = extractHookEvents(rawPayload, hintAgent);
    const matchedPaths = new Set<string>();
    let matchedAny = false;

    for (const event of events) {
      const result = await this.processEvent(event);
      if (result.matched) matchedAny = true;
      for (const p of result.paths) matchedPaths.add(p);
    }

    return { matched: matchedAny, paths: [...matchedPaths] };
  }

  private async resolvePathsForEvent(event: LiveEventPayload, autoLink: boolean): Promise<string[]> {
    const rawPaths = [
      ...(event.filePath ? [event.filePath] : []),
      ...(event.filePaths ?? []),
    ];
    const resolved = new Set<string>();
    for (const raw of rawPaths) {
      const direct = resolveVaultPath(raw, this.vaultPath, event.cwd, this.app.vault.configDir);
      if (direct) {
        resolved.add(direct);
        continue;
      }
      if (this.options.mirror) {
        const mirrored = await this.options.mirror.resolveExternalPath(raw, event.cwd, { autoLink });
        if (mirrored) resolved.add(mirrored);
      }
    }
    return [...resolved];
  }

  private async processEvent(event: LiveEventPayload): Promise<{ matched: boolean; paths: string[] }> {
    const agent = normalizeAgent(event.agent, this.options.colors(), {
      name: event.agentName,
      color: event.color,
    });
    const sessionKey = `${agent.id}:${event.sessionId ?? 'default'}`;

    if (event.event === 'session_stop') {
      this.activity.stopSession(event.sessionId, agent.id);
      this.shellSessions.delete(sessionKey);
      const writer = this.writers.get(sessionKey);
      if (writer) {
        writer.activeCalls.clear();
        writer.detachFromHub();
        this.scheduleWriterRelease(sessionKey, writer, CARET_LINGER_MS);
      }
      return { matched: true, paths: [] };
    }

    const resolvedPaths = await this.resolvePathsForEvent(event, event.event === 'edit_end');

    // Workspace-level command event (e.g. Bash / run_command with no explicit file path).
    if (!resolvedPaths.length) {
      const inWorkspace = !event.cwd || this.isPathRelatedToVault(event.cwd);
      if (!inWorkspace) return { matched: false, paths: [] };
      if (event.event === 'edit_start' || event.event === 'heartbeat') {
        this.shellSessions.set(sessionKey, { agent, cwd: event.cwd, updatedAt: Date.now(), active: true });
      } else if (event.event === 'edit_end') {
        this.shellSessions.set(sessionKey, { agent, cwd: event.cwd, updatedAt: Date.now(), active: false });
      }
      return { matched: true, paths: [] };
    }

    if (event.event === 'edit_start' || event.event === 'heartbeat') {
      const writer = this.ensureWriter(sessionKey, agent);
      writer.cancelRelease();
      for (const relPath of resolvedPaths) {
        writer.paths.add(relPath);
        if (event.callId) writer.activeCalls.add(`${event.callId}:${relPath}`);
      }
      if (!writer.stopWriter) {
        writer.stopWriter = this.hub.addWriter(writer);
      }

      const mdPaths = resolvedPaths.filter((p) => p.endsWith('.md'));
      if (mdPaths.length) {
        await this.hub.prepare(writer, mdPaths);
      }

      for (const relPath of resolvedPaths) {
        let offset: number | undefined;
        const note = this.hub.get(relPath);
        if (note) {
          writer.cancelHideCursor(note);
          const peer = writer.peer(note);
          peer.beginTurn();
          peer.setStatus(event.status ?? 'Editing…');
          const previewRange = locatePreviewRange(note.content, event.preview);
          if (previewRange) {
            offset = previewRange.from;
            peer.setCursor(note.relative(previewRange.from), note.relative(previewRange.to));
          } else {
            offset = 0;
            peer.setCursor(note.relative(0));
          }
        }
        this.activity.startEdit(relPath, agent, {
          callId: event.callId,
          sessionId: event.sessionId,
          tool: event.tool,
          status: event.status ?? 'Editing…',
          lastOffset: offset,
        });
      }
      return { matched: true, paths: resolvedPaths };
    }

    if (event.event === 'edit_end') {
      const writer = this.writers.get(sessionKey);
      for (const relPath of resolvedPaths) {
        const hadActiveCall = this.activity.get(relPath)?.phase === 'editing';
        const note = this.hub.get(relPath);
        if (note) {
          await note.checkDisk();
          writer?.scheduleHideCursor(note);
          this.activity.finishEdit(relPath, agent, {
            callId: event.callId,
            sessionId: event.sessionId,
          });
        } else if (relPath.endsWith('.md')) {
          const file = this.app.vault.getFileByPath(relPath);
          if (file) {
            await this.handleExternalMarkdownFile(file, agent);
            if (hadActiveCall) {
              this.activity.finishEdit(relPath, agent, {
                callId: event.callId,
                sessionId: event.sessionId,
              });
            }
          } else {
            // Newly auto-linked file not yet indexed by Obsidian: pulse sidebar immediately.
            this.activity.recordEdit(relPath, agent, { status: 'Edited' });
          }
        } else {
          if (hadActiveCall) {
            this.activity.finishEdit(relPath, agent, { callId: event.callId, sessionId: event.sessionId });
          } else {
            this.activity.recordEdit(relPath, agent, { status: 'Edited' });
          }
        }

        if (writer) {
          if (event.callId) {
            writer.activeCalls.delete(`${event.callId}:${relPath}`);
          } else {
            for (const key of [...writer.activeCalls]) {
              if (key.endsWith(`:${relPath}`)) writer.activeCalls.delete(key);
            }
          }
        }
      }

      if (writer && writer.activeCalls.size === 0) {
        writer.detachFromHub();
        this.scheduleWriterRelease(sessionKey, writer, WRITER_RELEASE_MS);
      }
      return { matched: true, paths: resolvedPaths };
    }

    return { matched: false, paths: [] };
  }

  // --- Fallback watcher ---

  private async onVaultModify(file: TFile): Promise<void> {
    if (!this.options.enabled() || !this.options.watchUnhookedEdits()) return;
    if (isIgnoredVaultPath(file.path, this.app.vault.configDir)) return;
    if (this.hub.get(file.path)) return;

    const shellAgent = this.recentShellAgent();
    if (file.extension !== 'md') {
      if (shellAgent) this.activity.recordEdit(file.path, shellAgent, { status: 'Modified' });
      return;
    }

    await this.handleExternalMarkdownFile(file, shellAgent);
  }

  private async onVaultCreate(file: TFile): Promise<void> {
    if (!this.options.enabled() || !this.options.watchUnhookedEdits()) return;
    if (Date.now() - this.readyAt < 2_500) return;
    if (isIgnoredVaultPath(file.path, this.app.vault.configDir)) return;
    if (this.hub.get(file.path)) return;

    const shellAgent = this.recentShellAgent();
    if (file.extension === 'md') {
      const diskText = normalizeNewlines(await this.app.vault.adapter.read(file.path).catch(() => ''));
      this.snapshots.set(file.path, diskText);
      if (!shellAgent && this.internalWrites.consumeCreate(file.path, diskText)) return;
      if (!diskText && !shellAgent) return;
      const agent = shellAgent ?? normalizeAgent('external', this.options.colors());
      this.activity.recordEdit(file.path, agent, { addedChars: diskText.length, removedChars: 0, lastOffset: 0, status: 'Created' });
      if (diskText) {
        const { hunks } = hunksFromOps('', [{ from: 0, to: 0, insert: diskText }], agent);
        this.overlay.recordHunks(file.path, hunks);
      }
      return;
    }

    if (shellAgent) {
      this.activity.recordEdit(file.path, shellAgent, { status: 'Created' });
    }
  }

  private async handleExternalMarkdownFile(file: TFile, explicitAgent?: LiveAgentMeta): Promise<void> {
    const diskText = normalizeNewlines(await this.app.vault.adapter.read(file.path).catch(() => ''));

    // Never misattribute Obsidian's own internal saves (editor auto-save, formatting, checkboxes,
    // Properties panel, QuickAdd, automatic link updates) as an external edit.
    if (!explicitAgent && this.internalWrites.consumeModify(file.path, diskText)) {
      this.snapshots.set(file.path, diskText);
      return;
    }

    const prevText = this.snapshots.get(file.path);

    if (prevText === undefined) {
      this.snapshots.set(file.path, diskText);
      const openText = this.overlay.openEditorText(file.path);
      if (openText !== undefined && normalizeNewlines(openText) === diskText) {
        if (explicitAgent) {
          this.activity.recordEdit(file.path, explicitAgent, { addedChars: diskText.length, lastOffset: 0, status: 'Edited' });
        }
        return;
      }
      const agent = explicitAgent ?? normalizeAgent('external', this.options.colors());
      this.activity.recordEdit(file.path, agent, { addedChars: diskText.length, lastOffset: 0, status: 'Edited' });
      return;
    }

    if (prevText === diskText) {
      // If FSEvents fired just before PostToolUse (e.g. Antigravity), upgrade attribution to the named agent.
      if (explicitAgent) {
        this.overlay.reattributeRecent(file.path, explicitAgent);
        this.activity.recordEdit(file.path, explicitAgent, { status: 'Edited' });
      }
      return;
    }

    const ops = diffOps(prevText, diskText);
    this.snapshots.set(file.path, diskText);
    if (!ops.length) return;

    this.overlay.applyExternalText(file.path, ops, prevText);

    const agent = explicitAgent ?? normalizeAgent('external', this.options.colors());
    const { hunks, stats } = hunksFromOps(prevText, ops, agent);
    this.overlay.recordHunks(file.path, hunks, {
      pos: stats.lastOffset,
      agent,
      status: 'Edited',
    });
    this.activity.recordEdit(file.path, agent, {
      addedChars: stats.addedChars,
      removedChars: stats.removedChars,
      lastOffset: stats.lastOffset,
    });
  }

  // --- Helpers ---

  private ensureWriter(sessionKey: string, agent: LiveAgentMeta): ExternalAgentWriter {
    let writer = this.writers.get(sessionKey);
    if (!writer) {
      writer = new ExternalAgentWriter(agent, this.options.animate);
      this.writers.set(sessionKey, writer);
    } else {
      writer.agent = agent;
    }
    return writer;
  }

  private scheduleWriterRelease(sessionKey: string, writer: ExternalAgentWriter, delayMs: number): void {
    writer.cancelRelease();
    writer.releaseTimer = window.setTimeout(() => {
      if (writer.activeCalls.size > 0) return;
      this.writers.delete(sessionKey);
      writer.dispose();
    }, delayMs);
  }

  private recentShellAgent(): LiveAgentMeta | undefined {
    const now = Date.now();
    let best: ShellSessionHint | undefined;
    for (const [key, hint] of [...this.shellSessions]) {
      const staleLimit = hint.active ? 90_000 : SHELL_ATTRIBUTION_MS;
      if (now - hint.updatedAt > staleLimit) {
        this.shellSessions.delete(key);
        continue;
      }
      if (!best || hint.updatedAt > best.updatedAt) best = hint;
    }
    return best?.agent;
  }

  private metaForHubAgent(name: string, color?: string): LiveAgentMeta {
    return normalizeAgent(name, this.options.colors(), { name, color });
  }

  private isPathRelatedToVault(candidate: string): boolean {
    const roots = [this.vaultPath, ...(this.options.mirror?.mirrorRoots ?? [])];
    const resolved = path.resolve(candidate);
    for (const root of roots) {
      const r = path.resolve(root);
      if (resolved === r) return true;
      const relFromRoot = path.relative(r, resolved);
      if (relFromRoot && !relFromRoot.startsWith('..') && !path.isAbsolute(relFromRoot)) return true;
      const relFromCandidate = path.relative(resolved, r);
      if (relFromCandidate && !relFromCandidate.startsWith('..') && !path.isAbsolute(relFromCandidate)) return true;
    }
    return false;
  }

  private async startWithMirror(): Promise<void> {
    if (this.options.mirror) {
      await this.options.mirror.refresh().catch(() => undefined);
    }
    const desired = this.options.port();
    try {
      await this.server.start(desired);
      this.runningPort = desired;
    } catch (error) {
      console.error('Obsidian Ghostwriter: failed to start local bridge server', error);
    }
  }

  private async stopServer(): Promise<void> {
    this.runningPort = undefined;
    await this.server.stop();
  }
}
