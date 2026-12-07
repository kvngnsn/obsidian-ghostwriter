import type { App, Plugin } from 'obsidian';
import type { FileAgentActivity, FolderActivitySummary, LiveActivityTracker } from './activity.ts';
import { formatAge } from './diff-state.ts';

const FILE_BADGE_CLASS = 'duet-live-badge';
const FOLDER_DOT_CLASS = 'duet-live-folder-dot';

/**
 * Highlights files and ancestor folders in Obsidian's File Explorer sidebar whenever an agent
 * (Antigravity, Claude Code, Codex, or Duet's built-in agents) is actively editing or recently edited them.
 */
export class SidebarHighlighter {
  private readonly observers = new Map<HTMLElement, MutationObserver>();
  private readonly decoratedFiles = new Set<HTMLElement>();
  private readonly decoratedFolders = new Set<HTMLElement>();
  private rafId: number | undefined;
  private unsubscribe: (() => void) | undefined;

  constructor(
    private readonly app: App,
    private readonly tracker: LiveActivityTracker,
    private readonly isEnabled: () => boolean,
  ) {}

  install(plugin: Plugin): void {
    this.unsubscribe = this.tracker.subscribe(() => this.schedule());
    plugin.registerEvent(this.app.workspace.on('layout-change', () => this.attachObservers()));
    plugin.registerEvent(this.app.workspace.on('active-leaf-change', () => this.attachObservers()));
    this.app.workspace.onLayoutReady(() => this.attachObservers());
  }

  refresh(): void {
    this.attachObservers();
    this.schedule();
  }

  destroy(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    if (this.rafId !== undefined) {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = undefined;
    }
    for (const observer of this.observers.values()) observer.disconnect();
    this.observers.clear();
    this.clearAllDom();
  }

  private schedule(): void {
    if (this.rafId !== undefined) return;
    this.rafId = window.requestAnimationFrame(() => {
      this.rafId = undefined;
      this.render();
    });
  }

  private attachObservers(): void {
    const containers = this.explorerContainers();
    const activeSet = new Set(containers);

    for (const [el, observer] of [...this.observers]) {
      if (!activeSet.has(el) || !el.isConnected) {
        observer.disconnect();
        this.observers.delete(el);
      }
    }

    for (const container of containers) {
      if (this.observers.has(container)) continue;
      const observer = new MutationObserver((records) => {
        // Ignore our own badge/dot insertions so we never spin in a render loop.
        const relevant = records.some((record) =>
          [...record.addedNodes, ...record.removedNodes].some(
            (node) =>
              node.instanceOf(HTMLElement) &&
              !node.classList.contains(FILE_BADGE_CLASS) &&
              !node.classList.contains(FOLDER_DOT_CLASS),
          ),
        );
        if (relevant) this.schedule();
      });
      observer.observe(container, { childList: true, subtree: true });
      this.observers.set(container, observer);
    }

    this.schedule();
  }

  private explorerContainers(): HTMLElement[] {
    const containers: HTMLElement[] = [];
    for (const leaf of this.app.workspace.getLeavesOfType('file-explorer')) {
      const root = leaf.view.containerEl;
      const nav = root.querySelector<HTMLElement>('.nav-files-container') ?? root;
      containers.push(nav);
    }
    return containers;
  }

  private render(): void {
    if (!this.isEnabled()) {
      this.clearAllDom();
      return;
    }

    const fileMap = new Map<string, FileAgentActivity>();
    for (const entry of this.tracker.all()) fileMap.set(entry.path, entry);
    const folderMap: Map<string, FolderActivitySummary> = this.tracker.folders();

    const nextFiles = new Set<HTMLElement>();
    const nextFolders = new Set<HTMLElement>();

    for (const container of this.explorerContainers()) {
      for (const [path, activity] of fileMap) {
        const row = findNavItem(container, '.nav-file-title', path);
        if (!row) continue;
        this.decorateFileRow(row, activity);
        nextFiles.add(row);
      }

      for (const [folderPath, summary] of folderMap) {
        const row = findNavItem(container, '.nav-folder-title', folderPath);
        if (!row) continue;
        this.decorateFolderRow(row, summary);
        nextFolders.add(row);
      }
    }

    for (const row of [...this.decoratedFiles]) {
      if (!nextFiles.has(row)) {
        this.cleanFileRow(row);
        this.decoratedFiles.delete(row);
      }
    }
    for (const row of nextFiles) this.decoratedFiles.add(row);

    for (const row of [...this.decoratedFolders]) {
      if (!nextFolders.has(row)) {
        this.cleanFolderRow(row);
        this.decoratedFolders.delete(row);
      }
    }
    for (const row of nextFolders) this.decoratedFolders.add(row);
  }

