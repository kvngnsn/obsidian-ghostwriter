import type { TextOp } from 'yami/document';
import type { EditPreviewHint, LiveAgentMeta } from './protocol.ts';

export interface LiveHunk {
  id: string;
  /** Range in the post-edit document (may be empty if purely a deletion). */
  from: number;
  to: number;
  /** Text removed at `from`, if any. */
  deletedText: string;
  agent: LiveAgentMeta;
  at: number;
}

export interface DiffStats {
  addedChars: number;
  removedChars: number;
  addedLines: number;
  removedLines: number;
  firstOffset: number;
  lastOffset: number;
}

let hunkSeq = 0;

/** Converts ascending, non-overlapping `TextOp[]` on `before` into post-edit `LiveHunk[]` + summary stats. */
export function hunksFromOps(before: string, ops: TextOp[], agent: LiveAgentMeta, at = Date.now()): { hunks: LiveHunk[]; stats: DiffStats } {
  const hunks: LiveHunk[] = [];
  let shift = 0;
  let addedChars = 0;
  let removedChars = 0;
  let addedLines = 0;
  let removedLines = 0;
  let firstOffset = 0;
  let lastOffset = 0;

  for (const [index, op] of ops.entries()) {
    const deletedText = op.to > op.from ? before.slice(op.from, op.to) : '';
    const from = op.from + shift;
    const to = from + op.insert.length;
    shift += op.insert.length - (op.to - op.from);

    addedChars += op.insert.length;
    removedChars += deletedText.length;
    if (op.insert) addedLines += countLines(op.insert);
    if (deletedText) removedLines += countLines(deletedText);
    if (index === 0) firstOffset = from;
    lastOffset = to;

    hunks.push({
      id: `hunk-${++hunkSeq}`,
      from,
      to,
      deletedText,
      agent,
      at,
    });
  }

  return {
    hunks,
    stats: { addedChars, removedChars, addedLines, removedLines, firstOffset, lastOffset },
  };
}

/**
 * Merges adjacent or overlapping hunks written by the same agent within `windowMs` so
 * character-by-character animated edits appear as one continuous highlight rather than fragments.
 */
export function mergeLiveHunks(existing: LiveHunk[], incoming: LiveHunk[], windowMs = 4_000): LiveHunk[] {
  const combined = [...existing, ...incoming]
    .filter((hunk) => hunk.to > hunk.from || hunk.deletedText.length > 0)
    .sort((a, b) => a.from - b.from || a.at - b.at);

  const merged: LiveHunk[] = [];
  for (const hunk of combined) {
    const last = merged.at(-1);
    if (
      last &&
      last.agent.id === hunk.agent.id &&
      Math.abs(hunk.at - last.at) <= windowMs &&
      hunk.from <= last.to + 1
    ) {
      merged[merged.length - 1] = {
        ...last,
        to: Math.max(last.to, hunk.to),
        deletedText:
          last.deletedText && hunk.deletedText
            ? `${last.deletedText}${hunk.deletedText}`
            : last.deletedText || hunk.deletedText,
        at: Math.max(last.at, hunk.at),
      };
    } else {
      merged.push({ ...hunk });
    }
  }
  return merged.slice(-120);
}

/** Finds the best character range in `docText` matching an agent's `PreToolUse` preview hint. */
export function locatePreviewRange(docText: string, preview?: EditPreviewHint): { from: number; to: number } | undefined {
  if (!preview) return undefined;
  if (preview.target) {
    const exact = docText.indexOf(preview.target);
    if (exact >= 0) return { from: exact, to: exact + preview.target.length };
    // Try matching just the first non-empty line of the target snippet.
    const firstLine = preview.target
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length >= 3);
    if (firstLine) {
      const approx = docText.indexOf(firstLine);
      if (approx >= 0) return { from: approx, to: approx + firstLine.length };
    }
  }
  if (preview.line && preview.line >= 1) {
    const offset = lineOffset(docText, preview.line - 1);
    return { from: offset, to: offset };
  }
  return undefined;
}

/** Formats deleted text for a compact inline Google Docs-style strikethrough pill. */
export function formatDeletedPreview(deleted: string, maxChars = 72): string {
  const trimmed = deleted.trim();
  if (!trimmed) return '';
  const compact = trimmed.replace(/\r?\n+/g, ' ↵ ').replace(/\s{2,}/g, ' ').trim();
  if (!compact) return '';
  if (compact.length <= maxChars) return compact;
  return `${compact.slice(0, maxChars - 1).trimEnd()}…`;
}

/** Human-readable short age like `just now`, `12s ago`, `2m ago`. */
export function formatAge(at: number, now = Date.now()): string {
  const sec = Math.max(0, Math.round((now - at) / 1000));
  if (sec < 4) return 'just now';
  if (sec < 60) return `${sec}s ago`;
  return `${Math.round(sec / 60)}m ago`;
}

function countLines(text: string): number {
  let count = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) count++;
  }
  return count;
}

function lineOffset(text: string, zeroBasedLine: number): number {
  let line = 0;
  let pos = 0;
  while (line < zeroBasedLine) {
    const next = text.indexOf('\n', pos);
    if (next < 0) return text.length;
    pos = next + 1;
    line++;
  }
  return pos;
}
