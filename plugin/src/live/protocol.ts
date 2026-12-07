import path from 'node:path';

export type AgentKind = 'antigravity' | 'claude' | 'codex' | 'external';

export interface LiveAgentMeta {
  id: string;
  name: string;
  short: string;
  color: string;
}

export interface AgentColorOverrides {
  antigravity?: string;
  claude?: string;
  codex?: string;
  external?: string;
}

export const DEFAULT_LIVE_COLORS: Record<AgentKind, string> = {
  antigravity: '#6366f1',
  claude: '#d97757',
  codex: '#10a37f',
  external: '#0ea5e9',
};

const PRESETS: Record<AgentKind, Omit<LiveAgentMeta, 'color'>> = {
  antigravity: { id: 'antigravity', name: 'Antigravity', short: 'agy' },
  claude: { id: 'claude', name: 'Claude Code', short: 'claude' },
  codex: { id: 'codex', name: 'Codex', short: 'codex' },
  external: { id: 'external', name: 'External edit', short: 'edit' },
};

const AGENT_ALIASES: Record<string, AgentKind> = {
  agy: 'antigravity',
  antigravity: 'antigravity',
  gemini: 'antigravity',
  claude: 'claude',
  'claude-code': 'claude',
  'claude code': 'claude',
  codex: 'codex',
  'openai-codex': 'codex',
  external: 'external',
  agent: 'external',
};

export interface EditPreviewHint {
  target?: string;
  replacement?: string;
  line?: number;
}

export interface LiveEventPayload {
  event: 'edit_start' | 'edit_end' | 'session_stop' | 'heartbeat';
  agent: string;
  agentName?: string;
  color?: string;
  sessionId?: string;
  callId?: string;
  tool?: string;
  cwd?: string;
  filePath?: string;
  filePaths?: string[];
  preview?: EditPreviewHint;
  status?: string;
  timestamp?: number;
}

export function canonicalAgentKind(raw: string | undefined): AgentKind | undefined {
  if (!raw) return undefined;
  return AGENT_ALIASES[raw.trim().toLowerCase()];
}

export function normalizeAgent(
  raw: string | undefined,
  overrides?: AgentColorOverrides,
  custom?: { name?: string; color?: string },
): LiveAgentMeta {
  const kind = canonicalAgentKind(raw);
  if (kind) {
    const preset = PRESETS[kind];
    return {
      ...preset,
      name: custom?.name?.trim() || preset.name,
      color: custom?.color?.trim() || overrides?.[kind] || DEFAULT_LIVE_COLORS[kind],
    };
  }
  const clean = (raw ?? 'external').trim();
  const id = clean.toLowerCase().replace(/[^a-z0-9_-]+/g, '-') || 'external';
  const name = custom?.name?.trim() || (clean ? clean.charAt(0).toUpperCase() + clean.slice(1) : 'Agent');
  const short = id.slice(0, 8);
  return {
    id,
    name,
    short,
    color: custom?.color?.trim() || overrides?.external || DEFAULT_LIVE_COLORS.external,
  };
}

/** Internal folders that should never trigger user-facing file highlights. */
const IGNORED_DIRS = ['.duet', '.git', '.trash'];

export function isIgnoredVaultPath(relPath: string, configDir?: string): boolean {
  const normalized = toPosix(relPath).replace(/^\/+/, '');
  if (!normalized) return true;
  const dirs = configDir ? [...IGNORED_DIRS, toPosix(configDir).replace(/^\/+|\/+$/g, '')] : IGNORED_DIRS;
  return dirs.some((dir) => normalized === dir || normalized.startsWith(`${dir}/`));
}

export function toPosix(filePath: string): string {
  return filePath.replace(/\\/g, '/');
}

/**
 * Resolves an absolute or cwd-relative path against `vaultRootPath`.
 * Returns a normalized POSIX vault-relative path if the file lies inside the vault and is not ignored.
 */
export function resolveVaultPath(
  rawPath: string | undefined,
  vaultRootPath: string,
  cwd?: string,
  configDir?: string,
): string | undefined {
  if (!rawPath || !vaultRootPath) return undefined;
  const trimmed = rawPath.trim();
  if (!trimmed) return undefined;

  const rootResolved = path.resolve(vaultRootPath);
  const candidate = path.isAbsolute(trimmed)
    ? path.resolve(trimmed)
    : cwd
      ? path.resolve(cwd, trimmed)
      : path.resolve(rootResolved, trimmed);

  const relative = path.relative(rootResolved, candidate);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return undefined;
  const posix = toPosix(relative);
  if (isIgnoredVaultPath(posix, configDir)) return undefined;
  return posix;
}

