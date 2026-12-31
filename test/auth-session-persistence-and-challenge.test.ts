import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { get, type IncomingMessage } from 'node:http';
import { chmod, mkdir, mkdtemp, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AUTH_SESSION_TTL_MS, MAX_AUTH_SESSIONS } from '../src/config/auth-config.js';
import { userCasesDir } from '../src/config/multiuser.js';
import WebSocket from 'ws';
import * as userStore from '../src/user-store.js';
import { createUser, invalidateUsersCache, setPassword, updateUser } from '../src/user-store.js';
import { htmlViewCapabilities } from '../src/html-view-capabilities.js';
import { Session as TerminalSession } from '../src/session.js';
import { webviewCapabilities } from '../src/webview-capabilities.js';
import { WebServer } from '../src/web/server.js';
import { PersistentAuthSessionStore } from '../src/web/auth-session-store.js';
import { validateSessionFilePath } from '../src/web/route-helpers.js';
import { isSensitivePath } from '../src/web/sensitive-path.js';
import type { TunnelManager } from '../src/tunnel-manager.js';
import { getLifecycleLog } from '../src/session-lifecycle-log.js';

const cookieToken = (cookie: string) => cookie.split('=')[1];
const cookieDigest = (cookie: string) => createHash('sha256').update(cookieToken(cookie)).digest('hex');

const PASSWORD = 'testing-password-1';
const NEW_PASSWORD = 'testing-password-2';
const setPasswordOriginal = setPassword;
const lifecycleLog = getLifecycleLog(join(homedir(), 'session-lifecycle.jsonl'));
const basic = (user: string, password = PASSWORD) => 'Basic ' + Buffer.from(`${user}:${password}`).toString('base64');

type Session = { id: string; current: boolean; method: string; username?: string; remainingTtlMs: number };
type SessionList = { authEnabled: boolean; multiUser: boolean; sessions: Session[] };

let directory: string;
let path: string;
let server: WebServer | undefined;
let app: FastifyInstance;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'codeman-auth-session-test-'));
  path = join(directory, 'auth-sessions.json');
  vi.stubEnv('CODEMAN_DATA_DIR', directory);
  vi.stubEnv('CODEMAN_USER_SPACES_DIR', join(directory, 'users'));
  vi.stubEnv('CODEMAN_USERNAME', 'admin');
  vi.stubEnv('CODEMAN_PASSWORD', PASSWORD);
  invalidateUsersCache();
});

