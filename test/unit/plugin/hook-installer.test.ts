import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  installAgentHooks,
  mergeAntigravityHooks,
  mergeStandardHooks,
  removeAntigravityHooks,
  removeStandardHooks,
  uninstallAgentHooks,
} from '../../../plugin/src/live/hook-installer.ts';

describe('hook-installer', () => {
  it('merges and uninstalls Claude Code hooks without touching existing hooks like rtk', () => {
    const existing = {
      model: 'opus',
      hooks: {
        PreToolUse: [
          {
            matcher: 'Bash',
            hooks: [{ type: 'command', command: '/opt/homebrew/bin/rtk hook claude' }],
          },
        ],
      },
    };

    const once = mergeStandardHooks(existing, 'claude', '/tmp/agent-hook.mjs');
    // Idempotent second merge should not duplicate entries.
    const twice = mergeStandardHooks(once, 'claude', '/tmp/agent-hook.mjs');
    const pre = (twice.hooks as Record<string, unknown[]>).PreToolUse!;
    expect(pre).toHaveLength(2);
    expect(JSON.stringify(pre)).toContain('/opt/homebrew/bin/rtk hook claude');
    expect(JSON.stringify(pre)).toContain('agent-hook.mjs --agent claude');

    const cleaned = removeStandardHooks(twice);
    expect((cleaned.hooks as Record<string, unknown[]>).PreToolUse).toHaveLength(1);
    expect((cleaned.hooks as Record<string, unknown[]>).PostToolUse).toBeUndefined();
    expect(cleaned.model).toBe('opus');
  });

  it('merges and uninstalls Antigravity hooks without PreToolUse and removes legacy key', () => {
    const existing = {
      'my-linter': { PostToolUse: [{ matcher: 'run_command', hooks: [] }] },
      'obsidian-duet-live': { enabled: true },
    };
    const merged = mergeAntigravityHooks(existing, '/tmp/agent-hook.mjs');
    expect(merged['my-linter']).toEqual(existing['my-linter']);
    expect(merged['obsidian-duet-live']).toBeUndefined();
    const gw = merged['obsidian-ghostwriter'] as Record<string, unknown>;
    expect(gw).toBeDefined();
    expect(gw.PreToolUse).toBeUndefined();
    expect(gw.PostToolUse).toBeDefined();
    expect(gw.Stop).toBeDefined();

    const cleaned = removeAntigravityHooks(merged);
    expect(cleaned['my-linter']).toEqual(existing['my-linter']);
    expect(cleaned['obsidian-ghostwriter']).toBeUndefined();
  });

  it('writes script and all 3 config files cleanly in an isolated temp HOME', async () => {
    const home = await mkdtemp(path.join(tmpdir(), 'ghostwriter-hooks-'));
    try {
      await mkdir(path.join(home, '.claude'), { recursive: true });
      await writeFile(path.join(home, '.claude', 'settings.json'), JSON.stringify({ theme: 'dark' }), 'utf8');

      const report = await installAgentHooks(['antigravity', 'claude', 'codex'], { homeDir: home });
      expect(report.updated).toHaveLength(3);

      const script = await readFile(report.scriptPath, 'utf8');
      expect(script).toContain('mirrorRoots');

      const agy = JSON.parse(await readFile(path.join(home, '.gemini', 'config', 'hooks.json'), 'utf8')) as Record<string, unknown>;
      expect(agy['obsidian-ghostwriter']).toBeDefined();
      expect((agy['obsidian-ghostwriter'] as Record<string, unknown>).PreToolUse).toBeUndefined();

      const claude = JSON.parse(await readFile(path.join(home, '.claude', 'settings.json'), 'utf8')) as Record<string, unknown>;
      expect(claude.theme).toBe('dark');
      expect((claude.hooks as Record<string, unknown>).PreToolUse).toBeDefined();

      const codex = JSON.parse(await readFile(path.join(home, '.codex', 'hooks.json'), 'utf8')) as Record<string, unknown>;
      expect((codex.hooks as Record<string, unknown>).PreToolUse).toBeDefined();

      await uninstallAgentHooks(['antigravity', 'claude', 'codex'], { homeDir: home });
      const agyAfter = JSON.parse(await readFile(path.join(home, '.gemini', 'config', 'hooks.json'), 'utf8')) as Record<string, unknown>;
      expect(agyAfter['obsidian-ghostwriter']).toBeUndefined();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
