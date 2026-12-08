import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

export const HOOK_DIR = path.join(homedir(), '.obsidian-ghostwriter');
export const HOOK_SCRIPT_PATH = path.join(HOOK_DIR, 'agent-hook.mjs');
export const HOOK_MARKER = 'agent-hook.mjs';

export interface HookTargetPaths {
  homeDir?: string;
  hookScriptPath?: string;
}

export interface HookInstallReport {
  scriptPath: string;
  updated: string[];
  skipped: string[];
}

export type HookHarness = 'antigravity' | 'claude' | 'codex';

const AGY_POST_MATCHER = 'edit_file|write_file|write_to_file|replace_file_content|multi_replace_file_content|run_command';
const CLAUDE_MATCHER = 'Edit|Write|MultiEdit|NotebookEdit|Bash';
const CODEX_MATCHER = 'apply_patch|Edit|Write|edit_file|write_file|Bash|shell|shell_command';

/**
 * Self-contained zero-dependency Node ESM hook script installed to `~/.obsidian-ghostwriter/agent-hook.mjs`.
 * Matches both direct vault paths and symlink-mirrored roots from `~/.obsidian-ghostwriter/instances.json`.
 */
export function buildHookScriptSource(): string {
  return `#!/usr/bin/env node
// Obsidian Ghostwriter — observer hook for Antigravity (agy), Claude Code, and Codex.
// Never blocks or errors if Obsidian is closed; strictly talks to 127.0.0.1.
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

const REGISTRY_FILE = path.join(homedir(), '.obsidian-ghostwriter', 'instances.json');
const TIMEOUT_MS = 280;

function parseArgs(argv) {
  let agent = '';
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--agent' && argv[i + 1]) {
      agent = argv[++i];
    } else if (argv[i].startsWith('--agent=')) {
      agent = argv[i].slice('--agent='.length);
    }
  }
  return { agent };
}

async function readStdin() {
  if (process.stdin.isTTY) return '';
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8').trim();
}

function extractCandidatePaths(payload) {
  const paths = [];
  if (!payload || typeof payload !== 'object') return paths;
  const add = (value) => {
    if (typeof value === 'string' && value.trim()) paths.push(value.trim());
  };
  add(payload.filePath);
  if (Array.isArray(payload.filePaths)) payload.filePaths.forEach(add);

  // Antigravity camelCase args
  const agyArgs = payload.toolCall && typeof payload.toolCall === 'object' ? payload.toolCall.args : undefined;
  if (agyArgs && typeof agyArgs === 'object') {
    add(agyArgs.Path);
    add(agyArgs.TargetFile);
    add(agyArgs.AbsolutePath);
    add(agyArgs.file_path);
    add(agyArgs.path);
  }

  // Claude Code / Codex tool_input
  const toolInput = payload.tool_input;
  if (typeof toolInput === 'string') {
    for (const line of toolInput.split(/\\r?\\n/)) {
      const m = /^\\*\\*\\*\\s+(?:Update|Add|Delete)\\s+File:\\s+(.+?)\\s*$/.exec(line);
      if (m && m[1]) add(m[1]);
    }
  } else if (toolInput && typeof toolInput === 'object') {
    add(toolInput.file_path);
    add(toolInput.notebook_path);
    add(toolInput.path);
    add(toolInput.target_file);
    const patch = toolInput.patch || toolInput.input || toolInput.raw;
    if (typeof patch === 'string') {
      for (const line of patch.split(/\\r?\\n/)) {
        const m = /^\\*\\*\\*\\s+(?:Update|Add|Delete)\\s+File:\\s+(.+?)\\s*$/.exec(line);
        if (m && m[1]) add(m[1]);
      }
    }
  }
  return paths;
}

function pathBelongsToRoot(targetPath, rootPath, cwd) {
  const root = path.resolve(rootPath);
  const resolved = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : cwd
      ? path.resolve(cwd, targetPath)
      : path.resolve(root, targetPath);
  const rel = path.relative(root, resolved);
  return resolved === root || (Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel));
}

function cwdRelatesToRoot(cwd, rootPath) {
  if (!cwd) return true;
  const root = path.resolve(rootPath);
  const resolved = path.resolve(cwd);
  if (resolved === root) return true;
  const relA = path.relative(root, resolved);
  if (relA && !relA.startsWith('..') && !path.isAbsolute(relA)) return true;
  const relB = path.relative(resolved, root);
  return Boolean(relB && !relB.startsWith('..') && !path.isAbsolute(relB));
}

function instanceRoots(inst) {
  const roots = [inst.vaultPath];
  if (Array.isArray(inst.mirrorRoots)) {
    for (const r of inst.mirrorRoots) {
      if (typeof r === 'string' && r.trim()) roots.push(r);
    }
  }
  return roots;
}

async function loadInstances() {
  try {
    const parsed = JSON.parse(await readFile(REGISTRY_FILE, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return [];
    return Object.values(parsed).filter((entry) => entry && typeof entry.port === 'number' && typeof entry.vaultPath === 'string');
  } catch {
    return [];
  }
}

async function postEvent(port, agent, body) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const query = agent ? \`?agent=\${encodeURIComponent(agent)}\` : '';
    await fetch(\`http://127.0.0.1:\${port}/event\${query}\`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      signal: controller.signal,
    });
  } catch {
    // Obsidian may be closed or busy; never block the coding agent.
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  const { agent } = parseArgs(process.argv);
  const raw = await readStdin();
  let payload;
  try {
    payload = raw ? JSON.parse(raw) : undefined;
  } catch {
    payload = undefined;
  }

  if (payload) {
    const instances = await loadInstances();
    if (instances.length) {
      const cwd =
        (typeof payload.cwd === 'string' && payload.cwd) ||
        (Array.isArray(payload.workspacePaths) && typeof payload.workspacePaths[0] === 'string' ? payload.workspacePaths[0] : '') ||
        process.cwd();
      const candidates = extractCandidatePaths(payload);
      const targets = instances.filter((inst) => {
        const roots = instanceRoots(inst);
        return candidates.length
          ? candidates.some((candidate) => roots.some((root) => pathBelongsToRoot(candidate, root, cwd)))
          : roots.some((root) => cwdRelatesToRoot(cwd, root));
      });
      if (targets.length) {
        await Promise.all(targets.map((inst) => postEvent(inst.port, agent, raw)));
      }
    }
  }

  // Antigravity PostToolUse and Stop hooks expect a valid JSON object on stdout.
  if (agent === 'antigravity' || agent === 'agy' || (payload && typeof payload.hookEventName === 'string')) {
    process.stdout.write('{}\\n');
  }
}

main().catch(() => {
  process.exitCode = 0;
});
`;
}

