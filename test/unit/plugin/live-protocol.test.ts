import { describe, expect, it } from 'vitest';
import {
  ancestorFolders,
  extractHookEvents,
  normalizeAgent,
  parseApplyPatch,
  resolveVaultPath,
} from '../../../plugin/src/live/protocol.ts';

describe('live protocol', () => {
  it('normalizes known agents and preserves custom color overrides', () => {
    const agy = normalizeAgent('agy', { antigravity: '#112233' });
    expect(agy).toEqual({ id: 'antigravity', name: 'Antigravity', short: 'agy', color: '#112233' });

    const claude = normalizeAgent('claude-code');
    expect(claude.name).toBe('Claude Code');
    expect(claude.short).toBe('claude');

    const codex = normalizeAgent('codex');
    expect(codex.name).toBe('Codex');
    expect(codex.short).toBe('codex');

    const custom = normalizeAgent('cursor-bot', undefined, { color: '#ff00aa' });
    expect(custom.id).toBe('cursor-bot');
    expect(custom.color).toBe('#ff00aa');
  });

  it('resolves vault paths safely and rejects escapes or internal directories', () => {
    const vault = '/Users/test/MyVault';
    expect(resolveVaultPath('/Users/test/MyVault/Notes/Plan.md', vault, undefined, '.obsidian')).toBe('Notes/Plan.md');
    expect(resolveVaultPath('Plan.md', vault, '/Users/test/MyVault/Notes', '.obsidian')).toBe('Notes/Plan.md');
    expect(resolveVaultPath('/Users/test/Other/Outside.md', vault, undefined, '.obsidian')).toBeUndefined();
    expect(resolveVaultPath('/Users/test/MyVault/../Secret.md', vault, undefined, '.obsidian')).toBeUndefined();
    expect(resolveVaultPath('/Users/test/MyVault/.obsidian/app.json', vault, undefined, '.obsidian')).toBeUndefined();
    expect(resolveVaultPath('/Users/test/MyVault/.duet/contributions/a.json', vault, undefined, '.obsidian')).toBeUndefined();
    expect(resolveVaultPath('/Users/test/MyVault/.git/HEAD', vault, undefined, '.obsidian')).toBeUndefined();
  });

  it('computes ancestor folders bottom-up', () => {
    expect(ancestorFolders('Projects/Law/2026/Memo.md')).toEqual(['Projects/Law/2026', 'Projects/Law', 'Projects']);
    expect(ancestorFolders('Welcome.md')).toEqual([]);
  });

  it('parses Antigravity camelCase PreToolUse, PostToolUse, and Stop payloads', () => {
    const pre = extractHookEvents({
      hookEventName: 'PreToolUse',
      conversationId: 'conv-1',
      cwd: '/vault',
      toolCall: {
        id: 'call-99',
        name: 'edit_file',
        args: {
          Path: '/vault/Notes/Draft.md',
          Target: 'old sentence',
          Replacement: 'better sentence',
        },
      },
    });
    expect(pre).toHaveLength(1);
    expect(pre[0]).toMatchObject({
      event: 'edit_start',
      agent: 'antigravity',
      sessionId: 'conv-1',
      callId: 'call-99',
      tool: 'edit_file',
      filePath: '/vault/Notes/Draft.md',
      preview: { target: 'old sentence', replacement: 'better sentence' },
    });

    const stop = extractHookEvents({ hookEventName: 'Stop', conversationId: 'conv-1', cwd: '/vault' });
    expect(stop).toEqual([expect.objectContaining({ event: 'session_stop', agent: 'antigravity', sessionId: 'conv-1' })]);
  });

  it('parses Claude Code Edit and Write hook payloads', () => {
    const events = extractHookEvents(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'cc-42',
        tool_use_id: 'tu-1',
        tool_name: 'Edit',
        cwd: '/vault',
        tool_input: {
          file_path: '/vault/Ideas.md',
          old_string: 'Draft v1',
          new_string: 'Draft v2',
        },
      },
      'claude',
    );
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      event: 'edit_start',
      agent: 'claude',
      sessionId: 'cc-42',
      callId: 'tu-1',
      filePath: '/vault/Ideas.md',
      preview: { target: 'Draft v1', replacement: 'Draft v2' },
    });
  });

  it('parses Codex apply_patch multi-file payloads and target snippets', () => {
    const patch = [
      '*** Begin Patch',
      '*** Update File: Notes/Spec.md',
      '@@ -1,3 +1,3 @@',
      ' # Spec',
      '-Legacy architecture paragraph',
      '+Updated architecture paragraph',
      '*** Add File: Notes/Summary.md',
      '+New summary note',
      '*** End Patch',
    ].join('\n');

    expect(parseApplyPatch(patch)).toEqual({
      paths: ['Notes/Spec.md', 'Notes/Summary.md'],
      preview: { target: 'Legacy architecture paragraph' },
    });

    const events = extractHookEvents(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'cx-7',
        tool_name: 'apply_patch',
        cwd: '/vault',
        tool_input: { patch },
      },
      'codex',
    );
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      event: 'edit_start',
      agent: 'codex',
      filePaths: ['Notes/Spec.md', 'Notes/Summary.md'],
      preview: { target: 'Legacy architecture paragraph' },
    });
  });
});
