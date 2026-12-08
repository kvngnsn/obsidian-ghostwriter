import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

export interface VaultInstanceRecord {
  vaultPath: string;
  /** Additional real filesystem roots mirrored via symlinks into this vault. */
  mirrorRoots?: string[];
  port: number;
  pid: number;
  updatedAt: number;
}

export const REGISTRY_DIR = path.join(homedir(), '.obsidian-ghostwriter');
export const REGISTRY_FILE = path.join(REGISTRY_DIR, 'instances.json');

const MAX_BODY_BYTES = 2 * 1024 * 1024;

export interface BridgeServerCallbacks {
  vaultPath: string;
  getMirrorRoots?: () => string[];
  onEvent: (payload: unknown, hintAgent?: string) => Promise<{ matched: boolean; paths: string[] }>;
  getSummary: () => { activeFiles: string[]; recentFiles: string[] };
}

/**
 * Lightweight loopback HTTP server (`127.0.0.1`) that receives live edit hook events from
 * Antigravity (`agy`), Claude Code, and Codex, and registers this vault window (plus any
 * mirrored symlink roots) in `~/.obsidian-ghostwriter/instances.json`.
 */
export class LiveBridgeServer {
  private server: Server | undefined;
  private boundPort: number | undefined;
  private closed = false;

  constructor(private readonly callbacks: BridgeServerCallbacks) {}

  get port(): number | undefined {
    return this.boundPort;
  }

  get listening(): boolean {
    return Boolean(this.server?.listening && this.boundPort);
  }

  async start(preferredPort: number): Promise<number> {
    await this.stop();
    this.closed = false;

    const server = createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    const port = await listenWithFallback(server, preferredPort);
    if (this.closed) {
      await closeServer(server);
      return port;
    }

    this.server = server;
    this.boundPort = port;
    await this.registerInstance(port).catch((error) => {
      console.error('Obsidian Ghostwriter: failed to write vault registry', error);
    });
    return port;
  }

  async refreshRegistration(): Promise<void> {
    if (!this.boundPort || this.closed) return;
    await this.registerInstance(this.boundPort).catch((error) => {
      console.error('Obsidian Ghostwriter: failed to refresh vault registry', error);
    });
  }

  async stop(): Promise<void> {
    this.closed = true;
    const server = this.server;
    this.server = undefined;
    this.boundPort = undefined;
    if (server) await closeServer(server);
    await this.unregisterInstance().catch(() => undefined);
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');

    if (req.method === 'GET' && url.pathname === '/health') {
      const summary = this.callbacks.getSummary();
      res.statusCode = 200;
      res.end(
        JSON.stringify({
          ok: true,
          plugin: 'obsidian-ghostwriter',
          vaultPath: this.callbacks.vaultPath,
          mirrorRoots: this.callbacks.getMirrorRoots?.() ?? [],
          port: this.boundPort,
          ...summary,
        }),
      );
      return;
    }

    if (req.method === 'POST' && url.pathname === '/event') {
      try {
        const rawBody = await readBody(req);
        const parsed: unknown = rawBody ? JSON.parse(rawBody) : {};
        const hintAgent = url.searchParams.get('agent') ?? undefined;
        const result = await this.callbacks.onEvent(parsed, hintAgent);
        res.statusCode = 200;
        res.end(JSON.stringify({ ok: true, ...result }));
      } catch (error) {
        res.statusCode = 400;
        res.end(JSON.stringify({ ok: false, error: (error as Error).message }));
      }
      return;
    }

    res.statusCode = 404;
    res.end(JSON.stringify({ ok: false, error: 'Not found' }));
  }

  private async registerInstance(port: number): Promise<void> {
    const resolvedVault = path.resolve(this.callbacks.vaultPath);
    const mirrorRoots = this.callbacks.getMirrorRoots?.() ?? [];
    const registry = await readRegistry();
    pruneDeadProcesses(registry);
    registry[resolvedVault] = {
      vaultPath: resolvedVault,
      ...(mirrorRoots.length ? { mirrorRoots } : {}),
      port,
      pid: process.pid,
      updatedAt: Date.now(),
    };
    await writeRegistry(registry);
  }

  private async unregisterInstance(): Promise<void> {
    const resolvedVault = path.resolve(this.callbacks.vaultPath);
    const registry = await readRegistry();
    const existing = registry[resolvedVault];
    if (existing && existing.pid === process.pid) {
      delete registry[resolvedVault];
      await writeRegistry(registry);
    }
  }
}

async function listenWithFallback(server: Server, preferredPort: number): Promise<number> {
  const tryListen = (port: number) =>
    new Promise<number>((resolve, reject) => {
      const onError = (error: NodeJS.ErrnoException) => {
        server.off('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        server.off('error', onError);
        const address = server.address();
        if (!address || typeof address === 'string') {
          reject(new Error('Bridge server did not bind to a TCP port.'));
          return;
        }
        resolve(address.port);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, '127.0.0.1');
    });

  try {
    return await tryListen(preferredPort);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE' && preferredPort !== 0) {
      return await tryListen(0);
    }
    throw error;
  }
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('Request body too large.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readRegistry(): Promise<Record<string, VaultInstanceRecord>> {
  try {
    const raw = await readFile(REGISTRY_FILE, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, VaultInstanceRecord>)
      : {};
  } catch {
    return {};
  }
}

async function writeRegistry(registry: Record<string, VaultInstanceRecord>): Promise<void> {
  await mkdir(REGISTRY_DIR, { recursive: true });
  const tmp = `${REGISTRY_FILE}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, JSON.stringify(registry, null, 2), 'utf8');
  await rename(tmp, REGISTRY_FILE);
}

function pruneDeadProcesses(registry: Record<string, VaultInstanceRecord>): void {
  for (const [key, entry] of Object.entries(registry)) {
    if (!entry || typeof entry.pid !== 'number') {
      delete registry[key];
      continue;
    }
    try {
      process.kill(entry.pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
        delete registry[key];
      }
    }
  }
}