/** Ancestor folder paths for a vault-relative file path (e.g. `a/b/c.md` -> `['a/b', 'a']`). */
export function ancestorFolders(vaultRelPath: string): string[] {
  const parts = toPosix(vaultRelPath).split('/').filter(Boolean);
  const folders: string[] = [];
  for (let i = parts.length - 1; i > 0; i--) {
    folders.push(parts.slice(0, i).join('/'));
  }
  return folders;
}

/** Parses Codex `apply_patch` unified patch text into affected file paths and a target snippet hint. */
export function parseApplyPatch(patchText: string): { paths: string[]; preview?: EditPreviewHint } {
  const paths = new Set<string>();
  let firstTarget: string | undefined;
  for (const line of patchText.split(/\r?\n/)) {
    const fileMatch = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+?)\s*$/.exec(line);
    if (fileMatch?.[1]) {
      paths.add(fileMatch[1].trim());
      continue;
    }
    const moveMatch = /^\*\*\*\s+Move\s+to:\s+(.+?)\s*$/.exec(line);
    if (moveMatch?.[1]) {
      paths.add(moveMatch[1].trim());
      continue;
    }
    if (!firstTarget && line.startsWith('-') && !line.startsWith('---')) {
      const candidate = line.slice(1).trim();
      if (candidate.length >= 3) firstTarget = line.slice(1);
    }
  }
  return { paths: [...paths], ...(firstTarget ? { preview: { target: firstTarget } } : {}) };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function parsePreviewHint(value: unknown): EditPreviewHint | undefined {
  const rec = asRecord(value);
  if (!rec) return undefined;
  const target = firstString(rec.target);
  const replacement = firstString(rec.replacement);
  const line = firstNumber(rec.line);
  return target || replacement || line !== undefined ? { target, replacement, line } : undefined;
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value;
  }
  return undefined;
}

function firstNumber(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return undefined;
}

function toolStatusLabel(tool: string | undefined): string {
  if (!tool) return 'Editing…';
  const lower = tool.toLowerCase();
  if (lower.includes('write') || lower.includes('create')) return 'Writing…';
  if (lower.includes('patch')) return 'Patching…';
  if (lower.includes('edit') || lower.includes('replace')) return 'Editing…';
  if (lower.includes('bash') || lower.includes('command') || lower.includes('shell')) return 'Running command…';
  return 'Editing…';
}

function isFileEditTool(tool: string): boolean {
  const lower = tool.toLowerCase();
  return (
    lower === 'edit' ||
    lower === 'write' ||
    lower === 'multiedit' ||
    lower === 'notebookedit' ||
    lower === 'edit_file' ||
    lower === 'write_file' ||
    lower === 'write_to_file' ||
    lower === 'replace_file_content' ||
    lower === 'multi_replace_file_content' ||
    lower === 'apply_patch' ||
    lower === 'create_file'
  );
}

function isShellTool(tool: string): boolean {
  const lower = tool.toLowerCase();
  return lower === 'bash' || lower === 'run_command' || lower === 'shell' || lower === 'shell_command';
}

/**
 * Normalizes either a direct `LiveEventPayload` OR a raw hook stdin JSON payload from
 * Antigravity (`agy`), Claude Code, or Codex into zero or more `LiveEventPayload` objects.
 */
