/**
 * @fileoverview The hooks-only listener remote-SSH sessions post to
 * (docs/remote-hooks-plan.md). A Unix socket, mode 0600, reached from a remote host
 * through the `ssh -R` of that session's own pane.
 *
 * It serves `POST /api/hook-event` and `GET /ping` and nothing else: whoever is on the
 * far end of the forward is NOT a loopback API client. A request must carry a session
 * id and that session's token in its headers (checked before any body is read), the
 * session must be an owned remote one, and the payload is rebuilt from an allowlist
 * before it reaches the normal hook route.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { connect } from 'node:net';
import { chmodSync, lstatSync, unlinkSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import {
  isForwardableSocketPath,
  remoteHookToken,
  REMOTE_HOOK_SESSION_HEADER,
  REMOTE_HOOK_TOKEN_HEADER,
  setRemoteHooksListening,
} from '../remote-hooks.js';

/** A Stop payload carries the last assistant message; anything past this is refused. */
const MAX_BODY_BYTES = 1024 * 1024;
/** Short, and checked every second: an idle connection holds one of the slots. */
const REQUEST_TIMEOUT_MS = 5_000;
const TIMEOUT_CHECK_MS = 1_000;
const MAX_CONNECTIONS = 64;
/** Per session: far above what hooks produce, low enough to stop a push flood. */
const RATE_WINDOW_MS = 10_000;
const RATE_MAX_EVENTS = 60;

const REMOTE_EVENTS = new Set([
  'permission_prompt',
  'elicitation_dialog',
  'elicitation_complete',
  'elicitation_response',
  'idle_prompt',
  'stop',
  'prompt_submitted',
]);

/**
 * What a remote payload may carry, with a length cap per string. No `transcript_path`:
 * the hub would watch a hub file of the remote's choosing. No `cwd`: it names a folder
 * on another machine. No `session_id`: the hub reads LOCAL transcripts by conversation
 * id, so a remote must not pick one.
 */
const REMOTE_DATA_STRINGS: Record<string, number> = {
  hook_event_name: 64,
  tool_name: 128,
  permission_mode: 64,
  message: 2_000,
  prompt_id: 128,
  prompt: 20_000,
};

export interface RemoteHookEvent {
  event: string;
  sessionId: string;
  data: Record<string, unknown>;
}

/** Rebuild a remote payload from the allowlist. Null when it is not one. */
export function filterRemoteHookPayload(body: unknown): RemoteHookEvent | null {
  if (!body || typeof body !== 'object') return null;
  const { event, sessionId, data } = body as Record<string, unknown>;
  if (typeof event !== 'string' || !REMOTE_EVENTS.has(event) || typeof sessionId !== 'string') return null;
  const safe: Record<string, unknown> = {};
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const input = data as Record<string, unknown>;
    for (const [key, max] of Object.entries(REMOTE_DATA_STRINGS)) {
      const value = input[key];
      if (typeof value === 'string') safe[key] = value.slice(0, max);
    }
    // Summarized and bounded by `sanitizeHookData` in the hook route.
    if (input.tool_input && typeof input.tool_input === 'object') safe.tool_input = input.tool_input;
    if (typeof input.stop_hook_active === 'boolean') safe.stop_hook_active = input.stop_hook_active;
  }
  return { event, sessionId, data: safe };
}

export interface RemoteHooksListenerOptions {
  socketPath: string;
  secret: () => string;
  /** True for a live, owned remote-SSH session. */
  isRemoteSession: (sessionId: string) => boolean;
  /** Hand the filtered event to the hook route. */
  deliver: (event: RemoteHookEvent) => Promise<void>;
}

export interface RemoteHooksListener {
  close(): void;
}

/** True when something is accepting connections on the socket. */
function isSocketAlive(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(path);
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
}