afterEach(async () => {
  await server?.stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
  await (lifecycleLog as unknown as { writeQueue: Promise<void> }).writeQueue;
  server = undefined;
  invalidateUsersCache();
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

async function start() {
  server = new WebServer(0, false, true);
  app = (server as unknown as { app: FastifyInstance }).app;
  await server.start();
}

async function restart() {
  await server?.stop();
  await start();
}

async function login(user = 'admin', password = PASSWORD) {
  const res = await app.inject({ url: '/api/me', headers: { authorization: basic(user, password) } });
  expect(res.statusCode).toBe(200);
  const cookie = res.cookies.find(({ name }) => name === 'codeman_session');
  expect(cookie).toBeDefined();
  return `codeman_session=${cookie!.value}`;
}

function check(cookie: string) {
  return app.inject({ url: '/api/me', headers: { cookie, 'x-requested-with': 'fetch' } });
}

function listing(cookie: string) {
  return app.inject({ url: '/api/auth/sessions', headers: { cookie, 'x-requested-with': 'fetch' } });
}

async function list(cookie: string): Promise<SessionList> {
  const res = await listing(cookie);
  expect(res.statusCode).toBe(200);
  expect(res.headers['cache-control']).toContain('no-store');
  return res.json<{ data: SessionList }>().data;
}

function revoke(cookie: string, payload: Record<string, unknown> = {}) {
  return app.inject({ method: 'POST', url: '/api/auth/revoke', headers: { cookie }, payload });
}

function cli(...args: string[]): string {
  return execFileSync(process.execPath, ['--import', 'tsx', 'src/index.ts', 'auth', ...args], {
    env: { ...process.env, CODEMAN_DATA_DIR: directory },
    encoding: 'utf8',
  });
}

function runCli(...args: string[]) {
  return spawnSync(process.execPath, ['--import', 'tsx', 'src/index.ts', 'auth', ...args], {
    env: { ...process.env, CODEMAN_DATA_DIR: directory },
    encoding: 'utf8',
  });
}

async function startMultiUser() {
  vi.stubEnv('CODEMAN_MULTIUSER', '1');
  vi.stubEnv('CODEMAN_PASSWORD', undefined);
  await createUser({ username: 'admin', password: PASSWORD, role: 'admin' });
  await createUser({ username: 'alice', password: PASSWORD, role: 'user' });
  await createUser({ username: 'bob', password: PASSWORD, role: 'user' });
  await start();
}

describe('persistent auth sessions', () => {
  it('stores only the token digest with mode 0600 and accepts the cookie after restart', async () => {
    await start();
    const cookie = await login();
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    const contents = await readFile(path, 'utf8');
    expect(contents).not.toContain(cookieToken(cookie));
    expect(JSON.parse(contents)).toMatchObject({ version: 2, sessions: [{ digest: cookieDigest(cookie) }] });
    const before = (await list(cookie)).sessions[0];
    await restart();
    expect((await check(cookie)).statusCode).toBe(200);
    expect((await list(cookie)).sessions[0]).toMatchObject({ id: before.id, current: true, method: 'basic' });
  });

  it('discards legacy snapshots containing raw bearer tokens', async () => {
    await start();
    const cookie = await login();
    await server!.stop();
    const file = JSON.parse(await readFile(path, 'utf8'));
    const { digest: _digest, ...entry } = file.sessions[0];
    await writeFile(
      path,
      JSON.stringify({ ...file, version: 1, sessions: [{ ...entry, token: cookieToken(cookie) }] })
    );
    await start();
    expect((await check(cookie)).statusCode).toBe(401);
    expect(await readFile(path, 'utf8')).not.toContain(cookieToken(cookie));
    expect((await check(await login())).statusCode).toBe(200);
  });

  it('automatically recovers an abandoned legacy session lock before saving a login', async () => {
    await start();
    const lock = path + '.lock';
    await writeFile(lock, '');
    const stale = new Date(Date.now() - 120_000);
    await utimes(lock, stale, stale);
    const cookie = await login();
    await expect(stat(lock)).rejects.toHaveProperty('code', 'ENOENT');
    expect(await readFile(path, 'utf8')).toContain(cookieDigest(cookie));
  });

  it('recovers a leftover session lock with the server PID', async () => {
    await start();
    const lock = path + '.lock';
    await mkdir(lock);
    await writeFile(join(lock, `owner-${process.pid}-test`), '');
    const cookie = await login();
    await expect(stat(lock)).rejects.toHaveProperty('code', 'ENOENT');
    expect(await readFile(path, 'utf8')).toContain(cookieDigest(cookie));
  });

  it('preserves a fresh live-PID lock and recovers it after the age limit', async () => {
    await start();
    const lock = path + '.lock';
    await mkdir(lock);
    const liveOwner = join(lock, `owner-${process.ppid}-test`);
    await writeFile(liveOwner, '');
    const local = await login();
    expect((await check(local)).statusCode).toBe(200);
    await expect(stat(liveOwner)).resolves.toBeDefined();
    await expect(stat(path)).rejects.toHaveProperty('code', 'ENOENT');

    const stale = new Date(Date.now() - 120_000);
    await utimes(lock, stale, stale);
    const next = await login();
    await expect(stat(lock)).rejects.toHaveProperty('code', 'ENOENT');
    expect(await readFile(path, 'utf8')).toContain(cookieDigest(local));
    expect(await readFile(path, 'utf8')).toContain(cookieDigest(next));
  });

  it('recovers a fresh lock left by a dead process', async () => {
    await start();
    const lock = path + '.lock';
    await mkdir(lock);
    const exited = spawnSync(process.execPath, ['-e', '']);
    expect(exited.status).toBe(0);
    await writeFile(join(lock, `owner-${exited.pid}-test`), '');
    const cookie = await login();
    await expect(stat(lock)).rejects.toHaveProperty('code', 'ENOENT');
    expect(await readFile(path, 'utf8')).toContain(cookieDigest(cookie));
  });

  it('allows login in memory and warns when the data directory is unwritable', async () => {
    await start();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await chmod(directory, 0o500);
    try {
      const cookie = await login();
      expect((await check(cookie)).statusCode).toBe(200);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('Could not save persisted browser sessions'));
      await expect(stat(path)).rejects.toHaveProperty('code', 'ENOENT');
    } finally {
      await chmod(directory, 0o700);
    }
  });

  it.each(['stale lock', 'unwritable directory'])('boots after a password change with a %s', async (failure) => {
    await start();
    const cookie = await login();
    await server!.stop();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    if (failure === 'stale lock') {
      await writeFile(path + '.lock', '');
      const stale = new Date(Date.now() - 120_000);
      await utimes(path + '.lock', stale, stale);
    } else {
      await chmod(directory, 0o500);
    }
    try {
      vi.stubEnv('CODEMAN_PASSWORD', NEW_PASSWORD);
      await start();
      expect((await check(cookie)).statusCode).toBe(401);
      expect((await check(await login('admin', NEW_PASSWORD))).statusCode).toBe(200);
      if (failure === 'unwritable directory') {
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('Could not save persisted browser sessions'));
      }
    } finally {
      await chmod(directory, 0o700);
    }
  });

  it('clears the cookie and invalidates logout in memory when a live lock blocks saving', async () => {
    await start();
    const cookie = await login();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await writeFile(path + '.lock', '');
    try {
      const logout = await app.inject({ method: 'POST', url: '/api/logout', headers: { cookie } });
      expect(logout.statusCode).toBe(200);
      expect(logout.cookies).toContainEqual(expect.objectContaining({ name: 'codeman_session', value: '' }));
      expect((await check(cookie)).statusCode).toBe(401);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('Could not save persisted browser sessions'));
      expect(await readFile(path, 'utf8')).toContain(cookieDigest(cookie));
    } finally {
      await rm(path + '.lock');
    }
  });

  it('returns 404 for the undocumented logout alias', async () => {
    await start();
    const cookie = await login();
    const result = await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie } });
    expect(result.statusCode).toBe(404);
    expect((await check(cookie)).statusCode).toBe(200);
  });

  it('reports API and CLI revoke save failures and immediately revokes the cookie and streams on the server', async () => {
    await start();
    const cookie = await login();
    const transports = await connectTransports(cookie);
    const activeLock = path + '.lock';
    await writeFile(activeLock, '');
    try {
      const result = await revoke(cookie);
      expect(result.statusCode).toBe(500);
      expect(result.body).toContain('Could not persist session revocation');
      expect(result.cookies).toContainEqual(expect.objectContaining({ name: 'codeman_session', value: '' }));
      expect((await check(cookie)).statusCode).toBe(401);
      await vi.waitFor(() => expect(transports.closed()).toEqual({ wsClose: 4001, ended: true }));
      const cliResult = runCli('revoke', '--all', '--json');
      expect(cliResult.status).toBe(1);
      expect(cliResult.stderr).toContain('Could not persist session revocation');
      expect(await readFile(path, 'utf8')).toContain(cookieDigest(cookie));
    } finally {
      transports.dispose();
      await rm(activeLock);
    }
    await login();
    await restart();
    expect((await check(cookie)).statusCode).toBe(401);
  });

  it('merges local logins and logouts with external revocation after a failed write', async () => {
    await start();
    const saved = await login();
    const signedOut = await login();
    const lock = path + '.lock';
    await writeFile(lock, '');
    let local: string;
    try {
      local = await login();
      expect(
        (await app.inject({ method: 'POST', url: '/api/logout', headers: { cookie: signedOut } })).statusCode
      ).toBe(200);
    } finally {
      await rm(lock);
    }
    cli('revoke', cookieDigest(saved).slice(0, 12));
    expect((await check(local)).statusCode).toBe(200);
    expect((await check(signedOut)).statusCode).toBe(401);
    expect((await check(saved)).statusCode).toBe(401);
    await login();
    await restart();
    expect((await check(local)).statusCode).toBe(200);
    expect((await check(signedOut)).statusCode).toBe(401);
    expect((await check(saved)).statusCode).toBe(401);
  });

  it.each([
    { name: 'missing body' },
    { name: 'empty JSON body', payload: '', headers: { 'content-type': 'application/json' } },
    { name: 'JSON null', payload: 'null', headers: { 'content-type': 'application/json' } },
    { name: 'empty object', payload: {} },
  ])('accepts $name as a bulk revocation selector', async ({ payload, headers }) => {
    await start();
    const cookie = await login();
    const res = await app.inject({ method: 'POST', url: '/api/auth/revoke', headers: { ...headers, cookie }, payload });
    expect(res.statusCode).toBe(200);
    expect((await check(cookie)).statusCode).toBe(401);
  });

  it('invalidates every single-user session when the credentials change', async () => {
    await start();
    const cookies = [await login(), await login()];
    vi.stubEnv('CODEMAN_PASSWORD', NEW_PASSWORD);
    await restart();
    for (const cookie of cookies) expect((await check(cookie)).statusCode).toBe(401);
    const fresh = await login('admin', NEW_PASSWORD);
    expect((await list(fresh)).sessions).toHaveLength(1);
    vi.stubEnv('CODEMAN_PASSWORD', PASSWORD);
    await restart();
    for (const cookie of [...cookies, fresh]) expect((await check(cookie)).statusCode).toBe(401);
  });

  it('does not renew the idle timeout when loading a saved cookie', async () => {
    await start();
    const cookie = await login();
    await server!.stop();
    const file = JSON.parse(await readFile(path, 'utf8'));
    file.sessions[0].lastAccessedAt = Date.now() - AUTH_SESSION_TTL_MS - 1;
    await writeFile(path, JSON.stringify(file));
    await start();
    expect((await check(cookie)).statusCode).toBe(401);
  });

  it('keeps the auth session snapshot out of workspace previews and attachments', async () => {
    await start();
    await login();
    expect(isSensitivePath(path)).toBe(true);
    expect(isSensitivePath(path + '.123.tmp')).toBe(true);
    expect(validateSessionFilePath(directory, 'auth-sessions.json')).toBeNull();
  });

  it('rejects a cookie on the first request after an external replacement and does not restore it at shutdown', async () => {
    await start();
    const cookie = await login();
    const keep = await login();
    expect((await check(cookie)).statusCode).toBe(200);
    const file = JSON.parse(await readFile(path, 'utf8'));
    file.sessions = file.sessions.filter(({ digest }: { digest: string }) => digest !== cookieDigest(cookie));
    const previous = await stat(path);
    const next = path + '.replacement';
    await writeFile(next, JSON.stringify(file), { mode: 0o600 });
    await utimes(next, previous.atime, previous.mtime);
    await rename(next, path);
    expect((await check(cookie)).statusCode).toBe(401);
    expect((await check(keep)).statusCode).toBe(200);
    await restart();
    expect((await check(cookie)).statusCode).toBe(401);
    expect((await check(keep)).statusCode).toBe(200);
  });

  it('lists opaque IDs, rejects invalid selectors, and revokes individual, other, and all sessions', async () => {
    await start();
    const current = await login();
    const target = await login();
    const other = await login();
    const res = await listing(current);
    const listed = res.json<{ data: SessionList }>().data;
    expect(listed).toMatchObject({ authEnabled: true, multiUser: false });
    expect(listed.sessions).toHaveLength(3);
    for (const cookie of [current, target, other]) expect(res.body).not.toContain(cookie.split('=')[1]);
    expect(listed.sessions.filter((session) => session.current)).toHaveLength(1);
    const [{ id }] = (await list(target)).sessions.filter((session) => session.current);
    expect(id).toMatch(/^[a-f0-9]{12}$/);
    expect((await revoke(current, { sessionId: ' ' })).statusCode).toBe(400);
    expect((await revoke(current, { sessionId: id, othersOnly: true })).statusCode).toBe(400);
    expect((await revoke(current, { sessionId: id })).statusCode).toBe(200);
    expect((await check(target)).statusCode).toBe(401);
    expect((await check(other)).statusCode).toBe(200);
    expect((await revoke(current, { othersOnly: true })).statusCode).toBe(200);
    expect((await check(other)).statusCode).toBe(401);
    expect((await check(current)).statusCode).toBe(200);
    const logout = await revoke(current);
    expect(logout.statusCode).toBe(200);
    expect(logout.cookies).toContainEqual(expect.objectContaining({ name: 'codeman_session', value: '' }));
    expect((await check(current)).statusCode).toBe(401);
  });

  it('continues to accept the stable raw sessionToken selector', async () => {
    await start();
    const current = await login();
    const target = await login();
    expect((await revoke(current, { sessionToken: cookieToken(target) })).statusCode).toBe(200);
    expect((await check(current)).statusCode).toBe(200);
    expect((await check(target)).statusCode).toBe(401);
  });

  it('ignores unknown fields on the stable revoke route', async () => {
    await start();
    const current = await login();
    const target = await login();
    const result = await revoke(current, { sessionToken: cookieToken(target), extra: 'ignored' });
    expect(result.statusCode).toBe(200);
    expect((await check(target)).statusCode).toBe(401);
    expect((await check(current)).statusCode).toBe(200);
  });

  it('refuses bare CLI revoke and preserves every session', async () => {
    await start();
    const cookies = [await login(), await login()];
    const before = await readFile(path, 'utf8');
    const result = runCli('revoke');
    expect(result.status).toBe(4);
    expect(result.stderr).toContain('codeman auth revoke <id> | --user <name> | --all');
    expect(await readFile(path, 'utf8')).toBe(before);
    for (const cookie of cookies) expect((await check(cookie)).statusCode).toBe(200);
  });

  it('runs auth list and targeted and bulk CLI revocation against the live instance', async () => {
    await start();
    const first = await login();
    const second = await login();
    const stdout = cli('list', '--json');
    expect(stdout).not.toContain(first.split('=')[1]);
    expect(stdout).not.toContain(second.split('=')[1]);
    const rows = JSON.parse(stdout);
    const [{ id }] = (await list(first)).sessions.filter((session) => session.current);
    expect(rows).toHaveLength(2);
    expect(rows).toContainEqual(expect.objectContaining({ id, method: 'basic' }));
    expect(JSON.parse(cli('revoke', id, '--json'))).toEqual({ revoked: 1, remaining: 1 });
    expect((await check(first)).statusCode).toBe(401);
    expect((await check(second)).statusCode).toBe(200);
    const unknown = spawnSync(process.execPath, ['--import', 'tsx', 'src/index.ts', 'auth', 'revoke', id, '--json'], {
      env: process.env,
      encoding: 'utf8',
    });
    expect(unknown.status).toBe(1);
    expect(JSON.parse(unknown.stdout)).toEqual({ revoked: 0, remaining: 1 });
    expect(JSON.parse(cli('revoke', '--all', '--json'))).toEqual({ revoked: 1, remaining: 0 });
    expect((await check(second)).statusCode).toBe(401);
  });
});

