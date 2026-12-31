import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { documentVersionStore } from '../../src/document-version-store.js';
import { MAX_EDITABLE_BYTES } from '../../src/config/file-editing.js';
import { getDataDir } from '../../src/config/instance.js';
import { SETTINGS_PATH } from '../../src/web/route-helpers.js';
import { registerFileRoutes } from '../../src/web/routes/file-routes.js';
import { createRouteTestHarness, type RouteTestHarness } from './_route-test-utils.js';

const actions = [
  ['GET', 'versions'],
  ['GET', 'diff'],
  ['POST', 'rollback'],
] as const;

describe('File Preview document versions', () => {
  let root: string;
  let workspace: string;
  let draft: string;
  let harness: RouteTestHarness;
  let id: string;
  const originalText = '# Original\r\nnext line\n';
  const editedText = '# Revised\nnext line\n';

  const saveSettings = async (settings: Record<string, unknown> = { documentHistoryEnabled: true }) => {
    await mkdir(dirname(SETTINGS_PATH), { recursive: true });
    await writeFile(SETTINGS_PATH, JSON.stringify(settings));
  };

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'codeman-document-routes-')));
    workspace = join(root, 'workspace');
    draft = join(workspace, 'draft.md');
    await mkdir(workspace);
    await writeFile(draft, originalText);
    harness = await createRouteTestHarness(registerFileRoutes, { authUser: { username: 'alex', role: 'user' } });
    harness.ctx._session.workingDir = workspace;
    Object.assign(harness.ctx._session, { owner: 'alex' });
    id = harness.ctx._sessionId;
    await saveSettings();
  });

  afterEach(async () => {
    documentVersionStore.clearSession(id);
    vi.unstubAllEnvs();
    await harness?.app.close();
    await rm(root, { recursive: true, force: true });
    await rm(SETTINGS_PATH, { force: true });
  });

  function request(action: string, path = 'draft.md', parameters: Record<string, string> = {}, sessionId = id) {
    const url = `/api/sessions/${sessionId}/documents/${action}`;
    if (action === 'rollback') {
      return harness.app.inject({ method: 'POST', url, payload: { path, versionId: 'v1', ...parameters } });
    }
    const query = new URLSearchParams({ path, ...parameters });
    return harness.app.inject({ method: 'GET', url: `${url}?${query}` });
  }

  function preview(path = 'draft.md') {
    return harness.app.inject({
      method: 'GET',
      url: `/api/sessions/${id}/file-content?${new URLSearchParams({ path, lines: '1' })}`,
    });
  }

  it.each(actions)('refuses %s %s when document history is disabled', async (_, action) => {
    for (const settings of [{}, { documentHistoryEnabled: false }]) {
      await saveSettings(settings);
      const response = await request(action);
      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({
        success: false,
        errorCode: 'FORBIDDEN',
        error: expect.stringContaining('documentHistoryEnabled'),
      });
    }
  });

  it('previews text with the setting off without recording or advertising history', async () => {
    await saveSettings({ documentHistoryEnabled: false });
    const result = (await preview()).json();
    expect(result.success).toBe(true);
    expect(documentVersionStore.list(id, draft)).toEqual([]);
    expect(result.data).not.toHaveProperty('documentHistory');
  });

  it.each(actions)('applies session ownership to %s %s', async (_, action) => {
    vi.stubEnv('CODEMAN_MULTIUSER', '1');
    const own = await request('versions');
    expect(own.statusCode).toBe(200);
    const versionId = own.json().data.versions[0].id;
    Object.assign(harness.ctx._session, { owner: 'sam' });
    const foreign = await request(action, 'draft.md', action === 'rollback' ? { versionId } : {});
    expect(foreign.statusCode).toBe(404);
    expect(foreign.json().error).toBe(`Session ${id} not found`);
    const missing = await request(action, 'draft.md', {}, 'unknown-session');
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error).toBe('Session unknown-session not found');
  });

  it('captures complete text in preview, lists metadata, diffs and restores the original bytes', async () => {
    await chmod(draft, 0o640);
    const response = (await preview()).json();
    expect(response.data).toMatchObject({ truncated: true, documentHistory: true });
    const [first] = documentVersionStore.list(id, draft);
    expect(documentVersionStore.get(id, draft, first.id)?.content).toBe(originalText);

    await writeFile(draft, editedText);
    expect((await preview()).json().data.documentHistory).toBe(true);
    const list = await request('versions', draft);
    expect(list.statusCode).toBe(200);
    expect(list.headers['cache-control']).toBe('no-store');
    const { versions, canRollback } = list.json().data;
    expect(canRollback).toBe(true);
    expect(versions).toHaveLength(2);
    expect(versions[0]).toEqual(first);
    expect(versions[1]).not.toHaveProperty('content');

    const diff = await request('diff');
    expect(diff.statusCode).toBe(200);
    expect(diff.headers['cache-control']).toBe('no-store');
    expect(diff.json().data).toMatchObject({ from: first.id, to: versions[1].id });
    expect(diff.json().data.ops).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'delete', value: expect.stringContaining('Original') }),
        expect.objectContaining({ type: 'insert', value: expect.stringContaining('Revised') }),
      ])
    );

    const restored = await request('rollback', 'draft.md', { versionId: first.id, currentVersionId: versions[1].id });
    expect(restored.statusCode).toBe(200);
    expect(await readFile(draft, 'utf8')).toBe(originalText);
    expect((await stat(draft)).mode & 0o777).toBe(0o640);
    expect((await request('versions')).json().data.versions).toHaveLength(3);
  });

  it('refuses a restore when the current version changed after the comparison', async () => {
    const list = (await request('versions')).json().data.versions;
    await writeFile(draft, editedText);
    const response = await request('rollback', 'draft.md', {
      versionId: list[0].id,
      currentVersionId: list[0].id,
    });
    expect(response.statusCode).toBe(409);
    expect(await readFile(draft, 'utf8')).toBe(editedText);
  });

  it('allows only one concurrent restore against the same current version', async () => {
    const [{ id: versionId }] = (await request('versions')).json().data.versions;
    await writeFile(draft, editedText);
    const currentVersionId = (await request('versions')).json().data.versions[1].id;
    const restore = () => request('rollback', 'draft.md', { versionId, currentVersionId });
    const responses = await Promise.all([restore(), restore()]);
    expect(responses.map((result) => result.statusCode).sort()).toEqual([200, 409]);
    expect(await readFile(draft, 'utf8')).toBe(originalText);
  });

  it('keeps reads available and refuses writes when Files panel management is off', async () => {
    const [{ id: versionId }] = (await request('versions')).json().data.versions;
    await writeFile(draft, editedText);
    await saveSettings({ documentHistoryEnabled: true, filesPanelManageEnabled: false });
    expect((await request('versions')).json().data.canRollback).toBe(false);
    expect((await request('diff')).statusCode).toBe(200);
    const response = await request('rollback', 'draft.md', { versionId });
    expect(response.statusCode).toBe(403);
    expect(response.json().error).toContain('filesPanelManageEnabled');
    expect(await readFile(draft, 'utf8')).toBe(editedText);
  });

  it('refuses traversal and symlink escapes on every history route', async () => {
    const outside = join(root, 'outside.md');
    await writeFile(outside, 'outside');
    await symlink(outside, join(workspace, 'escape.md'));
    const seeded = documentVersionStore.record(id, outside, 'old outside text', 1)!;
    for (const candidate of ['../outside.md', outside, 'escape.md', 'docs/../draft.md']) {
      for (const [, action] of actions) {
        const response = await request(action, candidate, action === 'rollback' ? { versionId: seeded.id } : {});
        expect(response.statusCode, `${action} ${candidate}`).toBe(404);
      }
    }
    expect(await readFile(outside, 'utf8')).toBe('outside');
  });

  it('refuses rollback through a link even when the target stays in the workspace', async () => {
    const [{ id: versionId }] = (await request('versions')).json().data.versions;
    await writeFile(draft, editedText);
    await symlink(draft, join(workspace, 'link.md'));
    expect((await request('rollback', 'link.md', { versionId })).statusCode).toBe(400);
    expect(await readFile(draft, 'utf8')).toBe(editedText);
  });

  it('refuses rollback through a symlinked directory inside the workspace', async () => {
    const docs = join(workspace, 'docs');
    await mkdir(docs);
    await writeFile(join(docs, 'note.md'), 'first');
    const [{ id: versionId }] = (await request('versions', 'docs/note.md')).json().data.versions;
    await writeFile(join(docs, 'note.md'), 'second');
    await symlink(docs, join(workspace, 'alias'), 'dir');
    expect((await request('rollback', 'alias/note.md', { versionId })).statusCode).toBe(400);
    expect(await readFile(join(docs, 'note.md'), 'utf8')).toBe('second');
  });

  it('rechecks configured protected directories before listing, diffing or restoring', async () => {
    const [{ id: versionId }] = (await request('versions')).json().data.versions;
    await writeFile(draft, editedText);
    await saveSettings({ documentHistoryEnabled: true, attachmentBlockedPaths: [workspace] });
    for (const [, action] of [...actions].reverse()) {
      const result = await request(action, 'draft.md', action === 'rollback' ? { versionId } : {});
      expect(result.statusCode).toBe(403);
    }
    expect(await readFile(draft, 'utf8')).toBe(editedText);
  });

  it('refuses protected settings, Git internals and dotenv files', async () => {
    const gitDir = join(workspace, '.git');
    const gitFile = join(gitDir, 'config.txt');
    await mkdir(gitDir);
    await writeFile(gitFile, 'git config');
    await writeFile(join(workspace, '.env'), 'SECRET=example');
    for (const candidate of ['.git/config.txt', '.env']) {
      expect((await request('versions', candidate)).statusCode).toBe(403);
    }
    const protectedFile = join(getDataDir(), 'draft.txt');
    await writeFile(protectedFile, 'settings data');
    harness.ctx._session.workingDir = dirname(getDataDir());
    expect((await request('versions', protectedFile)).statusCode).toBe(409);
  });

  it('refuses oversized, binary and unsupported snapshots', async () => {
    await writeFile(draft, Buffer.alloc(MAX_EDITABLE_BYTES + 1, 'a'));
    expect((await request('versions')).statusCode).toBe(413);
    expect((await preview()).json().data).not.toHaveProperty('documentHistory');
    await writeFile(draft, Buffer.from([0xff]));
    expect((await request('versions')).statusCode).toBe(400);
    await writeFile(draft, Buffer.from([0]));
    expect((await request('versions')).statusCode).toBe(400);
    await writeFile(join(workspace, 'draft.docx'), 'unsupported');
    expect((await request('versions', 'draft.docx')).statusCode).toBe(400);
    expect(documentVersionStore.list(id, draft)).toEqual([]);
  });
});
