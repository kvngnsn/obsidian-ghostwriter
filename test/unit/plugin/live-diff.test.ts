import { describe, expect, it } from 'vitest';
import { diffOps } from 'yami/document';
import {
  formatDeletedPreview,
  hunksFromOps,
  locatePreviewRange,
  mergeLiveHunks,
} from '../../../plugin/src/live/diff-state.ts';
import { normalizeAgent } from '../../../plugin/src/live/protocol.ts';

describe('live diff-state helpers', () => {
  it('computes accurate post-edit hunks and stats from TextOps', () => {
    const before = 'Hello old world.\nKeep this line.\nDrop me.';
    const after = 'Hello brilliant new world.\nKeep this line.\n';
    const ops = diffOps(before, after);
    const agy = normalizeAgent('antigravity');

    const { hunks, stats } = hunksFromOps(before, ops, agy, 1_000);
    expect(hunks.length).toBeGreaterThanOrEqual(2);
    expect(after.slice(hunks[0]!.from, hunks[0]!.to)).toContain('brilliant');
    expect(hunks[0]!.deletedText).toContain('old');
    expect(stats.addedChars).toBeGreaterThan(0);
    expect(stats.removedChars).toBeGreaterThan(0);
  });

  it('merges adjacent animated typing chunks from the same agent into one clean span', () => {
    const agy = normalizeAgent('antigravity');
    const claude = normalizeAgent('claude');
    const merged = mergeLiveHunks(
      [{ id: '1', from: 10, to: 15, deletedText: 'old', agent: agy, at: 1_000 }],
      [
        { id: '2', from: 15, to: 22, deletedText: '', agent: agy, at: 1_120 },
        { id: '3', from: 40, to: 50, deletedText: '', agent: claude, at: 1_200 },
      ],
    );
    expect(merged).toHaveLength(2);
    expect(merged[0]).toMatchObject({ from: 10, to: 22, deletedText: 'old' });
    expect(merged[1]).toMatchObject({ from: 40, to: 50 });
  });

  it('locates preview targets by exact text, first line fallback, or line number', () => {
    const doc = '# Title\n\nSecond paragraph here.\nThird line.';
    expect(locatePreviewRange(doc, { target: 'Second paragraph' })).toEqual({ from: 9, to: 25 });
    expect(locatePreviewRange(doc, { target: 'Second paragraph\nmissing line' })).toEqual({ from: 9, to: 25 });
    expect(locatePreviewRange(doc, { line: 4 })).toEqual({ from: 32, to: 32 });
  });

  it('formats compact deleted previews cleanly', () => {
    expect(formatDeletedPreview('line one\nline two')).toBe('line one ↵ line two');
    expect(formatDeletedPreview('a'.repeat(100), 20)).toMatch(/^a+…$/);
    expect(formatDeletedPreview('   \n  ')).toBe('');
  });
});
