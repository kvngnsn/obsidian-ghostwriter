import { type Extension, RangeSetBuilder, StateEffect, StateField } from '@codemirror/state';
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate, WidgetType } from '@codemirror/view';
import { type App, editorInfoField, MarkdownView } from 'obsidian';
import { formatAge, formatDeletedPreview, type LiveHunk, mergeLiveHunks } from './diff-state.ts';
import type { LiveActivityTracker } from './activity.ts';
import type { LiveAgentMeta } from './protocol.ts';

export interface LiveOverlayOptions {
  enabled: () => boolean;
  showDeletedInline: () => boolean;
  highlightMs: () => number;
  activity: LiveActivityTracker;
  onUserDocChange?: (path: string, docText: string) => void;
  onDocOpened?: (path: string, docText: string) => void;
}

interface OverlayState {
  hunks: LiveHunk[];
  caret?: { pos: number; agent: LiveAgentMeta; status?: string; at: number };
  now: number;
  showDeleted: boolean;
  highlightMs: number;
}

const FADE_WINDOW_MS = 3_000;
const FALLBACK_CARET_MS = 4_500;
const TICK_MS = 1_000;

const pushHunksEffect = StateEffect.define<{ hunks: LiveHunk[]; caret?: { pos: number; agent: LiveAgentMeta; status?: string } }>();
const reattributeEffect = StateEffect.define<{ agent: LiveAgentMeta; since: number }>();
const clearHunksEffect = StateEffect.define<void>();
const tickEffect = StateEffect.define<{ now: number; showDeleted: boolean; highlightMs: number }>();

class DeletedGhostWidget extends WidgetType {
  constructor(
    private readonly preview: string,
    private readonly fullText: string,
    private readonly agent: LiveAgentMeta,
    private readonly fading: boolean,
  ) {
    super();
  }

  eq(other: DeletedGhostWidget): boolean {
    return (
      other.preview === this.preview &&
      other.agent.color === this.agent.color &&
      other.agent.name === this.agent.name &&
      other.fading === this.fading
    );
  }

