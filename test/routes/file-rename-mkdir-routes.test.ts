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

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRouteTestHarness, type RouteTestHarness } from './_route-test-utils.js';
import { registerFileRoutes, _resetFileManagerRateBuckets } from '../../src/web/routes/file-routes.js';
import { SETTINGS_PATH } from '../../src/web/route-helpers.js';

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
  const mkdir = (path: string | undefined, name: string, h: RouteTestHarness = harness) =>
    h.app.inject({
      method: 'POST',
      url: `/api/sessions/${h.ctx._sessionId}/files/mkdir`,
      payload: path === undefined ? { name } : { path, name },
    });

  beforeEach(async () => {
    _resetFileManagerRateBuckets();
    harness = await createRouteTestHarness(registerFileRoutes);
    base = realpathSync(mkdtempSync(join(tmpdir(), 'codeman-fileops-')));
    workDir = join(base, 'ws');
    outsideDir = join(base, 'outside');
    mkdirSync(workDir);
    mkdirSync(outsideDir);
    harness.ctx._session.workingDir = workDir;
  });

  afterEach(async () => {
    await harness.app.close();
    rmSync(base, { recursive: true, force: true });
    rmSync(SETTINGS_PATH, { force: true });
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
});
