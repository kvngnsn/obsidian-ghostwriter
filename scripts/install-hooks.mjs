#!/usr/bin/env node
// Installs or uninstalls Obsidian Duet Live hooks for Antigravity (agy), Claude Code, and Codex.
// Usage:
//   node scripts/install-hooks.mjs
//   node scripts/install-hooks.mjs --agent antigravity,claude,codex
//   node scripts/install-hooks.mjs --dry-run
//   node scripts/install-hooks.mjs --uninstall
import { chmod, copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE_SCRIPT = path.join(ROOT, 'scripts', 'agent-hook.mjs');
const HOOK_MARKER = 'agent-hook.mjs';

const AGY_PRE_MATCHER = 'edit_file|write_file|write_to_file|replace_file_content|multi_replace_file_content';
const AGY_POST_MATCHER = 'edit_file|write_file|write_to_file|replace_file_content|multi_replace_file_content|run_command';
const CLAUDE_MATCHER = 'Edit|Write|MultiEdit|NotebookEdit|Bash';
const CODEX_MATCHER = 'apply_patch|Edit|Write|edit_file|write_file|Bash|shell|shell_command';

const { values } = parseArgs({
  options: {
    agent: { type: 'string', default: 'all' },
    uninstall: { type: 'boolean', default: false },
    'dry-run': { type: 'boolean', default: false },
    home: { type: 'string' },
  },
});

const home = values.home ? path.resolve(values.home) : homedir();
const scriptPath = path.join(home, '.obsidian-duet-live', 'agent-hook.mjs');
const dryRun = Boolean(values['dry-run']);

const ALIASES = {
  agy: 'antigravity',
  antigravity: 'antigravity',
  claude: 'claude',
  'claude-code': 'claude',
  codex: 'codex',
};

const targets =
  values.agent === 'all'
    ? ['antigravity', 'claude', 'codex']
    : [...new Set(values.agent.split(',').map((item) => ALIASES[item.trim().toLowerCase()]).filter(Boolean))];

if (!targets.length) {
  console.error('Unknown --agent value. Use: all, antigravity (or agy), claude, codex.');
  process.exit(1);
}

function quote(p) {
  return /\s/.test(p) ? `"${p.replace(/"/g, '\\"')}"` : p;
}

function asObj(v) {
  return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
}

async function readJson(filePath) {
  try {
    return asObj(JSON.parse(await readFile(filePath, 'utf8')));
  } catch {
    return {};
  }
}

function removeMatching(groups) {
  if (!Array.isArray(groups)) return [];
  const out = [];
  for (const group of groups) {
    if (!group || typeof group !== 'object') {
      out.push(group);
      continue;
    }
    if (typeof group.command === 'string' && group.command.includes(HOOK_MARKER)) continue;
    if (Array.isArray(group.hooks)) {
      const kept = group.hooks.filter((h) => !(h && typeof h.command === 'string' && h.command.includes(HOOK_MARKER)));
      if (!kept.length) continue;
      out.push({ ...group, hooks: kept });
      continue;
    }
    out.push(group);
  }
  return out;
}

function upsert(groups, matcher, command) {
  const cleaned = removeMatching(groups);
  const entry = matcher
    ? { matcher, hooks: [{ type: 'command', command, timeout: 3 }] }
    : { hooks: [{ type: 'command', command, timeout: 3 }] };
  return [...cleaned, entry];
}

function configPathFor(harness) {
  if (harness === 'antigravity') return path.join(home, '.gemini', 'config', 'hooks.json');
  if (harness === 'claude') return path.join(home, '.claude', 'settings.json');
  return path.join(home, '.codex', 'hooks.json');
}

if (!values.uninstall && !dryRun) {
  await mkdir(path.dirname(scriptPath), { recursive: true });
  await copyFile(SOURCE_SCRIPT, scriptPath);
  await chmod(scriptPath, 0o755).catch(() => undefined);
  console.log(`Installed hook script -> ${scriptPath}`);
}

for (const harness of targets) {
  const configPath = configPathFor(harness);
  const existing = await readJson(configPath);
  let next;

  if (values.uninstall) {
    if (harness === 'antigravity') {
      next = { ...existing };
      delete next['obsidian-duet-live'];
    } else {
      const hooks = { ...asObj(existing.hooks) };
      for (const ev of ['PreToolUse', 'PostToolUse', 'Stop']) {
        if (Array.isArray(hooks[ev])) {
          const kept = removeMatching(hooks[ev]);
          if (kept.length) hooks[ev] = kept;
          else delete hooks[ev];
        }
      }
      next = { ...existing, hooks };
    }
  } else if (harness === 'antigravity') {
    const cmd = `node ${quote(scriptPath)} --agent antigravity`;
    next = {
      ...existing,
      'obsidian-duet-live': {
        enabled: true,
        PreToolUse: [{ matcher: AGY_PRE_MATCHER, hooks: [{ type: 'command', command: cmd, timeout: 3 }] }],
        PostToolUse: [{ matcher: AGY_POST_MATCHER, hooks: [{ type: 'command', command: cmd, timeout: 3 }] }],
        Stop: [{ type: 'command', command: cmd, timeout: 3 }],
      },
    };
  } else {
    const cmd = `node ${quote(scriptPath)} --agent ${harness}`;
    const matcher = harness === 'claude' ? CLAUDE_MATCHER : CODEX_MATCHER;
    const hooks = asObj(existing.hooks);
    next = {
      ...existing,
      hooks: {
        ...hooks,
        PreToolUse: upsert(hooks.PreToolUse, matcher, cmd),
        PostToolUse: upsert(hooks.PostToolUse, matcher, cmd),
        Stop: upsert(hooks.Stop, '', cmd),
      },
    };
  }

  if (dryRun) {
    console.log(`[dry-run] Would ${values.uninstall ? 'clean' : 'update'} ${configPath}`);
  } else {
    await mkdir(path.dirname(configPath), { recursive: true });
    await writeFile(configPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    console.log(`${values.uninstall ? 'Cleaned' : 'Updated'} ${harness} hooks -> ${configPath}`);
  }
}
