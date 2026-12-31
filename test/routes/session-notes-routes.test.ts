import Fastify, { type HTTPMethods } from 'fastify';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionNotesService } from '../../src/session-notes-service.js';
import { sessionNotesOwnerKey } from '../../src/session-notes-projects.js';
import { noteRevision, serializeSessionNote } from '../../src/session-notes-markdown.js';
import { SETTINGS_PATH } from '../../src/web/route-helpers.js';
import {
  SESSION_NOTES_DISABLED_MESSAGE,
  registerSessionNotesRoutes,
} from '../../src/web/routes/session-notes-routes.js';

describe('notebook API real filesystem', () => {
  let root: string;
  let notes: SessionNotesService;
  const apps: ReturnType<typeof Fastify>[] = [];
  const source = { id: 'session1', owner: 'alice', workingDir: '/repo', name: 'Session' };
  let available = true;
  async function harness(username = 'alice', role = 'user', onCaseDiscovery = () => {}) {
    const app = Fastify();
    apps.push(app);
    app.addHook('onRequest', async (req) => {
      req.authUser = { username, role } as never;
    });
    registerSessionNotesRoutes(app, {
      sessionNotes: notes,
      getNotesSource: async (_id, owner) => (available && source.owner === owner ? source : null),
      listNotesCases: async () => {
        onCaseDiscovery();
        return [
          { name: 'Repo', path: '/repo', hasClaudeMd: false },
          { name: 'Other', path: '/other', hasClaudeMd: false },
        ];
      },
    });
    return app;
  }
  beforeEach(async () => {
    vi.stubEnv('CODEMAN_MULTIUSER', '1');
    await mkdir(dirname(SETTINGS_PATH), { recursive: true });
    await writeFile(SETTINGS_PATH, '{"sessionNotesEnabled":true}');
    available = true;
    root = await mkdtemp(join(tmpdir(), 'notes-api-'));
    notes = new SessionNotesService({ root });
  });
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
    notes.close();
    vi.unstubAllEnvs();
    await rm(SETTINGS_PATH, { force: true });
    await rm(root, { recursive: true, force: true });
  });
  it('refuses every registered notebook route before resolving sessions, cases or notebook files when disabled', async () => {
    const app = Fastify();
    apps.push(app);
    const routes: { method: HTTPMethods; url: string }[] = [];
    app.addHook('onRoute', (route) => {
      if (!route.url.startsWith('/api/session-notes')) return;
      for (const method of [route.method].flat()) routes.push({ method, url: route.url.replace(':id', 'test-id') });
    });
    const unexpectedLookup = vi.fn(() => {
      throw new Error('Disabled route did a lookup');
    });
    registerSessionNotesRoutes(app, {
      sessionNotes: new Proxy(notes, { get: unexpectedLookup }),
      getNotesSource: unexpectedLookup,
      listNotesCases: unexpectedLookup,
      listNotesDestinations: unexpectedLookup,
      sendNotesInput: unexpectedLookup,
    });
    expect(routes.length).toBeGreaterThanOrEqual(17);
    await rm(SETTINGS_PATH);
    for (const setting of [undefined, false]) {
      if (setting !== undefined) await writeFile(SETTINGS_PATH, JSON.stringify({ sessionNotesEnabled: setting }));
      for (const route of routes) {
        const response = await app.inject(route);
        expect(response.statusCode, `${route.method} ${route.url}`).toBe(403);
        if (route.method !== 'HEAD')
          expect(response.json()).toMatchObject({ errorCode: 'FORBIDDEN', error: SESSION_NOTES_DISABLED_MESSAGE });
      }
    }
    expect(unexpectedLookup).not.toHaveBeenCalled();
  });

  it('rejects path traversal in notebook and project IDs', async () => {
    const app = await harness();
    for (const id of ['..%2Foutside', '%2Fabsolute', '..%5Coutside']) {
      expect((await app.inject('/api/session-notes/' + id)).statusCode).toBe(400);
      expect((await app.inject('/api/session-notes?projectId=' + id)).statusCode).toBe(400);
    }
  });

  it('returns an opaque stable context scoped to instance and authenticated owner', async () => {
    const app = await harness();
    const context = (await app.inject('/api/session-notes/context')).json().data;
    expect(context.ownerKey).toBe(sessionNotesOwnerKey('alice'));
    expect(context.instanceKey).toMatch(/^[a-f0-9]{64}$/);
    expect((await app.inject('/api/session-notes/context')).json().data).toEqual(context);
    const bob = await harness('bob');
    expect((await bob.inject('/api/session-notes/context')).json().data.ownerKey).not.toBe(context.ownerKey);
    const second = new SessionNotesService({ root: join(root, 'other-instance') });
    expect((await second.context(sessionNotesOwnerKey('alice'))).instanceKey).not.toBe(context.instanceKey);
    second.close();
  });
  it('reopens an existing notebook without probing cases again', async () => {
    const discovery = vi.fn();
    const app = await harness('alice', 'user', discovery);
    const request = { method: 'POST' as const, url: '/api/session-notes/open', payload: { sessionId: 'session1' } };
    const first = await app.inject(request);
    expect(first.statusCode).toBe(200);
    discovery.mockImplementation(() => {
      throw new Error('Unreachable case folder');
    });
    const reopened = await app.inject(request);
    expect(reopened.statusCode).toBe(200);
    expect(reopened.json().data.metadata.id).toBe(first.json().data.metadata.id);
    expect(discovery).toHaveBeenCalledTimes(1);
  });
  it('opens once, rejects forged provenance and owner fields, saves historical notes, and returns current bytes on stale saves', async () => {
    const app = await harness();
    const open = await app.inject({
      method: 'POST',
      url: '/api/session-notes/open',
      payload: { sessionId: 'session1' },
    });
    expect(open.statusCode).toBe(200);
    const draft = open.json().data;
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/session-notes/open',
          payload: { sessionId: 'session1', owner: 'bob' },
        })
      ).statusCode
    ).toBe(400);
    const url = '/api/session-notes/' + draft.metadata.id;
    expect(
      (
        await app.inject({
          method: 'PUT',
          url,
          payload: { revision: '', markdown: 'x', metadata: { ownerKey: 'bob' } },
        })
      ).statusCode
    ).toBe(400);
    available = false;
    const saved = await app.inject({
      method: 'PUT',
      url,
      payload: { revision: draft.revision, markdown: '- [ ] task\r\n', title: 'Roadmap' },
    });
    expect(saved.statusCode).toBe(200);
    const note = saved.json().data;
    const conflict = await app.inject({
      method: 'PUT',
      url,
      payload: { revision: draft.revision, markdown: 'overwrite' },
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().data.current).toEqual(note);
    expect((await app.inject(url)).json().data).toEqual(note);
    expect((await app.inject(url + '/export')).body).toBe('- [ ] task\r\n');
    expect(
      (await app.inject('/api/session-notes?q=roadmap&unfinished=true&sessionId=session1')).json().data
    ).toHaveLength(1);
    const checked = await app.inject({
      method: 'PATCH',
      url: url + '/checklist',
      payload: { revision: note.revision, line: 1, checked: true },
    });
    expect(checked.json().data.markdown).toBe('- [x] task\r\n');
    const projects = (await app.inject('/api/session-notes/projects')).json().data;
    const target = projects.find((p: { name: string }) => p.name === 'Other');
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: '/api/session-notes/projects/' + target.id,
          payload: { name: 'Renamed' },
        })
      ).json().data.name
    ).toBe('Renamed');
    expect(
      (
        await app.inject({
          method: 'POST',
          url: url + '/reassign',
          payload: { revision: checked.json().data.revision, projectId: target.id },
        })
      ).json().data.metadata.projectId
    ).toBe(target.id);
    const bob = await harness('bob');
    const admin = await harness('root', 'admin');
    for (const other of [bob, admin]) {
      expect((await other.inject(url)).statusCode).toBe(404);
      expect(
        (await other.inject({ method: 'PUT', url, payload: { revision: note.revision, markdown: 'foreign edit' } }))
          .statusCode
      ).toBe(404);
      expect((await other.inject('/api/session-notes?owner=alice')).json().data).toEqual([]);
      available = true;
      expect(
        (await other.inject({ method: 'POST', url: '/api/session-notes/open', payload: { sessionId: source.id } }))
          .statusCode
      ).toBe(404);
    }
  });
  it('exposes malformed bytes and revision, allowing an explicit repair with trusted retained provenance', async () => {
    const app = await harness();
    const draft = (
      await app.inject({ method: 'POST', url: '/api/session-notes/open', payload: { sessionId: source.id } })
    ).json().data;
    const url = '/api/session-notes/' + draft.metadata.id;
    await app.inject({ method: 'PUT', url, payload: { revision: draft.revision, markdown: 'first' } });
    await writeFile(
      join(root, sessionNotesOwnerKey('alice'), 'projects', draft.metadata.projectId, draft.metadata.id + '.md'),
      'broken'
    );
    const malformed = await app.inject(url);
    expect(malformed.statusCode).toBe(422);
    expect(malformed.json().data.raw).toBe('broken');
    expect((await app.inject('/api/session-notes')).json().data[0].repairable).toBe(true);
    const repaired = await app.inject({
      method: 'POST',
      url: url + '/repair',
      payload: { revision: malformed.json().data.revision, markdown: 'repaired' },
    });
    expect(repaired.statusCode).toBe(200);
    expect(repaired.json().data.metadata.sessionId).toBe(source.id);
    expect((await app.inject('/api/session-notes/recovery')).json().data).toEqual([]);
  });
  it('returns input/not-found errors for nonexistent checklist markers and project identities', async () => {
    const app = await harness();
    const draft = (
      await app.inject({ method: 'POST', url: '/api/session-notes/open', payload: { sessionId: source.id } })
    ).json().data;
    const url = '/api/session-notes/' + draft.metadata.id;
    const note = (
      await app.inject({ method: 'PUT', url, payload: { revision: draft.revision, markdown: '- [ ] task' } })
    ).json().data;
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: url + '/checklist',
          payload: { revision: note.revision, line: 2, checked: true },
        })
      ).statusCode
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: url + '/reassign',
          payload: { revision: note.revision, projectId: 'missing' },
        })
      ).statusCode
    ).toBe(404);
    expect(
      (await app.inject({ method: 'PATCH', url: '/api/session-notes/projects/missing', payload: { name: 'Title' } }))
        .statusCode
    ).toBe(404);
  });
  it('checks and returns draft revisions for metadata edits, rejecting stale first materialization', async () => {
    const app = await harness();
    const opened = await app.inject({
      method: 'POST',
      url: '/api/session-notes/open',
      payload: { sessionId: source.id },
    });
    const draft = opened.json().data;
    expect(draft.revision).toMatch(/^draft-[a-f0-9]{64}$/);
    const url = '/api/session-notes/' + draft.metadata.id;
    const renamed = await app.inject({
      method: 'PUT',
      url,
      payload: { revision: draft.revision, markdown: '', title: 'Title A' },
    });
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json().data.revision).not.toBe(draft.revision);
    const stale = await app.inject({
      method: 'PUT',
      url,
      payload: { revision: draft.revision, markdown: 'stale first body' },
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().data.current).toEqual(renamed.json().data);
    const projects = (await app.inject('/api/session-notes/projects')).json().data;
    const target = projects.find((project: { id: string }) => project.id !== draft.metadata.projectId);
    const moved = await app.inject({
      method: 'POST',
      url: url + '/reassign',
      payload: { revision: renamed.json().data.revision, projectId: target.id },
    });
    expect(moved.statusCode).toBe(200);
    expect(moved.json().data.revision).not.toBe(renamed.json().data.revision);
    const saved = await app.inject({
      method: 'PUT',
      url,
      payload: { revision: moved.json().data.revision, markdown: 'first body' },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().data.metadata.projectId).toBe(target.id);
    expect(saved.json().data.revision).toMatch(/^[a-f0-9]{64}$/);
  });
  it('opens a provenance-mismatched notebook as an identified repair entry without duplicating its binding', async () => {
    const app = await harness();
    const opened = await app.inject({
      method: 'POST',
      url: '/api/session-notes/open',
      payload: { sessionId: source.id },
    });
    const draft = opened.json().data;
    const url = '/api/session-notes/' + draft.metadata.id;
    const saved = (
      await app.inject({ method: 'PUT', url, payload: { revision: draft.revision, markdown: 'original body' } })
    ).json().data;
    const forged = serializeSessionNote({ ...saved.metadata, sessionId: 'forged-source' }, saved.markdown);
    await writeFile(
      join(root, sessionNotesOwnerKey('alice'), 'projects', saved.metadata.projectId, saved.metadata.id + '.md'),
      forged
    );
    const repair = await app.inject({
      method: 'POST',
      url: '/api/session-notes/open',
      payload: { sessionId: source.id },
    });
    expect(repair.statusCode).toBe(422);
    expect(repair.json().data).toMatchObject({
      id: saved.metadata.id,
      projectId: saved.metadata.projectId,
      raw: forged.toString('utf8'),
      revision: noteRevision(forged),
      repairable: true,
    });
    expect((await app.inject('/api/session-notes')).json().data).toMatchObject([
      { id: saved.metadata.id, repairable: true },
    ]);
    const repaired = await app.inject({
      method: 'POST',
      url: url + '/repair',
      payload: { revision: repair.json().data.revision, markdown: 'original body' },
    });
    expect(repaired.statusCode).toBe(200);
    expect(repaired.json().data.metadata.sessionId).toBe(source.id);
    expect(
      (await app.inject({ method: 'POST', url: '/api/session-notes/open', payload: { sessionId: source.id } })).json()
        .data.metadata.id
    ).toBe(saved.metadata.id);
  });
});