async function connectTransports(cookie: string, workingDir = directory, mode: 'shell' | 'claude' = 'shell') {
  const created = await app.inject({
    method: 'POST',
    url: '/api/sessions',
    headers: { cookie },
    payload: { workingDir, mode },
  });
  expect(created.statusCode, created.body).toBe(200);
  const { id } = created.json<{ data: { session: { id: string } } }>().data.session;
  const port = server!.boundPort;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/sessions/${id}/terminal`, { headers: { cookie } });
  let wsClose: number | undefined;
  ws.once('close', (code) => {
    wsClose = code;
  });
  let ended = false;
  const inputAcks = new Set<number>();
  ws.on('message', (raw) => {
    const message = JSON.parse(String(raw));
    if (message.t === 'ia') inputAcks.add(message.seq);
  });
  const request = get(`http://127.0.0.1:${port}/api/events`, { headers: { cookie } });
  try {
    const [[stream]] = await Promise.all([once(request, 'response') as Promise<[IncomingMessage]>, once(ws, 'open')]);
    expect(stream.statusCode).toBe(200);
    stream.once('end', () => {
      ended = true;
    });
    let events = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
      events += chunk;
    });
    return {
      closed: () => ({ wsClose, ended }),
      sendInput: async (seq: number) => {
        ws.send(JSON.stringify({ t: 'i', d: `input ${seq}`, seq }));
        await vi.waitFor(() => expect(inputAcks.has(seq)).toBe(true));
      },
      expectEvent: async (marker: string) => {
        const broadcaster = server as unknown as { broadcast: (event: string, data: unknown) => void };
        broadcaster.broadcast('sse:heartbeat', { marker });
        await vi.waitFor(() => expect(events).toContain(marker));
      },
      dispose: () => {
        request.destroy();
        ws.terminate();
      },
    };
  } catch (error) {
    request.destroy();
    ws.terminate();
    throw error;
  }
}

