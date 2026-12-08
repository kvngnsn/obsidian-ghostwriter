import { around } from 'monkey-around';
import type { TFile, Vault } from 'obsidian';
import { normalizeNewlines } from 'yami/document';
import { toPosix } from './protocol.ts';

function normalizeKey(filePath: string): string {
  return toPosix(filePath).replace(/^\/+|\/+$/g, '').replace(/\/+/g, '/');
}

const DEFAULT_TTL_MS = 10_000;
const MAX_ENTRIES_PER_PATH = 8;

interface TextEntry {
  text: string;
  at: number;
}

interface SuffixEntry {
  suffix: string;
  at: number;
}

export interface VaultWriteSurface {
  modify: Vault['modify'];
  append: Vault['append'];
  process: Vault['process'];
  create: Vault['create'];
}

/**
 * Tracks files written internally by Obsidian itself (auto-save, formatting commands,
 * checkbox toggles, Properties panel, automatic backlink updates, QuickAdd, new notes)
 * so the fallback external-edit watcher never misattributes Obsidian's own writes as
 * blue `External edit` activity, while still catching genuine out-of-band disk writes.
 */
export class InternalWriteTracker {
  private readonly modifiedTexts = new Map<string, TextEntry[]>();
  private readonly appendedSuffixes = new Map<string, SuffixEntry[]>();
  private readonly createdPaths = new Map<string, number>();

  constructor(
    private readonly ttlMs = DEFAULT_TTL_MS,
    private readonly now: () => number = () => Date.now(),
  ) {}

  recordModify(filePath: string, rawText: string): void {
    const key = normalizeKey(filePath);
    const text = normalizeNewlines(rawText);
    const ts = this.now();
    const list = this.prune(this.modifiedTexts.get(key), ts);
    if (list.at(-1)?.text === text) {
      list[list.length - 1] = { text, at: ts };
    } else {
      list.push({ text, at: ts });
      while (list.length > MAX_ENTRIES_PER_PATH) list.shift();
    }
    this.modifiedTexts.set(key, list);
  }

  recordAppend(filePath: string, appendedData: string): void {
    const key = normalizeKey(filePath);
    const suffix = normalizeNewlines(appendedData);
    const ts = this.now();
    const list = this.prune(this.appendedSuffixes.get(key), ts);
    list.push({ suffix, at: ts });
    while (list.length > MAX_ENTRIES_PER_PATH) list.shift();
    this.appendedSuffixes.set(key, list);
  }

  recordCreate(filePath: string, initialText: string): void {
    const key = normalizeKey(filePath);
    this.createdPaths.set(key, this.now());
    this.recordModify(key, initialText);
  }

  /**
   * Returns true if `diskText` matches a recent internal Obsidian write to `filePath`.
   * Consumes the matching entry (and older superseded entries) so a subsequent external
   * edit to the same file is detected immediately.
   */
  consumeModify(filePath: string, rawDiskText: string): boolean {
    const key = normalizeKey(filePath);
    const diskText = normalizeNewlines(rawDiskText);
    const ts = this.now();

    const texts = this.prune(this.modifiedTexts.get(key), ts);
    const matchIndex = findLastIndex(texts, (entry) => entry.text === diskText);
    if (matchIndex !== -1) {
      const remaining = texts.slice(matchIndex + 1);
      if (remaining.length) this.modifiedTexts.set(key, remaining);
      else this.modifiedTexts.delete(key);
      return true;
    }
    if (texts.length) this.modifiedTexts.set(key, texts);
    else this.modifiedTexts.delete(key);

    const suffixes = this.prune(this.appendedSuffixes.get(key), ts);
    const suffixIndex = findLastIndex(suffixes, (entry) => !entry.suffix || diskText.endsWith(entry.suffix));
    if (suffixIndex !== -1) {
      const remaining = suffixes.slice(suffixIndex + 1);
      if (remaining.length) this.appendedSuffixes.set(key, remaining);
      else this.appendedSuffixes.delete(key);
      return true;
    }
    if (suffixes.length) this.appendedSuffixes.set(key, suffixes);
    else this.appendedSuffixes.delete(key);

    return false;
  }

  /**
   * Returns true if `filePath` was just created internally via `vault.create(...)`.
   */
  consumeCreate(filePath: string, rawDiskText?: string): boolean {
    const key = normalizeKey(filePath);
    const ts = this.now();
    const createdAt = this.createdPaths.get(key);
    if (createdAt === undefined) return false;
    this.createdPaths.delete(key);
    if (ts - createdAt > this.ttlMs) return false;
    if (rawDiskText !== undefined) {
      this.consumeModify(key, rawDiskText);
    }
    return true;
  }

  rename(oldPath: string, newPath: string): void {
    const oldKey = normalizeKey(oldPath);
    const newKey = normalizeKey(newPath);
    const texts = this.modifiedTexts.get(oldKey);
    if (texts) {
      this.modifiedTexts.delete(oldKey);
      this.modifiedTexts.set(newKey, texts);
    }
    const suffixes = this.appendedSuffixes.get(oldKey);
    if (suffixes) {
      this.appendedSuffixes.delete(oldKey);
      this.appendedSuffixes.set(newKey, suffixes);
    }
    const created = this.createdPaths.get(oldKey);
    if (created !== undefined) {
      this.createdPaths.delete(oldKey);
      this.createdPaths.set(newKey, created);
    }
  }

  remove(filePath: string): void {
    const key = normalizeKey(filePath);
    this.modifiedTexts.delete(key);
    this.appendedSuffixes.delete(key);
    this.createdPaths.delete(key);
  }

  clear(): void {
    this.modifiedTexts.clear();
    this.appendedSuffixes.clear();
    this.createdPaths.clear();
  }

  /**
   * Co-operatively wraps Obsidian's vault write methods (`modify`, `append`, `process`, `create`)
   * using `monkey-around` and returns an uninstall function that cleanly restores them.
   */
  installVaultHooks(vault: VaultWriteSurface): () => void {
    const onModify = (filePath: string, data: string): void => this.recordModify(filePath, data);
    const onAppend = (filePath: string, data: string): void => this.recordAppend(filePath, data);
    const onCreate = (filePath: string, data: string): void => this.recordCreate(filePath, data);
    return around(vault, {
      modify(next) {
        return function (this: Vault, file: TFile, data: string, options) {
          onModify(file.path, data);
          return next.call(this, file, data, options);
        };
      },
      append(next) {
        return function (this: Vault, file: TFile, data: string, options) {
          onAppend(file.path, data);
          return next.call(this, file, data, options);
        };
      },
      process(next) {
        return function (this: Vault, file: TFile, fn: (data: string) => string, options) {
          const wrapped = (data: string): string => {
            const updated = fn(data);
            onModify(file.path, updated);
            return updated;
          };
          return next.call(this, file, wrapped, options);
        };
      },
      create(next) {
        return function (this: Vault, filePath: string, data: string, options) {
          onCreate(filePath, data);
          return next.call(this, filePath, data, options);
        };
      },
    });
  }

  private prune<T extends { at: number }>(entries: T[] | undefined, ts: number): T[] {
    if (!entries?.length) return [];
    return entries.filter((entry) => ts - entry.at <= this.ttlMs);
  }
}

function findLastIndex<T>(items: T[], predicate: (item: T) => boolean): number {
  for (let i = items.length - 1; i >= 0; i--) {
    if (predicate(items[i]!)) return i;
  }
  return -1;
}
