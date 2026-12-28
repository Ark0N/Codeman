/**
 * @fileoverview Verify read-only CLI commands do not mutate `state.json`.
 *
 * Constructing `SessionManager` runs `loadFromStore()`, which rewrites every
 * non-stopped session in `state.json` to `stopped` with `pid: null`.
 * `codeman list`, `codeman session list`, and offline `codeman status` must
 * read `state.json` through `readStoredSessions()` instead.
 */

import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readStoredSessions } from '../src/cli.js';
import type { SessionState } from '../src/types.js';

function getClosedPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('Expected ephemeral TCP port')));
        return;
      }
      const { port } = address;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function runCli(
  args: string[],
  envOverrides: Record<string, string>
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const env: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: '1', ...envOverrides };
  delete env.CODEMAN_API_URL;
  delete env.CODEMAN_PASSWORD;
  delete env.CODEMAN_USERNAME;
  delete env.CODEMAN_INSTANCE;

  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts', ...args], {
      cwd: process.cwd(),
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, stdout, stderr }));
  });
}

describe('readStoredSessions', () => {
  it('omits internal __* persistence keys without mutating the source record', () => {
    const raw: Record<string, SessionState> = {
      'sess-1111': {
        id: 'sess-1111',
        status: 'busy',
        pid: 12345,
        workingDir: '/repo/a',
        __envOverrides: { FOO: 'bar' },
        __customModel: { id: 'm1' },
        __codexProviderIdentity: { provider: 'openai' },
        __attachmentHistory: [{ id: 'a1' }],
      } as unknown as SessionState,
    };

    const result = readStoredSessions(raw);
    expect(result['sess-1111']).toEqual({
      id: 'sess-1111',
      status: 'busy',
      pid: 12345,
      workingDir: '/repo/a',
    });
    expect('__envOverrides' in result['sess-1111']).toBe(false);
    expect('__customModel' in result['sess-1111']).toBe(false);
    expect('__codexProviderIdentity' in result['sess-1111']).toBe(false);
    expect('__attachmentHistory' in result['sess-1111']).toBe(false);
    expect(raw['sess-1111'].status).toBe('busy');
    expect(raw['sess-1111'].pid).toBe(12345);
    expect('__envOverrides' in raw['sess-1111']).toBe(true);
  });
});

describe('read-only CLI commands preserve state.json', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function seedState() {
    const tmpDir = mkdtempSync(join(tmpdir(), 'codeman-cli-readonly-'));
    tempDirs.push(tmpDir);
    const statePath = join(tmpDir, 'state.json');
    const initial = {
      sessions: {
        '11111111-aaaa': {
          id: '11111111-aaaa',
          name: 'web-busy',
          status: 'busy',
          pid: 12345,
          workingDir: '/repo/live',
        },
        '22222222-bbbb': {
          id: '22222222-bbbb',
          name: 'old-stopped',
          status: 'stopped',
          pid: null,
          workingDir: '/repo/old',
        },
      },
    };
    const serialized = JSON.stringify(initial, null, 2);
    writeFileSync(statePath, serialized);
    return { tmpDir, statePath, serialized };
  }

  it('codeman session list displays live and stopped sessions without rewriting state.json', async () => {
    const { tmpDir, statePath, serialized } = seedState();
    const result = await runCli(['session', 'list'], { CODEMAN_DATA_DIR: tmpDir });
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain('Active Sessions (from web server):');
    expect(result.stdout).toContain('busy');
    expect(result.stdout).toContain('web-busy');
    expect(result.stdout).toContain('Stopped Sessions:');
    expect(result.stdout).toContain('old-stopped');

    expect(readFileSync(statePath, 'utf8')).toBe(serialized);
  }, 15_000);

  it('codeman list does not rewrite state.json', async () => {
    const { tmpDir, statePath, serialized } = seedState();
    const result = await runCli(['list'], { CODEMAN_DATA_DIR: tmpDir });
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain('Active Sessions:');

    expect(readFileSync(statePath, 'utf8')).toBe(serialized);
  }, 15_000);

  it('codeman status (offline) reads saved counts without rewriting state.json', async () => {
    const { tmpDir, statePath, serialized } = seedState();
    const closedPort = await getClosedPort();
    const result = await runCli(['status', '--url', `http://127.0.0.1:${closedPort}`], {
      CODEMAN_DATA_DIR: tmpDir,
    });
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain('Sessions (from saved state):');
    expect(result.stdout).toMatch(/Active:\s+1/);
    expect(result.stdout).toMatch(/Busy:\s+1/);

    expect(readFileSync(statePath, 'utf8')).toBe(serialized);
  }, 15_000);
});