describe('live browser transports', () => {
  it('keeps the browser socket and event stream usable after cookieless Basic Auth exceeds the session cap', async () => {
    await start();
    vi.spyOn(TerminalSession.prototype, 'write').mockReturnValue(true);
    const browser = await login();
    const transports = await connectTransports(browser);
    try {
      const firstCookieless = await login();
      for (let i = 0; i < MAX_AUTH_SESSIONS; i++) await login();
      expect((await check(firstCookieless)).statusCode).toBe(401);
      expect((await list(browser)).sessions).toHaveLength(MAX_AUTH_SESSIONS);
      await transports.sendInput(1);
      await transports.expectEvent('after-cap-pressure');
      expect(transports.closed()).toEqual({ wsClose: undefined, ended: false });
    } finally {
      transports.dispose();
    }
  });

  it('refuses a new sign-in when every slot is live and admits it when a slot becomes evictable', async () => {
    await start();
    const { authSessions } = server as unknown as { authSessions: PersistentAuthSessionStore };
    const close = vi.fn();
    const disconnect = [];
    for (let i = 0; i < MAX_AUTH_SESSIONS; i++) {
      disconnect.push(authSessions.trackConnection(cookieToken(await login()), close));
    }
    const overflow = await app.inject({ url: '/api/me', headers: { authorization: basic('admin') } });
    expect(overflow.statusCode).toBe(503);
    expect(overflow.cookies).toHaveLength(0);
    expect(close).not.toHaveBeenCalled();
    disconnect[0]();
    expect((await check(await login())).statusCode).toBe(200);
    expect(authSessions.size).toBe(MAX_AUTH_SESSIONS);
    expect(close).not.toHaveBeenCalled();
  });

  it('renews hourly socket input and open streams past 24 hours while disconnected sign-ins expire', async () => {
    await start();
    vi.spyOn(TerminalSession.prototype, 'write').mockReturnValue(true);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const active = await login();
    const passive = await login();
    const disconnected = await login();
    const activeTransports = await connectTransports(active);
    try {
      const passiveTransports = await connectTransports(passive);
      try {
        const { authSessions } = server as unknown as { authSessions: PersistentAuthSessionStore };
        const before = await readFile(path, 'utf8');
        for (let hour = 1; hour <= 25; hour++) {
          now += 60 * 60 * 1000;
          await activeTransports.sendInput(hour);
          expect(authSessions.getRemainingTtl(cookieToken(active))).toBe(AUTH_SESSION_TTL_MS);
          if (hour === 1) expect(await readFile(path, 'utf8')).toBe(before);
          await vi.advanceTimersByTimeAsync(1_000);
        }
        expect((await check(disconnected)).statusCode).toBe(401);
        expect(authSessions.getRemainingTtl(cookieToken(passive))).toBe(AUTH_SESSION_TTL_MS);
        await activeTransports.expectEvent('active-after-25-hours');
        await passiveTransports.expectEvent('passive-after-25-hours');
        expect(activeTransports.closed()).toEqual({ wsClose: undefined, ended: false });
        expect(passiveTransports.closed()).toEqual({ wsClose: undefined, ended: false });
        await vi.advanceTimersByTimeAsync(60_000);
        const saved = JSON.parse(await readFile(path, 'utf8'));
        expect(saved.sessions).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ digest: cookieDigest(active), lastAccessedAt: now }),
            expect.objectContaining({ digest: cookieDigest(passive), lastAccessedAt: now }),
          ])
        );
      } finally {
        passiveTransports.dispose();
      }
    } finally {
      activeTransports.dispose();
    }
  });

  it.each(['API revoke', 'CLI revoke', 'external password change'])(
    'closes only the affected terminal socket and SSE stream after %s',
    async (operation) => {
      if (operation === 'external password change') {
        await startMultiUser();
        await updateUser('bob', { role: 'admin' });
      } else {
        await start();
      }
      const target = await login();
      const keep = await login(operation === 'external password change' ? 'bob' : 'admin');
      const targetTransports = await connectTransports(target);
      try {
        const keptTransports = await connectTransports(keep);
        try {
          expect(targetTransports.closed()).toEqual({ wsClose: undefined, ended: false });
          expect(keptTransports.closed()).toEqual({ wsClose: undefined, ended: false });
          const id = cookieDigest(target).slice(0, 12);
          switch (operation) {
            case 'API revoke':
              expect((await revoke(keep, { sessionId: id })).statusCode).toBe(200);
              break;
            case 'CLI revoke':
              expect(JSON.parse(cli('revoke', id, '--json')).revoked).toBe(1);
              break;
            case 'external password change':
              await setPassword('admin', NEW_PASSWORD);
              break;
          }
          // No follow-up HTTP lookup with the revoked cookie is needed.
          await vi.waitFor(
            () => {
              expect(targetTransports.closed()).toEqual({ wsClose: 4001, ended: true });
            },
            { timeout: 3500 }
          );
          expect(keptTransports.closed()).toEqual({ wsClose: undefined, ended: false });
        } finally {
          keptTransports.dispose();
        }
      } finally {
        targetTransports.dispose();
      }
    }
  );
});

