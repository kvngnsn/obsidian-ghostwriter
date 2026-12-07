import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launchObsidian, openAtEnd, type ObsidianInstance } from './harness.ts';

function runHookScript(agent: string, stdinPayload: unknown): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      [path.resolve('scripts/agent-hook.mjs'), '--agent', agent],
      { timeout: 5_000 },
      (error, stdout, stderr) => {
        if (error) reject(error);
        else resolve({ stdout, stderr });
      },
    );
    child.stdin?.end(JSON.stringify(stdinPayload));
  });
}

describe('Duet Live external agent presence in Obsidian', { timeout: 120_000 }, () => {
  let obsidian: ObsidianInstance;
  let bridgePort: number;

  beforeAll(async () => {
    obsidian = await launchObsidian();
    await obsidian.page.setViewportSize({ width: 1280, height: 820 });
    // Wait for the local HTTP bridge server to start listening.
    bridgePort = await obsidian.page.waitForFunction(() => {
      const plugin = (window as any).app?.plugins?.plugins?.['duet-live'];
      return plugin?.bridge?.port ?? 0;
    }, undefined, { timeout: 15_000 }).then((handle) => handle.jsonValue() as Promise<number>);
  });

  afterAll(async () => {
    await obsidian?.close();
  });

  async function postEvent(payload: unknown, agentQuery?: string): Promise<Record<string, unknown>> {
    const query = agentQuery ? `?agent=${encodeURIComponent(agentQuery)}` : '';
    const res = await fetch(`http://127.0.0.1:${bridgePort}/event${query}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    expect(res.status).toBe(200);
    return (await res.json()) as Record<string, unknown>;
  }

  async function openNote(notePath: string): Promise<void> {
    await obsidian.page.evaluate(async (target) => {
      const app = (window as any).app;
      await app.workspace.openLinkText(target, '', false);
    }, notePath);
    await obsidian.page.waitForSelector('.cm-editor', { timeout: 10_000 });
  }

  it('exposes /health on the loopback bridge server', async () => {
    const res = await fetch(`http://127.0.0.1:${bridgePort}/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.plugin).toBe('duet-live');
    expect(body.port).toBe(bridgePort);
  });

  it('shows Google Docs live caret, inline diffs, deleted chip, and multi-agent sidebar highlights', async () => {
    const welcomePath = path.join(obsidian.vault, 'Welcome.md');
    const original = await readFile(welcomePath, 'utf8');
    await openNote('Welcome.md');

    // Ensure the Meetings folder is expanded in File Explorer so nested files are also visible.
    await obsidian.page.evaluate(() => {
      const folder = document.querySelector<HTMLElement>('.nav-folder-title[data-path="Meetings"]');
      if (folder?.parentElement?.classList.contains('is-collapsed')) folder.click();
    });

    const firstSentence = original.split('\n').find((line) => line.trim() && !line.startsWith('#')) ?? original.slice(0, 40);

    // 1. Antigravity PreToolUse arrives BEFORE the edit hits disk.
    const preRes = await postEvent({
      hookEventName: 'PreToolUse',
      conversationId: 'agy-demo-1',
      cwd: obsidian.vault,
      toolCall: {
        id: 'tc-agy-1',
        name: 'edit_file',
        args: {
          Path: welcomePath,
          Target: firstSentence,
          Replacement: 'Live co-editing active: Antigravity, Claude Code, and Codex stream edits right into your vault.',
        },
      },
    });
    expect(preRes.matched).toBe(true);

    // Sidebar immediately glows in Antigravity color with pulsing `agy` badge, AND Google Docs caret appears.
    await obsidian.page.waitForSelector('.nav-file-title[data-path="Welcome.md"].duet-live-file.is-editing', { timeout: 8_000 });
    await obsidian.page.waitForSelector('.yami-caret-flag', { timeout: 8_000 });
    expect(await obsidian.page.textContent('.nav-file-title[data-path="Welcome.md"] .duet-live-badge-label')).toBe('agy');
    expect(await obsidian.page.textContent('.yami-caret-name')).toBe('Antigravity');

    // Simultaneously light up Claude Code on nested Meetings/2026-10-02 Standup.md and Codex on Reading list.md.
    await postEvent(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'claude-demo-1',
        tool_use_id: 'tc-claude-1',
        tool_name: 'Edit',
        cwd: obsidian.vault,
        tool_input: {
          file_path: path.join(obsidian.vault, 'Meetings', '2026-10-02 Standup.md'),
          old_string: 'Standup',
          new_string: 'Standup notes',
        },
      },
      'claude',
    );
    await postEvent(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'codex-demo-1',
        tool_use_id: 'tc-codex-1',
        tool_name: 'apply_patch',
        cwd: obsidian.vault,
        tool_input: {
          patch: '*** Begin Patch\n*** Update File: Reading list.md\n@@ -1 +1 @@\n-Old book\n+New book\n*** End Patch',
        },
      },
      'codex',
    );

    await obsidian.page.waitForSelector('.nav-folder-title[data-path="Meetings"].duet-live-folder.is-editing', { timeout: 8_000 });
    await obsidian.page.waitForSelector('.nav-file-title[data-path="Meetings/2026-10-02 Standup.md"].duet-live-file.is-editing', { timeout: 8_000 });
    await obsidian.page.waitForSelector('.nav-file-title[data-path="Reading list.md"].duet-live-file.is-editing', { timeout: 8_000 });

    // 2. Write the Antigravity edit to disk and fire PostToolUse.
    const updated = original.replace(
      firstSentence,
      'Live co-editing active: Antigravity, Claude Code, and Codex stream edits right into your vault.',
    );
    await writeFile(welcomePath, updated, 'utf8');

    // Trigger checkDisk immediately via PostToolUse (while keeping Claude + Codex active in sidebar for the screenshot!).
    await postEvent({
      hookEventName: 'PostToolUse',
      conversationId: 'agy-demo-1',
      cwd: obsidian.vault,
      toolCall: {
        id: 'tc-agy-1',
        name: 'edit_file',
        args: { Path: welcomePath },
      },
    });

    // Wait for the merged text, inline added highlight, deleted strikethrough chip, and left line bar.
    await obsidian.waitForNote('Welcome.md', (text) => text.includes('Live co-editing active: Antigravity'), 15_000);
    await obsidian.page.waitForSelector('.duet-live-added', { timeout: 10_000 });
    await obsidian.page.waitForSelector('.duet-live-deleted', { timeout: 10_000 });
    await obsidian.page.waitForSelector('.cm-line.duet-live-line', { timeout: 10_000 });
    await obsidian.page.waitForSelector('.duet-live-banner.is-shown', { timeout: 10_000 });
    await obsidian.page.waitForSelector('.duet-live-status.is-shown', { timeout: 10_000 });

    // Capture a crisp screenshot of the live UI (caret + inline diff + deleted ghost + multi-agent sidebar)!
    if (process.env.CAPTURE_LIVE_SCREENSHOT) {
      await mkdir(path.dirname(process.env.CAPTURE_LIVE_SCREENSHOT), { recursive: true });
      // Wait a tiny beat so the animated typing completes while the caret & diff highlights are still visible.
      await obsidian.page.waitForTimeout(350);
      await obsidian.page.screenshot({ path: process.env.CAPTURE_LIVE_SCREENSHOT });
    }

    // Finish Claude & Codex calls and verify Welcome.md transitioned cleanly from editing to recent.
    expect(await obsidian.page.$('.nav-file-title[data-path="Welcome.md"].duet-live-file.is-recent')).not.toBeNull();
    await postEvent({ hook_event_name: 'Stop', session_id: 'claude-demo-1', cwd: obsidian.vault }, 'claude');
    await postEvent({ hook_event_name: 'Stop', session_id: 'codex-demo-1', cwd: obsidian.vault }, 'codex');
    await obsidian.page.waitForSelector('.nav-folder-title[data-path="Meetings"].duet-live-folder.is-recent', { timeout: 5_000 });
  });

  it('routes real stdin hook JSON through scripts/agent-hook.mjs into the running vault', async () => {
    const ideasPath = path.join(obsidian.vault, 'Ideas.md');
    const { stdout } = await runHookScript('antigravity', {
      hookEventName: 'PreToolUse',
      conversationId: 'agy-cli-hook-1',
      cwd: obsidian.vault,
      toolCall: {
        id: 'tc-hook-script-1',
        name: 'edit_file',
        args: { Path: ideasPath, Target: 'Ideas' },
      },
    });
    // Antigravity hooks expect valid JSON on stdout.
    expect(stdout.trim()).toBe('{}');
    await obsidian.page.waitForSelector('.nav-file-title[data-path="Ideas.md"].duet-live-file.is-editing', { timeout: 8_000 });
    await runHookScript('antigravity', {
      hookEventName: 'Stop',
      conversationId: 'agy-cli-hook-1',
      cwd: obsidian.vault,
    });
  });

  it('detects zero-config unhooked external disk edits and ignores normal user typing', async () => {
    await obsidian.page.evaluate(() => {
      (window as any).app.plugins.plugins['duet-live'].bridge.clearAll();
    });
    await openAtEnd(obsidian.page, 'Reading list.md');
    await obsidian.page.waitForTimeout(200);

    // 1. User types in Obsidian -> should NOT trigger external agent badge.
    await obsidian.page.keyboard.type('- User typed book');
    await obsidian.page.waitForTimeout(300);
    expect(await obsidian.page.$('.nav-file-title[data-path="Reading list.md"].duet-live-file')).toBeNull();

    // Save through Obsidian and wait for disk write -> still no false positive.
    await obsidian.page.evaluate(async () => {
      const app = (window as any).app;
      const leaf = app.workspace.getLeavesOfType('markdown').find((l: any) => l.view?.file?.path === 'Reading list.md');
      await leaf?.view?.save?.();
    });
    await obsidian.page.waitForTimeout(500);
    expect(await obsidian.page.$('.nav-file-title[data-path="Reading list.md"].duet-live-file')).toBeNull();

    // 2. Now write directly on disk WITHOUT sending any hook -> fallback watcher highlights both editor & sidebar as external edit.
    const readingPath = path.join(obsidian.vault, 'Reading list.md');
    const currentDisk = await readFile(readingPath, 'utf8');
    await writeFile(readingPath, `${currentDisk.trimEnd()}\n- Added externally without hooks\n`, 'utf8');

    await obsidian.page.waitForSelector('.nav-file-title[data-path="Reading list.md"].duet-live-file', { timeout: 8_000 });
    await obsidian.page.waitForSelector('.duet-live-added', { timeout: 8_000 });
    expect(await obsidian.page.textContent('.nav-file-title[data-path="Reading list.md"] .duet-live-badge-label')).toBe('edit');
  });
});
