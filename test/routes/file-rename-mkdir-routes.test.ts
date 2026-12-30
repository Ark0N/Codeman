/**
 * @fileoverview `POST /api/sessions/:id/files/rename` and `POST /api/sessions/:id/files/mkdir`,
 * the Files panel's rename and new folder.
 *
 * Real temp workspace, no fs mock, like test/routes/file-delete-routes.test.ts: the things under
 * test are what the routes do to real files, and the hazards (a symlink followed to its target, a
 * rename that replaces a file, a folder made outside the workspace) only show against real links
 * and real folders. Each refusal also checks that nothing on disk moved.
 *
 * Uses app.inject(): no real HTTP ports needed.
 * Port: N/A (app.inject doesn't open ports)
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  linkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import fsp from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { ImageWatcher } from '../../src/image-watcher.js';
import { _resetUserFileNotes } from '../../src/user-file-notes.js';
import { createRouteTestHarness, type RouteTestHarness } from './_route-test-utils.js';
import {
  registerFileRoutes,
  _resetFileManagerRateBuckets,
  FILES_PANEL_MANAGE_DISABLED_MESSAGE,
} from '../../src/web/routes/file-routes.js';
import { SETTINGS_PATH } from '../../src/web/route-helpers.js';
import { MAX_STALLED_PATH_PROBES } from '../../src/config/path-probe.js';
import { caseSessionSettled, noteCaseSessionStarting, withCaseLock } from '../../src/case-rename.js';
import { createMockSession } from '../mocks/index.js';

describe('Files panel rename and new folder (real fs)', () => {
  let harness: RouteTestHarness;
  let base: string;
  let workDir: string;
  let outsideDir: string;

  const rename = (path: string, name: string, h: RouteTestHarness = harness) =>
    h.app.inject({
      method: 'POST',
      url: `/api/sessions/${h.ctx._sessionId}/files/rename`,
      payload: { path, name },
    });
  const del = (path: string, h: RouteTestHarness = harness) =>
    h.app.inject({
      method: 'DELETE',
      url: `/api/sessions/${h.ctx._sessionId}/files?path=${encodeURIComponent(path)}`,
    });
  const mkdir = (path: string | undefined, name: string, h: RouteTestHarness = harness) =>
    h.app.inject({
      method: 'POST',
      url: `/api/sessions/${h.ctx._sessionId}/files/mkdir`,
      payload: path === undefined ? { name } : { path, name },
    });

  beforeEach(async () => {
    _resetFileManagerRateBuckets();
    _resetUserFileNotes();
    harness = await createRouteTestHarness(registerFileRoutes);
    base = realpathSync(mkdtempSync(join(tmpdir(), 'codeman-fileops-')));
    workDir = join(base, 'ws');
    outsideDir = join(base, 'outside');
    mkdirSync(workDir);
    mkdirSync(outsideDir);
    harness.ctx._session.workingDir = workDir;
  });

  afterEach(async () => {
    _resetUserFileNotes();
    await harness.app.close();
    rmSync(base, { recursive: true, force: true });
    rmSync(SETTINGS_PATH, { force: true });
  });

  it('answers 403 naming the setting while filesPanelManageEnabled is false, before the session lookup', async () => {
    writeFileSync(join(workDir, 'a.txt'), 'a');
    mkdirSync(resolve(SETTINGS_PATH, '..'), { recursive: true });
    writeFileSync(SETTINGS_PATH, JSON.stringify({ filesPanelManageEnabled: false }));
    const lost = await harness.app.inject({ method: 'POST', url: '/api/sessions/none/files/rename', payload: {} });
    for (const res of [lost, await rename('a.txt', 'b.txt'), await mkdir(undefined, 'new')]) {
      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ errorCode: 'FORBIDDEN', error: FILES_PANEL_MANAGE_DISABLED_MESSAGE });
    }
    expect(readdirSync(workDir)).toEqual(['a.txt']);
    writeFileSync(SETTINGS_PATH, JSON.stringify({ filesPanelManageEnabled: true }));
    expect((await rename('a.txt', 'b.txt')).statusCode).toBe(200);
  });

  describe('rename', () => {
    it('renames a file in its folder and answers the new path in the spelling it was given', async () => {
      mkdirSync(join(workDir, 'src'));
      writeFileSync(join(workDir, 'src', 'old.ts'), 'x');

      const res = await rename('src/old.ts', 'new.ts');

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ success: true, data: { path: 'src/new.ts' } });
      expect(existsSync(join(workDir, 'src', 'old.ts'))).toBe(false);
      expect(readFileSync(join(workDir, 'src', 'new.ts'), 'utf8')).toBe('x');
    });

    it('renames a folder with what is in it', async () => {
      mkdirSync(join(workDir, 'lib'));
      writeFileSync(join(workDir, 'lib', 'a.ts'), 'a');

      const res = await rename('lib', 'core');

      expect(res.statusCode).toBe(200);
      expect(res.json().data.path).toBe('core');
      expect(readFileSync(join(workDir, 'core', 'a.ts'), 'utf8')).toBe('a');
      expect(existsSync(join(workDir, 'lib'))).toBe(false);
    });

    it('takes names with quotes and other characters a shell or a URL cares about', async () => {
      writeFileSync(join(workDir, 'a.txt'), 'a');
      const name = "x'-alert(1)-' & #?[1].txt";

      expect((await rename('a.txt', name)).statusCode).toBe(200);
      expect(readFileSync(join(workDir, name), 'utf8')).toBe('a');
    });

    it.each(['EPERM', 'ENOSYS'])('renames a file where link() answers %s (no hard links)', async (code) => {
      writeFileSync(join(workDir, 'a.txt'), 'a');
      const spy = vi.spyOn(fsp, 'link').mockRejectedValue(Object.assign(new Error(code), { code }));
      try {
        expect((await rename('a.txt', 'b.txt')).statusCode).toBe(200);
        expect(spy).toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
      expect(readdirSync(workDir)).toEqual(['b.txt']);
    });

    describe('never replaces what is at the new name', () => {
      it('refuses an existing file with 409 and leaves both', async () => {
        writeFileSync(join(workDir, 'a.txt'), 'a');
        writeFileSync(join(workDir, 'b.txt'), 'b');

        const res = await rename('a.txt', 'b.txt');

        expect(res.statusCode).toBe(409);
        expect(res.json().errorCode).toBe('ALREADY_EXISTS');
        expect(readFileSync(join(workDir, 'a.txt'), 'utf8')).toBe('a');
        expect(readFileSync(join(workDir, 'b.txt'), 'utf8')).toBe('b');
      });

      it('refuses an existing EMPTY folder for a folder, which POSIX rename would replace', async () => {
        mkdirSync(join(workDir, 'src'));
        writeFileSync(join(workDir, 'src', 'a.ts'), 'a');
        mkdirSync(join(workDir, 'empty'));

        const res = await rename('src', 'empty');

        expect(res.statusCode).toBe(409);
        expect(readFileSync(join(workDir, 'src', 'a.ts'), 'utf8')).toBe('a');
        expect(readdirSync(join(workDir, 'empty'))).toEqual([]);
      });

      it('refuses a dangling symlink at the new name and leaves it', async () => {
        writeFileSync(join(workDir, 'a.txt'), 'a');
        symlinkSync(join(outsideDir, 'nothing'), join(workDir, 'b.txt'));

        const res = await rename('a.txt', 'b.txt');

        expect(res.statusCode).toBe(409);
        expect(lstatSync(join(workDir, 'b.txt')).isSymbolicLink()).toBe(true);
        expect(existsSync(join(outsideDir, 'nothing'))).toBe(false);
        expect(readFileSync(join(workDir, 'a.txt'), 'utf8')).toBe('a');
      });
    });

    describe('symbolic links are refused, never followed', () => {
      it('leaves both the link and its target when asked to rename AGENTS.md -> CLAUDE.md', async () => {
        writeFileSync(join(workDir, 'CLAUDE.md'), '# rules');
        symlinkSync('CLAUDE.md', join(workDir, 'AGENTS.md'));

        const res = await rename('AGENTS.md', 'OTHER.md');

        expect(res.statusCode).toBe(400);
        expect(res.json().error).toMatch(/symbolic link/i);
        expect(readFileSync(join(workDir, 'CLAUDE.md'), 'utf8')).toBe('# rules');
        expect(lstatSync(join(workDir, 'AGENTS.md')).isSymbolicLink()).toBe(true);
        expect(existsSync(join(workDir, 'OTHER.md'))).toBe(false);
      });

      it('answers 404 for a link that leads out of the workspace, and leaves its target', async () => {
        writeFileSync(join(outsideDir, 'secret.txt'), 'secret');
        symlinkSync(join(outsideDir, 'secret.txt'), join(workDir, 'leak.txt'));

        const res = await rename('leak.txt', 'x.txt');

        expect(res.statusCode).toBe(404);
        expect(readFileSync(join(outsideDir, 'secret.txt'), 'utf8')).toBe('secret');
        expect(readdirSync(outsideDir)).toEqual(['secret.txt']);
      });

      it('renames inside a linked folder in the workspace, at the real folder', async () => {
        mkdirSync(join(workDir, 'real'));
        writeFileSync(join(workDir, 'real', 'b.txt'), 'b');
        symlinkSync('real', join(workDir, 'alias'));

        const res = await rename('alias/b.txt', 'c.txt');

        expect(res.statusCode).toBe(200);
        expect(res.json().data.path).toBe('alias/c.txt');
        expect(readFileSync(join(workDir, 'real', 'c.txt'), 'utf8')).toBe('b');
      });

      it('keeps the new name in the folder a linked folder leads to, never outside the workspace', async () => {
        writeFileSync(join(outsideDir, 'o.txt'), 'o');
        symlinkSync(outsideDir, join(workDir, 'out'));

        const res = await rename('out/o.txt', 'p.txt');

        expect(res.statusCode).toBe(404);
        expect(readdirSync(outsideDir)).toEqual(['o.txt']);
      });
    });

    it('answers 404 for a path that climbs out of the workspace', async () => {
      writeFileSync(join(outsideDir, 'victim.txt'), 'v');

      for (const path of ['../outside/victim.txt', join(outsideDir, 'victim.txt')]) {
        expect((await rename(path, 'moved.txt')).statusCode).toBe(404);
      }
      expect(readdirSync(outsideDir)).toEqual(['victim.txt']);
    });

    it.each([
      ['a separator', '../escaped.txt'],
      ['a separator inside', 'sub/x.txt'],
      ['a backslash', 'a\\b.txt'],
      ['the parent', '..'],
      ['the folder itself', '.'],
      ['a control character', 'a\nb.txt'],
      ['a trailing space', 'a.txt '],
      ['a leading tilde', '~'],
      ['nothing', ''],
    ])('refuses a new name with %s (400) and moves nothing', async (_label, name) => {
      writeFileSync(join(workDir, 'a.txt'), 'a');

      const res = await rename('a.txt', name);

      expect(res.statusCode).toBe(400);
      expect(readdirSync(workDir)).toEqual(['a.txt']);
      expect(readdirSync(base).sort()).toEqual(['outside', 'ws']);
    });

    it('refuses the workspace folder itself', async () => {
      for (const path of ['.', 'src/..']) {
        const res = await rename(path, 'renamed');
        expect(res.statusCode).toBe(400);
      }
      expect(existsSync(workDir)).toBe(true);
      expect(existsSync(join(base, 'renamed'))).toBe(false);
    });

    it('refuses a missing source with 404 and the same name with 400', async () => {
      expect((await rename('nope.txt', 'x.txt')).statusCode).toBe(404);
      writeFileSync(join(workDir, 'a.txt'), 'a');
      expect((await rename('a.txt', 'a.txt')).statusCode).toBe(400);
    });

    describe('protected paths, at either end (403)', () => {
      it('refuses renaming a sensitive file', async () => {
        writeFileSync(join(workDir, '.env'), 'TOKEN=abc');
        expect((await rename('.env', 'env.txt')).statusCode).toBe(403);
        expect(readFileSync(join(workDir, '.env'), 'utf8')).toBe('TOKEN=abc');
      });

      it('refuses a sensitive new name', async () => {
        writeFileSync(join(workDir, 'a.txt'), 'TOKEN=abc');
        expect((await rename('a.txt', '.env')).statusCode).toBe(403);
        expect(readdirSync(workDir)).toEqual(['a.txt']);
      });

      it('refuses turning a folder into .ssh, whose contents would become key files', async () => {
        mkdirSync(join(workDir, 'keys'));
        writeFileSync(join(workDir, 'keys', 'id_ed25519'), 'k');
        expect((await rename('keys', '.ssh')).statusCode).toBe(403);
        expect(existsSync(join(workDir, '.ssh'))).toBe(false);
      });

      it('refuses moving .ssh itself', async () => {
        mkdirSync(join(workDir, '.ssh'));
        writeFileSync(join(workDir, '.ssh', 'id_ed25519'), 'k');
        expect((await rename('.ssh', 'keys')).statusCode).toBe(403);
        expect(existsSync(join(workDir, '.ssh', 'id_ed25519'))).toBe(true);
      });

      it('refuses anything under .git, also through a linked folder, and a new name of .git', async () => {
        mkdirSync(join(workDir, '.git'));
        writeFileSync(join(workDir, '.git', 'config'), '[core]');
        symlinkSync('.git', join(workDir, 'gitdir'));
        writeFileSync(join(workDir, 'a.txt'), 'a');

        for (const [path, name] of [
          ['.git/config', 'config2'],
          ['gitdir/config', 'config2'],
          ['.git', 'git-old'],
          ['a.txt', '.git'],
        ]) {
          const res = await rename(path, name);
          expect(res.statusCode, `${path} -> ${name}`).toBe(403);
        }
        expect(readdirSync(join(workDir, '.git'))).toEqual(['config']);
        expect(readFileSync(join(workDir, 'a.txt'), 'utf8')).toBe('a');
      });
    });
  });

  describe('mkdir', () => {
    it('makes a folder in the workspace and in a folder of it', async () => {
      mkdirSync(join(workDir, 'src'));

      const top = await mkdir(undefined, 'docs');
      const nested = await mkdir('src', 'utils');

      expect(top.statusCode).toBe(200);
      expect(top.json()).toEqual({ success: true, data: { path: 'docs' } });
      expect(nested.json()).toEqual({ success: true, data: { path: 'src/utils' } });
      expect(lstatSync(join(workDir, 'docs')).isDirectory()).toBe(true);
      expect(lstatSync(join(workDir, 'src', 'utils')).isDirectory()).toBe(true);
    });

    it.each([
      ['a folder', (p: string) => mkdirSync(p)],
      ['a file', (p: string) => writeFileSync(p, 'f')],
      ['a dangling symlink', (p: string) => symlinkSync(join('..', 'outside', 'made-here'), p)],
    ])('answers 409 when %s already has the name, and changes nothing', async (_label, make) => {
      make(join(workDir, 'taken'));

      const res = await mkdir(undefined, 'taken');

      expect(res.statusCode).toBe(409);
      expect(res.json().errorCode).toBe('ALREADY_EXISTS');
      expect(readdirSync(outsideDir)).toEqual([]);
    });

    it('creates no parent folders on the way', async () => {
      const res = await mkdir('a/b', 'c');

      expect(res.statusCode).toBe(404);
      expect(readdirSync(workDir)).toEqual([]);
    });

    it('refuses a name with a separator instead of making two folders', async () => {
      expect((await mkdir(undefined, 'a/b')).statusCode).toBe(400);
      expect((await mkdir(undefined, '../out')).statusCode).toBe(400);
      expect(readdirSync(workDir)).toEqual([]);
      expect(readdirSync(base).sort()).toEqual(['outside', 'ws']);
    });

    it('refuses a parent that is a file', async () => {
      writeFileSync(join(workDir, 'a.txt'), 'a');
      expect((await mkdir('a.txt', 'x')).statusCode).toBe(400);
    });

    it('answers 404 for a parent outside the workspace, by .., an absolute path or a link', async () => {
      symlinkSync(outsideDir, join(workDir, 'out'));

      for (const parent of ['..', '../outside', outsideDir, 'out']) {
        expect((await mkdir(parent, 'planted')).statusCode, parent).toBe(404);
      }
      expect(readdirSync(outsideDir)).toEqual([]);
      expect(readdirSync(base).sort()).toEqual(['outside', 'ws']);
    });

    it('refuses .git, sensitive names and credential folders with 403', async () => {
      mkdirSync(join(workDir, '.git'));
      for (const [parent, name] of [
        [undefined, '.git'],
        ['.git', 'hooks2'],
        [undefined, '.ssh'],
        [undefined, '.env'],
        [undefined, '.gnupg'],
      ] as const) {
        const res = await mkdir(parent, name);
        expect(res.statusCode, `${parent ?? ''}/${name}`).toBe(403);
      }
      expect(readdirSync(workDir)).toEqual(['.git']);
      expect(readdirSync(join(workDir, '.git'))).toEqual([]);
    });
  });

  describe('a hard link is not a case-only rename', () => {
    it('refuses renaming a to b when both name one file, and leaves both names', async () => {
      writeFileSync(join(workDir, 'a.txt'), 'shared');
      linkSync(join(workDir, 'a.txt'), join(workDir, 'b.txt'));

      const res = await rename('a.txt', 'b.txt');

      expect(res.statusCode).toBe(409);
      expect(readdirSync(workDir).sort()).toEqual(['a.txt', 'b.txt']);
      expect(lstatSync(join(workDir, 'a.txt')).ino).toBe(lstatSync(join(workDir, 'b.txt')).ino);
    });

    it('refuses two hard links whose names differ only by case (a.txt and A.txt), and leaves both', async () => {
      writeFileSync(join(workDir, 'a.txt'), 'shared');
      linkSync(join(workDir, 'a.txt'), join(workDir, 'A.txt'));

      const res = await rename('a.txt', 'A.txt');

      expect(res.statusCode).toBe(409);
      expect(res.json().errorCode).toBe('ALREADY_EXISTS');
      expect(readdirSync(workDir).sort()).toEqual(['A.txt', 'a.txt']);
      expect(lstatSync(join(workDir, 'a.txt')).nlink).toBe(2);
    });
  });

  describe('a linked git worktree (409)', () => {
    it('refuses a folder whose .git is a file, and one holding such a folder, and moves nothing', async () => {
      mkdirSync(join(workDir, 'feat'));
      writeFileSync(join(workDir, 'feat', '.git'), 'gitdir: /repo/.git/worktrees/feat\n');
      mkdirSync(join(workDir, 'tools', 'worktrees', 'fix'), { recursive: true });
      writeFileSync(join(workDir, 'tools', 'worktrees', 'fix', '.git'), 'gitdir: /repo/.git/worktrees/fix\n');

      const own = await rename('feat', 'feat2');
      expect(own.statusCode).toBe(409);
      expect(own.json().errorCode).toBe('CONFLICT');
      expect(own.json().error).toMatch(/linked git worktree/);
      const around = await rename('tools', 'tools2');
      expect(around.statusCode).toBe(409);
      expect(around.json().error).toContain(join('worktrees', 'fix'));
      expect(readdirSync(workDir).sort()).toEqual(['feat', 'tools']);
    });

    it('renames a repository that holds a submodule, whose .git is a file too', async () => {
      mkdirSync(join(workDir, 'app', '.git', 'modules', 'vendor', 'lib'), { recursive: true });
      mkdirSync(join(workDir, 'app', 'vendor', 'lib'), { recursive: true });
      writeFileSync(join(workDir, 'app', 'vendor', 'lib', '.git'), 'gitdir: ../../.git/modules/vendor/lib\n');

      expect((await rename('app', 'app2')).statusCode).toBe(200);
      expect(existsSync(join(workDir, 'app2', 'vendor', 'lib', '.git'))).toBe(true);
    });

    it('sees a session that starts in the folder while the scan runs', async () => {
      mkdirSync(join(workDir, 'proj', 'src'), { recursive: true });
      const realReaddir = fsp.readdir.bind(fsp) as (...a: unknown[]) => Promise<unknown>;
      const spy = vi.spyOn(fsp, 'readdir').mockImplementation((async (...args: unknown[]) => {
        if (resolve(String(args[0])) === join(workDir, 'proj', 'src')) {
          const s = createMockSession('late');
          Object.assign(s, { name: 'late-tab', workingDir: join(workDir, 'proj') });
          harness.ctx.sessions.set('late', s);
        }
        return realReaddir(...args);
      }) as never);
      try {
        const res = await rename('proj', 'proj2');
        expect(harness.ctx.sessions.has('late')).toBe(true);
        expect(res.statusCode).toBe(409);
        expect(res.json().error).toContain('late-tab');
        expect(existsSync(join(workDir, 'proj'))).toBe(true);
      } finally {
        spy.mockRestore();
      }
    });

    it('still renames a repository (a .git folder) and a worktree deeper than the scan reaches', async () => {
      mkdirSync(join(workDir, 'repo', '.git'), { recursive: true });
      mkdirSync(join(workDir, 'deep', 'a', 'b', 'c', 'd'), { recursive: true });
      writeFileSync(join(workDir, 'deep', 'a', 'b', 'c', 'd', '.git'), 'gitdir: /repo/.git/worktrees/d\n');

      expect((await rename('repo', 'repo2')).statusCode).toBe(200);
      expect((await rename('deep', 'deep2')).statusCode).toBe(200);
    });
  });

  describe('protected folders in any case, at every segment below the workspace root', () => {
    // On Linux `.GIT` and `.git` are two folders, which stands in for a case-insensitive volume:
    // there realpath answers the spelling it was given, so `.GIT` validates as `.GIT`.
    it('refuses a new folder in .GIT, renaming .GIT, and deleting .GIT/config', async () => {
      mkdirSync(join(workDir, '.GIT'));
      writeFileSync(join(workDir, '.GIT', 'config'), '[core]\n');

      expect((await mkdir('.GIT', 'x')).statusCode).toBe(403);
      expect((await rename('.GIT', 'moved')).statusCode).toBe(403);
      expect((await rename('.GIT/config', 'c')).statusCode).toBe(403);
      expect((await del('.GIT/config')).statusCode).toBe(403);
      expect(readdirSync(join(workDir, '.GIT'))).toEqual(['config']);
    });

    it('refuses .SSH/id_ed25519 from a session whose folder is the home directory', async () => {
      const home = homedir();
      mkdirSync(join(home, '.SSH'), { recursive: true });
      writeFileSync(join(home, '.SSH', 'id_ed25519'), 'key');
      harness.ctx._session.workingDir = home;
      try {
        expect((await rename('.SSH/id_ed25519', 'k')).statusCode).toBe(403);
        expect((await del('.SSH/id_ed25519')).statusCode).toBe(403);
        expect(existsSync(join(home, '.SSH', 'id_ed25519'))).toBe(true);
      } finally {
        rmSync(join(home, '.SSH'), { recursive: true, force: true });
      }
    });

    it('keeps the spelling of the workspace root itself (a project folder named .SSH still works)', async () => {
      const root = join(base, '.SSH');
      mkdirSync(root);
      writeFileSync(join(root, 'notes.txt'), 'n');
      harness.ctx._session.workingDir = root;

      expect((await rename('notes.txt', 'notes2.txt')).statusCode).toBe(200);
      expect((await mkdir(undefined, 'docs')).statusCode).toBe(200);
      expect(readdirSync(root).sort()).toEqual(['docs', 'notes2.txt']);
    });
  });

  describe('protected names in any case (case-insensitive volumes)', () => {
    it('refuses .GIT, .ENV and .SSH as a new folder or a new name with 403', async () => {
      writeFileSync(join(workDir, 'notes.txt'), 'n');
      mkdirSync(join(workDir, 'keys'));
      for (const name of ['.GIT', '.Git', '.SSH', '.ENV', '.Env.local']) {
        expect((await mkdir(undefined, name)).statusCode, `mkdir ${name}`).toBe(403);
      }
      for (const name of ['.ENV', '.ENV.local']) {
        expect((await rename('notes.txt', name)).statusCode, `rename file to ${name}`).toBe(403);
      }
      for (const name of ['.GIT', '.SSH', '.GnuPG']) {
        expect((await rename('keys', name)).statusCode, `rename folder to ${name}`).toBe(403);
      }
      expect(readdirSync(workDir).sort()).toEqual(['keys', 'notes.txt']);
    });
  });

  describe('folders in use and host state (409)', () => {
    let prevDataDir: string | undefined;
    let prevClaudeDir: string | undefined;

    beforeEach(() => {
      prevDataDir = process.env.CODEMAN_DATA_DIR;
      prevClaudeDir = process.env.CLAUDE_CONFIG_DIR;
    });

    afterEach(() => {
      if (prevDataDir === undefined) delete process.env.CODEMAN_DATA_DIR;
      else process.env.CODEMAN_DATA_DIR = prevDataDir;
      if (prevClaudeDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prevClaudeDir;
    });

    const addSession = (id: string, fields: Record<string, unknown>) => {
      const s = createMockSession(id);
      Object.assign(s, fields);
      harness.ctx.sessions.set(id, s);
      return s;
    };

    it('refuses a folder another live session works in, naming it, and moves nothing', async () => {
      mkdirSync(join(workDir, '.claude', 'worktrees', 'feat'), { recursive: true });
      addSession('other-1', { name: 'feature-tab', workingDir: join(workDir, '.claude', 'worktrees', 'feat') });

      for (const path of ['.claude', '.claude/worktrees', '.claude/worktrees/feat']) {
        const res = await rename(path, 'moved');
        expect(res.statusCode, path).toBe(409);
        expect(res.json().errorCode).toBe('CONFLICT');
        expect(res.json().error).toContain('feature-tab');
      }
      expect(existsSync(join(workDir, '.claude', 'worktrees', 'feat'))).toBe(true);
    });

    it("refuses a folder holding a session's recorded worktree, its own included", async () => {
      mkdirSync(join(workDir, 'trees', 'wt'), { recursive: true });
      Object.assign(harness.ctx._session, {
        name: 'own-tab',
        liveWorktree: { name: 'wt', path: join(workDir, 'trees', 'wt'), outside: false },
      });

      const res = await rename('trees', 'moved');

      expect(res.statusCode).toBe(409);
      expect(res.json().error).toContain('own-tab');
      expect(existsSync(join(workDir, 'trees', 'wt'))).toBe(true);
    });

    it('refuses renaming a folder onto the missing folder of a live session', async () => {
      mkdirSync(join(workDir, 'notes'));
      addSession('gone-1', { name: 'gone-tab', workingDir: join(workDir, 'gone', 'sub') });

      const res = await rename('notes', 'gone');

      expect(res.statusCode).toBe(409);
      expect(res.json().error).toContain('gone-tab');
      expect(readdirSync(workDir)).toEqual(['notes']);
    });

    it('ignores a remote session whose remote path has the same spelling, and a sibling folder', async () => {
      mkdirSync(join(workDir, 'proj', 'sub'), { recursive: true });
      mkdirSync(join(workDir, 'project'));
      addSession('remote-1', {
        workingDir: join(workDir, 'proj', 'sub'),
        remote: { hostId: 'h', label: 'h', host: '192.0.2.1', username: 'u', remotePath: '/x' },
      });
      addSession('sibling-1', { workingDir: join(workDir, 'project') });

      expect((await rename('proj', 'renamed')).statusCode).toBe(200);
      expect(existsSync(join(workDir, 'renamed', 'sub'))).toBe(true);
    });

    it('still renames a FILE in a folder a session works in', async () => {
      mkdirSync(join(workDir, 'proj'));
      writeFileSync(join(workDir, 'proj', 'a.txt'), 'a');
      addSession('other-2', { workingDir: join(workDir, 'proj') });

      expect((await rename('proj/a.txt', 'b.txt')).statusCode).toBe(200);
    });

    it("withholds the names of another user's sessions", async () => {
      const prevMultiUser = process.env.CODEMAN_MULTIUSER;
      process.env.CODEMAN_MULTIUSER = '1';
      const alice = await createRouteTestHarness(registerFileRoutes, {
        authUser: { username: 'alice', role: 'user' },
      });
      try {
        alice.ctx._session.workingDir = workDir;
        (alice.ctx._session as unknown as { owner?: string }).owner = 'alice';
        mkdirSync(join(workDir, 'shared', 'bob-work'), { recursive: true });
        const bob = createMockSession('bob-1');
        Object.assign(bob, { name: 'bob-secret-tab', owner: 'bob', workingDir: join(workDir, 'shared', 'bob-work') });
        alice.ctx.sessions.set('bob-1', bob);

        const res = await rename('shared', 'moved', alice);

        expect(res.statusCode).toBe(409);
        expect(res.json().error).not.toContain('bob-secret-tab');
        expect(existsSync(join(workDir, 'shared', 'bob-work'))).toBe(true);
      } finally {
        await alice.app.close();
        if (prevMultiUser === undefined) delete process.env.CODEMAN_MULTIUSER;
        else process.env.CODEMAN_MULTIUSER = prevMultiUser;
      }
    });

    it('refuses a folder a case rename holds, around it or inside it', async () => {
      mkdirSync(join(workDir, 'outer', 'inner'), { recursive: true });
      writeFileSync(join(workDir, 'outer', 'inner', 'f.txt'), 'f');

      await withCaseLock(join(workDir, 'outer'), join(workDir, 'outer-new'), async () => {
        expect((await rename('outer/inner', 'x')).statusCode).toBe(409);
        expect((await rename('outer/inner/f.txt', 'g.txt')).statusCode).toBe(409);
        expect((await mkdir('outer', 'made')).statusCode).toBe(409);
      });
      await withCaseLock(join(workDir, 'outer', 'inner'), join(workDir, 'outer', 'inner2'), async () => {
        expect((await rename('outer', 'x')).statusCode).toBe(409);
      });
      expect(readdirSync(join(workDir, 'outer'))).toEqual(['inner']);
      expect(readdirSync(join(workDir, 'outer', 'inner'))).toEqual(['f.txt']);
    });

    it('refuses a folder a session is being created in', async () => {
      mkdirSync(join(workDir, 'proj', 'sub'), { recursive: true });
      const marker = {};
      noteCaseSessionStarting(marker, join(workDir, 'proj', 'sub'));
      try {
        expect((await rename('proj', 'moved')).statusCode).toBe(409);
      } finally {
        caseSessionSettled(marker);
      }
      expect((await rename('proj', 'moved')).statusCode).toBe(200);
    });

    it("refuses Codeman's data dir: moving it, a folder around it, a file in it, a folder made in it", async () => {
      mkdirSync(join(workDir, 'state', '.codeman'), { recursive: true });
      writeFileSync(join(workDir, 'state', '.codeman', 'clis.json'), '{}');
      process.env.CODEMAN_DATA_DIR = join(workDir, 'state', '.codeman');

      expect((await rename('state/.codeman', 'old-codeman')).statusCode).toBe(409);
      expect((await rename('state', 'elsewhere')).statusCode).toBe(409);
      expect((await rename('state/.codeman/clis.json', 'x.json')).statusCode).toBe(409);
      expect((await mkdir('state/.codeman', 'made')).statusCode).toBe(409);
      expect(readdirSync(join(workDir, 'state', '.codeman'))).toEqual(['clis.json']);
      expect(readdirSync(workDir)).toEqual(['state']);
    });

    it('compares the data dir on real paths, so a linked spelling of it is caught', async () => {
      mkdirSync(join(workDir, '.codeman'));
      symlinkSync(join(workDir, '.codeman'), join(base, 'data-link'));
      process.env.CODEMAN_DATA_DIR = join(base, 'data-link');

      expect((await rename('.codeman', 'gone')).statusCode).toBe(409);
      expect(existsSync(join(workDir, '.codeman'))).toBe(true);
    });

    it('keeps working inside a workspace that lies inside the data dir (~/.codeman/app)', async () => {
      process.env.CODEMAN_DATA_DIR = base;
      writeFileSync(join(workDir, 'a.txt'), 'a');

      expect((await rename('a.txt', 'b.txt')).statusCode).toBe(200);
      expect((await mkdir(undefined, 'made')).statusCode).toBe(200);
      expect(readdirSync(workDir).sort()).toEqual(['b.txt', 'made']);
    });

    it("refuses Claude's config dir: CLAUDE_CONFIG_DIR, and a session's relocated one", async () => {
      mkdirSync(join(workDir, 'claude-home'));
      mkdirSync(join(workDir, 'client-a'));
      process.env.CLAUDE_CONFIG_DIR = join(workDir, 'claude-home');
      (harness.ctx._session as unknown as { claudeConfigDirOverride?: string }).claudeConfigDirOverride = join(
        workDir,
        'client-a'
      );

      expect((await rename('claude-home', 'x')).statusCode).toBe(409);
      expect((await mkdir('claude-home', 'made')).statusCode).toBe(409);
      expect((await rename('client-a', 'x')).statusCode).toBe(409);
      expect(readdirSync(workDir).sort()).toEqual(['claude-home', 'client-a']);
    });

    it('refuses making or renaming into the name of a config dir that does not exist yet', async () => {
      mkdirSync(join(workDir, 'notes'));
      (harness.ctx._session as unknown as { claudeConfigDirOverride?: string }).claudeConfigDirOverride = join(
        workDir,
        'client-b'
      );

      expect((await rename('notes', 'client-b')).statusCode).toBe(409);
      expect((await mkdir(undefined, 'client-b')).statusCode).toBe(409);
      expect(readdirSync(workDir)).toEqual(['notes']);
    });

    it('refuses ~/.claude and ~/.codeman by default for a session whose folder is the home directory', async () => {
      delete process.env.CLAUDE_CONFIG_DIR;
      delete process.env.CODEMAN_DATA_DIR;
      const home = homedir();
      mkdirSync(join(home, '.claude'), { recursive: true });
      mkdirSync(join(home, '.codeman'), { recursive: true });
      harness.ctx._session.workingDir = home;

      expect((await rename('.claude', 'claude-old')).statusCode).toBe(409);
      expect((await rename('.codeman', 'codeman-old')).statusCode).toBe(409);
      expect(existsSync(join(home, '.claude'))).toBe(true);
      expect(existsSync(join(home, '.codeman'))).toBe(true);
    });
  });

  describe('user-chosen folders are read bounded (#516)', () => {
    // A mount that stopped answering: the call never settles until the test lets it go.
    const released: Array<() => void> = [];
    const hangFor = (method: 'realpath' | 'stat' | 'readdir', dir: string) => {
      const real = fsp[method].bind(fsp) as (...a: unknown[]) => Promise<unknown>;
      return vi.spyOn(fsp, method).mockImplementation(((...args: unknown[]) => {
        if (resolve(String(args[0])) === dir) return new Promise((done) => released.push(() => done(dir)));
        return real(...args);
      }) as never);
    };
    const answersWithin = async <T>(p: Promise<T>, ms: number): Promise<T> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          p,
          new Promise<T>((_r, reject) => {
            timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    };
    const addSession = (id: string, fields: Record<string, unknown>) => {
      const s = createMockSession(id);
      Object.assign(s, fields);
      harness.ctx.sessions.set(id, s);
      return s;
    };

    afterEach(() => {
      vi.restoreAllMocks();
      for (const release of released.splice(0)) release();
    });

    it("answers a delete when realpath hangs on another session's config dir", async () => {
      const slow = join(outsideDir, 'slow-claude');
      mkdirSync(slow);
      addSession('other', { workingDir: outsideDir, claudeConfigDirOverride: slow });
      writeFileSync(join(workDir, 'a.txt'), 'a');
      const spy = hangFor('realpath', slow);

      const res = await answersWithin(del('a.txt'), 5000);

      expect(res.statusCode).toBe(200);
      expect(spy.mock.calls.some((c) => resolve(String(c[0])) === slow)).toBe(true);
      expect(existsSync(join(workDir, 'a.txt'))).toBe(false);
      // A second request waits on the same stuck call, it does not start another one.
      writeFileSync(join(workDir, 'b.txt'), 'b');
      const before = spy.mock.calls.filter((c) => resolve(String(c[0])) === slow).length;
      expect((await answersWithin(del('b.txt'), 5000)).statusCode).toBe(200);
      expect(spy.mock.calls.filter((c) => resolve(String(c[0])) === slow).length).toBe(before);
    });

    it('answers when the whole config dir hangs (stat and realpath), never calling realpath on it', async () => {
      const dead = join(outsideDir, 'dead-claude');
      mkdirSync(dead);
      addSession('other', { workingDir: outsideDir, claudeConfigDirOverride: dead });
      writeFileSync(join(workDir, 'a.txt'), 'a');
      hangFor('stat', dead);
      const realpath = hangFor('realpath', dead);

      expect((await answersWithin(mkdir(undefined, 'made'), 5000)).statusCode).toBe(200);
      expect(realpath.mock.calls.some((c) => resolve(String(c[0])) === dead)).toBe(false);
    });

    it('answers when realpath hangs on the outside worktree root, for a relative request path', async () => {
      const sibling = join(base, 'ws-feature');
      mkdirSync(sibling);
      Object.assign(harness.ctx._session, { liveWorktree: { name: 'ws-feature', path: sibling, outside: true } });
      writeFileSync(join(workDir, 'a.txt'), 'a');
      hangFor('realpath', sibling);

      expect((await answersWithin(rename('a.txt', 'b.txt'), 5000)).statusCode).toBe(200);
    });

    it('renames a folder that holds a mount which stopped answering, without reading it', async () => {
      const nas = join(workDir, 'mnt', 'nas');
      mkdirSync(nas, { recursive: true });
      hangFor('stat', nas);
      const readdir = hangFor('readdir', nas);

      expect((await answersWithin(rename('mnt', 'mounts'), 5000)).statusCode).toBe(200);
      expect(readdir.mock.calls.some((c) => resolve(String(c[0])) === nas)).toBe(false);
      expect(existsSync(join(workDir, 'mounts', 'nas'))).toBe(true);
    });

    it('probes session folders one at a time, so dead mounts cannot take every threadpool worker', async () => {
      const dead = Array.from({ length: 6 }, (_, i) => join(outsideDir, `nas-${i}`));
      dead.forEach((dir, i) => {
        mkdirSync(dir);
        addSession(`nas-${i}`, { workingDir: dir });
      });
      mkdirSync(join(workDir, 'proj'));
      const realStat = fsp.stat.bind(fsp) as (...a: unknown[]) => Promise<unknown>;
      const started: string[] = [];
      vi.spyOn(fsp, 'stat').mockImplementation(((...args: unknown[]) => {
        const path = resolve(String(args[0]));
        if (!dead.includes(path)) return realStat(...args);
        started.push(path);
        return new Promise((done) => released.push(() => done(path)));
      }) as never);

      const res = await answersWithin(rename('proj', 'renamed'), 15_000);

      expect(res.statusCode).toBe(200);
      expect(started.length).toBeGreaterThan(0);
      expect(started.length).toBeLessThanOrEqual(MAX_STALLED_PATH_PROBES);
    });

    it("skips a remote or Docker session's CLAUDE_CONFIG_DIR, which is not a folder on this host", async () => {
      for (const name of ['remote-claude', 'docker-claude']) mkdirSync(join(workDir, name));
      addSession('remote', {
        workingDir: '/srv/project',
        claudeConfigDirOverride: join(workDir, 'remote-claude'),
        remote: { hostId: 'h', label: 'h', host: '192.0.2.10', username: 'u', remotePath: '/srv/project' },
      });
      addSession('docker', {
        workingDir: outsideDir,
        claudeConfigDirOverride: join(workDir, 'docker-claude'),
        docker: {},
      });

      expect((await rename('remote-claude', 'r2')).statusCode).toBe(200);
      expect((await rename('docker-claude', 'd2')).statusCode).toBe(200);
    });
  });

  describe('both verbs', () => {
    const attempts = (h?: RouteTestHarness) => [rename('a.txt', 'b.txt', h), mkdir(undefined, 'made', h)];

    it('refuse a remote (SSH) session before looking at the local twin of its folder', async () => {
      writeFileSync(join(workDir, 'a.txt'), 'local');
      harness.ctx._session.remote = {
        hostId: 'host-1',
        label: 'testhost',
        host: '192.0.2.10',
        username: 'j',
        remotePath: workDir,
      };

      for (const res of await Promise.all(attempts())) {
        expect(res.statusCode).toBe(400);
        expect(res.json().error).toMatch(/remote/i);
      }
      expect(readdirSync(workDir)).toEqual(['a.txt']);
    });

    it('refuse an adopted session, whose folder is not a workspace of ours', async () => {
      writeFileSync(join(workDir, 'a.txt'), 'tmp');
      harness.ctx._session.isAdopted = true;

      for (const res of await Promise.all(attempts())) {
        expect(res.statusCode).toBe(400);
        expect(res.json().error).toMatch(/adopted/i);
      }
      expect(readdirSync(workDir)).toEqual(['a.txt']);
    });

    it('answer 429 past 30 operations a minute per session', async () => {
      const results: number[] = [];
      for (let i = 0; i < 31; i++) {
        results.push((await mkdir(undefined, `d${i}`)).statusCode);
      }
      expect(results.slice(0, 30).every((s) => s === 200)).toBe(true);
      expect(results[30]).toBe(429);
      writeFileSync(join(workDir, 'a.txt'), 'a');
      const res = await rename('a.txt', 'b.txt');
      expect(res.statusCode).toBe(429);
      expect(res.json().errorCode).toBe('RATE_LIMITED');
      expect(existsSync(join(workDir, 'd30'))).toBe(false);
      expect(existsSync(join(workDir, 'a.txt'))).toBe(true);
    });

    describe('a worktree outside the session folder', () => {
      let sibling: string;

      beforeEach(() => {
        sibling = join(base, 'ws-feature');
        mkdirSync(join(sibling, 'src'), { recursive: true });
        writeFileSync(join(sibling, 'src', 'feature.ts'), 'feature');
        Object.assign(harness.ctx._session, {
          liveWorktree: { name: 'ws-feature', path: sibling, outside: true },
        });
      });

      it('renames and makes folders at absolute paths inside it', async () => {
        const res = await rename(join(sibling, 'src', 'feature.ts'), 'renamed.ts');
        expect(res.statusCode).toBe(200);
        expect(res.json().data.path).toBe(join(sibling, 'src', 'renamed.ts'));
        expect(readFileSync(join(sibling, 'src', 'renamed.ts'), 'utf8')).toBe('feature');

        const made = await mkdir(join(sibling, 'src'), 'new');
        expect(made.statusCode).toBe(200);
        expect(lstatSync(join(sibling, 'src', 'new')).isDirectory()).toBe(true);
      });

      it('refuses its root as a rename source', async () => {
        expect((await rename(sibling, 'other')).statusCode).toBe(400);
        expect(existsSync(sibling)).toBe(true);
      });

      it('reaches nothing there once workspace confinement is turned on', async () => {
        mkdirSync(join(SETTINGS_PATH, '..'), { recursive: true });
        writeFileSync(SETTINGS_PATH, JSON.stringify({ attachmentConfineToWorkspace: true }));

        expect((await rename(join(sibling, 'src', 'feature.ts'), 'x.ts')).statusCode).toBe(404);
        expect((await mkdir(join(sibling, 'src'), 'x')).statusCode).toBe(404);
        expect(readdirSync(join(sibling, 'src'))).toEqual(['feature.ts']);
      });
    });

    describe('image watcher integration', () => {
      async function announced(dir: string, files: string[]): Promise<string[]> {
        const watcher = new ImageWatcher();
        const names: string[] = [];
        watcher.on('attachment:detected', (event: { fileName: string }) => names.push(event.fileName));
        watcher.on('image:detected', (event: { fileName: string }) => names.push(event.fileName));
        watcher.watchSession('s', dir);
        try {
          const chokidar = (watcher as unknown as { sessionWatchers: Map<string, EventEmitter> }).sessionWatchers.get(
            's'
          );
          for (const file of files) chokidar?.emit('add', join(dir, file));
          await new Promise((done) => setTimeout(done, 400));
          return names.sort();
        } finally {
          watcher.stop();
        }
      }

      it('skips a renamed file under its new name while emitting an agent file beside it', async () => {
        writeFileSync(join(workDir, 'draft.txt'), 'bytes');
        expect((await rename('draft.txt', 'chosen.png')).statusCode).toBe(200);
        writeFileSync(join(workDir, 'agent.png'), 'bytes');

        expect(await announced(workDir, ['chosen.png', 'agent.png'])).toEqual(['agent.png']);
      });

      it('emits a renamed file again once modified in place afterwards', async () => {
        writeFileSync(join(workDir, 'a.png'), 'original');
        expect((await rename('a.png', 'b.png')).statusCode).toBe(200);
        writeFileSync(join(workDir, 'b.png'), 'rewritten by agent');

        expect(await announced(workDir, ['b.png'])).toEqual(['b.png']);
      });
    });

    describe('multi-user mode', () => {
      let prevMultiUser: string | undefined;

      beforeEach(() => {
        prevMultiUser = process.env.CODEMAN_MULTIUSER;
        process.env.CODEMAN_MULTIUSER = '1';
      });

      afterEach(() => {
        if (prevMultiUser === undefined) delete process.env.CODEMAN_MULTIUSER;
        else process.env.CODEMAN_MULTIUSER = prevMultiUser;
      });

      it("answer 404 for another user's session, change nothing, and spend none of its rate", async () => {
        const bob = await createRouteTestHarness(registerFileRoutes, {
          authUser: { username: 'bob', role: 'user' },
        });
        try {
          bob.ctx._session.workingDir = workDir;
          (bob.ctx._session as unknown as { owner?: string }).owner = 'alice';
          writeFileSync(join(workDir, 'a.txt'), 'mine');

          for (let i = 0; i < 40; i++) {
            for (const res of await Promise.all(attempts(bob))) expect(res.statusCode).toBe(404);
          }
          expect(readdirSync(workDir)).toEqual(['a.txt']);
          // Alice's own bucket (same IP, same session id) is untouched.
          expect((await mkdir(undefined, 'alice-folder')).statusCode).toBe(200);
        } finally {
          await bob.app.close();
        }
      });
    });
  });

  describe('case-folded protected dir and symlinked session guards', () => {
    it('refuses renaming a protected data or config dir requested in a different letter case', async () => {
      const home = homedir();
      const prevDataDir = process.env.CODEMAN_DATA_DIR;
      const realDataDir = join(home, '.codeman');
      const altDataDir = join(home, '.CODEMAN');
      mkdirSync(realDataDir, { recursive: true });
      mkdirSync(altDataDir, { recursive: true });
      process.env.CODEMAN_DATA_DIR = realDataDir;
      harness.ctx._session.workingDir = home;
      try {
        const res = await rename('.CODEMAN', 'moved-codeman');
        expect(res.statusCode).toBe(409);
        expect(existsSync(altDataDir)).toBe(true);
      } finally {
        if (prevDataDir === undefined) delete process.env.CODEMAN_DATA_DIR;
        else process.env.CODEMAN_DATA_DIR = prevDataDir;
      }
    });

    it('refuses renaming a folder when a live session was opened through a symlink to it', async () => {
      const realProj = join(workDir, 'real-proj');
      const linkProj = join(workDir, 'link-proj');
      mkdirSync(realProj);
      symlinkSync(realProj, linkProj);
      const other = createMockSession('sym-session');
      Object.assign(other, { name: 'sym', workingDir: linkProj });
      harness.ctx.sessions.set(other.id, other);
      try {
        const res = await rename('real-proj', 'renamed-proj');
        expect(res.statusCode).toBe(409);
        expect(existsSync(realProj)).toBe(true);
      } finally {
        harness.ctx.sessions.delete(other.id);
      }
    });

    it('refuses renaming a folder when a live session or case lock holds it in another letter case', async () => {
      const upper = join(workDir, 'Project');
      const lower = join(workDir, 'project');
      mkdirSync(upper);

      const other = createMockSession('case-session');
      Object.assign(other, { name: 'case', workingDir: lower });
      harness.ctx.sessions.set(other.id, other);
      try {
        const res = await rename('Project', 'Project2');
        expect(res.statusCode).toBe(409);
        expect(existsSync(upper)).toBe(true);
      } finally {
        harness.ctx.sessions.delete(other.id);
      }

      const lockRes = await withCaseLock(lower, join(workDir, 'project-new'), () => rename('Project', 'Project2'));
      expect(lockRes.statusCode).toBe(409);
      expect(existsSync(upper)).toBe(true);

      const token = {};
      noteCaseSessionStarting(token, lower);
      try {
        const startRes = await rename('Project', 'Project2');
        expect(startRes.statusCode).toBe(409);
        expect(existsSync(upper)).toBe(true);
      } finally {
        caseSessionSettled(token);
      }
    });

    it('refuses under a case lock on a parent folder, or on a child, in another letter case', async () => {
      mkdirSync(join(workDir, 'Outer', 'Inner'), { recursive: true });

      await withCaseLock(join(workDir, 'outer'), join(workDir, 'outer-new'), async () => {
        expect((await rename('Outer/Inner', 'x')).statusCode).toBe(409);
      });
      await withCaseLock(join(workDir, 'outer', 'inner'), join(workDir, 'outer', 'inner-new'), async () => {
        expect((await rename('Outer', 'x')).statusCode).toBe(409);
      });

      expect(readdirSync(join(workDir, 'Outer'))).toEqual(['Inner']);
    });

    describe('what changes while the real path of a session folder is being read', () => {
      /** Run `during` inside the first `realpath` of another session's folder, then let it answer. */
      const renameWhile = async (during: () => void) => {
        const slow = join(outsideDir, 'slow');
        mkdirSync(slow);
        mkdirSync(join(workDir, 'proj'));
        const other = createMockSession('slow-session');
        Object.assign(other, { name: 'slow', workingDir: slow });
        harness.ctx.sessions.set(other.id, other);
        const realpath = fsp.realpath.bind(fsp) as (...a: unknown[]) => Promise<unknown>;
        let ran = 0;
        const spy = vi.spyOn(fsp, 'realpath').mockImplementation((async (...args: unknown[]) => {
          if (resolve(String(args[0])) === slow && ran++ === 0) during();
          return realpath(...args);
        }) as never);
        try {
          const res = await rename('proj', 'moved');
          expect(ran).toBeGreaterThan(0);
          return res;
        } finally {
          spy.mockRestore();
        }
      };

      it('sees a session that opens through a symlink meanwhile', async () => {
        const link = join(outsideDir, 'link');
        const res = await renameWhile(() => {
          symlinkSync(join(workDir, 'proj'), link);
          const late = createMockSession('late-session');
          Object.assign(late, { name: 'late-tab', workingDir: link });
          harness.ctx.sessions.set(late.id, late);
        });

        expect(res.statusCode).toBe(409);
        expect(res.json().error).toContain('late-tab');
        expect(existsSync(join(workDir, 'proj'))).toBe(true);
      });

      it('sees a session that starts in the folder meanwhile', async () => {
        const marker = {};
        try {
          const res = await renameWhile(() => noteCaseSessionStarting(marker, join(workDir, 'proj')));
          expect(res.statusCode).toBe(409);
          expect(existsSync(join(workDir, 'proj'))).toBe(true);
        } finally {
          caseSessionSettled(marker);
        }
      });

      it('sees a case rename that takes a folder inside it meanwhile', async () => {
        let letGo = () => {};
        const held = new Promise<void>((done) => (letGo = done));
        let lock: Promise<void> | undefined;
        try {
          const res = await renameWhile(() => {
            lock = withCaseLock(join(workDir, 'proj', 'a'), join(workDir, 'proj', 'b'), () => held);
          });
          expect(res.statusCode).toBe(409);
          expect(existsSync(join(workDir, 'proj'))).toBe(true);
        } finally {
          letGo();
          await lock;
        }
      });
    });
  });
});
