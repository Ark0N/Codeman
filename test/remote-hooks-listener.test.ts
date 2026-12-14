/**
 * @fileoverview The hooks-only listener remote-SSH sessions post to
 * (src/web/remote-hooks-listener.ts), on a real Unix socket in a temp folder.
 */
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  getRemoteHooksListening,
  remoteHookToken,
  REMOTE_HOOK_SESSION_HEADER,
  REMOTE_HOOK_TOKEN_HEADER,
} from '../src/remote-hooks.js';
import {
  filterRemoteHookPayload,
  startRemoteHooksListener,
  type RemoteHookEvent,
  type RemoteHooksListener,
} from '../src/web/remote-hooks-listener.js';

const SESSION_ID = '0a1b2c3d-1111-4222-8333-444455556666';
const SECRET = 'instance-secret';

describe('remote hook payload filter', () => {
  it('drops what makes the server read its own files and keeps the signal', () => {
    const event = filterRemoteHookPayload({
      event: 'stop',
      sessionId: SESSION_ID,
      data: { session_id: SESSION_ID, transcript_path: '/etc/passwd', cwd: '/root', stop_hook_active: false },
    });
    expect(event?.data).toEqual({ stop_hook_active: false });
  });

  it('caps strings and refuses unknown events', () => {
    const data = filterRemoteHookPayload({ event: 'stop', sessionId: 'x', data: { tool_name: 'a'.repeat(500) } })?.data;
    expect(data?.tool_name).toHaveLength(128);
    expect(filterRemoteHookPayload({ event: 'teammate_idle', sessionId: 'x' })).toBeNull();
    expect(filterRemoteHookPayload('stop')).toBeNull();
  });
});

describe('remote hooks listener', () => {
  let dir: string;
  let socketPath: string;
  let listener: RemoteHooksListener | null;
  let delivered: RemoteHookEvent[];

  const start = () =>
    startRemoteHooksListener({
      socketPath,
      secret: () => SECRET,
      isRemoteSession: (id) => id === SESSION_ID,
      deliver: async (event) => {
        delivered.push(event);
      },
    });

  beforeEach(async () => {
    // A short folder: a socket path over ~100 bytes cannot be bound.
    dir = mkdtempSync(join(tmpdir(), 'rh-'));
    socketPath = join(dir, 'h.sock');
    delivered = [];
    listener = await start();
  });

  afterEach(() => {
    listener?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** `auth` is the pair of headers the remote `header` file holds. */
  function send(
    method: string,
    path: string,
    body?: string,
    auth?: { session: string; token: string }
  ): Promise<{ status: number; text: string }> {
    return new Promise((resolve, reject) => {
      const headers = auth
        ? { [REMOTE_HOOK_SESSION_HEADER]: auth.session, [REMOTE_HOOK_TOKEN_HEADER]: auth.token }
        : {};
      const req = request({ socketPath, method, path, headers }, (res) => {
        let text = '';
        res.on('data', (chunk) => (text += chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text }));
      });
      req.on('error', reject);
      req.end(body);
    });
  }

  const stop = (sessionId = SESSION_ID) => JSON.stringify({ event: 'stop', sessionId, data: {} });
  const authFor = (session: string) => ({ session, token: remoteHookToken(session, SECRET) });
  const other = 'ffffffff-1111-4222-8333-444455556666';

  it('is owner-only, announced, and answers an authenticated ping only', async () => {
    expect(statSync(socketPath).mode & 0o777).toBe(0o600);
    expect(getRemoteHooksListening()).toBe(socketPath);
    expect(await send('GET', '/ping', undefined, authFor(SESSION_ID))).toEqual({
      status: 200,
      text: 'codeman-hooks-pong',
    });
    expect((await send('GET', '/ping')).status).toBe(401);
  });

  it('delivers an event that carries its session token', async () => {
    expect((await send('POST', '/api/hook-event', stop(), authFor(SESSION_ID))).status).toBe(200);
    expect(delivered).toEqual([{ event: 'stop', sessionId: SESSION_ID, data: {} }]);
  });

  it('refuses a missing token, a wrong one and the instance secret', async () => {
    const wrong = [authFor(other).token, SECRET].map((token) => ({ session: SESSION_ID, token }));
    for (const auth of [undefined, ...wrong]) {
      expect((await send('POST', '/api/hook-event', stop(), auth)).status).toBe(401);
    }
    expect(delivered).toEqual([]);
  });

  it('refuses a session that is not remote, and an event for another session', async () => {
    expect((await send('POST', '/api/hook-event', stop(other), authFor(other))).status).toBe(403);
    expect((await send('POST', '/api/hook-event', stop(other), authFor(SESSION_ID))).status).toBe(403);
    expect(delivered).toEqual([]);
  });

  it('serves nothing else of the API', async () => {
    for (const [method, path] of [
      ['GET', '/api/sessions'],
      ['GET', '/api/hook-event'],
      ['POST', '/api/status-telemetry'],
      ['POST', '/api/hook-event?x=1'],
    ]) {
      expect((await send(method, path, undefined, authFor(SESSION_ID))).status).toBe(403);
    }
  });

  it('bounds the body and the event rate', async () => {
    const big = JSON.stringify({ event: 'stop', sessionId: SESSION_ID, data: { message: 'x'.repeat(2 ** 20) } });
    expect((await send('POST', '/api/hook-event', big, authFor(SESSION_ID))).status).toBe(413);
    let last = 0;
    for (let i = 0; i < 61; i++) {
      last = (await send('POST', '/api/hook-event', stop(), authFor(SESSION_ID))).status;
    }
    expect(last).toBe(429);
  });

  it('closes the connection after every answer, so no peer can sit on the slots', async () => {
    const connection = (auth?: { session: string; token: string }) =>
      new Promise<string | undefined>((resolve, reject) => {
        const headers = {
          Connection: 'keep-alive',
          ...(auth ? { [REMOTE_HOOK_SESSION_HEADER]: auth.session, [REMOTE_HOOK_TOKEN_HEADER]: auth.token } : {}),
        };
        request({ socketPath, method: 'GET', path: '/ping', headers }, (res) => {
          res.resume();
          res.on('end', () => resolve(res.headers.connection));
        })
          .on('error', reject)
          .end();
      });
    expect(await connection(authFor(SESSION_ID))).toBe('close');
    expect(await connection()).toBe('close');
  });

  it('does not take a socket that is in use, nor a file that is not a socket', async () => {
    await expect(start()).rejects.toThrow('already in use');
    // The failed second start left the running one announced.
    expect(getRemoteHooksListening()).toBe(socketPath);
    listener?.close();
    listener = null;
    writeFileSync(socketPath, 'not a socket');
    await expect(start()).rejects.toThrow('not a socket');
  });
});
