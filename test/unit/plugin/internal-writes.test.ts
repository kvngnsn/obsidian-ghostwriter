import type { TFile, Vault } from 'obsidian';
import { describe, expect, it } from 'vitest';
import { InternalWriteTracker, type VaultWriteSurface } from '../../../plugin/src/live/internal-writes.ts';

function fakeFile(filePath: string): TFile {
  return { path: filePath } as TFile;
}

describe('InternalWriteTracker', () => {
  it('matches exact internal modify writes and still catches a subsequent external write', () => {
    let clock = 1_000;
    const tracker = new InternalWriteTracker(5_000, () => clock);

    tracker.recordModify('Notes/Plan.md', 'Line 1\r\n- Item A');
    expect(tracker.consumeModify('Notes/Plan.md', 'Line 1\n- Item A')).toBe(true);
    // Consumed once, so an external write right afterward is not suppressed.
    expect(tracker.consumeModify('Notes/Plan.md', 'Line 1\n- Item A\n- External')).toBe(false);
    expect(tracker.consumeModify('Notes/Plan.md', 'Line 1\n- Item A')).toBe(false);

    // TTL expiration works cleanly.
    tracker.recordModify('Notes/Plan.md', 'Fresh');
    clock += 6_000;
    expect(tracker.consumeModify('Notes/Plan.md', 'Fresh')).toBe(false);
  });

  it('handles rapid successive internal saves before a single debounced disk event', () => {
    const tracker = new InternalWriteTracker();
    tracker.recordModify('Notes/Plan.md', 'A');
    tracker.recordModify('Notes/Plan.md', 'AB');
    tracker.recordModify('Notes/Plan.md', 'ABC');

    expect(tracker.consumeModify('Notes/Plan.md', 'ABC')).toBe(true);
    // Superseded entries are cleared once the latest save is consumed.
    expect(tracker.consumeModify('Notes/Plan.md', 'A')).toBe(false);
  });

  it('matches vault.append suffixes without suppressing unrelated external writes', () => {
    const tracker = new InternalWriteTracker();
    tracker.recordAppend('Daily.md', '\n- QuickAdd task');

    expect(tracker.consumeModify('Daily.md', '# Today\n- Unrelated external edit')).toBe(false);
    expect(tracker.consumeModify('Daily.md', '# Today\n- QuickAdd task')).toBe(true);
  });

  it('tracks vault.create and suppresses initial create+modify pair only for internal creates', () => {
    const tracker = new InternalWriteTracker();
    tracker.recordCreate('/New Note.md', '# Template\n');

    expect(tracker.consumeCreate('New Note.md', '# Template\n')).toBe(true);
    expect(tracker.consumeCreate('Other.md', '# External\n')).toBe(false);
  });

  it('wraps vault modify/append/process/create via monkey-around and cleanly uninstalls', async () => {
    const files = new Map<string, string>([['Doc.md', 'hello']]);
    const vault: VaultWriteSurface = {
      modify: (async (file: TFile, data: string) => {
        files.set(file.path, data);
      }) as Vault['modify'],
      append: (async (file: TFile, data: string) => {
        files.set(file.path, (files.get(file.path) ?? '') + data);
      }) as Vault['append'],
      process: (async (file: TFile, fn: (data: string) => string) => {
        const next = fn(files.get(file.path) ?? '');
        files.set(file.path, next);
        return next;
      }) as Vault['process'],
      create: (async (filePath: string, data: string) => {
        files.set(filePath, data);
        return fakeFile(filePath);
      }) as Vault['create'],
    };

    const tracker = new InternalWriteTracker();
    const uninstall = tracker.installVaultHooks(vault);

    await vault.modify(fakeFile('Doc.md'), 'hello **bold**');
    expect(tracker.consumeModify('Doc.md', 'hello **bold**')).toBe(true);

    await vault.process(fakeFile('Doc.md'), (prev) => `---\ntags: [demo]\n---\n${prev}`);
    expect(tracker.consumeModify('Doc.md', '---\ntags: [demo]\n---\nhello **bold**')).toBe(true);

    await vault.append(fakeFile('Doc.md'), '\n- [x] done');
    expect(tracker.consumeModify('Doc.md', files.get('Doc.md')!)).toBe(true);

    await vault.create('Created.md', '# Fresh note');
    expect(tracker.consumeCreate('Created.md', '# Fresh note')).toBe(true);

    uninstall();
    await vault.modify(fakeFile('Doc.md'), 'after uninstall');
    expect(tracker.consumeModify('Doc.md', 'after uninstall')).toBe(false);
  });

  it('migrates and removes tracked entries on rename and delete', () => {
    const tracker = new InternalWriteTracker();
    tracker.recordModify('Old.md', 'content');
    tracker.rename('Old.md', 'Folder/New.md');
    expect(tracker.consumeModify('Old.md', 'content')).toBe(false);
    expect(tracker.consumeModify('Folder/New.md', 'content')).toBe(true);

    tracker.recordModify('Temp.md', 'bye');
    tracker.remove('Temp.md');
    expect(tracker.consumeModify('Temp.md', 'bye')).toBe(false);
  });
});
