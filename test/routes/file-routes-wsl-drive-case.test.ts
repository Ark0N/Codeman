/**
 * @fileoverview The file routes for a path that reaches the workspace through a letter-case variant
 * of its WSL drive path (`/mnt/c/windows/...` for a workspace recorded as `/mnt/c/Windows`).
 *
 * Real filesystem on purpose, since realpath and the inode check are the things under test. The
 * positive cases need a real Windows drive and run only on a WSL machine (read-only: nothing is
 * written under /mnt/c); the negative case runs wherever the temp folder is case-sensitive, since it
 * needs `Foo` and `foo` side by side (on macOS' default case-insensitive one it is skipped).
 */
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRouteTestHarness, type RouteTestHarness } from './_route-test-utils.js';
import { registerFileRoutes } from '../../src/web/routes/file-routes.js';
import { SETTINGS_PATH } from '../../src/web/route-helpers.js';

const WIN_WS = '/mnt/c/Windows';
const onWsl = existsSync(join(WIN_WS, 'win.ini')) && existsSync('/mnt/c/windows/win.ini');

/** Whether the temp folder tells `CaseProbe` from `caseprobe` (probed once, in a folder of our own). */
const tmpIsCaseSensitive = (() => {
  const probeRoot = mkdtempSync(join(tmpdir(), 'drive-case-probe-'));
  try {
    mkdirSync(join(probeRoot, 'CaseProbe'));
    return !existsSync(join(probeRoot, 'caseprobe'));
  } finally {
    rmSync(probeRoot, { recursive: true, force: true });
  }
})();

describe('file routes and letter-case variants of the workspace path', () => {
  let harness: RouteTestHarness;
  let base: string;

  const get = (route: string, path: string) =>
    harness.app.inject({
      method: 'GET',
      url: `/api/sessions/${harness.ctx._sessionId}/${route}?path=${encodeURIComponent(path)}`,
    });
  // file-content answers a refusal as 200 + success:false (its historical envelope); file-raw as 404.
  const contentOk = async (path: string) => (await get('file-content', path)).json().success as boolean;

  beforeEach(async () => {
    harness = await createRouteTestHarness(registerFileRoutes);
    base = realpathSync(mkdtempSync(join(tmpdir(), 'drive-case-route-')));
  });

  afterEach(async () => {
    await harness.app.close();
    rmSync(base, { recursive: true, force: true });
    rmSync(SETTINGS_PATH, { force: true });
  });

  it.skipIf(!tmpIsCaseSensitive)('refuses a case-variant directory that is a different directory', async () => {
    const ws = join(base, 'Foo');
    const other = join(base, 'foo');
    mkdirSync(ws);
    mkdirSync(other);
    writeFileSync(join(ws, 'note.txt'), 'workspace');
    writeFileSync(join(other, 'note.txt'), 'other');
    Object.assign(harness.ctx._session, { workingDir: ws });

    expect(await contentOk(join(ws, 'note.txt'))).toBe(true);
    expect(await contentOk(join(other, 'note.txt'))).toBe(false);
    expect((await get('file-raw', join(other, 'note.txt'))).statusCode).toBe(404);
  });

  it.skipIf(!onWsl)('serves a file named through a lowercase spelling of a /mnt/c workspace', async () => {
    Object.assign(harness.ctx._session, { workingDir: WIN_WS });

    expect(await contentOk('/mnt/c/windows/win.ini')).toBe(true);
    const raw = await get('file-raw', '/mnt/c/windows/win.ini');
    expect(raw.statusCode).toBe(200);
    expect(raw.rawPayload.length).toBeGreaterThan(0);
  });

  it.skipIf(!onWsl)('still refuses a lowercase path that leaves the workspace', async () => {
    Object.assign(harness.ctx._session, { workingDir: '/mnt/c/Windows/System32' });
    expect(await contentOk('/mnt/c/windows/win.ini')).toBe(false);
    expect(await contentOk('/mnt/c/windows/system32/../win.ini')).toBe(false);
    expect((await get('file-raw', '/mnt/c/windows/win.ini')).statusCode).toBe(404);
  });
});
