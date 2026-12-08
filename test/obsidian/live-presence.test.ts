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

describe('Obsidian Ghostwriter live presence and GitHub folder badges', { timeout: 120_000 }, () => {
  let obsidian: ObsidianInstance;
  let bridgePort: number;

  beforeAll(async () => {
    obsidian = await launchObsidian();
    await obsidian.page.setViewportSize({ width: 1280, height: 820 });
    bridgePort = await obsidian.page
      .waitForFunction(() => {
        const plugin = (window as any).app?.plugins?.plugins?.['obsidian-ghostwriter'];
        return plugin?.bridge?.port ?? 0;
      }, undefined, { timeout: 15_000 })
      .then((handle) => handle.jsonValue() as Promise<number>);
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
    expect(body.plugin).toBe('obsidian-ghostwriter');
    expect(body.port).toBe(bridgePort);
  });

  it('shows GitHub repo icon badge on published folders and live Google Docs edits + sidebar highlights', async () => {
    // Turn Meetings into a simulated GitHub-published repo folder inside the test vault.
    await mkdir(path.join(obsidian.vault, 'Meetings', '.git'), { recursive: true });
    await writeFile(
      path.join(obsidian.vault, 'Meetings', '.git', 'config'),
      '[remote "origin"]\n  url = https://github.com/kvngnsn/meetings-demo.git\n',
      'utf8',
    );
    await obsidian.page.evaluate(() => {
      (window as any).app.plugins.plugins['obsidian-ghostwriter'].sidebarHighlighter.refresh();
    });
    await obsidian.page.waitForSelector('.nav-folder-title[data-path="Meetings"] .ghostwriter-gh-badge[data-repo="kvngnsn/meetings-demo"]', {
      timeout: 8_000,
    });

    const welcomePath = path.join(obsidian.vault, 'Welcome.md');
    const original = await readFile(welcomePath, 'utf8');
    await openNote('Welcome.md');

    await obsidian.page.evaluate(() => {
      const folder = document.querySelector<HTMLElement>('.nav-folder-title[data-path="Meetings"]');
      if (folder?.parentElement?.classList.contains('is-collapsed')) folder.click();
    });

    const firstSentence = original.split('\n').find((line) => line.trim() && !line.startsWith('#')) ?? original.slice(0, 40);

    // 1. Direct edit_start (Claude/Codex/protocol) -> Google Docs live caret + sidebar pulse.
    const preRes = await postEvent({
      event: 'edit_start',
      agent: 'antigravity',
      sessionId: 'agy-demo-1',
      callId: 'tc-agy-1',
      filePath: welcomePath,
      preview: { target: firstSentence },
      status: 'Editing…',
    });
    expect(preRes.matched).toBe(true);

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

    // 2. Write edit to disk and fire PostToolUse.
    const updated = original.replace(
      firstSentence,
      'Live co-editing active: Antigravity, Claude Code, and Codex stream edits right into your vault.',
    );
    await writeFile(welcomePath, updated, 'utf8');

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

    await obsidian.waitForNote('Welcome.md', (text) => text.includes('Live co-editing active: Antigravity'), 15_000);
    await obsidian.page.waitForSelector('.duet-live-added', { timeout: 10_000 });
    await obsidian.page.waitForSelector('.duet-live-deleted', { timeout: 10_000 });
    await obsidian.page.waitForSelector('.cm-line.duet-live-line', { timeout: 10_000 });
    await obsidian.page.waitForSelector('.duet-live-banner.is-shown', { timeout: 10_000 });
    await obsidian.page.waitForSelector('.duet-live-status.is-shown', { timeout: 10_000 });

    if (process.env.CAPTURE_LIVE_SCREENSHOT) {
      await mkdir(path.dirname(process.env.CAPTURE_LIVE_SCREENSHOT), { recursive: true });
      await obsidian.page.waitForTimeout(350);
      await obsidian.page.screenshot({ path: process.env.CAPTURE_LIVE_SCREENSHOT });
    }

    expect(await obsidian.page.$('.nav-file-title[data-path="Welcome.md"].duet-live-file.is-recent')).not.toBeNull();
    await postEvent({ hook_event_name: 'Stop', session_id: 'claude-demo-1', cwd: obsidian.vault }, 'claude');
    await postEvent({ hook_event_name: 'Stop', session_id: 'codex-demo-1', cwd: obsidian.vault }, 'codex');
    await obsidian.page.waitForSelector('.nav-folder-title[data-path="Meetings"].duet-live-folder.is-recent', { timeout: 5_000 });
  });

  it('routes real Antigravity PostToolUse JSON through scripts/agent-hook.mjs into the running vault', async () => {
    const ideasPath = path.join(obsidian.vault, 'Ideas.md');
    const current = await readFile(ideasPath, 'utf8');
    await writeFile(ideasPath, `${current.trimEnd()}\n- Shipped Obsidian Ghostwriter\n`, 'utf8');

    const { stdout } = await runHookScript('antigravity', {
      hookEventName: 'PostToolUse',
      conversationId: 'agy-cli-hook-1',
      cwd: obsidian.vault,
      toolCall: {
        id: 'tc-hook-script-1',
        name: 'edit_file',
        args: { Path: ideasPath },
      },
    });
    expect(stdout.trim()).toBe('{}');
    await obsidian.page.waitForSelector('.nav-file-title[data-path="Ideas.md"].duet-live-file', { timeout: 8_000 });
    expect(await obsidian.page.textContent('.nav-file-title[data-path="Ideas.md"] .duet-live-badge-label')).toBe('agy');
  });

  it('detects zero-config unhooked external disk edits and ignores all in-Obsidian user edits', async () => {
    await obsidian.page.evaluate(() => {
      (window as any).app.plugins.plugins['obsidian-ghostwriter'].bridge.clearAll();
    });
    await openAtEnd(obsidian.page, 'Reading list.md');
    await obsidian.page.waitForTimeout(200);

    // 1. Plain typing + Enter list auto-continuation + Tab indent (non-input CM6 transactions) + explicit save.
    await obsidian.page.keyboard.type('- User typed book');
    await obsidian.page.keyboard.press('Enter');
    await obsidian.page.keyboard.press('Tab');
    await obsidian.page.keyboard.type('Nested note');
    await obsidian.page.waitForTimeout(300);
    expect(await obsidian.page.$('.nav-file-title[data-path="Reading list.md"].duet-live-file')).toBeNull();

    await obsidian.page.evaluate(async () => {
      const app = (window as any).app;
      const leaf = app.workspace.getLeavesOfType('markdown').find((l: any) => l.view?.file?.path === 'Reading list.md');
      await leaf?.view?.save?.();
    });
    await obsidian.page.waitForTimeout(500);
    expect(await obsidian.page.$('.nav-file-title[data-path="Reading list.md"].duet-live-file')).toBeNull();
    expect(await obsidian.page.$('.duet-live-added')).toBeNull();

    // 2. Internal vault.process (Properties panel / checkbox / backlink updates) and vault.create with content.
    await obsidian.page.evaluate(async () => {
      const app = (window as any).app;
      const file = app.vault.getFileByPath('Reading list.md');
      await app.vault.process(file, (text: string) => `${text.trimEnd()}\n- [x] Checked inside Obsidian\n`);
      await app.vault.create('User Created Note.md', '# Created inside Obsidian\n\nTemplate body\n');
    });
    await obsidian.page.waitForTimeout(700);
    expect(await obsidian.page.$('.nav-file-title[data-path="Reading list.md"].duet-live-file')).toBeNull();
    expect(await obsidian.page.$('.nav-file-title[data-path="User Created Note.md"].duet-live-file')).toBeNull();
    expect(await obsidian.page.$('.duet-live-added')).toBeNull();

    // 3. Genuine external disk write right afterward is still detected cleanly.
    const readingPath = path.join(obsidian.vault, 'Reading list.md');
    const currentDisk = await readFile(readingPath, 'utf8');
    await writeFile(readingPath, `${currentDisk.trimEnd()}\n- Added externally without hooks\n`, 'utf8');

    await obsidian.page.waitForSelector('.nav-file-title[data-path="Reading list.md"].duet-live-file', { timeout: 8_000 });
    await obsidian.page.waitForSelector('.duet-live-added', { timeout: 8_000 });
    expect(await obsidian.page.textContent('.nav-file-title[data-path="Reading list.md"] .duet-live-badge-label')).toBe('edit');
  });
});
