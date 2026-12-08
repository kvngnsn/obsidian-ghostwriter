import fs from 'node:fs';
import { copyFile, lstat, mkdir, readdir, readFile, realpath, symlink } from 'node:fs/promises';
import path from 'node:path';
import { isIgnoredVaultPath, toPosix } from './protocol.ts';

export const MIRROR_CONFIG_FILE = '.ghostwriter-mirror.json';

export interface MirrorConfig {
  /** Source directory mirrored by this vault (e.g. `/Users/kvngnsn/Projects`). */
  sourceRoot?: string;
  /** `'symlink'` (default) or `'copy'` (for iCloud Drive vaults where symlinks do not sync to mobile). */
  mode?: 'symlink' | 'copy';
  /** Explicit vault-relative file -> real absolute file mappings (e.g. `agentic_configs`). */
  files?: Record<string, string>;
  /** Explicit vault-relative folder -> real absolute folder mappings (e.g. `Memories/Claude Code - Home`). */
  dirs?: Record<string, string>;
  /** Folder names or relative prefixes to exclude when auto-linking/syncing new files. */
  excludeDirs?: string[];
  /** File extensions allowed when auto-linking/syncing new files (default: `['.md']`). */
  extensions?: string[];
}

const DEFAULT_EXCLUDE_DIRS = new Set([
  '.git',
  '.duet',
  '.trash',
  '.venv',
  'venv',
  'node_modules',
  '__pycache__',
  '.next',
  'dist',
  'build',
  'target',
  '.cache',
]);

/**
 * Indexes symlinked files and mirrored source roots inside a vault so external agent hooks
 * editing real target files (e.g. `/Users/kvngnsn/Projects/AWIMedia/iraq.md` or
 * `~/.gemini/config/GEMINI.md`) resolve cleanly back to vault-relative paths inside mirror
 * vaults like `~/Projects_MD` or `~/agentic_configs`.
 */
export class VaultMirrorIndex {
  private config: MirrorConfig | undefined;
  /** Canonical real file path -> POSIX vault-relative file path. */
  private readonly realFileToVault = new Map<string, string>();
  /** Canonical real directory path -> POSIX vault-relative folder path. */
  private readonly realDirToVault = new Map<string, string>();
  /** POSIX vault-relative folder path -> canonical real directory path. */
  private readonly vaultFolderToReal = new Map<string, string>();
  /** Additional external roots that hooks should route to this vault window. */
  private roots: string[] = [];

  constructor(
    private readonly vaultRootPath: string,
    private readonly configDir?: string,
  ) {}

  get mirrorConfig(): MirrorConfig | undefined {
    return this.config;
  }

  get mirrorRoots(): string[] {
    return this.roots;
  }

  /** Scans `.ghostwriter-mirror.json` and any symlinks inside the vault (fast bounded walk). */
  async refresh(): Promise<void> {
    this.realFileToVault.clear();
    this.realDirToVault.clear();
    this.vaultFolderToReal.clear();
    this.config = await this.loadConfig();

    const rootSet = new Set<string>();
    const vaultResolved = await safeRealpath(this.vaultRootPath);

    if (this.config?.sourceRoot) {
      const realSource = await safeRealpath(this.config.sourceRoot);
      if (realSource && realSource !== vaultResolved) {
        rootSet.add(realSource);
      }
    }

    if (this.config?.files) {
      for (const [vaultRel, targetAbs] of Object.entries(this.config.files)) {
        const cleanRel = toPosix(vaultRel).replace(/^\/+|\/+$/g, '');
        if (!cleanRel) continue;
        const realTarget = await safeRealpath(targetAbs);
        this.realFileToVault.set(realTarget, cleanRel);
        const parentDir = path.dirname(realTarget);
        if (!isInside(parentDir, vaultResolved)) rootSet.add(parentDir);
      }
    }

    if (this.config?.dirs) {
      for (const [vaultRel, targetAbs] of Object.entries(this.config.dirs)) {
        const cleanRel = toPosix(vaultRel).replace(/^\/+|\/+$/g, '');
        if (!cleanRel) continue;
        const realTarget = await safeRealpath(targetAbs);
        this.realDirToVault.set(realTarget, cleanRel);
        this.vaultFolderToReal.set(cleanRel, realTarget);
        if (!isInside(realTarget, vaultResolved)) rootSet.add(realTarget);
      }
    }

    await this.scanDir(this.vaultRootPath, '', vaultResolved, rootSet, 0);
    this.roots = compactRoots([...rootSet]);
  }

