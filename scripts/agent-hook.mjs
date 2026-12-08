#!/usr/bin/env node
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

  const agyArgs = payload.toolCall && typeof payload.toolCall === 'object' ? payload.toolCall.args : undefined;
  if (agyArgs && typeof agyArgs === 'object') {
    add(agyArgs.Path);
    add(agyArgs.TargetFile);
    add(agyArgs.AbsolutePath);
    add(agyArgs.file_path);
    add(agyArgs.path);
  }

  const toolInput = payload.tool_input;
  if (typeof toolInput === 'string') {
    for (const line of toolInput.split(/\r?\n/)) {
      const m = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+?)\s*$/.exec(line);
      if (m && m[1]) add(m[1]);
    }
  } else if (toolInput && typeof toolInput === 'object') {
    add(toolInput.file_path);
    add(toolInput.notebook_path);
    add(toolInput.path);
    add(toolInput.target_file);
    const patch = toolInput.patch || toolInput.input || toolInput.raw;
    if (typeof patch === 'string') {
      for (const line of patch.split(/\r?\n/)) {
        const m = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+?)\s*$/.exec(line);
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
    const query = agent ? `?agent=${encodeURIComponent(agent)}` : '';
    await fetch(`http://127.0.0.1:${port}/event${query}`, {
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

  if (agent === 'antigravity' || agent === 'agy' || (payload && typeof payload.hookEventName === 'string')) {
    process.stdout.write('{}\n');
  }
}

main().catch(() => {
  process.exitCode = 0;
});
