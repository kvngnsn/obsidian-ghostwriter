import { describe, expect, it, vi } from 'vitest';
import { type ActivityTimerHost, LiveActivityTracker } from '../../../plugin/src/live/activity.ts';
import { normalizeAgent } from '../../../plugin/src/live/protocol.ts';

const nodeTimers: ActivityTimerHost = {
  setTimeout: (cb, ms) => Number(globalThis.setTimeout(cb, ms)),
  clearTimeout: (handle) => {
    if (handle !== undefined) globalThis.clearTimeout(handle);
  },
};

describe('LiveActivityTracker', () => {
  it('transitions files from editing to recent and expires after lingerMs', () => {
    vi.useFakeTimers();
    try {
      const tracker = new LiveActivityTracker({ lingerMs: () => 5_000, timers: nodeTimers });
      const agy = normalizeAgent('antigravity');

      tracker.startEdit('Projects/Plan.md', agy, { callId: 'c1', sessionId: 's1' });
      expect(tracker.get('Projects/Plan.md')?.phase).toBe('editing');
      expect(tracker.folders().get('Projects')?.phase).toBe('editing');

      tracker.finishEdit('Projects/Plan.md', agy, { callId: 'c1', sessionId: 's1' });
      expect(tracker.get('Projects/Plan.md')?.phase).toBe('recent');
      expect(tracker.folders().get('Projects')?.phase).toBe('recent');

      vi.advanceTimersByTime(5_100);
      expect(tracker.get('Projects/Plan.md')).toBeUndefined();
      expect(tracker.folders().size).toBe(0);
      tracker.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps folder in editing state while any descendant file is actively being edited', () => {
    vi.useFakeTimers();
    try {
      const tracker = new LiveActivityTracker({ lingerMs: () => 10_000, timers: nodeTimers });
      const claude = normalizeAgent('claude');
      const codex = normalizeAgent('codex');

      tracker.startEdit('Meetings/A.md', claude, { callId: '1', sessionId: 's-claude' });
      tracker.finishEdit('Meetings/A.md', claude, { callId: '1', sessionId: 's-claude' });
      tracker.startEdit('Meetings/B.md', codex, { callId: '2', sessionId: 's-codex' });

      const folder = tracker.folders().get('Meetings');
      expect(folder).toMatchObject({ phase: 'editing', fileCount: 2 });
      expect(folder?.agent.id).toBe('codex');

      tracker.stopSession('s-codex');
      expect(tracker.get('Meetings/B.md')?.phase).toBe('recent');
      expect(tracker.folders().get('Meetings')?.phase).toBe('recent');
      tracker.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('follows renames, deletes, and clear()', () => {
    const tracker = new LiveActivityTracker({ lingerMs: () => 10_000, timers: nodeTimers });
    const agy = normalizeAgent('antigravity');

    tracker.startEdit('Old.md', agy, { callId: 'c1' });
    tracker.rename('Old.md', 'Renamed.md');
    expect(tracker.get('Old.md')).toBeUndefined();
    expect(tracker.get('Renamed.md')?.phase).toBe('editing');

    // clear(false) keeps active edits, clear(true) clears everything.
    tracker.clear(false);
    expect(tracker.get('Renamed.md')?.phase).toBe('editing');
    tracker.clear(true);
    expect(tracker.all()).toHaveLength(0);
    tracker.destroy();
  });
});