  /**
   * Resolves an external absolute/cwd-relative path to a vault-relative path using:
   * 1. Direct symlink or explicit `files` map (`realFileToVault`),
   * 2. Symlinked or explicit `dirs` ancestor folder map (`realDirToVault`),
   * 3. Explicit `.ghostwriter-mirror.json` sourceRoot mapping (optionally auto-linking or copying in `copy` mode).
   */
  async resolveExternalPath(
    rawPath: string | undefined,
    cwd?: string,
    options: { autoLink?: boolean } = {},
  ): Promise<string | undefined> {
    if (!rawPath?.trim()) return undefined;
    const candidate = path.isAbsolute(rawPath.trim())
      ? path.resolve(rawPath.trim())
      : cwd
        ? path.resolve(cwd, rawPath.trim())
        : path.resolve(this.vaultRootPath, rawPath.trim());
    const realCandidate = await safeRealpath(candidate);
    const copyMode = this.config?.mode === 'copy';

    const exact = this.realFileToVault.get(realCandidate) ?? this.realFileToVault.get(candidate);
    if (exact) {
      if (copyMode && options.autoLink) {
        await syncFileCopy(realCandidate, path.join(this.vaultRootPath, exact));
      }
      return exact;
    }

    // Check symlinked or explicit parent directories (e.g. `~/agentic_configs/Memories/Claude Code - Home/...`).
    for (const [realDir, vaultDir] of this.realDirToVault) {
      const rel = path.relative(realDir, realCandidate);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
        const joined = toPosix(vaultDir ? `${vaultDir}/${rel}` : rel);
        if (!isIgnoredVaultPath(joined, this.configDir)) {
          if (copyMode && options.autoLink) {
            await syncFileCopy(realCandidate, path.join(this.vaultRootPath, joined));
          }
          return joined;
        }
      }
    }