/**
 * Non-destructively merges the Ghostwriter observer hook into Antigravity `hooks.json`.
 * Uses `PostToolUse` and `Stop` only (never `PreToolUse`, which requires an explicit permission
 * `decision` in Antigravity and would either block or override user approvals).
 */
export function mergeAntigravityHooks(existing: Record<string, unknown>, scriptPath: string): Record<string, unknown> {
  const copy = { ...existing };
  delete copy['obsidian-duet-live'];
  const cmd = `node ${quoteForShell(scriptPath)} --agent antigravity`;
  return {
    ...copy,
    'obsidian-ghostwriter': {
      enabled: true,
      PostToolUse: [
        {
          matcher: AGY_POST_MATCHER,
          hooks: [{ type: 'command', command: cmd, timeout: 3 }],
        },
      ],
      Stop: [{ type: 'command', command: cmd, timeout: 3 }],
    },
  };
}

export function removeAntigravityHooks(existing: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...existing };
  delete copy['obsidian-ghostwriter'];
  delete copy['obsidian-duet-live'];
  return copy;
}

/** Non-destructively merges Ghostwriter hooks into Claude Code `settings.json` or Codex `hooks.json`. */
export function mergeStandardHooks(
  existing: Record<string, unknown>,
  harness: 'claude' | 'codex',
  scriptPath: string,
): Record<string, unknown> {
  const cmd = `node ${quoteForShell(scriptPath)} --agent ${harness}`;
  const matcher = harness === 'claude' ? CLAUDE_MATCHER : CODEX_MATCHER;
  const hooksObj = asObject(existing.hooks);

  const nextHooks: Record<string, unknown> = {
    ...hooksObj,
    PreToolUse: upsertHookGroup(hooksObj.PreToolUse, matcher, cmd),
    PostToolUse: upsertHookGroup(hooksObj.PostToolUse, matcher, cmd),
    Stop: upsertHookGroup(hooksObj.Stop, '', cmd),
  };

  return {
    ...existing,
    hooks: nextHooks,
  };
}

export function removeStandardHooks(existing: Record<string, unknown>): Record<string, unknown> {
  const hooksObj = asObject(existing.hooks);
  if (!Object.keys(hooksObj).length) return existing;

  const nextHooks: Record<string, unknown> = { ...hooksObj };
  for (const eventName of ['PreToolUse', 'PostToolUse', 'Stop']) {
    if (Array.isArray(nextHooks[eventName])) {
      const filtered = removeMatchingGroups(nextHooks[eventName]);
      if (filtered.length) nextHooks[eventName] = filtered;
      else delete nextHooks[eventName];
    }
  }

  return {
    ...existing,
    hooks: nextHooks,
  };
}

