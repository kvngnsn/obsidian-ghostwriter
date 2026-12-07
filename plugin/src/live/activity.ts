import { ancestorFolders, type LiveAgentMeta } from './protocol.ts';

export type ActivityPhase = 'editing' | 'recent';

export interface FileAgentActivity {
  path: string;
  agent: LiveAgentMeta;
  phase: ActivityPhase;
  tool?: string;
  status?: string;
  sessionId?: string;
  startedAt: number;
  updatedAt: number;
  addedChars?: number;
  removedChars?: number;
  lastOffset?: number;
}

export interface FolderActivitySummary {
  path: string;
  phase: ActivityPhase;
  agent: LiveAgentMeta;
  fileCount: number;
}

export interface ActivityTimerHost {
  setTimeout(callback: () => void, ms: number): number;
  clearTimeout(handle: number | undefined): void;
}

export interface ActivityOptions {
  /** How long a finished edit stays softly highlighted in the sidebar (ms). */
  lingerMs: () => number;
  /** Safety timeout so a crashed CLI never leaves a file stuck in "editing" forever (ms). */
  editingTimeoutMs?: number;
  /** Brief active pulse duration for unhooked / immediate edits before entering "recent" (ms). */
  pulseMs?: number;
  /** Optional clock override for deterministic tests. */
  now?: () => number;
  /** Optional timer host override (defaults to `window` timers in Obsidian). */
  timers?: ActivityTimerHost;
}

type TimerHandle = number;

interface ActiveCall {
  path: string;
  agentId: string;
  sessionId?: string;
  timer: TimerHandle;
}

const DEFAULT_EDITING_TIMEOUT_MS = 60_000;
const DEFAULT_PULSE_MS = 1_800;

function defaultTimers(): ActivityTimerHost {
  return {
    setTimeout: (cb, ms) => window.setTimeout(cb, ms),
    clearTimeout: (handle) => window.clearTimeout(handle),
  };
}

/**
 * Tracks which files and folders in the vault are actively being edited (or were recently edited)
 * by external or built-in agents. Drives the sidebar highlighter and status bar.
 */
export class LiveActivityTracker {
  private readonly files = new Map<string, FileAgentActivity>();
  private readonly calls = new Map<string, ActiveCall>();
  private readonly lingerTimers = new Map<string, TimerHandle>();
  private readonly pulseTimers = new Map<string, TimerHandle>();
  private readonly listeners = new Set<() => void>();
  private readonly editingTimeoutMs: number;
  private readonly pulseMs: number;
  private readonly now: () => number;
  private readonly timers: ActivityTimerHost;
  private anonymousCallSeq = 0;