describe('multi-user persistent auth sessions', () => {
  it('returns 500 on a failed forced logout save and revokes the target cookie, streams and capabilities', async () => {
    await startMultiUser();
    const admin = await login();
    const target = await login('alice');
    const cases = userCasesDir('alice');
    await mkdir(cases, { recursive: true });
    const transports = await connectTransports(target, cases, 'claude');
    const tab = webviewCapabilities.mint('forced-logout-tab', 'alice');
    const page = htmlViewCapabilities.mint(directory, 'alice');
    const keepTab = webviewCapabilities.mint('forced-logout-keep-tab', 'admin');
    const keepPage = htmlViewCapabilities.mint(directory, 'admin');
    const lock = path + '.lock';
    await writeFile(lock, '');
    try {
      const result = await app.inject({
        method: 'POST',
        url: '/api/admin/users/alice/logout',
        headers: { cookie: admin },
      });
      expect(result.statusCode).toBe(500);
      expect((await check(target)).statusCode).toBe(401);
      await vi.waitFor(() => expect(transports.closed()).toEqual({ wsClose: 4001, ended: true }));
      expect(webviewCapabilities.resolve(tab)).toBeUndefined();
      expect(htmlViewCapabilities.resolve(page)).toBeUndefined();
      expect(webviewCapabilities.resolve(keepTab)).toBeDefined();
      expect(htmlViewCapabilities.resolve(keepPage)).toBeDefined();
      expect((await check(admin)).statusCode).toBe(200);
      expect(await readFile(path, 'utf8')).toContain(cookieDigest(target));
    } finally {
      transports.dispose();
      webviewCapabilities.revokeWebview('forced-logout-tab');
      webviewCapabilities.revokeWebview('forced-logout-keep-tab');
      htmlViewCapabilities.revokeOwner('alice');
      htmlViewCapabilities.revokeOwner('admin');
      await rm(lock);
    }
  });

  it('rejects only the changed account password digest after restart', async () => {
    await startMultiUser();
    const alice = await login('alice');
    const bob = await login('bob');
    await restart();
    expect((await check(alice)).statusCode).toBe(200);
    expect((await check(bob)).statusCode).toBe(200);
    await setPassword('alice', NEW_PASSWORD);
    expect((await check(alice)).statusCode).toBe(401);
    expect((await check(bob)).statusCode).toBe(200);
    expect((await check(await login('alice', NEW_PASSWORD))).statusCode).toBe(200);
  });

  it('keeps only the current cookie after a self-service password change and restart', async () => {
    await startMultiUser();
    const alice = await login('alice');
    const other = await login('alice');
    const res = await app.inject({
      method: 'POST',
      url: '/api/me/password',
      headers: { cookie: alice },
      payload: { currentPassword: PASSWORD, newPassword: NEW_PASSWORD },
    });
    expect(res.statusCode).toBe(200);
    await restart();
    expect((await check(alice)).statusCode).toBe(200);
    expect((await check(other)).statusCode).toBe(401);
  });

  it('accepts concurrent requests with the kept cookie before and after the new password is visible', async () => {
    await startMultiUser();
    const current = await login('alice');
    const other = await login('alice');
    const duringChange: number[] = [];
    vi.spyOn(userStore, 'setPassword').mockImplementationOnce(async (username, password, opts) => {
      let before: Promise<void> | undefined;
      const updated = await setPasswordOriginal(username, password, {
        ...opts,
        beforeWrite: (hash) => {
          opts?.beforeWrite?.(hash);
          before = Promise.all(Array.from({ length: 8 }, () => check(current))).then((results) => {
            duringChange.push(...results.map(({ statusCode }) => statusCode));
          });
        },
      });
      const after = await Promise.all(Array.from({ length: 8 }, () => check(current)));
      duringChange.push(...after.map(({ statusCode }) => statusCode));
      await before;
      return updated;
    });
    const response = await app.inject({
      method: 'POST',
      url: '/api/me/password',
      headers: { cookie: current },
      payload: { currentPassword: PASSWORD, newPassword: NEW_PASSWORD },
    });
    expect(response.statusCode).toBe(200);
    expect(duringChange).toEqual(Array(16).fill(200));
    expect((await check(current)).statusCode).toBe(200);
    expect((await check(other)).statusCode).toBe(401);
  });

  it('persists a QR login and binds its cookie to the account password', async () => {
    await startMultiUser();
    const tunnel = (server as unknown as { tunnelManager: TunnelManager }).tunnelManager;
    vi.spyOn(tunnel, 'consumeTokenWithIdentity').mockReturnValueOnce({ ok: true, username: 'alice' });
    const qr = await app.inject({ url: '/q/ABC123' });
    expect(qr.statusCode).toBe(302);
    const session = qr.cookies.find(({ name }) => name === 'codeman_session');
    expect(session).toBeDefined();
    const cookie = `codeman_session=${session!.value}`;
    await restart();
    expect((await list(cookie)).sessions).toContainEqual(expect.objectContaining({ method: 'qr', username: 'alice' }));
    await setPassword('alice', NEW_PASSWORD);
    expect((await check(cookie)).statusCode).toBe(401);
  });

  it('scopes listing and revocation to the live role and lets an admin revoke across accounts', async () => {
    await startMultiUser();
    const admin = await login();
    const alice = await login('alice');
    const otherAlice = await login('alice');
    const bob = await login('bob');
    const inventory = (await list(admin)).sessions;
    expect(inventory.map(({ username }) => username).sort()).toEqual(['admin', 'alice', 'alice', 'bob']);
    const bobId = inventory.find(({ username }) => username === 'bob')!.id;
    expect((await list(alice)).sessions.map(({ username }) => username)).toEqual(['alice', 'alice']);
    expect((await revoke(alice, { sessionId: bobId })).statusCode).toBe(404);
    expect((await check(bob)).statusCode).toBe(200);
    expect((await revoke(alice, { othersOnly: true })).statusCode).toBe(200);
    expect((await check(otherAlice)).statusCode).toBe(401);
    expect((await check(alice)).statusCode).toBe(200);

    await updateUser('bob', { role: 'admin' });
    await updateUser('admin', { role: 'user' });
    expect((await check(admin)).json().data.role).toBe('user');
    expect((await list(admin)).sessions.map(({ username }) => username)).toEqual(['admin']);
    expect((await revoke(admin, { sessionId: bobId })).statusCode).toBe(404);

    await updateUser('admin', { role: 'admin' });
    expect((await revoke(admin, { sessionId: bobId })).statusCode).toBe(200);
    expect((await check(bob)).statusCode).toBe(401);
    expect((await revoke(admin)).statusCode).toBe(200);
    expect((await check(admin)).statusCode).toBe(401);
    expect((await check(alice)).statusCode).toBe(401);
  });

  it('allows the local CLI to revoke just one user across browser sessions', async () => {
    await startMultiUser();
    const alice = await login('alice');
    const bob = await login('bob');
    expect(JSON.parse(cli('revoke', '--user', 'alice', '--json'))).toEqual({ revoked: 1, remaining: 1 });
    expect((await check(alice)).statusCode).toBe(401);
    expect((await check(bob)).statusCode).toBe(200);
  });
});
