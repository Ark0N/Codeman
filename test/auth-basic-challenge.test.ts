/**
 * @fileoverview Tests for suppressing `WWW-Authenticate: Basic` on browser background requests.
 *
 * Ports: ephemeral (`new WebServer(0, ...)`, read back through `boundPort`).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createUser, invalidateUsersCache } from '../src/user-store.js';
import { TmuxManager } from '../src/tmux-manager.js';
import { shouldSendBasicChallenge } from '../src/web/middleware/auth.js';
import { WebServer } from '../src/web/server.js';

vi.spyOn(TmuxManager, 'isTmuxAvailable').mockReturnValue(true);

const SINGLE_USER = 'admin';
const SINGLE_PASS = 'single-bg-challenge-pass-1';

function basicAuthHeader(user: string, pass: string): string {
  return 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64');
}

/** Use node:http so Sec-Fetch-Mode is sent verbatim (undici fetch forces `cors`). */
function rawHttpGet(
  urlStr: string,
  headers: Record<string, string> = {}
): Promise<{ status: number; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = http.get(urlStr, { headers }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers }));
    });
    req.on('error', reject);
  });
}

function appOf(server: WebServer): FastifyInstance {
  return (server as unknown as { app: FastifyInstance }).app;
}

describe('shouldSendBasicChallenge (unit)', () => {
  it('suppresses challenge for non-navigate Sec-Fetch-Mode values', () => {
    expect(shouldSendBasicChallenge({ headers: { 'sec-fetch-mode': 'cors' } })).toBe(false);
    expect(shouldSendBasicChallenge({ headers: { 'sec-fetch-mode': 'same-origin' } })).toBe(false);
    expect(shouldSendBasicChallenge({ headers: { 'sec-fetch-mode': 'no-cors' } })).toBe(false);
    expect(shouldSendBasicChallenge({ headers: { 'sec-fetch-mode': 'websocket' } })).toBe(false);
    expect(shouldSendBasicChallenge({ headers: { 'sec-fetch-mode': 'CORS' } })).toBe(false);
    expect(shouldSendBasicChallenge({ headers: { 'sec-fetch-mode': ' Same-Origin ' } })).toBe(false);
  });

  it('suppresses challenge for an unknown non-empty Sec-Fetch-Mode value', () => {
    expect(shouldSendBasicChallenge({ headers: { 'sec-fetch-mode': 'custom-mode' } })).toBe(false);
  });

  it('handles array header values case-insensitively', () => {
    expect(shouldSendBasicChallenge({ headers: { 'sec-fetch-mode': ['cors'] } })).toBe(false);
    expect(shouldSendBasicChallenge({ headers: { 'sec-fetch-mode': ['navigate', 'CORS'] } })).toBe(false);
    expect(shouldSendBasicChallenge({ headers: { 'sec-fetch-mode': ['NAVIGATE'] } })).toBe(true);
    expect(shouldSendBasicChallenge({ headers: { 'sec-fetch-mode': [''] } })).toBe(true);
    expect(shouldSendBasicChallenge({ headers: { 'x-requested-with': ['fetch'] } })).toBe(false);
    expect(shouldSendBasicChallenge({ headers: { 'x-requested-with': ['', 'XMLHttpRequest'] } })).toBe(false);
    expect(shouldSendBasicChallenge({ headers: { 'x-requested-with': ['   '] } })).toBe(true);
    expect(shouldSendBasicChallenge({ headers: { accept: ['text/html', 'TEXT/EVENT-STREAM'] } })).toBe(false);
    expect(shouldSendBasicChallenge({ headers: { accept: ['text/html', '*/*'] } })).toBe(true);
  });

  it('suppresses challenge for X-Requested-With and text/event-stream Accept values', () => {
    expect(shouldSendBasicChallenge({ headers: { 'x-requested-with': 'XMLHttpRequest' } })).toBe(false);
    expect(shouldSendBasicChallenge({ headers: { 'x-requested-with': 'fetch' } })).toBe(false);
    expect(shouldSendBasicChallenge({ headers: { 'x-requested-with': '' } })).toBe(true);
    expect(shouldSendBasicChallenge({ headers: { 'x-requested-with': '   ' } })).toBe(true);
    expect(shouldSendBasicChallenge({ headers: { accept: 'text/event-stream' } })).toBe(false);
    expect(shouldSendBasicChallenge({ headers: { accept: 'text/event-stream, */*' } })).toBe(false);
    expect(shouldSendBasicChallenge({ headers: { accept: 'TEXT/EVENT-STREAM; charset=utf-8' } })).toBe(false);
  });

  it('suppresses challenge when a background header accompanies Sec-Fetch-Mode: navigate', () => {
    expect(
      shouldSendBasicChallenge({ headers: { 'sec-fetch-mode': 'navigate', 'x-requested-with': 'XMLHttpRequest' } })
    ).toBe(false);
    expect(shouldSendBasicChallenge({ headers: { 'sec-fetch-mode': 'navigate', accept: 'text/event-stream' } })).toBe(
      false
    );
  });

  it('keeps challenge for top-level navigations and non-browser clients', () => {
    expect(shouldSendBasicChallenge({ headers: { 'sec-fetch-mode': 'navigate' } })).toBe(true);
    expect(shouldSendBasicChallenge({ headers: { 'sec-fetch-mode': ' Navigate ' } })).toBe(true);
    expect(shouldSendBasicChallenge({ headers: { 'sec-fetch-mode': '' } })).toBe(true);
    expect(shouldSendBasicChallenge({ headers: { 'sec-fetch-mode': '   ' } })).toBe(true);
    expect(shouldSendBasicChallenge({ headers: { accept: 'text/html' } })).toBe(true);
    expect(shouldSendBasicChallenge({ headers: { accept: '*/*' } })).toBe(true);
    expect(shouldSendBasicChallenge({ headers: {} })).toBe(true);
  });
});