export async function installAgentHooks(
  harnesses: HookHarness[] = ['antigravity', 'claude', 'codex'],
  options: HookTargetPaths & { dryRun?: boolean } = {},
): Promise<HookInstallReport> {
  const home = options.homeDir ?? homedir();
  const scriptPath = options.hookScriptPath ?? path.join(home, '.obsidian-ghostwriter', 'agent-hook.mjs');
  const updated: string[] = [];
  const skipped: string[] = [];

  if (!options.dryRun) {
    await mkdir(path.dirname(scriptPath), { recursive: true });
    await writeFile(scriptPath, buildHookScriptSource(), 'utf8');
    await chmod(scriptPath, 0o755).catch(() => undefined);
  }

  for (const harness of harnesses) {
    const configPath = hookConfigPath(home, harness);
    const existing = await readJsonObject(configPath);
    const merged =
      harness === 'antigravity'
        ? mergeAntigravityHooks(existing, scriptPath)
        : mergeStandardHooks(existing, harness, scriptPath);

    if (!options.dryRun) {
      await mkdir(path.dirname(configPath), { recursive: true });
      await writeFile(configPath, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
    }
    updated.push(configPath);
  }

  return { scriptPath, updated, skipped };
}

export async function uninstallAgentHooks(
  harnesses: HookHarness[] = ['antigravity', 'claude', 'codex'],
  options: HookTargetPaths & { dryRun?: boolean } = {},
): Promise<HookInstallReport> {
  const home = options.homeDir ?? homedir();
  const scriptPath = options.hookScriptPath ?? path.join(home, '.obsidian-ghostwriter', 'agent-hook.mjs');
  const updated: string[] = [];
  const skipped: string[] = [];

  for (const harness of harnesses) {
    const configPath = hookConfigPath(home, harness);
    const raw = await readFile(configPath, 'utf8').catch(() => undefined);
    if (raw === undefined) {
      skipped.push(configPath);
      continue;
    }
    const existing = safeParseObject(raw);
    const cleaned =
      harness === 'antigravity' ? removeAntigravityHooks(existing) : removeStandardHooks(existing);

    if (!options.dryRun) {
      await writeFile(configPath, `${JSON.stringify(cleaned, null, 2)}\n`, 'utf8');
    }
    updated.push(configPath);
  }

  return { scriptPath, updated, skipped };
}

export function hookConfigPath(home: string, harness: HookHarness): string {
  switch (harness) {
    case 'antigravity':
      return path.join(home, '.gemini', 'config', 'hooks.json');
    case 'claude':
      return path.join(home, '.claude', 'settings.json');
    case 'codex':
      return path.join(home, '.codex', 'hooks.json');
  }
}

function upsertHookGroup(existingList: unknown, matcher: string, command: string): unknown[] {
  const cleaned = removeMatchingGroups(Array.isArray(existingList) ? existingList : []);
  const entry = matcher
    ? { matcher, hooks: [{ type: 'command', command, timeout: 3 }] }
    : { hooks: [{ type: 'command', command, timeout: 3 }] };
  return [...cleaned, entry];
}

function removeMatchingGroups(groups: unknown[]): unknown[] {
  const result: unknown[] = [];
  for (const group of groups) {
    if (!group || typeof group !== 'object') {
      result.push(group);
      continue;
    }
    const rec = group as Record<string, unknown>;
    if (typeof rec.command === 'string' && rec.command.includes(HOOK_MARKER)) continue;
    if (Array.isArray(rec.hooks)) {
      const remaining = rec.hooks.filter(
        (hook) =>
          !(
            hook &&
            typeof hook === 'object' &&
            typeof (hook as Record<string, unknown>).command === 'string' &&
            ((hook as Record<string, unknown>).command as string).includes(HOOK_MARKER)
          ),
      );
      if (remaining.length === 0) continue;
      result.push({ ...rec, hooks: remaining });
      continue;
    }
    result.push(group);
  }
  return result;
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

async function readJsonObject(filePath: string): Promise<Record<string, unknown>> {
  const raw = await readFile(filePath, 'utf8').catch(() => '');
  return safeParseObject(raw);
}

function safeParseObject(raw: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  try {
    return asObject(JSON.parse(raw));
  } catch {
    return {};
  }
}

function quoteForShell(filePath: string): string {
  return /\s/.test(filePath) ? `"${filePath.replace(/"/g, '\\"')}"` : filePath;
}