  constructor(private readonly options: ActivityOptions) {
    this.editingTimeoutMs = options.editingTimeoutMs ?? DEFAULT_EDITING_TIMEOUT_MS;
    this.pulseMs = options.pulseMs ?? DEFAULT_PULSE_MS;
    this.now = options.now ?? (() => Date.now());
    this.timers = options.timers ?? defaultTimers();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Marks `path` as actively being edited by `agent`. Returns the call key used for tracking. */
  startEdit(
    path: string,
    agent: LiveAgentMeta,
    meta: { callId?: string; sessionId?: string; tool?: string; status?: string; lastOffset?: number } = {},
  ): string {
    this.clearLinger(path);
    this.clearPulse(path);
    const key = meta.callId ? `${agent.id}:${meta.callId}:${path}` : `${agent.id}:anon:${++this.anonymousCallSeq}:${path}`;
    this.clearCall(key);

    const ts = this.now();
    const existing = this.files.get(path);
    this.files.set(path, {
      path,
      agent,
      phase: 'editing',
      tool: meta.tool ?? existing?.tool,
      status: meta.status ?? 'Editing…',
      sessionId: meta.sessionId ?? existing?.sessionId,
      startedAt: existing?.phase === 'editing' ? existing.startedAt : ts,
      updatedAt: ts,
      addedChars: existing?.addedChars,
      removedChars: existing?.removedChars,
      lastOffset: meta.lastOffset ?? existing?.lastOffset,
    });

    const timer = this.timers.setTimeout(() => {
      this.calls.delete(key);
      this.transitionIfIdle(path);
    }, this.editingTimeoutMs);
    this.calls.set(key, { path, agentId: agent.id, sessionId: meta.sessionId, timer });
    this.emit();
    return key;
  }

  /** Finishes an active edit on `path`, transitioning it into the calmer `recent` state. */
  finishEdit(
    path: string,
    agent: LiveAgentMeta,
    meta: { callId?: string; sessionId?: string; addedChars?: number; removedChars?: number; lastOffset?: number } = {},
  ): void {
    if (meta.callId) {
      this.clearCall(`${agent.id}:${meta.callId}:${path}`);
    } else {
      for (const [key, call] of [...this.calls]) {
        if (call.path === path && call.agentId === agent.id && (!meta.sessionId || call.sessionId === meta.sessionId)) {
          this.clearCall(key);
        }
      }
    }

    const ts = this.now();
    const existing = this.files.get(path);
    const stillEditing = this.hasActiveCalls(path);
    this.files.set(path, {
      path,
      agent,
      phase: stillEditing ? 'editing' : 'recent',
      tool: existing?.tool,
      status: stillEditing ? existing?.status : undefined,
      sessionId: meta.sessionId ?? existing?.sessionId,
      startedAt: existing?.startedAt ?? ts,
      updatedAt: ts,
      addedChars: meta.addedChars ?? existing?.addedChars,
      removedChars: meta.removedChars ?? existing?.removedChars,
      lastOffset: meta.lastOffset ?? existing?.lastOffset,
    });

    if (!stillEditing) this.scheduleLinger(path);
    this.emit();
  }

  /**
   * Records an immediate edit (e.g. from disk diff or `CollabHub.changed`).
   * If the file is already actively editing, updates its stats without dropping `editing`.
   * Otherwise pulses `editing` briefly so the user sees live movement, then lingers as `recent`.
   */
  recordEdit(
    path: string,
    agent: LiveAgentMeta,
    stats: { addedChars?: number; removedChars?: number; lastOffset?: number; status?: string } = {},
  ): void {
    const ts = this.now();
    const existing = this.files.get(path);
    if (this.hasActiveCalls(path)) {
      if (existing) {
        existing.agent = agent;
        existing.updatedAt = ts;
        if (stats.addedChars !== undefined) existing.addedChars = (existing.addedChars ?? 0) + stats.addedChars;
        if (stats.removedChars !== undefined) existing.removedChars = (existing.removedChars ?? 0) + stats.removedChars;
        if (stats.lastOffset !== undefined) existing.lastOffset = stats.lastOffset;
      }
      this.emit();
      return;
    }

    this.clearLinger(path);
    this.clearPulse(path);
    this.files.set(path, {
      path,
      agent,
      phase: 'editing',
      status: stats.status ?? 'Editing…',
      startedAt: ts,
      updatedAt: ts,
      addedChars: stats.addedChars,
      removedChars: stats.removedChars,
      lastOffset: stats.lastOffset,
    });

    const pulse = this.timers.setTimeout(() => {
      this.pulseTimers.delete(path);
      this.transitionIfIdle(path);
    }, this.pulseMs);
    this.pulseTimers.set(path, pulse);
    this.emit();
  }

  /** Transitions every active file owned by `sessionId` (or `agentId`) to `recent`. */
  stopSession(sessionId?: string, agentId?: string): void {
    const affected = new Set<string>();
    for (const [key, call] of [...this.calls]) {
      const sessionMatch = sessionId && call.sessionId === sessionId;
      const agentMatch = !sessionId && agentId && call.agentId === agentId;
      if (sessionMatch || agentMatch) {
        affected.add(call.path);
        this.clearCall(key);
      }
    }
    for (const path of affected) this.transitionIfIdle(path);
  }

  /** Updates the path key when a note is renamed. */
  rename(oldPath: string, newPath: string): void {
    const existing = this.files.get(oldPath);
    if (!existing) return;
    this.files.delete(oldPath);
    existing.path = newPath;
    this.files.set(newPath, existing);
    for (const call of this.calls.values()) {
      if (call.path === oldPath) call.path = newPath;
    }
    const linger = this.lingerTimers.get(oldPath);
    if (linger) {
      this.lingerTimers.delete(oldPath);
      this.lingerTimers.set(newPath, linger);
    }
    const pulse = this.pulseTimers.get(oldPath);
    if (pulse) {
      this.pulseTimers.delete(oldPath);
      this.pulseTimers.set(newPath, pulse);
    }
    this.emit();
  }

  remove(path: string): void {
    let changed = this.files.delete(path);
    for (const [key, call] of [...this.calls]) {
      if (call.path === path) {
        this.clearCall(key);
        changed = true;
      }
    }
    this.clearLinger(path);
    this.clearPulse(path);
    if (changed) this.emit();
  }

  /** Clears all non-active (`recent`) badges, or everything when `includeActive` is true. */
  clear(includeActive = false): void {
    let changed = false;
    for (const [path, entry] of [...this.files]) {
      if (includeActive || entry.phase === 'recent') {
        this.files.delete(path);
        this.clearLinger(path);
        this.clearPulse(path);
        changed = true;
      }
    }
    if (includeActive) {
      for (const key of [...this.calls.keys()]) this.clearCall(key);
    }
    if (changed) this.emit();
  }

  get(path: string): FileAgentActivity | undefined {
    return this.files.get(path);
  }

  all(): FileAgentActivity[] {
    return [...this.files.values()].sort((a, b) => {
      if (a.phase !== b.phase) return a.phase === 'editing' ? -1 : 1;
      return b.updatedAt - a.updatedAt;
    });
  }

  /** Computes rolled-up activity for every ancestor folder containing active or recent files. */
  folders(): Map<string, FolderActivitySummary> {
    const map = new Map<string, FolderActivitySummary>();
    for (const item of this.all()) {
      for (const folder of ancestorFolders(item.path)) {
        const current = map.get(folder);
        if (!current) {
          map.set(folder, { path: folder, phase: item.phase, agent: item.agent, fileCount: 1 });
        } else {
          current.fileCount++;
          if (item.phase === 'editing' && current.phase !== 'editing') {
            current.phase = 'editing';
            current.agent = item.agent;
          }
        }
      }
    }
    return map;
  }

  destroy(): void {
    for (const key of [...this.calls.keys()]) this.clearCall(key);
    for (const timer of this.lingerTimers.values()) this.timers.clearTimeout(timer);
    for (const timer of this.pulseTimers.values()) this.timers.clearTimeout(timer);
    this.lingerTimers.clear();
    this.pulseTimers.clear();
    this.files.clear();
    this.listeners.clear();
  }

  private hasActiveCalls(path: string): boolean {
    for (const call of this.calls.values()) {
      if (call.path === path) return true;
    }
    return false;
  }

  private transitionIfIdle(path: string): void {
    if (this.hasActiveCalls(path) || this.pulseTimers.has(path)) return;
    const entry = this.files.get(path);
    if (!entry) return;
    if (this.options.lingerMs() <= 0) {
      this.files.delete(path);
      this.emit();
      return;
    }
    entry.phase = 'recent';
    entry.status = undefined;
    entry.updatedAt = this.now();
    this.scheduleLinger(path);
    this.emit();
  }

  private scheduleLinger(path: string): void {
    this.clearLinger(path);
    const ms = this.options.lingerMs();
    if (ms <= 0) {
      this.files.delete(path);
      return;
    }
    const timer = this.timers.setTimeout(() => {
      this.lingerTimers.delete(path);
      const entry = this.files.get(path);
      if (entry && entry.phase === 'recent' && !this.hasActiveCalls(path)) {
        this.files.delete(path);
        this.emit();
      }
    }, ms);
    this.lingerTimers.set(path, timer);
  }

  private clearCall(key: string): void {
    const call = this.calls.get(key);
    if (!call) return;
    this.timers.clearTimeout(call.timer);
    this.calls.delete(key);
  }

  private clearLinger(path: string): void {
    const timer = this.lingerTimers.get(path);
    if (!timer) return;
    this.timers.clearTimeout(timer);
    this.lingerTimers.delete(path);
  }

  private clearPulse(path: string): void {
    const timer = this.pulseTimers.get(path);
    if (!timer) return;
    this.timers.clearTimeout(timer);
    this.pulseTimers.delete(path);
  }

  private emit(): void {
    for (const listener of [...this.listeners]) listener();
  }
}
