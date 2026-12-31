/**
 * @fileoverview Verify that a request refused by the multi-user login check never reaches a route.
 *
 * The check runs scrypt, so it is asynchronous. After an async `onRequest` hook resolves,
 * Fastify continues to `preHandler` and the route handler unless `reply.sent` is already true.
 * With any async `onSend` hook that yields before finishing the reply, a refusal sent from an
 * async `onRequest` hook is still in flight when Fastify checks `reply.sent`, so route handlers
 * run for refused callers and responses can carry the route's status with the refusal body.
 *
 * Every test registers a yielding async `onSend` hook and asserts which requests reached
 * `preHandler`, not only the HTTP status code.
 *
 * Ports: ephemeral (`new WebServer(0, ...)`).
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { WebServer } from '../src/web/server.js';
import { createUser, invalidateUsersCache, updateUser } from '../src/user-store.js';
import { AUTH_FAILURE_MAX, AUTH_IP_FAILURE_MAX } from '../src/config/auth-config.js';
import { getHookSecret } from '../src/config/hook-secret.js';
import { resetTrustedProxySecretForTests } from '../src/config/trusted-proxy.js';

const ENV_KEYS = [
  'CODEMAN_DATA_DIR',
  'CODEMAN_USER_SPACES_DIR',
  'CODEMAN_MULTIUSER',
  'CODEMAN_PASSWORD',
  'CODEMAN_USERNAME',
  'CODEMAN_TRUSTED_PROXY_SECRET',
  'CODEMAN_TRUSTED_PROXY_SECRET_FILE',
  'CODEMAN_TRUSTED_PROXY_USER_HEADER',
] as const;

const PROXY_SECRET = 'p'.repeat(24) + 'q'.repeat(24);
const saved: Record<string, string | undefined> = {};

let dataDir: string;
let spacesDir: string;
let secretFile: string;
let server: WebServer;
let app: FastifyInstance;
const reached: string[] = [];

const basic = (user: string, password: string): string =>
  'Basic ' + Buffer.from(`${user}:${password}`).toString('base64');

function attachHooks(instance: FastifyInstance, log: string[]): void {
  // Yield once on every response so a bare `return` from an async onRequest hook
  // leaves reply.sent === false when Fastify decides whether to invoke the route.
  instance.addHook('onSend', async (_req, _reply, payload) => {
    await Promise.resolve();
    return payload;
  });
  // Runs only when the request got past every onRequest hook, right before the route handler.
  instance.addHook('preHandler', (req, _reply, done) => {
    log.push(`${req.method} ${req.url}`);
    done();
  });
}

async function ask(
  targetApp: FastifyInstance,
  log: string[],
  method: 'GET' | 'POST' | 'DELETE',
  url: string,
  headers: Record<string, string> = {},
  remoteAddress = '127.0.0.1',
  payload?: Record<string, unknown>
) {
  log.length = 0;
  const res = await targetApp.inject({
    method,
    url,
    remoteAddress,
    headers: { host: 'localhost', ...headers },
    ...(payload !== undefined ? { payload } : {}),
  });
  // Give any handler that slipped past the refusal a turn to run before asserting.
  await new Promise((resolve) => setTimeout(resolve, 25));
  return res;
}

beforeAll(async () => {
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  dataDir = await mkdtemp(join(tmpdir(), 'codeman-mu-refusal-data-'));
  spacesDir = await mkdtemp(join(tmpdir(), 'codeman-mu-refusal-spaces-'));
  secretFile = join(dataDir, 'proxy-secret');
  await writeFile(secretFile, PROXY_SECRET, { mode: 0o600 });

  process.env.CODEMAN_DATA_DIR = dataDir;
  process.env.CODEMAN_USER_SPACES_DIR = spacesDir;
  process.env.CODEMAN_MULTIUSER = '1';
  delete process.env.CODEMAN_PASSWORD;
  delete process.env.CODEMAN_USERNAME;
  delete process.env.CODEMAN_TRUSTED_PROXY_SECRET;
  delete process.env.CODEMAN_TRUSTED_PROXY_SECRET_FILE;
  delete process.env.CODEMAN_TRUSTED_PROXY_USER_HEADER;
  resetTrustedProxySecretForTests();
  invalidateUsersCache();

  await createUser({ username: 'alice', role: 'admin', password: 'alicepass1' });
  await createUser({ username: 'carol', role: 'user', password: 'carolpass1' });
  await createUser({ username: 'dave', role: 'user', password: 'davepass12', mustChangePassword: true });
  await createUser({ username: 'erin', role: 'user', password: 'erinpass12' });
  await createUser({ username: 'frank', role: 'user', password: 'frankpass1' });

  server = new WebServer(0, false, true);
  app = (server as unknown as { app: FastifyInstance }).app;
  attachHooks(app, reached);
  await server.start();
});

afterAll(async () => {
  await server?.stop();
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  resetTrustedProxySecretForTests();
  invalidateUsersCache();
  await rm(dataDir, { recursive: true, force: true });
  await rm(spacesDir, { recursive: true, force: true });
});

describe('multi-user auth refusal stops before route handlers', () => {
  it.each([
    ['GET', '/api/sessions'],
    ['GET', '/api/sessions/x/files'],
    ['GET', '/api/sessions/x/documents/versions?path=draft.md'],
    ['GET', '/api/sessions/x/documents/diff?path=draft.md'],
    ['POST', '/api/sessions/x/documents/rollback'],
    ['GET', '/webview/x'],
    ['DELETE', '/api/sessions/x'],
    ['POST', '/api/sessions/x/interactive'],
  ] as const)('with no credentials: %s %s runs no route', async (method, url) => {
    const res = await ask(app, reached, method, url);
    expect(reached).toEqual([]);
    expect(res.statusCode).toBe(401);
    expect(res.headers['www-authenticate']).toMatch(/Basic/);
    expect(res.headers.location).toBeUndefined();
  });

  it('over live HTTP with no credentials runs no route', async () => {
    reached.length = 0;
    // Node fetch() sends Sec-Fetch-Mode: cors, so the Basic challenge is suppressed.
    const res = await fetch(`http://127.0.0.1:${server.boundPort}/api/sessions`);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(reached).toEqual([]);
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBeNull();

    // A live HTTP client without Sec-Fetch-Mode (curl/CLI) still gets the Basic challenge.
    const cli = await new Promise<{ status: number; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
      const req = http.get(`http://127.0.0.1:${server.boundPort}/api/sessions`, (r) => {
        r.resume();
        r.on('end', () => resolve({ status: r.statusCode ?? 0, headers: r.headers }));
      });
      req.on('error', reject);
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(reached).toEqual([]);
    expect(cli.status).toBe(401);
    expect(cli.headers['www-authenticate']).toMatch(/Basic/);
  });

  it('with a wrong password runs no route', async () => {
    const res = await ask(app, reached, 'GET', '/api/sessions', {
      authorization: basic('alice', 'wrong'),
    });
    expect(reached).toEqual([]);
    expect(res.statusCode).toBe(401);
  });

  it('with a stale cookie runs no route', async () => {
    const res = await ask(app, reached, 'GET', '/api/sessions', {
      cookie: 'codeman_session=nope',
    });
    expect(reached).toEqual([]);
    expect(res.statusCode).toBe(401);
  });

  it('for a disabled user with a previously valid cookie clears the cookie and runs no route', async () => {
    const login = await ask(app, reached, 'GET', '/api/sessions', {
      authorization: basic('carol', 'carolpass1'),
    });
    expect(login.statusCode).toBe(200);
    expect(reached).toEqual(['GET /api/sessions']);
    const cookie = String(login.headers['set-cookie']).split(';')[0];
    expect(cookie).toMatch(/^codeman_session=.+/);

    await updateUser('carol', { disabled: true });
    invalidateUsersCache();

    const res = await ask(app, reached, 'GET', '/api/sessions', { cookie });
    expect(reached).toEqual([]);
    expect(res.statusCode).toBe(401);
    expect(String(res.headers['set-cookie'])).toMatch(/codeman_session=;/);
  });

  it.each(['Basic %%%', 'Bearer nope'])(
    'with a malformed or unknown Authorization header (%s) runs no route',
    async (authorization) => {
      const res = await ask(app, reached, 'GET', '/api/sessions', { authorization });
      expect(reached).toEqual([]);
      expect(res.statusCode).toBe(401);
    }
  );

  it('with a missing or wrong hook secret on POST /api/hook-event runs no route', async () => {
    const missing = await ask(app, reached, 'POST', '/api/hook-event');
    expect(reached).toEqual([]);
    expect(missing.statusCode).toBe(401);

    const wrong = await ask(app, reached, 'POST', '/api/hook-event', {
      'x-codeman-hook-secret': 'wrong-secret',
    });
    expect(reached).toEqual([]);
    expect(wrong.statusCode).toBe(401);
  });

  it('while a password change is due runs no route, by Basic auth and by cookie', async () => {
    const first = await ask(app, reached, 'GET', '/api/sessions', {
      authorization: basic('dave', 'davepass12'),
    });
    expect(reached).toEqual([]);
    expect(first.statusCode).toBe(403);

    const cookie = String(first.headers['set-cookie']).split(';')[0];
    expect(cookie).toMatch(/^codeman_session=.+/);

    const second = await ask(app, reached, 'GET', '/api/sessions', { cookie });
    expect(reached).toEqual([]);
    expect(second.statusCode).toBe(403);

    // Control: the exempt endpoint still reaches its handler.
    const me = await ask(app, reached, 'GET', '/api/me', { cookie });
    expect(me.statusCode).toBe(200);
    expect(reached).toEqual(['GET /api/me']);
  });

  it('serves the lost webview frame recovery page without running the root route', async () => {
    const res = await ask(app, reached, 'GET', '/', {
      'sec-fetch-dest': 'iframe',
      'sec-fetch-mode': 'navigate',
      accept: 'text/html',
    });
    expect(reached).toEqual([]);
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('Reconnecting');
  });

  it('when per-IP rate limit is reached returns 429 and runs no route', async () => {
    const ip = '127.0.0.2';
    for (let i = 0; i < AUTH_IP_FAILURE_MAX; i++) {
      const challenge = await ask(app, reached, 'GET', '/api/sessions', { authorization: 'Bearer bad' }, ip);
      expect(challenge.statusCode).toBe(401);
      expect(reached).toEqual([]);
    }
    const limited = await ask(app, reached, 'GET', '/api/sessions', { authorization: 'Bearer bad' }, ip);
    expect(reached).toEqual([]);
    expect(limited.statusCode).toBe(429);
  });

  it('when per-(username, IP) rate limit is reached returns 429 and runs no route', async () => {
    const ip = '127.0.0.3';
    for (let i = 0; i < AUTH_FAILURE_MAX; i++) {
      const fail = await ask(app, reached, 'GET', '/api/sessions', { authorization: basic('erin', 'wrong') }, ip);
      // The AUTH_FAILURE_MAX-th wrong guess hits the post-verify per-username cap (429).
      expect(fail.statusCode).toBe(i < AUTH_FAILURE_MAX - 1 ? 401 : 429);
      expect(reached).toEqual([]);
    }
    const limited = await ask(app, reached, 'GET', '/api/sessions', { authorization: basic('erin', 'erinpass12') }, ip);
    expect(reached).toEqual([]);
    expect(limited.statusCode).toBe(429);
  });

  it('when per-username rate limit is reached returns 429 and runs no route', async () => {
    for (let i = 0; i < AUTH_FAILURE_MAX; i++) {
      const fail = await ask(
        app,
        reached,
        'GET',
        '/api/sessions',
        { authorization: basic('frank', 'wrong') },
        `127.0.1.${i + 1}`
      );
      expect(fail.statusCode).toBe(i < AUTH_FAILURE_MAX - 1 ? 401 : 429);
      expect(reached).toEqual([]);
    }
    const limited = await ask(
      app,
      reached,
      'GET',
      '/api/sessions',
      { authorization: basic('frank', 'wrong') },
      '127.0.1.99'
    );
    expect(reached).toEqual([]);
    expect(limited.statusCode).toBe(429);
  });

  it('when the check itself rejects, with or without an error value, runs no route', async () => {
    const failures = (server as unknown as { authFailures: { get(key: string): number | undefined } }).authFailures;
    for (const reason of [undefined, null, new Error('boom')]) {
      const spy = vi.spyOn(failures, 'get').mockImplementation(() => {
        throw reason;
      });
      try {
        const res = await ask(app, reached, 'GET', '/api/sessions', { authorization: basic('alice', 'wrong') });
        expect(spy).toHaveBeenCalled();
        expect(reached).toEqual([]);
        expect(res.statusCode).toBe(500);
      } finally {
        spy.mockRestore();
      }
    }
  });

  it('allows valid Basic auth, valid cookie, and valid hook secret (controls)', async () => {
    const byBasic = await ask(app, reached, 'GET', '/api/sessions', {
      authorization: basic('alice', 'alicepass1'),
    });
    expect(byBasic.statusCode).toBe(200);
    expect(reached).toEqual(['GET /api/sessions']);

    const cookie = String(byBasic.headers['set-cookie']).split(';')[0];
    const byCookie = await ask(app, reached, 'GET', '/api/sessions', { cookie });
    expect(byCookie.statusCode).toBe(200);
    expect(reached).toEqual(['GET /api/sessions']);

    const byHook = await ask(
      app,
      reached,
      'POST',
      '/api/hook-event',
      { 'x-codeman-hook-secret': getHookSecret() },
      '127.0.0.1',
      {}
    );
    expect(reached).toEqual(['POST /api/hook-event']);
    expect(byHook.statusCode).not.toBe(401);
  });
});

describe('multi-user trusted-proxy refusal stops before route handlers', () => {
  let proxyServer: WebServer;
  let proxyApp: FastifyInstance;
  const proxyReached: string[] = [];

  beforeAll(async () => {
    process.env.CODEMAN_TRUSTED_PROXY_SECRET_FILE = secretFile;
    resetTrustedProxySecretForTests();
    proxyServer = new WebServer(0, false, true);
    proxyApp = (proxyServer as unknown as { app: FastifyInstance }).app;
    attachHooks(proxyApp, proxyReached);
    await proxyServer.start();
  });

  afterAll(async () => {
    await proxyServer?.stop();
    delete process.env.CODEMAN_TRUSTED_PROXY_SECRET_FILE;
    resetTrustedProxySecretForTests();
  });

  it('with a wrong proxy secret runs no route', async () => {
    const res = await ask(proxyApp, proxyReached, 'GET', '/api/sessions', {
      'x-codeman-proxy-secret': 'wrong-secret',
      'x-codeman-user': 'alice',
    });
    expect(proxyReached).toEqual([]);
    expect(res.statusCode).toBe(401);
  });

  it('with a missing, unknown, or disabled username runs no route', async () => {
    const missing = await ask(proxyApp, proxyReached, 'GET', '/api/sessions', {
      'x-codeman-proxy-secret': PROXY_SECRET,
    });
    expect(proxyReached).toEqual([]);
    expect(missing.statusCode).toBe(403);

    const unknown = await ask(proxyApp, proxyReached, 'GET', '/api/sessions', {
      'x-codeman-proxy-secret': PROXY_SECRET,
      'x-codeman-user': 'nobody',
    });
    expect(proxyReached).toEqual([]);
    expect(unknown.statusCode).toBe(403);

    const disabled = await ask(proxyApp, proxyReached, 'GET', '/api/sessions', {
      'x-codeman-proxy-secret': PROXY_SECRET,
      'x-codeman-user': 'carol',
    });
    expect(proxyReached).toEqual([]);
    expect(disabled.statusCode).toBe(403);
  });

  it('refuses an unknown webview capability path without running a route', async () => {
    const res = await ask(proxyApp, proxyReached, 'GET', '/webview/bogus');
    expect(proxyReached).toEqual([]);
    expect(res.statusCode).toBe(403);
  });

  it('allows a valid trusted-proxy user (control)', async () => {
    const res = await ask(proxyApp, proxyReached, 'GET', '/api/sessions', {
      'x-codeman-proxy-secret': PROXY_SECRET,
      'x-codeman-user': 'alice',
    });
    expect(res.statusCode).toBe(200);
    expect(proxyReached).toEqual(['GET /api/sessions']);
  });
});
