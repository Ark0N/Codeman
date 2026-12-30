/**
 * Regression test: rejected WebSocket upgrades must emit `Connection: close`
 * and close the underlying TCP socket instead of leaving a detached socket
 * open for reverse proxies to pool (which poisons the next valid request
 * routed onto that pooled connection).
 *
 * Port: ephemeral
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import net from 'node:net';
import crypto from 'node:crypto';
import { WebServer } from '../src/web/server.js';
import { TmuxManager } from '../src/tmux-manager.js';

vi.spyOn(TmuxManager, 'isTmuxAvailable').mockReturnValue(true);

const TEST_USER = 'codeman-test';
const TEST_PASS = 'secret-pass-ws-close';

interface RawUpgradeResult {
  response: string;
  closed: boolean;
}

function sendRawUpgrade(
  port: number,
  path: string,
  headers: Record<string, string>,
  timeoutMs = 1000
): Promise<RawUpgradeResult> {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const lines = [
      `GET ${path} HTTP/1.1`,
      ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Key: ${key}`,
      'Sec-WebSocket-Version: 13',
      '',
      '',
    ];
    let response = '';
    let settled = false;
    const sock = net.connect(port, '127.0.0.1', () => {
      sock.write(lines.join('\r\n'));
    });
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        sock.destroy();
        resolve({ response, closed: false });
      }
    }, timeoutMs);
    sock.on('data', (chunk) => {
      response += chunk.toString('utf8');
    });
    sock.on('end', () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        sock.destroy();
        resolve({ response, closed: true });
      }
    });
    sock.on('close', () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ response, closed: true });
      }
    });
    sock.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });
  });
}

let server: WebServer;
let prevPassword: string | undefined;
let prevUsername: string | undefined;

beforeAll(async () => {
  prevPassword = process.env.CODEMAN_PASSWORD;
  prevUsername = process.env.CODEMAN_USERNAME;
  process.env.CODEMAN_USERNAME = TEST_USER;
  process.env.CODEMAN_PASSWORD = TEST_PASS;
  server = new WebServer(0, false, true);
  await server.start();
});

afterAll(async () => {
  await server.stop();
  if (prevPassword === undefined) delete process.env.CODEMAN_PASSWORD;
  else process.env.CODEMAN_PASSWORD = prevPassword;
  if (prevUsername === undefined) delete process.env.CODEMAN_USERNAME;
  else process.env.CODEMAN_USERNAME = prevUsername;
});

describe('rejected WebSocket upgrades close their sockets', () => {
  it('sends Connection: close and closes the TCP socket on 401 unauthenticated WS upgrade', async () => {
    const { response, closed } = await sendRawUpgrade(server.boundPort, '/ws/sessions/test-id/terminal', {
      Host: `127.0.0.1:${server.boundPort}`,
      Origin: `http://127.0.0.1:${server.boundPort}`,
    });

    expect(response.startsWith('HTTP/1.1 401 Unauthorized')).toBe(true);
    expect(response.toLowerCase()).toContain('connection: close');
    expect(closed).toBe(true);
  });

  it('sends Connection: close and closes the TCP socket on 403 bad Host WS upgrade', async () => {
    const { response, closed } = await sendRawUpgrade(server.boundPort, '/ws/sessions/test-id/terminal', {
      Host: 'evil.attacker.example',
      Origin: 'https://evil.attacker.example',
    });

    expect(response.startsWith('HTTP/1.1 403 Forbidden')).toBe(true);
    expect(response.toLowerCase()).toContain('connection: close');
    expect(closed).toBe(true);
  });

  it('still accepts valid authenticated WS upgrades and closes with 4004 for missing session', async () => {
    const auth = 'Basic ' + Buffer.from(`${TEST_USER}:${TEST_PASS}`).toString('base64');
    const result = await new Promise<{ head: string; closeCode: number | null }>((resolve, reject) => {
      const key = crypto.randomBytes(16).toString('base64');
      const sock = net.connect(server.boundPort, '127.0.0.1', () => {
        sock.write(
          `GET /ws/sessions/00000000-0000-0000-0000-000000000000/terminal HTTP/1.1\r\n` +
            `Host: 127.0.0.1:${server.boundPort}\r\n` +
            `Origin: http://127.0.0.1:${server.boundPort}\r\n` +
            `Authorization: ${auth}\r\n` +
            `Upgrade: websocket\r\n` +
            `Connection: Upgrade\r\n` +
            `Sec-WebSocket-Key: ${key}\r\n` +
            `Sec-WebSocket-Version: 13\r\n\r\n`
        );
      });
      let buf = Buffer.alloc(0);
      const timer = setTimeout(() => {
        sock.destroy();
        reject(new Error('WS upgrade timed out'));
      }, 2000);
      sock.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        const sep = buf.indexOf('\r\n\r\n');
        if (sep === -1) return;
        const head = buf.subarray(0, sep).toString('utf8');
        const rest = buf.subarray(sep + 4);
        // Server close frame: opcode 0x88, unmasked payload length >= 2, big-endian status code.
        if (rest.length >= 4 && rest[0] === 0x88) {
          clearTimeout(timer);
          sock.destroy();
          resolve({ head, closeCode: rest.readUInt16BE(2) });
        }
      });
      sock.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    expect(result.head.startsWith('HTTP/1.1 101 Switching Protocols')).toBe(true);
    expect(result.head.toLowerCase()).not.toContain('connection: close');
    expect(result.closeCode).toBe(4004);
  });
});