async function removeStaleSocket(path: string): Promise<void> {
  let isSocket: boolean;
  try {
    isSocket = lstatSync(path).isSocket();
  } catch {
    return; // nothing there
  }
  if (!isSocket) throw new Error(`${path} exists and is not a socket`);
  // Another server on this data dir owns it: taking the path would cut off its sessions.
  if (await isSocketAlive(path)) throw new Error(`${path} is already in use`);
  unlinkSync(path);
}

function readBody(req: IncomingMessage): Promise<string | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        resolve(null);
        req.removeAllListeners('data');
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
    req.on('error', () => resolve(null));
  });
}

/**
 * Bind the listener. Resolves null (hooks stay off for remote sessions) when the
 * socket path cannot be forwarded by ssh.
 */
export async function startRemoteHooksListener(
  options: RemoteHooksListenerOptions
): Promise<RemoteHooksListener | null> {
  const { socketPath, secret, isRemoteSession, deliver } = options;
  if (!isForwardableSocketPath(socketPath)) {
    console.log(`[remote-hooks] ${socketPath} is too long or contains ':'; remote sessions run without hooks`);
    return null;
  }
  await removeStaleSocket(socketPath);

  const recent = new Map<string, { since: number; count: number }>();
  const overRate = (sessionId: string): boolean => {
    const now = Date.now();
    const entry = recent.get(sessionId);
    if (!entry || now - entry.since > RATE_WINDOW_MS) {
      recent.set(sessionId, { since: now, count: 1 });
      return false;
    }
    entry.count += 1;
    return entry.count > RATE_MAX_EVENTS;
  };

  const reply = (res: ServerResponse, status: number, text: string) => {
    res.statusCode = status;
    res.end(text);
  };

  /** The session the headers prove, or null. */
  const authenticate = (req: IncomingMessage): string | null => {
    const sessionId = String(req.headers[REMOTE_HOOK_SESSION_HEADER.toLowerCase()] ?? '');
    const presented = Buffer.from(String(req.headers[REMOTE_HOOK_TOKEN_HEADER.toLowerCase()] ?? ''));
    const expected = Buffer.from(remoteHookToken(sessionId, secret()));
    if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) return null;
    return sessionId;
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const isPing = req.method === 'GET' && req.url === '/ping';
    if (!isPing && (req.method !== 'POST' || req.url !== '/api/hook-event')) return reply(res, 403, 'hook events only');
    const sessionId = authenticate(req);
    if (!sessionId) return reply(res, 401, 'bad token');
    if (!isRemoteSession(sessionId)) return reply(res, 403, 'not a remote session');
    if (isPing) return reply(res, 200, 'codeman-hooks-pong');
    if (overRate(sessionId)) return reply(res, 429, 'too many events');
    const raw = await readBody(req);
    if (raw === null) return reply(res, 413, 'too large');
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return reply(res, 400, 'not JSON');
    }
    const event = filterRemoteHookPayload(body);
    if (!event) return reply(res, 400, 'not a hook event');
    if (event.sessionId !== sessionId) return reply(res, 403, 'token is for another session');
    await deliver(event);
    reply(res, 200, 'ok');
  };

  const server: Server = createServer({ connectionsCheckingInterval: TIMEOUT_CHECK_MS }, (req, res) => {
    // One request per connection, as each hook's curl sends: a peer that keeps
    // connections alive could otherwise hold every slot and starve other hosts.
    res.shouldKeepAlive = false;
    handle(req, res).catch((err: unknown) => {
      console.error('[remote-hooks] delivery failed:', err instanceof Error ? err.message : err);
      if (!res.headersSent) reply(res, 500, 'failed');
    });
  });
  server.requestTimeout = REQUEST_TIMEOUT_MS;
  server.headersTimeout = REQUEST_TIMEOUT_MS;
  server.maxConnections = MAX_CONNECTIONS;

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => resolve());
  });
  chmodSync(socketPath, 0o600);
  setRemoteHooksListening(socketPath);

  return {
    close() {
      setRemoteHooksListening(null);
      server.close();
    },
  };
}
