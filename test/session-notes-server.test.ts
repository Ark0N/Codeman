import { existsSync, watch } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { dataPath } from '../src/config/instance.js';
import { Session } from '../src/session.js';
import { WebServer } from '../src/web/server.js';
import type { SessionNotesPort } from '../src/web/ports/session-notes-port.js';
import { SETTINGS_PATH } from '../src/web/route-helpers.js';
import { sessionNotesOwnerKey } from '../src/session-notes-projects.js';

vi.mock('../src/mux-factory.js', () => ({ createMultiplexer: () => ({ on: () => {}, getSessions: () => [] }) }));
vi.mock('node:fs', async (load) => {
  const fs = await load<typeof import('node:fs')>();
  return { ...fs, watch: vi.fn(fs.watch) };
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(SETTINGS_PATH, { force: true });
});

function createServer() {
  return new WebServer(0, false, true) as unknown as {
    sessions: Map<string, Session>;
    createRouteContext(): SessionNotesPort;
    setupRoutes(): Promise<void>;
    app: FastifyInstance;
    sessionNotes: { close(): void };
    deriveSseHint(event: string, data: unknown): unknown;
  };
}

describe('server notebook trust boundaries', () => {
  it('keeps the notes directory and watchers lazy by default and honors the versioned alias', async () => {
    const server = createServer();
    const root = dataPath('notes');
    try {
      expect(existsSync(root)).toBe(false);
      await server.setupRoutes();
      for (const url of ['/api/session-notes', '/api/v1/session-notes']) {
        const response = await server.app.inject(url);
        expect(response.statusCode).toBe(403);
        expect(response.json()).toMatchObject({
          errorCode: 'FORBIDDEN',
          error: expect.stringContaining('sessionNotesEnabled'),
        });
      }
      expect(existsSync(root)).toBe(false);
      expect(vi.mocked(watch).mock.calls.some(([path]) => String(path).startsWith(root))).toBe(false);
      await mkdir(dirname(SETTINGS_PATH), { recursive: true });
      await writeFile(SETTINGS_PATH, '{"sessionNotesEnabled":true}');
      expect((await server.app.inject('/api/v1/session-notes')).statusCode).toBe(200);
      expect(existsSync(root)).toBe(true);
      const watchers = vi
        .mocked(watch)
        .mock.results.flatMap((result, index) =>
          result.type === 'return' && String(vi.mocked(watch).mock.calls[index]?.[0]).startsWith(root)
            ? [vi.spyOn(result.value, 'close')]
            : []
        );
      expect(watchers.length).toBeGreaterThan(0);
      const disable = await server.app.inject({
        method: 'PUT',
        url: '/api/settings',
        payload: { sessionNotesEnabled: false },
      });
      expect(disable.statusCode).toBe(200);
      for (const close of watchers) expect(close).toHaveBeenCalled();
      expect((await server.app.inject('/api/session-notes')).statusCode).toBe(403);
    } finally {
      await server.app.close();
      server.sessionNotes.close();
    }
  });

  it('resolves only exact owner sources and destinations, including for admins', async () => {
    vi.stubEnv('CODEMAN_MULTIUSER', '1');
    const server = createServer();
    try {
      const source = new Session({
        workingDir: '/tmp',
        owner: 'alice',
        useMux: false,
        resumeSessionId: 'native-conversation',
      });
      Object.assign(source, { _pid: 123, _status: 'idle' });
      server.sessions.set(source.id, source);
      const ctx = server.createRouteContext();
      expect(await ctx.getNotesSource(source.id, 'alice')).toMatchObject({
        id: source.id,
        owner: 'alice',
        resumeId: 'native-conversation',
      });
      expect(await ctx.getNotesSource(source.id, 'root')).toBeNull();
      expect(await ctx.getNotesSource(source.id)).toBeNull();
      expect(await ctx.listNotesDestinations?.('alice')).toEqual([expect.objectContaining({ id: source.id })]);
      expect(await ctx.listNotesDestinations?.('root')).toEqual([]);
      expect(await ctx.sendNotesInput?.(source.id, 'root', 'foreign send')).toMatchObject({ delivery: 'failed' });
    } finally {
      await server.app.close();
      server.sessionNotes.close();
    }
  });

  it('uses strict hashed owner routing for notes notifications', async () => {
    const server = createServer();
    try {
      expect(server.deriveSseHint('notes:changed', { ownerKey: sessionNotesOwnerKey('alice') })).toEqual({
        strictOwnerKey: sessionNotesOwnerKey('alice'),
      });
      expect(server.deriveSseHint('notes:changed', {})).toEqual({ strictOwnerKey: 'unresolved' });
    } finally {
      await server.app.close();
      server.sessionNotes.close();
    }
  });
});
