import type { App, Plugin } from 'obsidian';
import type { FileAgentActivity, FolderActivitySummary, LiveActivityTracker } from './activity.ts';
import { formatAge } from './diff-state.ts';
import type { GitHubRepoDetector, GitHubRepoInfo } from './github-badges.ts';

const FILE_BADGE_CLASS = 'duet-live-badge';
const FOLDER_DOT_CLASS = 'duet-live-folder-dot';
const GITHUB_BADGE_CLASS = 'ghostwriter-gh-badge';

/** Official GitHub Octocat 16x16 mark path (MIT/brand icon). */
const OCTOCAT_PATH =
  'M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0 0 16 8c0-4.42-3.58-8-8-8z';

export interface SidebarHighlighterOptions {
  showActivity: () => boolean;
  showGitHubBadges: () => boolean;
  githubDetector?: GitHubRepoDetector;
}

/**
 * Decorates Obsidian's File Explorer sidebar with:
 * - Live colored highlights & badges (`agy`, `claude`, `codex`) on actively/recently edited files
 * - Ancestor folder rollup dots when a nested file is being edited
 * - Non-clickable GitHub Octocat badges on folders backed by a GitHub repository
 */
export class SidebarHighlighter {
  private readonly observers = new Map<HTMLElement, MutationObserver>();
  private readonly decoratedFiles = new Set<HTMLElement>();
  private readonly decoratedFolders = new Set<HTMLElement>();
  private readonly decoratedGitHubFolders = new Set<HTMLElement>();
  private rafId: number | undefined;
  private unsubscribe: (() => void) | undefined;

  constructor(
    private readonly app: App,
    private readonly tracker: LiveActivityTracker,
    private readonly options: SidebarHighlighterOptions,
  ) {}

  install(plugin: Plugin): void {
    this.unsubscribe = this.tracker.subscribe(() => this.schedule());
    plugin.registerEvent(this.app.workspace.on('layout-change', () => this.attachObservers()));
    plugin.registerEvent(this.app.workspace.on('active-leaf-change', () => this.attachObservers()));
    this.app.workspace.onLayoutReady(() => this.attachObservers());
  }

  refresh(): void {
    this.options.githubDetector?.clear();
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
        const relevant = records.some((record) =>
          [...record.addedNodes, ...record.removedNodes].some(
            (node) =>
              node.instanceOf(HTMLElement) &&
              !node.classList.contains(FILE_BADGE_CLASS) &&
              !node.classList.contains(FOLDER_DOT_CLASS) &&
              !node.classList.contains(GITHUB_BADGE_CLASS),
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
    const containers = this.explorerContainers();
    this.renderActivity(containers);
    this.renderGitHubBadges(containers);
  }

  private renderActivity(containers: HTMLElement[]): void {
    if (!this.options.showActivity()) {
      this.clearActivityDom();
      return;
    }

    const fileMap = new Map<string, FileAgentActivity>();
    for (const entry of this.tracker.all()) fileMap.set(entry.path, entry);
    const folderMap: Map<string, FolderActivitySummary> = this.tracker.folders();

    const nextFiles = new Set<HTMLElement>();
    const nextFolders = new Set<HTMLElement>();

    for (const container of containers) {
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

  private renderGitHubBadges(containers: HTMLElement[]): void {
    const detector = this.options.githubDetector;
    if (!this.options.showGitHubBadges() || !detector) {
      this.clearGitHubDom();
      return;
    }

    const nextGitHub = new Set<HTMLElement>();
    for (const container of containers) {
      for (const row of Array.from(container.querySelectorAll<HTMLElement>('.nav-folder-title[data-path]'))) {
        const folderPath = row.dataset.path;
        if (!folderPath) continue;
        const repo = detector.repoForFolder(folderPath);
        if (!repo) continue;
        this.decorateGitHubFolder(row, repo);
        nextGitHub.add(row);
      }
    }

    for (const row of [...this.decoratedGitHubFolders]) {
      if (!nextGitHub.has(row)) {
        this.cleanGitHubFolder(row);
        this.decoratedGitHubFolders.delete(row);
      }
    }
    for (const row of nextGitHub) this.decoratedGitHubFolders.add(row);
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

  private decorateGitHubFolder(row: HTMLElement, repo: GitHubRepoInfo): void {
    row.classList.add('ghostwriter-has-gh');
    let badge = row.querySelector<HTMLElement>(`:scope > .${GITHUB_BADGE_CLASS}`);
    if (!badge) {
      badge = row.createSpan({ cls: GITHUB_BADGE_CLASS });
      const svg = badge.createSvg('svg', {
        attr: { viewBox: '0 0 16 16', width: '13', height: '13', fill: 'currentColor', 'aria-hidden': 'true' },
      });
      svg.createSvg('path', { attr: { d: OCTOCAT_PATH } });
    }
    const label = `GitHub repo: ${repo.slug}`;
    badge.setAttribute('aria-label', label);
    badge.setAttribute('title', label);
    badge.dataset.repo = repo.slug;
  }

  private cleanGitHubFolder(row: HTMLElement): void {
    row.classList.remove('ghostwriter-has-gh');
    row.querySelector(`:scope > .${GITHUB_BADGE_CLASS}`)?.remove();
  }

  private clearActivityDom(): void {
    for (const row of this.decoratedFiles) this.cleanFileRow(row);
    for (const row of this.decoratedFolders) this.cleanFolderRow(row);
    this.decoratedFiles.clear();
    this.decoratedFolders.clear();
  }

  private clearGitHubDom(): void {
    for (const row of this.decoratedGitHubFolders) this.cleanGitHubFolder(row);
    this.decoratedGitHubFolders.clear();
  }

  private clearAllDom(): void {
    this.clearActivityDom();
    this.clearGitHubDom();
  }
}

function findNavItem(container: HTMLElement, selector: string, targetPath: string): HTMLElement | undefined {
  const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(targetPath) : targetPath.replace(/"/g, '\\"');
  const direct = container.querySelector<HTMLElement>(`${selector}[data-path="${escaped}"]`);
  if (direct) return direct;
  for (const el of Array.from(container.querySelectorAll<HTMLElement>(selector))) {
    if (el.dataset.path === targetPath) return el;
  }
  return undefined;
}
