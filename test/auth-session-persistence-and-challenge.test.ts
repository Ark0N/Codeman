import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AUTH_SESSION_TTL_MS } from '../src/config/auth-config.js';
import { createUser, invalidateUsersCache, setPassword, updateUser } from '../src/user-store.js';
import { WebServer } from '../src/web/server.js';
import { validateSessionFilePath } from '../src/web/route-helpers.js';
import { isSensitivePath } from '../src/web/sensitive-path.js';
import type { TunnelManager } from '../src/tunnel-manager.js';
import { getLifecycleLog } from '../src/session-lifecycle-log.js';

const PASSWORD = 'testing-password-1';
const NEW_PASSWORD = 'testing-password-2';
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

async function startMultiUser() {
  vi.stubEnv('CODEMAN_MULTIUSER', '1');
  vi.stubEnv('CODEMAN_PASSWORD', undefined);
  await createUser({ username: 'admin', password: PASSWORD, role: 'admin' });
  await createUser({ username: 'alice', password: PASSWORD, role: 'user' });
  await createUser({ username: 'bob', password: PASSWORD, role: 'user' });
  await start();
}

describe('persistent auth sessions', () => {
  it('keeps an active cookie after restart and stores the file with mode 0600', async () => {
    await start();
    const cookie = await login();
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    const before = (await list(cookie)).sessions[0];
    await restart();
    expect((await check(cookie)).statusCode).toBe(200);
    expect((await list(cookie)).sessions[0]).toMatchObject({ id: before.id, current: true, method: 'basic' });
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
    file.sessions = file.sessions.filter(({ token }: { token: string }) => cookie !== `codeman_session=${token}`);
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

describe('multi-user persistent auth sessions', () => {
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
