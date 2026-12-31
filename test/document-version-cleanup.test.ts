import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { documentVersionStore } from '../src/document-version-store.js';
import { SETTINGS_PATH } from '../src/web/route-helpers.js';
import { WebServer } from '../src/web/server.js';

describe('closing a session clears its document version history', () => {
  let server: WebServer;
  let app: FastifyInstance;
  let workingDir: string;

  beforeAll(async () => {
    workingDir = await realpath(await mkdtemp(join(tmpdir(), 'codeman-document-cleanup-')));
    await writeFile(join(workingDir, 'draft.md'), '# First draft\n');
    await mkdir(dirname(SETTINGS_PATH), { recursive: true });
    await writeFile(SETTINGS_PATH, JSON.stringify({ documentHistoryEnabled: true }));
    server = new WebServer(0, false, true);
    app = (server as unknown as { app: FastifyInstance }).app;
    await server.start();
  });

  afterAll(async () => {
    await server?.stop();
    await rm(SETTINGS_PATH, { force: true });
    await rm(workingDir, { recursive: true, force: true });
  }, 60_000);

  it.each(['', '?killMux=false'])('drops snapshots after DELETE /api/sessions/:id%s', async (query) => {
    const created = await app.inject({ method: 'POST', url: '/api/sessions', payload: { workingDir } });
    expect(created.statusCode).toBe(200);
    const { id } = created.json().data.session;
    const recorded = await app.inject({ method: 'GET', url: `/api/sessions/${id}/documents/versions?path=draft.md` });
    expect(recorded.statusCode).toBe(200);
    expect(documentVersionStore.list(id, join(workingDir, 'draft.md'))).toHaveLength(1);

    const deleted = await app.inject({ method: 'DELETE', url: `/api/sessions/${id}${query}` });
    expect(deleted.statusCode).toBe(200);
    expect(documentVersionStore.list(id, join(workingDir, 'draft.md'))).toEqual([]);
    expect(documentVersionStore.totalVersions).toBe(0);
    expect(documentVersionStore.totalBytes).toBe(0);
  });
});