export function extractHookEvents(raw: unknown, hintAgent?: string): LiveEventPayload[] {
  const obj = asRecord(raw);
  if (!obj) return [];

  // 1. Direct plugin protocol payload.
  if (
    obj.event === 'edit_start' ||
    obj.event === 'edit_end' ||
    obj.event === 'session_stop' ||
    obj.event === 'heartbeat'
  ) {
    return [
      {
        event: obj.event,
        agent: firstString(obj.agent, hintAgent) ?? 'external',
        agentName: firstString(obj.agentName),
        color: firstString(obj.color),
        sessionId: firstString(obj.sessionId),
        callId: firstString(obj.callId),
        tool: firstString(obj.tool),
        cwd: firstString(obj.cwd),
        filePath: firstString(obj.filePath),
        filePaths: Array.isArray(obj.filePaths)
          ? obj.filePaths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
          : undefined,
        preview: parsePreviewHint(obj.preview),
        status: firstString(obj.status),
        timestamp: firstNumber(obj.timestamp) ?? Date.now(),
      },
    ];
  }

  // 2. Antigravity (`agy`) camelCase hook payload: { hookEventName, conversationId, toolCall: { id, name, args }, cwd }.
  const agyEvent = firstString(obj.hookEventName);
  const toolCall = asRecord(obj.toolCall);
  if (agyEvent || toolCall || typeof obj.conversationId === 'string') {
    const agent = hintAgent ?? 'antigravity';
    const sessionId = firstString(obj.conversationId);
    const cwd = firstString(obj.cwd, Array.isArray(obj.workspacePaths) ? obj.workspacePaths[0] : undefined);
    if (agyEvent === 'Stop') {
      return [{ event: 'session_stop', agent, sessionId, cwd, timestamp: Date.now() }];
    }
    const mappedEvent = agyEvent === 'PreToolUse' ? 'edit_start' : agyEvent === 'PostToolUse' ? 'edit_end' : undefined;
    if (!mappedEvent || !toolCall) return [];
    const tool = firstString(toolCall.name) ?? '';
    const callId = firstString(toolCall.id);
    const args = asRecord(toolCall.args) ?? {};

    if (isFileEditTool(tool)) {
      const filePath = firstString(args.Path, args.TargetFile, args.AbsolutePath, args.file_path, args.path);
      const chunks = Array.isArray(args.ReplacementChunks) ? asRecord(args.ReplacementChunks[0]) : undefined;
      const target = firstString(args.Target, args.TargetContent, chunks?.TargetContent, args.old_string);
      const replacement = firstString(args.Replacement, args.ReplacementContent, args.Content, args.CodeContent, chunks?.ReplacementContent, args.new_string);
      const line = firstNumber(args.StartLine, chunks?.StartLine);
      const preview = target || replacement || line !== undefined ? { target, replacement, line } : undefined;
      return [
        {
          event: mappedEvent,
          agent,
          sessionId,
          callId,
          tool,
          cwd,
          filePath,
          preview,
          status: toolStatusLabel(tool),
          timestamp: Date.now(),
        },
      ];
    }

    if (isShellTool(tool)) {
      return [
        {
          event: mappedEvent,
          agent,
          sessionId,
          callId,
          tool,
          cwd,
          status: toolStatusLabel(tool),
          timestamp: Date.now(),
        },
      ];
    }
    return [];
  }

  // 3. Claude Code / Codex snake_case hook payload: { hook_event_name, session_id, tool_name, tool_input, cwd }.
  const hookEvent = firstString(obj.hook_event_name);
  const toolName = firstString(obj.tool_name);
  if (hookEvent || toolName) {
    const inferredAgent = hintAgent ?? (toolName === 'apply_patch' || toolName === 'shell_command' ? 'codex' : 'claude');
    const sessionId = firstString(obj.session_id);
    const callId = firstString(obj.tool_use_id, obj.call_id);
    const cwd = firstString(obj.cwd);

    if (hookEvent === 'Stop' || hookEvent === 'SubagentStop') {
      return [{ event: 'session_stop', agent: inferredAgent, sessionId, cwd, timestamp: Date.now() }];
    }
    const mappedEvent = hookEvent === 'PreToolUse' ? 'edit_start' : hookEvent === 'PostToolUse' ? 'edit_end' : undefined;
    if (!mappedEvent || !toolName) return [];

    if (toolName === 'apply_patch') {
      const rawPatch =
        typeof obj.tool_input === 'string'
          ? obj.tool_input
          : firstString(asRecord(obj.tool_input)?.input, asRecord(obj.tool_input)?.patch, asRecord(obj.tool_input)?.raw);
      if (rawPatch) {
        const parsed = parseApplyPatch(rawPatch);
        if (parsed.paths.length) {
          return [
            {
              event: mappedEvent,
              agent: inferredAgent,
              sessionId,
              callId,
              tool: toolName,
              cwd,
              filePaths: parsed.paths,
              preview: parsed.preview,
              status: 'Patching…',
              timestamp: Date.now(),
            },
          ];
        }
      }
      return [{ event: mappedEvent, agent: inferredAgent, sessionId, callId, tool: toolName, cwd, status: 'Patching…', timestamp: Date.now() }];
    }

    const input = asRecord(obj.tool_input) ?? {};
    if (isFileEditTool(toolName)) {
      const filePath = firstString(input.file_path, input.notebook_path, input.path, input.target_file);
      const firstEdit = Array.isArray(input.edits) ? asRecord(input.edits[0]) : undefined;
      const target = firstString(input.old_string, firstEdit?.old_string, input.target);
      const replacement = firstString(input.new_string, firstEdit?.new_string, input.content, input.new_source);
      const preview = target || replacement ? { target, replacement } : undefined;
      return [
        {
          event: mappedEvent,
          agent: inferredAgent,
          sessionId,
          callId,
          tool: toolName,
          cwd,
          filePath,
          preview,
          status: toolStatusLabel(toolName),
          timestamp: Date.now(),
        },
      ];
    }

    if (isShellTool(toolName)) {
      return [
        {
          event: mappedEvent,
          agent: inferredAgent,
          sessionId,
          callId,
          tool: toolName,
          cwd,
          status: toolStatusLabel(toolName),
          timestamp: Date.now(),
        },
      ];
    }
  }

  return [];
}
