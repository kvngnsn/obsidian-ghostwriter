import fs from 'node:fs';
import path from 'node:path';
import type { VaultMirrorIndex } from './mirror.ts';

export interface GitHubRepoInfo {
  /** Canonical `owner/repo` slug (e.g. `kvngnsn/obsidian-ghostwriter`). */
  slug: string;
  /** Remote name where the GitHub URL was found (e.g. `origin`). */
  remote: string;
}

/**
 * Parses a `.git/config` file and returns the GitHub `owner/repo` slug if any remote points
 * to `github.com`. Prefers `[remote "origin"]` when multiple remotes exist (e.g. forks).
 */
export function parseGitHubRepoFromConfig(configText: string): GitHubRepoInfo | undefined {
  let currentRemote: string | undefined;
  let fallback: GitHubRepoInfo | undefined;

  for (const rawLine of configText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;

    if (line.startsWith('[')) {
      const section = /^\[remote\s+"([^"]+)"\]/i.exec(line);
      currentRemote = section?.[1];
      continue;
    }

    if (!currentRemote) continue;
    const urlMatch = /^url\s*=\s*(.+)$/i.exec(line);
    if (!urlMatch?.[1]) continue;

    const slug = extractGitHubSlug(urlMatch[1].trim());
    if (!slug) continue;
    const info: GitHubRepoInfo = { slug, remote: currentRemote };
    if (currentRemote === 'origin') return info;
    if (!fallback) fallback = info;
  }

  return fallback;
}

/** Extracts `owner/repo` from HTTPS, SSH, or git:// GitHub remote URLs. */
export function extractGitHubSlug(url: string): string | undefined {
  const cleaned = url.trim();
  const match =
    /^(?:https?:\/\/(?:[^/@]+@)?|ssh:\/\/git@|git:\/\/)github\.com\/([^/\s]+\/[^/\s#?]+?)(?:\.git)?\/?$/i.exec(cleaned) ??
    /^git@github\.com:([^/\s]+\/[^/\s#?]+?)(?:\.git)?\/?$/i.exec(cleaned);
  return match?.[1];
}

const CACHE_TTL_MS = 30_000;

interface CacheEntry {
  info: GitHubRepoInfo | undefined;
  checkedAt: number;
}

/**
 * Detects whether a vault folder corresponds to a GitHub-published repository by checking
 * `<folder>/.git/config` (and resolving through `VaultMirrorIndex` for symlink-mirror vaults).
 */
export class GitHubRepoDetector {
  private readonly cache = new Map<string, CacheEntry>();

  constructor(
    private readonly vaultRootPath: string,
    private readonly mirror?: VaultMirrorIndex,
  ) {}

  clear(): void {
    this.cache.clear();
  }

  repoForFolder(vaultRelFolder: string): GitHubRepoInfo | undefined {
    const clean = vaultRelFolder.replace(/^\/+|\/+$/g, '');
    if (!clean) return undefined;

    const now = Date.now();
    const cached = this.cache.get(clean);
    if (cached && now - cached.checkedAt < CACHE_TTL_MS) {
      return cached.info;
    }

    const candidates = new Set<string>([path.join(this.vaultRootPath, clean)]);
    if (this.mirror) {
      candidates.add(this.mirror.resolveFolderRealDir(clean));
    }

    let found: GitHubRepoInfo | undefined;
    for (const dir of candidates) {
      const gitConfig = resolveGitConfigPath(dir);
      if (!gitConfig) continue;
      try {
        const text = fs.readFileSync(gitConfig, 'utf8');
        found = parseGitHubRepoFromConfig(text);
        if (found) break;
      } catch {
        // Unreadable .git/config; skip.
      }
    }

    this.cache.set(clean, { info: found, checkedAt: now });
    return found;
  }
}

/** Handles both regular `.git/config` directories and worktree/submodule `.git` pointer files. */
function resolveGitConfigPath(folderPath: string): string | undefined {
  const dotGit = path.join(folderPath, '.git');
  try {
    const st = fs.statSync(dotGit);
    if (st.isDirectory()) {
      const cfg = path.join(dotGit, 'config');
      return fs.existsSync(cfg) ? cfg : undefined;
    }
    if (st.isFile()) {
      const pointer = fs.readFileSync(dotGit, 'utf8');
      const match = /^gitdir:\s*(.+)$/im.exec(pointer);
      if (!match?.[1]) return undefined;
      const gitDir = path.resolve(folderPath, match[1].trim());
      const directCfg = path.join(gitDir, 'config');
      if (fs.existsSync(directCfg)) return directCfg;
      // Worktrees keep shared remotes in `<commondir>/config`.
      const commonDirFile = path.join(gitDir, 'commondir');
      if (fs.existsSync(commonDirFile)) {
        const commonDir = path.resolve(gitDir, fs.readFileSync(commonDirFile, 'utf8').trim());
        const commonCfg = path.join(commonDir, 'config');
        if (fs.existsSync(commonCfg)) return commonCfg;
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}