  private decorateFileRow(row: HTMLElement, activity: FileAgentActivity): void {
    const isEditing = activity.phase === 'editing';
    row.classList.add('duet-live-file');
    row.classList.toggle('is-editing', isEditing);
    row.classList.toggle('is-recent', !isEditing);
    row.style.setProperty('--duet-live-agent', activity.agent.color);
    row.dataset.duetLiveAgent = activity.agent.id;

    let badge = row.querySelector<HTMLElement>(`:scope > .${FILE_BADGE_CLASS}`);
    if (!badge) {
      badge = row.createSpan({ cls: FILE_BADGE_CLASS });
      badge.createSpan({ cls: 'duet-live-badge-dot' });
      badge.createSpan({ cls: 'duet-live-badge-label' });
    }

    badge.classList.toggle('is-editing', isEditing);
    badge.classList.toggle('is-recent', !isEditing);
    const label = badge.querySelector('.duet-live-badge-label');
    if (label) label.textContent = activity.agent.short;

    const tip = isEditing
      ? `${activity.agent.name} is editing this file`
      : `Edited by ${activity.agent.name} · ${formatAge(activity.updatedAt)}`;
    badge.setAttribute('aria-label', tip);
    badge.setAttribute('title', tip);
  }

  private cleanFileRow(row: HTMLElement): void {
    row.classList.remove('duet-live-file', 'is-editing', 'is-recent');
    row.style.removeProperty('--duet-live-agent');
    delete row.dataset.duetLiveAgent;
    row.querySelector(`:scope > .${FILE_BADGE_CLASS}`)?.remove();
  }

  private decorateFolderRow(row: HTMLElement, summary: FolderActivitySummary): void {
    const isEditing = summary.phase === 'editing';
    row.classList.add('duet-live-folder');
    row.classList.toggle('is-editing', isEditing);
    row.classList.toggle('is-recent', !isEditing);
    row.style.setProperty('--duet-live-agent', summary.agent.color);

    let dot = row.querySelector<HTMLElement>(`:scope > .${FOLDER_DOT_CLASS}`);
    if (!dot) {
      dot = row.createSpan({ cls: FOLDER_DOT_CLASS });
    }
    dot.classList.toggle('is-editing', isEditing);
    const tip = isEditing
      ? `${summary.agent.name} is editing ${summary.fileCount === 1 ? 'a file' : `${summary.fileCount} files`} in this folder`
      : `${summary.fileCount} recently edited ${summary.fileCount === 1 ? 'file' : 'files'} in this folder`;
    dot.setAttribute('aria-label', tip);
    dot.setAttribute('title', tip);
  }

  private cleanFolderRow(row: HTMLElement): void {
    row.classList.remove('duet-live-folder', 'is-editing', 'is-recent');
    row.style.removeProperty('--duet-live-agent');
    row.querySelector(`:scope > .${FOLDER_DOT_CLASS}`)?.remove();
  }

  private clearAllDom(): void {
    for (const row of this.decoratedFiles) this.cleanFileRow(row);
    for (const row of this.decoratedFolders) this.cleanFolderRow(row);
    this.decoratedFiles.clear();
    this.decoratedFolders.clear();
  }
}

/** Finds a File Explorer `.nav-file-title` or `.nav-folder-title` matching `data-path` safely (even with quotes/special chars). */
function findNavItem(container: HTMLElement, selector: string, targetPath: string): HTMLElement | undefined {
  const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(targetPath) : targetPath.replace(/"/g, '\\"');
  const direct = container.querySelector<HTMLElement>(`${selector}[data-path="${escaped}"]`);
  if (direct) return direct;
  for (const el of Array.from(container.querySelectorAll<HTMLElement>(selector))) {
    if (el.dataset.path === targetPath) return el;
  }
  return undefined;
}