describe('WWW-Authenticate challenge suppression (single-user integration)', () => {
  let tempDir: string;
  let savedDataDir: string | undefined;
  let savedMultiUser: string | undefined;
  let savedUser: string | undefined;
  let savedPass: string | undefined;
  let server: WebServer;
  let baseUrl: string;

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'codeman-bg-challenge-single-'));
    savedDataDir = process.env.CODEMAN_DATA_DIR;
    savedMultiUser = process.env.CODEMAN_MULTIUSER;
    savedUser = process.env.CODEMAN_USERNAME;
    savedPass = process.env.CODEMAN_PASSWORD;
    process.env.CODEMAN_DATA_DIR = tempDir;
    delete process.env.CODEMAN_MULTIUSER;
    process.env.CODEMAN_USERNAME = SINGLE_USER;
    process.env.CODEMAN_PASSWORD = SINGLE_PASS;
    server = new WebServer(0, false, true);
    await server.start();
    baseUrl = `http://127.0.0.1:${server.boundPort}`;
  });

  afterAll(async () => {
    if (server) await server.stop();
    if (savedDataDir === undefined) delete process.env.CODEMAN_DATA_DIR;
    else process.env.CODEMAN_DATA_DIR = savedDataDir;
    if (savedMultiUser === undefined) delete process.env.CODEMAN_MULTIUSER;
    else process.env.CODEMAN_MULTIUSER = savedMultiUser;
    if (savedUser === undefined) delete process.env.CODEMAN_USERNAME;
    else process.env.CODEMAN_USERNAME = savedUser;
    if (savedPass === undefined) delete process.env.CODEMAN_PASSWORD;
    else process.env.CODEMAN_PASSWORD = savedPass;
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('keeps WWW-Authenticate for navigations and headerless CLI requests', async () => {
    for (const [path, headers] of [
      ['/', { 'Sec-Fetch-Mode': 'navigate' }],
      ['/', {}],
      ['/api/status', {}],
      ['/api/status', { Accept: '*/*' }],
      ['/api/status', { Accept: 'text/html' }],
    ] as Array<[string, Record<string, string>]>) {
      const res = await rawHttpGet(`${baseUrl}${path}`, headers);
      expect(res.status, `${path} ${JSON.stringify(headers)}`).toBe(401);
      expect(res.headers['www-authenticate'], `${path} ${JSON.stringify(headers)}`).toBe('Basic realm="Codeman"');
    }
  });

  it('suppresses WWW-Authenticate for background requests with no credentials or stale cookie', async () => {
    for (const [path, headers] of [
      ['/api/status', { 'Sec-Fetch-Mode': 'cors' }],
      ['/api/status', { 'Sec-Fetch-Mode': 'same-origin' }],
      ['/api/status', { 'Sec-Fetch-Mode': 'no-cors' }],
      ['/api/status', { 'Sec-Fetch-Mode': 'custom-mode' }], // unknown non-empty mode
      ['/api/status', { 'X-Requested-With': 'XMLHttpRequest' }],
      ['/api/events', { Accept: 'text/event-stream' }],
      ['/api/status', { 'Sec-Fetch-Mode': 'cors', Cookie: 'codeman_session=stale-cookie' }],
    ] as Array<[string, Record<string, string>]>) {
      const res = await rawHttpGet(`${baseUrl}${path}`, headers);
      expect(res.status, `${path} ${JSON.stringify(headers)}`).toBe(401);
      expect(res.headers['www-authenticate'], `${path} ${JSON.stringify(headers)}`).toBeUndefined();
    }

    const fetchRes = await fetch(`${baseUrl}/api/status`);
    expect(fetchRes.status).toBe(401);
    expect(fetchRes.headers.get('www-authenticate')).toBeNull();
  });

  it('applies challenge rules on failed Basic auth attempts as well', async () => {
    const bg = await rawHttpGet(`${baseUrl}/api/status`, {
      Authorization: basicAuthHeader(SINGLE_USER, 'wrong-pass'),
      'Sec-Fetch-Mode': 'cors',
    });
    expect(bg.status).toBe(401);
    expect(bg.headers['www-authenticate']).toBeUndefined();

    const nav = await rawHttpGet(`${baseUrl}/`, {
      Authorization: basicAuthHeader(SINGLE_USER, 'wrong-pass'),
      'Sec-Fetch-Mode': 'navigate',
    });
    expect(nav.status).toBe(401);
    expect(nav.headers['www-authenticate']).toBe('Basic realm="Codeman"');
  });
});