  toDOM(): HTMLElement {
    const el = createSpan({
      cls: this.fading ? 'duet-live-deleted is-fading' : 'duet-live-deleted',
      text: this.preview,
      attr: {
        'aria-label': `Removed by ${this.agent.name}: ${this.fullText.slice(0, 240)}`,
        title: `Removed by ${this.agent.name}:\n${this.fullText.slice(0, 400)}`,
      },
    });
    el.style.setProperty('--duet-live-agent', this.agent.color);
    return el;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

class InlineCaretWidget extends WidgetType {
  constructor(
    private readonly agent: LiveAgentMeta,
    private readonly status?: string,
  ) {
    super();
  }

  eq(other: InlineCaretWidget): boolean {
    return other.agent.name === this.agent.name && other.agent.color === this.agent.color && other.status === this.status;
  }

  toDOM(): HTMLElement {
    const wrap = createSpan({ cls: 'duet-live-inline-caret' });
    wrap.style.setProperty('--duet-live-agent', this.agent.color);
    wrap.createSpan({ cls: 'duet-live-inline-caret-bar' });
    wrap.createSpan({
      cls: 'duet-live-inline-caret-flag',
      text: this.status ? `${this.agent.name} · ${this.status}` : this.agent.name,
    });
    return wrap;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

function isUserTransaction(tr: ViewUpdate['transactions'][number]): boolean {
  return (
    tr.isUserEvent('input') ||
    tr.isUserEvent('delete') ||
    tr.isUserEvent('move') ||
    tr.isUserEvent('undo') ||
    tr.isUserEvent('redo')
  );
}

function buildDecorations(state: OverlayState, doc: EditorView['state']['doc']): DecorationSet {
  const { hunks, caret, now, showDeleted, highlightMs } = state;
  if (!hunks.length && !caret) return Decoration.none;

  const docLen = doc.length;
  const lineAgents = new Map<number, { agent: LiveAgentMeta; fading: boolean }>();
  const marks: Array<{ from: number; to: number; deco: Decoration }> = [];

  for (const hunk of hunks) {
    const age = now - hunk.at;
    if (highlightMs > 0 && age >= highlightMs) continue;
    const fading = highlightMs > 0 && age >= Math.max(0, highlightMs - FADE_WINDOW_MS);
    const from = Math.max(0, Math.min(hunk.from, docLen));
    const to = Math.max(from, Math.min(hunk.to, docLen));

    if (showDeleted && hunk.deletedText) {
      const preview = formatDeletedPreview(hunk.deletedText);
      if (preview) {
        marks.push({
          from,
          to: from,
          deco: Decoration.widget({
            widget: new DeletedGhostWidget(preview, hunk.deletedText, hunk.agent, fading),
            side: -1,
          }),
        });
      }
    }

    if (to > from) {
      marks.push({
        from,
        to,
        deco: Decoration.mark({
          class: fading ? 'duet-live-added is-fading' : 'duet-live-added',
          attributes: {
            style: `--duet-live-agent: ${hunk.agent.color}`,
            'aria-label': `Edited by ${hunk.agent.name} · ${formatAge(hunk.at, now)}`,
          },
        }),
      });
    }

    // Track lines touched by this hunk for the crisp left-edge accent bar (never bleed onto trailing blank lines).
    const startLine = doc.lineAt(from).number;
    let visualEnd = to;
    while (visualEnd > from && doc.sliceString(visualEnd - 1, visualEnd) === '\n') {
      visualEnd--;
    }
    const endPos = visualEnd > from ? visualEnd - 1 : from;
    const endLine = doc.lineAt(endPos).number;
    for (let lineNo = startLine; lineNo <= endLine; lineNo++) {
      lineAgents.set(lineNo, { agent: hunk.agent, fading });
    }
  }

  for (const [lineNo, info] of lineAgents) {
    const line = doc.line(lineNo);
    marks.push({
      from: line.from,
      to: line.from,
      deco: Decoration.line({
        class: info.fading ? 'duet-live-line is-fading' : 'duet-live-line',
        attributes: { style: `--duet-live-agent: ${info.agent.color}` },
      }),
    });
  }

  if (caret && now - caret.at < FALLBACK_CARET_MS) {
    const pos = Math.max(0, Math.min(caret.pos, docLen));
    marks.push({
      from: pos,
      to: pos,
      deco: Decoration.widget({
        widget: new InlineCaretWidget(caret.agent, caret.status),
        side: 1,
      }),
    });
  }

  if (!marks.length) return Decoration.none;
  return Decoration.set(
    marks.map((entry) => entry.deco.range(entry.from, entry.to)),
    true,
  );
}

const overlayStateField = StateField.define<OverlayState>({
  create: () => ({ hunks: [], now: Date.now(), showDeleted: true, highlightMs: 45_000 }),
  update(state, tr) {
    let hunks = state.hunks;
    let caret = state.caret;
    let now = state.now;
    let showDeleted = state.showDeleted;
    let highlightMs = state.highlightMs;
    let changed = false;

    if (tr.docChanged && (hunks.length || caret)) {
      const userEdited = isUserTransaction(tr);
      hunks = hunks
        .map((hunk) => {
          // Keep deleted-text ghosts anchored BEFORE animated replacement typing (`assoc = -1`),
          // while user insertions at the start boundary push marks forward cleanly.
          const fromAssoc = !userEdited && hunk.deletedText ? -1 : 1;
          const from = tr.changes.mapPos(hunk.from, fromAssoc);
          const to = tr.changes.mapPos(hunk.to, -1);
          const deletedText = userEdited && from !== hunk.from ? '' : hunk.deletedText;
          return { ...hunk, from, to: Math.max(from, to), deletedText };
        })
        .filter((hunk) => hunk.to > hunk.from || hunk.deletedText.length > 0);
      if (caret) {
        caret = { ...caret, pos: tr.changes.mapPos(caret.pos, 1) };
      }
      changed = true;
    }

    for (const effect of tr.effects) {
      if (effect.is(pushHunksEffect)) {
        const currentNow = Date.now();
        hunks = mergeLiveHunks(hunks, effect.value.hunks);
        if (effect.value.caret) {
          caret = { ...effect.value.caret, at: currentNow };
        }
        now = currentNow;
        changed = true;
      } else if (effect.is(reattributeEffect)) {
        const { agent, since } = effect.value;
        hunks = hunks.map((hunk) =>
          hunk.agent.id === 'external' && hunk.at >= since ? { ...hunk, agent } : hunk,
        );
        if (caret && caret.agent.id === 'external' && caret.at >= since) {
          caret = { ...caret, agent };
        }
        changed = true;
      } else if (effect.is(clearHunksEffect)) {
        hunks = [];
        caret = undefined;
        changed = true;
      } else if (effect.is(tickEffect)) {
        now = effect.value.now;
        showDeleted = effect.value.showDeleted;
        highlightMs = effect.value.highlightMs;
        hunks = highlightMs > 0 ? hunks.filter((hunk) => now - hunk.at < highlightMs) : [];
        if (caret && now - caret.at >= FALLBACK_CARET_MS) caret = undefined;
        changed = true;
      }
    }

    return changed ? { hunks, caret, now, showDeleted, highlightMs } : state;
  },
  provide: (field) => EditorView.decorations.from(field, (state) => {
    // Recomputed via facet inside ViewPlugin; keep empty fallback here if doc is unavailable.
    return state.hunks.length === 0 && !state.caret ? Decoration.none : Decoration.none;
  }),
});

/**
 * Separate decoration StateField kept in lockstep with `overlayStateField` so we have `tr.state.doc`
 * available synchronously during state updates without causing recursive measurement loops.
 */
const overlayDecoField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(prev, tr) {
    const nextState = tr.state.field(overlayStateField);
    const prevState = tr.startState.field(overlayStateField);
    if (!tr.docChanged && nextState === prevState) return prev;
    if (!nextState.hunks.length && !nextState.caret) return Decoration.none;
    return buildDecorations(nextState, tr.state.doc);
  },
  provide: (field) => EditorView.decorations.from(field),
});

/**
 * Manages Google Docs-style live diff highlights, inline deleted text pills, line accent bars,
 * and the floating top-right agent banner across all open Obsidian markdown editors.
 */
export class LiveEditOverlay {
  private readonly views = new Set<LiveOverlayView>();
  /** Pending hunks buffered briefly if a file is opened right after an edit. */
  private readonly recentByPath = new Map<string, { hunks: LiveHunk[]; caret?: { pos: number; agent: LiveAgentMeta; status?: string }; at: number }>();
  private applyingExternalDepth = 0;

  constructor(
    private readonly app: App,
    readonly options: LiveOverlayOptions,
  ) {}

  get isApplyingExternal(): boolean {
    return this.applyingExternalDepth > 0;
  }

  extension(): Extension {
    return [
      overlayStateField,
      overlayDecoField,
      ViewPlugin.define((view) => new LiveOverlayView(view, this)),
    ];
  }

  /** Pushes live diff hunks (and optional fallback caret) to every open editor showing `path`. */
  recordHunks(path: string, hunks: LiveHunk[], caret?: { pos: number; agent: LiveAgentMeta; status?: string }): void {
    if (!this.options.enabled() || !hunks.length) return;
    const now = Date.now();
    const existing = this.recentByPath.get(path);
    const merged = existing && now - existing.at < this.options.highlightMs() ? mergeLiveHunks(existing.hunks, hunks) : mergeLiveHunks([], hunks);
    this.recentByPath.set(path, { hunks: merged, caret, at: now });

    // Defer CM6 dispatch by a microtask so Yjs/EditorBinding finishes applying doc text changes first.
    queueMicrotask(() => {
      for (const view of this.views) {
        if (view.path === path) {
          view.push(hunks, caret);
        }
      }
    });
  }

  /** Upgrades recent generic `external` highlights to a named agent when PostToolUse arrives after FSEvents. */
  reattributeRecent(path: string, agent: LiveAgentMeta, windowMs = 5_000): void {
    const since = Date.now() - windowMs;
    const buffered = this.recentByPath.get(path);
    if (buffered) {
      buffered.hunks = buffered.hunks.map((hunk) =>
        hunk.agent.id === 'external' && hunk.at >= since ? { ...hunk, agent } : hunk,
      );
      if (buffered.caret && buffered.caret.agent.id === 'external') {
        buffered.caret = { ...buffered.caret, agent };
      }
    }
    queueMicrotask(() => {
      for (const view of this.views) {
        if (view.path === path) view.reattribute(agent, since);
      }
    });
  }

  /** Clears highlights in one note or across all open notes. */
  clear(path?: string): void {
    if (path) {
      this.recentByPath.delete(path);
    } else {
      this.recentByPath.clear();
    }
    for (const view of this.views) {
      if (!path || view.path === path) view.clear();
    }
  }

  /** Re-syncs settings (e.g. deleted-inline toggle or highlight duration) across all open editors. */
  refreshSettings(): void {
    for (const view of this.views) view.tick();
  }

  /** Refreshes the floating agent banner in every open editor (e.g. when activity state changes). */
  refreshBanners(): void {
    for (const view of this.views) view.updateBanner();
  }

  /** Scrolls the active editor showing `path` to `offset`. */
  scrollTo(path: string, offset: number): void {
    for (const view of this.views) {
      if (view.path === path) {
        view.scrollTo(offset);
        return;
      }
    }
  }

  /** Returns buffered hunks for a newly opened note if they are still within the highlight window. */
  consumeRecent(path: string): { hunks: LiveHunk[]; caret?: { pos: number; agent: LiveAgentMeta; status?: string } } | undefined {
    const entry = this.recentByPath.get(path);
    if (!entry) return undefined;
    const ms = this.options.highlightMs();
    if (ms <= 0 || Date.now() - entry.at >= ms) {
      this.recentByPath.delete(path);
      return undefined;
    }
    return { hunks: entry.hunks, caret: entry.caret };
  }

  attach(view: LiveOverlayView): void {
    this.views.add(view);
  }

  detach(view: LiveOverlayView): void {
    this.views.delete(view);
  }

  /** Reads the current text of an open markdown editor for `path`, if open. */
  openEditorText(path: string): string | undefined {
    for (const view of this.views) {
      if (view.path === path) return view.docText();
    }
    let text: string | undefined;
    this.app.workspace.iterateAllLeaves((leaf) => {
      if (!text && leaf.view instanceof MarkdownView && leaf.view.file?.path === path) {
        text = leaf.view.editor.getValue();
      }
    });
    return text;
  }

  /**
   * Applies minimal external diff ops to every open CM6 editor showing `path` if its buffer
   * lags behind disk (e.g. when Obsidian is unfocused), preserving cursor and scroll position.
   */
  applyExternalText(path: string, ops: { from: number; to: number; insert: string }[], expectedBefore: string): boolean {
    let applied = false;
    this.applyingExternalDepth++;
    try {
      for (const view of this.views) {
        if (view.path !== path) continue;
        if (view.applyExternalOps(ops, expectedBefore)) applied = true;
      }
    } finally {
      this.applyingExternalDepth--;
    }
    return applied;
  }
}

class LiveOverlayView {
  private timer: number | undefined;
  private bannerEl: HTMLDivElement;
  private dotEl: HTMLSpanElement;
  private textEl: HTMLSpanElement;
  private clearBtn: HTMLButtonElement;
  private lastPath: string | undefined;

  constructor(
    private readonly view: EditorView,
    private readonly overlay: LiveEditOverlay,
  ) {
    this.bannerEl = this.view.dom.createDiv({ cls: 'duet-live-banner' });
    this.dotEl = this.bannerEl.createSpan({ cls: 'duet-live-banner-dot' });
    this.textEl = this.bannerEl.createSpan({ cls: 'duet-live-banner-text' });
    this.clearBtn = this.bannerEl.createEl('button', {
      cls: 'duet-live-banner-clear',
      text: 'Dismiss',
      attr: { type: 'button' },
    });
    this.clearBtn.addEventListener('mousedown', (event) => {
      event.preventDefault();
      event.stopPropagation();
      const currentPath = this.path;
      if (currentPath) {
        this.overlay.clear(currentPath);
        this.overlay.options.activity.remove(currentPath);
      }
    });

    overlay.attach(this);
    this.lastPath = this.path;
    if (this.lastPath) {
      this.overlay.options.onDocOpened?.(this.lastPath, this.view.state.doc.toString());
      this.hydrateRecent(this.lastPath);
    }
    this.updateBanner();
  }

  get path(): string | undefined {
    return this.view.state.field(editorInfoField, false)?.file?.path;
  }

  docText(): string {
    return this.view.state.doc.toString();
  }

  update(update: ViewUpdate): void {
    const currentPath = this.path;
    if (currentPath && currentPath !== this.lastPath) {
      this.lastPath = currentPath;
      this.overlay.options.onDocOpened?.(currentPath, update.state.doc.toString());
      this.hydrateRecent(currentPath);
    }

    if (update.docChanged && currentPath) {
      const userChanged = update.transactions.some((tr) => tr.docChanged && isUserTransaction(tr));
      if (userChanged) {
        this.overlay.options.onUserDocChange?.(currentPath, update.state.doc.toString());
      }
    }

    const state = update.state.field(overlayStateField);
    if ((state.hunks.length > 0 || state.caret) && this.timer === undefined) {
      this.scheduleTick();
    }
    this.updateBanner();
  }

  push(hunks: LiveHunk[], caret?: { pos: number; agent: LiveAgentMeta; status?: string }): void {
    if (!this.view.dom.isConnected) return;
    this.view.dispatch({
      effects: [
        tickEffect.of({
          now: Date.now(),
          showDeleted: this.overlay.options.showDeletedInline(),
          highlightMs: this.overlay.options.highlightMs(),
        }),
        pushHunksEffect.of({ hunks, caret }),
      ],
    });
    this.scheduleTick();
    this.updateBanner();
  }

  reattribute(agent: LiveAgentMeta, since: number): void {
    if (!this.view.dom.isConnected) return;
    this.view.dispatch({ effects: reattributeEffect.of({ agent, since }) });
    this.updateBanner();
  }

  clear(): void {
    if (!this.view.dom.isConnected) return;
    this.view.dispatch({ effects: clearHunksEffect.of(undefined) });
    this.updateBanner();
  }

  tick(): void {
    if (!this.view.dom.isConnected) return;
    this.view.dispatch({
      effects: tickEffect.of({
        now: Date.now(),
        showDeleted: this.overlay.options.showDeletedInline(),
        highlightMs: this.overlay.options.highlightMs(),
      }),
    });
    const state = this.view.state.field(overlayStateField);
    if (state.hunks.length > 0 || state.caret) {
      this.scheduleTick();
    }
    this.updateBanner();
  }

  scrollTo(offset: number): void {
    if (!this.view.dom.isConnected) return;
    const clamped = Math.max(0, Math.min(offset, this.view.state.doc.length));
    this.view.dispatch({ effects: EditorView.scrollIntoView(clamped, { y: 'center' }) });
  }

  applyExternalOps(ops: { from: number; to: number; insert: string }[], expectedBefore: string): boolean {
    if (!this.view.dom.isConnected || !ops.length) return false;
    if (this.view.state.doc.toString() !== expectedBefore) return false;
    this.view.dispatch({
      changes: ops.map((op) => ({ from: op.from, to: op.to, insert: op.insert })),
    });
    return true;
  }

  updateBanner(): void {
    const currentPath = this.path;
    if (!currentPath || !this.overlay.options.enabled()) {
      this.bannerEl.classList.remove('is-shown', 'is-editing');
      return;
    }
    const activity = this.overlay.options.activity.get(currentPath);
    const state = this.view.state.field(overlayStateField);
    const hasHunks = state.hunks.length > 0;
    const lastHunk = state.hunks.at(-1);

    if (!activity && !hasHunks) {
      this.bannerEl.classList.remove('is-shown', 'is-editing');
      return;
    }

    const agent = activity?.agent ?? lastHunk!.agent;
    const isEditing = activity?.phase === 'editing';
    this.bannerEl.style.setProperty('--duet-live-agent', agent.color);
    this.bannerEl.classList.add('is-shown');
    this.bannerEl.classList.toggle('is-editing', isEditing);

    if (isEditing) {
      this.textEl.textContent = `${agent.name} · ${activity?.status ?? 'Editing…'}`;
      this.clearBtn.classList.add('is-hidden');
    } else {
      const hunkLabel = hasHunks ? `${state.hunks.length} live ${state.hunks.length === 1 ? 'edit' : 'edits'}` : 'Edited';
      this.textEl.textContent = `${agent.name} · ${hunkLabel}`;
      this.clearBtn.classList.remove('is-hidden');
    }
  }

  destroy(): void {
    window.clearTimeout(this.timer);
    this.bannerEl.remove();
    this.overlay.detach(this);
  }

  private hydrateRecent(path: string): void {
    const recent = this.overlay.consumeRecent(path);
    if (!recent || !recent.hunks.length) return;
    const docLen = this.view.state.doc.length;
    const valid = recent.hunks.filter((h) => h.from <= docLen && h.to <= docLen);
    if (!valid.length) return;
    window.setTimeout(() => {
      if (this.view.dom.isConnected && this.path === path) {
        this.push(valid, recent.caret);
      }
    }, 0);
  }

  private scheduleTick(): void {
    if (this.timer !== undefined) return;
    this.timer = window.setTimeout(() => {
      this.timer = undefined;
      this.tick();
    }, TICK_MS);
  }
}

export { RangeSetBuilder };