    // Check explicit `.ghostwriter-mirror.json` sourceRoot (e.g. `Projects_MD` -> `/Users/kvngnsn/Projects`).
    if (this.config?.sourceRoot) {
      const realSource = await safeRealpath(this.config.sourceRoot);
      const rel = path.relative(realSource, realCandidate);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
        const posixRel = toPosix(rel);
        if (this.isExcludedByConfig(posixRel)) return undefined;
        const allowedExts = this.config.extensions ?? ['.md'];
        const matchesExt = allowedExts.length === 0 || allowedExts.some((ext) => posixRel.toLowerCase().endsWith(ext.toLowerCase()));
        if (!matchesExt) return undefined;

        const destPath = path.join(this.vaultRootPath, posixRel);
        if (copyMode) {
          if (options.autoLink && existsSyncSafe(realCandidate)) {
            await syncFileCopy(realCandidate, destPath);
          }
          if (existsSyncSafe(destPath)) {
            this.realFileToVault.set(realCandidate, posixRel);
            return posixRel;
          }
        } else {
          if (options.autoLink && !existsSyncSafe(destPath) && existsSyncSafe(realCandidate)) {
            try {
              await mkdir(path.dirname(destPath), { recursive: true });
              await symlink(realCandidate, destPath);
              this.realFileToVault.set(realCandidate, posixRel);
            } catch {
              // Ignore race if symlink was created concurrently.
            }
          }
          if (existsSyncSafe(destPath)) {
            this.realFileToVault.set(realCandidate, posixRel);
            return posixRel;
          }
        }
      }
    }

    return undefined;
  }

  /**
   * Resolves a vault-relative folder path (e.g. `obsidian-ghostwriter` inside `~/Projects_MD`)
   * back to its real directory on disk (`/Users/kvngnsn/Projects/obsidian-ghostwriter`), used
   * by GitHub repo badge detection inside symlink-mirror vaults.
   */
  resolveFolderRealDir(vaultRelFolder: string): string {
    const clean = toPosix(vaultRelFolder).replace(/^\/+|\/+$/g, '');
    const mapped = this.vaultFolderToReal.get(clean);
    if (mapped) return mapped;

    const direct = path.join(this.vaultRootPath, clean);
    try {
      const st = fs.lstatSync(direct);
      if (st.isSymbolicLink()) {
        const real = fs.realpathSync(direct);
        this.vaultFolderToReal.set(clean, real);
        return real;
      }
    } catch {
      // Fall through to mirror config.
    }

    if (this.config?.sourceRoot) {
      const candidate = path.join(this.config.sourceRoot, clean);
      if (existsSyncSafe(candidate)) {
        this.vaultFolderToReal.set(clean, candidate);
        return candidate;
      }
    }

    return direct;
  }

  private async loadConfig(): Promise<MirrorConfig | undefined> {
    const configPath = path.join(this.vaultRootPath, MIRROR_CONFIG_FILE);
    try {
      const raw = await readFile(configPath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<MirrorConfig>;
      const sourceRoot = typeof parsed.sourceRoot === 'string' && parsed.sourceRoot.trim() ? path.resolve(parsed.sourceRoot.trim()) : undefined;
      const files = parsePathRecord(parsed.files);
      const dirs = parsePathRecord(parsed.dirs);
      if (!sourceRoot && !files && !dirs) return undefined;
      return {
        sourceRoot,
        mode: parsed.mode === 'copy' ? 'copy' : 'symlink',
        files,
        dirs,
        excludeDirs: Array.isArray(parsed.excludeDirs)
          ? parsed.excludeDirs.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
          : undefined,
        extensions: Array.isArray(parsed.extensions)
          ? parsed.extensions.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
          : ['.md'],
      };
    } catch {
      return undefined;
    }
  }

  private isExcludedByConfig(posixRel: string): boolean {
    if (isIgnoredVaultPath(posixRel, this.configDir)) return true;
    const parts = posixRel.split('/');
    for (const part of parts.slice(0, -1)) {
      if (DEFAULT_EXCLUDE_DIRS.has(part) || part.startsWith('.')) return true;
    }
    const extra = this.config?.excludeDirs ?? [];
    for (const pattern of extra) {
      const clean = toPosix(pattern).replace(/^\/+|\/+$/g, '');
      if (!clean) continue;
      if (clean.includes('/')) {
        if (posixRel === clean || posixRel.startsWith(`${clean}/`)) return true;
      } else if (parts.includes(clean)) {
        return true;
      }
    }
    return false;
  }

  private async scanDir(
    absDir: string,
    relPrefix: string,
    vaultResolved: string,
    rootSet: Set<string>,
    depth: number,
  ): Promise<void> {
    if (depth > 8) return;
    let entries;
    try {
      entries = await readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (entry.name.startsWith('.') || DEFAULT_EXCLUDE_DIRS.has(entry.name)) continue;
      const full = path.join(absDir, entry.name);
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;

      if (entry.isSymbolicLink()) {
        try {
          const target = await realpath(full);
          const targetStat = await lstat(target);
          if (targetStat.isDirectory()) {
            this.realDirToVault.set(target, rel);
            this.vaultFolderToReal.set(rel, target);
            if (!isInside(target, vaultResolved)) rootSet.add(target);
          } else if (targetStat.isFile()) {
            this.realFileToVault.set(target, rel);
            const parentDir = path.dirname(target);
            if (!isInside(parentDir, vaultResolved)) rootSet.add(parentDir);
          }
        } catch {
          // Broken symlink; skip gracefully.
        }
        continue;
      }

      if (entry.isDirectory()) {
        await this.scanDir(full, rel, vaultResolved, rootSet, depth + 1);
      }
    }
  }
}

/** Removes redundant child roots already covered by a parent root. */
export function compactRoots(roots: string[]): string[] {
  const sorted = [...new Set(roots.map((r) => path.resolve(r)))].sort((a, b) => a.length - b.length);
  const kept: string[] = [];
  for (const candidate of sorted) {
    if (kept.some((parent) => isInside(candidate, parent))) continue;
    kept.push(candidate);
  }
  return kept;
}

function isInside(target: string, parent: string): boolean {
  const rel = path.relative(parent, target);
  return target === parent || (Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel));
}

async function safeRealpath(target: string): Promise<string> {
  try {
    return await realpath(target);
  } catch {
    return path.resolve(target);
  }
}

function existsSyncSafe(target: string): boolean {
  try {
    fs.lstatSync(target);
    return true;
  } catch {
    return false;
  }
}

function parsePathRecord(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'string' && k.trim() && v.trim()) {
      out[k.trim()] = path.resolve(v.trim());
      count++;
    }
  }
  return count > 0 ? out : undefined;
}

async function syncFileCopy(srcAbs: string, destAbs: string): Promise<void> {
  try {
    if (!existsSyncSafe(srcAbs)) return;
    const srcBuf = await readFile(srcAbs);
    if (existsSyncSafe(destAbs)) {
      const destBuf = await readFile(destAbs).catch(() => undefined);
      if (destBuf && destBuf.equals(srcBuf)) return;
    }
    await mkdir(path.dirname(destAbs), { recursive: true });
    await copyFile(srcAbs, destAbs);
  } catch {
    // Ignore transient read/copy errors.
  }
}