describe('WWW-Authenticate challenge suppression (multi-user integration)', () => {
  let dataDir: string;
  let spacesDir: string;
  let savedDataDir: string | undefined;
  let savedSpacesDir: string | undefined;
  let savedMultiUser: string | undefined;
  let savedUser: string | undefined;
  let savedPass: string | undefined;
  let server: WebServer;
  let app: FastifyInstance;

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'codeman-bg-challenge-multi-data-'));
    spacesDir = mkdtempSync(join(tmpdir(), 'codeman-bg-challenge-multi-spaces-'));
    savedDataDir = process.env.CODEMAN_DATA_DIR;
    savedSpacesDir = process.env.CODEMAN_USER_SPACES_DIR;
    savedMultiUser = process.env.CODEMAN_MULTIUSER;
    savedUser = process.env.CODEMAN_USERNAME;
    savedPass = process.env.CODEMAN_PASSWORD;
    process.env.CODEMAN_DATA_DIR = dataDir;
    process.env.CODEMAN_USER_SPACES_DIR = spacesDir;
    process.env.CODEMAN_MULTIUSER = '1';
    delete process.env.CODEMAN_USERNAME;
    delete process.env.CODEMAN_PASSWORD;
    invalidateUsersCache();
    await createUser({ username: 'alice', password: 'alicepass123', role: 'user' });
    server = new WebServer(0, false, true);
    await server.start();
    app = appOf(server);
  });

  afterAll(async () => {
    if (server) await server.stop();
    if (savedDataDir === undefined) delete process.env.CODEMAN_DATA_DIR;
    else process.env.CODEMAN_DATA_DIR = savedDataDir;
    if (savedSpacesDir === undefined) delete process.env.CODEMAN_USER_SPACES_DIR;
    else process.env.CODEMAN_USER_SPACES_DIR = savedSpacesDir;
    if (savedMultiUser === undefined) delete process.env.CODEMAN_MULTIUSER;
    else process.env.CODEMAN_MULTIUSER = savedMultiUser;
    if (savedUser === undefined) delete process.env.CODEMAN_USERNAME;
    else process.env.CODEMAN_USERNAME = savedUser;
    if (savedPass === undefined) delete process.env.CODEMAN_PASSWORD;
    else process.env.CODEMAN_PASSWORD = savedPass;
    invalidateUsersCache();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(spacesDir, { recursive: true, force: true });
  });

  it('suppresses WWW-Authenticate on missing-credential background requests and keeps it for navigate/CLI', async () => {
    const bgHeadersList: Array<Record<string, string | string[]>> = [
      { 'sec-fetch-mode': 'cors' },
      { 'sec-fetch-mode': 'no-cors' },
      { 'sec-fetch-mode': 'same-origin' },
      { 'sec-fetch-mode': ['navigate', 'cors'] },
      { 'x-requested-with': 'fetch' },
      { accept: 'text/event-stream' },
    ];
    for (const [i, headers] of bgHeadersList.entries()) {
      const res = await app.inject({
        method: 'GET',
        url: '/api/status',
        remoteAddress: `203.0.113.${10 + i}`,
        headers: { host: 'localhost', ...headers },
      });
      expect(res.statusCode, JSON.stringify(headers)).toBe(401);
      expect(res.headers['www-authenticate'], JSON.stringify(headers)).toBeUndefined();
    }

    const keepHeadersList: Array<Record<string, string>> = [
      {},
      { 'sec-fetch-mode': 'navigate' },
      { accept: 'text/html' },
      { accept: '*/*' },
    ];
    for (const [i, headers] of keepHeadersList.entries()) {
      const res = await app.inject({
        method: 'GET',
        url: '/api/status',
        remoteAddress: `203.0.113.${30 + i}`,
        headers: { host: 'localhost', ...headers },
      });
      expect(res.statusCode, JSON.stringify(headers)).toBe(401);
      expect(res.headers['www-authenticate'], JSON.stringify(headers)).toBe('Basic realm="Codeman"');
    }
  });

  it('applies challenge rules on wrong password and malformed Authorization paths', async () => {
    const wrongBg = await app.inject({
      method: 'GET',
      url: '/api/status',
      remoteAddress: '203.0.113.50',
      headers: { host: 'localhost', authorization: basicAuthHeader('alice', 'wrong'), 'sec-fetch-mode': 'cors' },
    });
    expect(wrongBg.statusCode).toBe(401);
    expect(wrongBg.headers['www-authenticate']).toBeUndefined();

    const wrongNav = await app.inject({
      method: 'GET',
      url: '/',
      remoteAddress: '203.0.113.51',
      headers: { host: 'localhost', authorization: basicAuthHeader('alice', 'wrong'), 'sec-fetch-mode': 'navigate' },
    });
    expect(wrongNav.statusCode).toBe(401);
    expect(wrongNav.headers['www-authenticate']).toBe('Basic realm="Codeman"');

    const malformedBg = await app.inject({
      method: 'GET',
      url: '/api/status',
      remoteAddress: '203.0.113.52',
      headers: { host: 'localhost', authorization: 'Bearer x', 'sec-fetch-mode': 'same-origin' },
    });
    expect(malformedBg.statusCode).toBe(401);
    expect(malformedBg.headers['www-authenticate']).toBeUndefined();

    const malformedNav = await app.inject({
      method: 'GET',
      url: '/',
      remoteAddress: '203.0.113.53',
      headers: { host: 'localhost', authorization: 'Bearer x', 'sec-fetch-mode': 'navigate' },
    });
    expect(malformedNav.statusCode).toBe(401);
    expect(malformedNav.headers['www-authenticate']).toBe('Basic realm="Codeman"');
  });
});
