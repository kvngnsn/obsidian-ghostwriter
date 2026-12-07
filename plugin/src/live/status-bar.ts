import type { Plugin } from 'obsidian';
import type { LiveActivityTracker } from './activity.ts';

/**
 * Compact status-bar indicator showing which external or built-in agent is currently editing.
 * Click to jump to the active file; right-click to clear recent indicators.
 */
export class LiveStatusBar {
  private readonly el: HTMLElement;
  private readonly dot: HTMLElement;
  private readonly label: HTMLElement;
  private unsubscribe: (() => void) | undefined;

  constructor(
    plugin: Plugin,
    private readonly tracker: LiveActivityTracker,
    private readonly callbacks: {
      onJump: () => void;
      onClear: () => void;
    },
  ) {
    this.el = plugin.addStatusBarItem();
    this.el.classList.add('duet-live-status');
    this.el.setAttribute('role', 'button');
    this.el.tabIndex = 0;

    this.dot = this.el.createSpan({ cls: 'duet-live-status-dot' });
    this.label = this.el.createSpan({ cls: 'duet-live-status-label' });

    this.el.addEventListener('click', () => this.callbacks.onJump());
    this.el.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      this.callbacks.onClear();
    });
    this.el.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        this.callbacks.onJump();
      }
    });

    this.unsubscribe = this.tracker.subscribe(() => this.render());
    this.render();
  }

  destroy(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.el.remove();
  }

  private render(): void {
    const items = this.tracker.all();
    if (!items.length) {
      this.el.classList.remove('is-shown', 'is-editing');
      return;
    }

    const editing = items.filter((item) => item.phase === 'editing');
    const primary = editing[0] ?? items[0]!;
    const basename = primary.path.split('/').at(-1) ?? primary.path;

    this.el.style.setProperty('--duet-live-agent', primary.agent.color);
    this.el.classList.add('is-shown');
    this.el.classList.toggle('is-editing', editing.length > 0);

    if (editing.length > 1) {
      this.label.textContent = `${primary.agent.name} +${editing.length - 1} editing`;
      this.el.setAttribute('aria-label', `${editing.length} files actively being edited — click to jump, right-click to clear`);
    } else if (editing.length === 1) {
      this.label.textContent = `${primary.agent.name} editing ${basename}`;
      this.el.setAttribute('aria-label', `${primary.agent.name} is editing ${primary.path} — click to jump`);
    } else if (items.length > 1) {
      this.label.textContent = `${primary.agent.name} edited ${items.length} files`;
      this.el.setAttribute('aria-label', `Click to open ${primary.path}; right-click to clear badges`);
    } else {
      this.label.textContent = `${primary.agent.name} edited ${basename}`;
      this.el.setAttribute('aria-label', `Click to open ${primary.path}; right-click to clear`);
    }
  }
}
