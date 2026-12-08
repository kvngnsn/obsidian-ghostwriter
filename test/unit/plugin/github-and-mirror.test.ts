import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  extractGitHubSlug,
  GitHubRepoDetector,
  parseGitHubRepoFromConfig,
} from '../../../plugin/src/live/github-badges.ts';
import { compactRoots, MIRROR_CONFIG_FILE, VaultMirrorIndex } from '../../../plugin/src/live/mirror.ts';

describe('GitHub repo detection', () => {
  it('extracts owner/repo from HTTPS, SSH, and git:// remote URLs', () => {
    expect(extractGitHubSlug('https://github.com/kvngnsn/obsidian-ghostwriter.git')).toBe('kvngnsn/obsidian-ghostwriter');
    expect(extractGitHubSlug('https://github.com/kvngnsn/obsidian-ghostwriter')).toBe('kvngnsn/obsidian-ghostwriter');
    expect(extractGitHubSlug('git@github.com:kvngnsn/no-slop.git')).toBe('kvngnsn/no-slop');
    expect(extractGitHubSlug('ssh://git@github.com/kvngnsn/click-everything.git')).toBe('kvngnsn/click-everything');
    expect(extractGitHubSlug('https://gitlab.com/user/project.git')).toBeUndefined();
  });

  it('prefers origin over upstream in forked .git/config files', () => {
    const config = `
[core]
  bare = false
[remote "upstream"]
  url = https://github.com/nathanaday/obsidian-duet.git
[remote "origin"]
  url = https://github.com/kvngnsn/obsidian-ghostwriter.git
`;
    expect(parseGitHubRepoFromConfig(config)).toEqual({
      slug: 'kvngnsn/obsidian-ghostwriter',
      remote: 'origin',
    });
  });

  it('detects GitHub repos on direct folders and through symlink-mirror vaults', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'gw-mirror-'));
    try {
      const projects = path.join(root, 'Projects');
      const mirror = path.join(root, 'Projects_MD');
      const repoDir = path.join(projects, 'my-repo');
      const localOnly = path.join(projects, 'local-only');

      await mkdir(path.join(repoDir, '.git'), { recursive: true });
      await writeFile(
        path.join(repoDir, '.git', 'config'),
        '[remote "origin"]\n  url = https://github.com/kvngnsn/my-repo.git\n',
        'utf8',
      );
      await writeFile(path.join(repoDir, 'README.md'), '# Repo\n', 'utf8');

      await mkdir(path.join(localOnly, '.git'), { recursive: true });
      await writeFile(path.join(localOnly, '.git', 'config'), '[core]\n  bare = false\n', 'utf8');

      await mkdir(path.join(mirror, 'my-repo'), { recursive: true });
      await mkdir(path.join(mirror, 'local-only'), { recursive: true });
      await writeFile(
        path.join(mirror, MIRROR_CONFIG_FILE),
        JSON.stringify({ sourceRoot: projects, excludeDirs: ['Law/data'], extensions: ['.md'] }),
        'utf8',
      );
      await symlink(path.join(repoDir, 'README.md'), path.join(mirror, 'my-repo', 'README.md'));

      const index = new VaultMirrorIndex(mirror);
      await index.refresh();
      expect(index.mirrorRoots.length).toBeGreaterThan(0);

      // Resolves existing symlinked file from real Projects path -> mirror vault path.
      expect(await index.resolveExternalPath(path.join(repoDir, 'README.md'))).toBe('my-repo/README.md');

      // Auto-links brand-new .md file created in mirrored sourceRoot.
      const newDoc = path.join(repoDir, 'NOTES.md');
      await writeFile(newDoc, '# New note\n', 'utf8');
      expect(await index.resolveExternalPath(newDoc, undefined, { autoLink: true })).toBe('my-repo/NOTES.md');

      // Respects excludeDirs in mirror config.
      await mkdir(path.join(projects, 'Law', 'data'), { recursive: true });
      const excluded = path.join(projects, 'Law', 'data', 'bulk.md');
      await writeFile(excluded, 'bulk\n', 'utf8');
      expect(await index.resolveExternalPath(excluded, undefined, { autoLink: true })).toBeUndefined();

      // Detects GitHub repo badge through mirror config, ignores local-only git folder.
      const detector = new GitHubRepoDetector(mirror, index);
      expect(detector.repoForFolder('my-repo')).toEqual({ slug: 'kvngnsn/my-repo', remote: 'origin' });
      expect(detector.repoForFolder('local-only')).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('supports copy-mode mirror vaults (for iCloud mobile sync) with explicit files/dirs and GitHub badges', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'gw-copy-mirror-'));
    try {
      const realProjects = path.join(root, 'Projects');
      const realCfg = path.join(root, 'GEMINI.md');
      const realMemDir = path.join(root, 'memory');
      const icloudVault = path.join(root, 'iCloudVault');

      await mkdir(path.join(realProjects, 'demo-repo', '.git'), { recursive: true });
      await writeFile(
        path.join(realProjects, 'demo-repo', '.git', 'config'),
        '[remote "origin"]\n  url = https://github.com/kvngnsn/demo-repo.git\n',
        'utf8',
      );
      const srcNote = path.join(realProjects, 'demo-repo', 'README.md');
      await writeFile(srcNote, '# v1\n', 'utf8');
      await writeFile(realCfg, '# Rules v1\n', 'utf8');
      await mkdir(realMemDir, { recursive: true });
      await writeFile(path.join(realMemDir, 'MEMORY.md'), '# Mem v1\n', 'utf8');

      await mkdir(path.join(icloudVault, 'demo-repo'), { recursive: true });
      await writeFile(
        path.join(icloudVault, MIRROR_CONFIG_FILE),
        JSON.stringify({
          mode: 'copy',
          sourceRoot: realProjects,
          files: { 'Global/GEMINI.md': realCfg },
          dirs: { 'Memories/Home': realMemDir },
          extensions: ['.md'],
        }),
        'utf8',
      );

      const index = new VaultMirrorIndex(icloudVault);
      await index.refresh();

      // Copy-mode creates real regular files (not symlinks!) on edit_end/autoLink.
      expect(await index.resolveExternalPath(srcNote, undefined, { autoLink: true })).toBe('demo-repo/README.md');
      const copiedStat = await lstat(path.join(icloudVault, 'demo-repo', 'README.md'));
      expect(copiedStat.isSymbolicLink()).toBe(false);
      expect(await readFile(path.join(icloudVault, 'demo-repo', 'README.md'), 'utf8')).toBe('# v1\n');

      // Explicit files & dirs also sync copies cleanly.
      expect(await index.resolveExternalPath(realCfg, undefined, { autoLink: true })).toBe('Global/GEMINI.md');
      expect(await readFile(path.join(icloudVault, 'Global', 'GEMINI.md'), 'utf8')).toBe('# Rules v1\n');
      expect(await index.resolveExternalPath(path.join(realMemDir, 'MEMORY.md'), undefined, { autoLink: true })).toBe('Memories/Home/MEMORY.md');
      expect(await readFile(path.join(icloudVault, 'Memories', 'Home', 'MEMORY.md'), 'utf8')).toBe('# Mem v1\n');

      // GitHub badge resolves through sourceRoot even with zero .git inside iCloud.
      const detector = new GitHubRepoDetector(icloudVault, index);
      expect(detector.repoForFolder('demo-repo')).toEqual({ slug: 'kvngnsn/demo-repo', remote: 'origin' });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('compacts nested mirror roots', () => {
    expect(compactRoots(['/a/b/c', '/a/b', '/x/y'])).toEqual(['/a/b', '/x/y']);
  });
});
