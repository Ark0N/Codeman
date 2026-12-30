/**
 * @fileoverview `POST /api/sessions/:id/files/upload`, the Files panel's upload.
 *
 * Real temp workspace, no fs mock, like the rename and delete tests: what matters is what lands
 * on disk (or does not), never over an existing name, never through a link, never outside the
 * workspace. Multipart is registered with a small per-file cap so the size refusal is cheap.
 *
 * Uses app.inject(): no real HTTP ports needed.
 * Port: N/A (app.inject doesn't open ports)
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import fastifyMultipart from '@fastify/multipart';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import fsp from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { ImageWatcher } from '../../src/image-watcher.js';
import { _resetUserFileNotes, isUserFile } from '../../src/user-file-notes.js';
import { createRouteTestHarness, type RouteTestHarness } from './_route-test-utils.js';
import {
  FILES_PANEL_UPLOAD_DISABLED_MESSAGE,
  registerFileRoutes,
  _resetFileManagerRateBuckets,
} from '../../src/web/routes/file-routes.js';
import { SETTINGS_PATH } from '../../src/web/route-helpers.js';

const FILE_CAP = 4096;
const PNG = Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'), Buffer.alloc(16)]);
const JPEG = Buffer.concat([Buffer.from('ffd8ffe000104a4649460001', 'hex'), Buffer.alloc(16)]);
const PDF = Buffer.from('%PDF-1.4\n%%EOF\n');
const BOUNDARY = 'codeman-files-upload';

function body(filename: string, bytes: Buffer, field = 'file'): Buffer {
  return Buffer.concat([
    Buffer.from(
      `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${field}"; filename="${filename}"\r\n` +
        'Content-Type: application/octet-stream\r\n\r\n'
    ),
    bytes,
    Buffer.from(`\r\n--${BOUNDARY}--\r\n`),
  ]);
}

/** The upload is opt-in (`filesPanelUploadEnabled`, default OFF); undefined = key absent. */
function setUploadSetting(on: boolean | undefined, extra: Record<string, unknown> = {}): void {
  mkdirSync(dirname(SETTINGS_PATH), { recursive: true });
  writeFileSync(
    SETTINGS_PATH,
    JSON.stringify({ ...(on === undefined ? {} : { filesPanelUploadEnabled: on }), ...extra })
  );
}

const registerWithMultipart = (app: FastifyInstance, ctx: unknown) => {
  void app.register(fastifyMultipart, { limits: { fileSize: FILE_CAP, files: 1, fields: 4 } });
  void app.register(async (inner) => registerFileRoutes(inner, ctx as never));
};

describe('Files panel upload (real fs)', () => {
  let harness: RouteTestHarness;
  let base: string;
  let workDir: string;
  let outsideDir: string;

  const upload = (
    path: string | undefined,
    filename: string,
    bytes: Buffer,
    opts: { h?: RouteTestHarness; headers?: Record<string, string>; field?: string } = {}
  ) => {
    const h = opts.h ?? harness;
    const query = path === undefined ? '' : `?path=${encodeURIComponent(path)}`;
    return h.app.inject({
      method: 'POST',
      url: `/api/sessions/${h.ctx._sessionId}/files/upload${query}`,
      headers: opts.headers ?? {
        host: 'codeman.test',
        origin: 'http://codeman.test',
        'content-type': `multipart/form-data; boundary=${BOUNDARY}`,
      },
      payload: body(filename, bytes, opts.field),
    });
  };

  beforeEach(async () => {
    _resetFileManagerRateBuckets();
    _resetUserFileNotes();
    harness = await createRouteTestHarness(registerWithMultipart);
    base = realpathSync(mkdtempSync(join(tmpdir(), 'codeman-upload-')));
    workDir = join(base, 'ws');
    outsideDir = join(base, 'outside');
    mkdirSync(workDir);
    mkdirSync(outsideDir);
    harness.ctx._session.workingDir = workDir;
    setUploadSetting(true);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    _resetUserFileNotes();
    await harness.app.close();
    rmSync(base, { recursive: true, force: true });
    rmSync(SETTINGS_PATH, { force: true });
  });

  it('saves a file under its own name in the folder asked for', async () => {
    mkdirSync(join(workDir, 'docs'));
    const res = await upload('docs', 'shot.png', PNG);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ success: true, data: { path: 'docs/shot.png' } });
    expect(readFileSync(join(workDir, 'docs', 'shot.png')).equals(PNG)).toBe(true);
  });

  it('saves at the workspace root when no folder is named', async () => {
    const res = await upload(undefined, 'notes.md', Buffer.from('# hi\n'));
    expect(res.statusCode).toBe(200);
    expect(res.json().data.path).toBe('notes.md');
    expect(readFileSync(join(workDir, 'notes.md'), 'utf8')).toBe('# hi\n');
  });

  it('never replaces an existing file, folder or dangling link', async () => {
    writeFileSync(join(workDir, 'taken.md'), 'original');
    mkdirSync(join(workDir, 'dir.md'));
    symlinkSync(join(outsideDir, 'planted.md'), join(workDir, 'link.md'));

    for (const name of ['taken.md', 'dir.md', 'link.md']) {
      const res = await upload(undefined, name, Buffer.from('new'));
      expect(res.statusCode, name).toBe(409);
      expect(res.json().errorCode).toBe('ALREADY_EXISTS');
    }
    expect(readFileSync(join(workDir, 'taken.md'), 'utf8')).toBe('original');
    expect(existsSync(join(outsideDir, 'planted.md'))).toBe(false);
  });

  it.each(['run.sh', 'tool.py', 'app.js', 'Makefile', '.bashrc', 'clip.mp4'])(
    'refuses a file type outside the upload list: %s',
    async (name) => {
      const res = await upload(undefined, name, Buffer.from('echo hi\n'));
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toMatch(/file type/);
      expect(readdirSync(workDir)).toEqual([]);
    }
  );

  it('refuses bytes that do not match the extension', async () => {
    for (const [name, bytes] of [
      ['fake.png', Buffer.from('<svg onload=alert(1)>............')],
      ['nul.txt', Buffer.from('a\0b')],
      ['report.pdf', PNG],
    ] as const) {
      const res = await upload(undefined, name, bytes);
      expect(res.statusCode, name).toBe(400);
      expect(res.json().error).toMatch(/does not match/);
    }
    expect(readdirSync(workDir)).toEqual([]);
  });

  it('refuses a file over the multipart cap and writes nothing', async () => {
    const res = await upload(undefined, 'big.txt', Buffer.alloc(FILE_CAP + 10, 'a'));
    expect(res.statusCode).toBe(413);
    expect(readdirSync(workDir)).toEqual([]);
  });

  it.each(['..', '.', ' lead.txt', 'trail.txt ', '~home.txt'])(
    'refuses a file name that is not one plain segment: %j',
    async (name) => {
      const res = await upload(undefined, name, Buffer.from('x'));
      expect(res.statusCode).toBe(400);
      expect(readdirSync(workDir)).toEqual([]);
    }
  );

  it.each(['../../escape.txt', '..\\..\\escape.txt', '/etc/escape.txt'])(
    'keeps a path in the file name inside the folder asked for: %j',
    async (filename) => {
      mkdirSync(join(workDir, 'docs'));
      const res = await upload('docs', filename, Buffer.from('x'));
      // The multipart reader keeps only the last segment (either separator); the name check is
      // the second line.
      expect(res.statusCode).toBe(200);
      expect(res.json().data.path).toBe('docs/escape.txt');
      expect(readdirSync(join(workDir, 'docs'))).toEqual(['escape.txt']);
      expect(existsSync(join(base, 'escape.txt'))).toBe(false);
      expect(existsSync(join(workDir, 'escape.txt'))).toBe(false);
    }
  );

  it('refuses a field other than "file"', async () => {
    const res = await upload(undefined, 'a.txt', Buffer.from('x'), { field: 'image' });
    expect(res.statusCode).toBe(400);
    expect(readdirSync(workDir)).toEqual([]);
  });

  it.each([
    ['another origin', { origin: 'http://evil.test' }],
    ['another referer', { referer: 'http://evil.test/page' }],
    ['no origin, referer or CSRF header', {}],
  ])('refuses a request from %s', async (_label, extra) => {
    const res = await upload(undefined, 'a.txt', Buffer.from('x'), {
      headers: { host: 'codeman.test', 'content-type': `multipart/form-data; boundary=${BOUNDARY}`, ...extra },
    });
    expect(res.statusCode).toBe(403);
    expect(readdirSync(workDir)).toEqual([]);
  });

  it('accepts a script client that sends X-Codeman-CSRF', async () => {
    const res = await upload(undefined, 'a.txt', Buffer.from('x'), {
      headers: {
        host: 'codeman.test',
        'x-codeman-csrf': '1',
        'content-type': `multipart/form-data; boundary=${BOUNDARY}`,
      },
    });
    expect(res.statusCode).toBe(200);
  });

  it.each([
    ['the parent of the workspace', '..', 404],
    ['a folder outside it', '../outside', 404],
    ['an absolute folder outside it', '', 404],
    ['a link leading out', 'out', 404],
    ['a missing folder', 'nope', 404],
    ['a file', 'file.txt', 400],
  ])('refuses to upload into %s', async (_label, path, status) => {
    writeFileSync(join(workDir, 'file.txt'), 'x');
    symlinkSync(outsideDir, join(workDir, 'out'));
    const res = await upload(path || outsideDir, 'a.txt', Buffer.from('x'));
    expect(res.statusCode).toBe(status);
    expect(readdirSync(outsideDir)).toEqual([]);
    expect(existsSync(join(base, 'a.txt'))).toBe(false);
  });

  it.each([
    ['.git', '.git', 'a.txt'],
    ['a .git file name', 'sub', 'x.txt'],
    ['.ssh', '.ssh', 'notes.txt'],
  ])('refuses %s', async (label, folder, name) => {
    mkdirSync(join(workDir, folder), { recursive: true });
    const path = label === 'a .git file name' ? 'sub/.git' : folder;
    if (label === 'a .git file name') mkdirSync(join(workDir, 'sub', '.git'));
    const res = await upload(path, name, Buffer.from('x'));
    expect(res.statusCode).toBe(403);
    expect(res.json().errorCode).toBe('FORBIDDEN');
    expect(existsSync(join(workDir, path, name))).toBe(false);
  });

  it('refuses a remote (SSH) session before touching the local twin of its folder', async () => {
    harness.ctx._session.remote = {
      hostId: 'host-1',
      label: 'testhost',
      host: '192.0.2.10',
      username: 'j',
      remotePath: workDir,
    };
    const res = await upload(undefined, 'a.txt', Buffer.from('x'));
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/remote/i);
    expect(readdirSync(workDir)).toEqual([]);
  });

  it('refuses an adopted session', async () => {
    harness.ctx._session.isAdopted = true;
    const res = await upload(undefined, 'a.txt', Buffer.from('x'));
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/adopted/i);
    expect(readdirSync(workDir)).toEqual([]);
  });

  it('shares the rename and new-folder rate: 429 past 30 a minute', async () => {
    const results: number[] = [];
    for (let i = 0; i < 31; i++) results.push((await upload(undefined, `f${i}.txt`, Buffer.from('x'))).statusCode);
    expect(results.slice(0, 30).every((s) => s === 200)).toBe(true);
    expect(results[30]).toBe(429);
    expect(existsSync(join(workDir, 'f30.txt'))).toBe(false);
  });

  describe('the filesPanelUploadEnabled gate (default OFF)', () => {
    it.each([
      ['absent', undefined],
      ['false', false],
    ] as const)('answers 403 naming the setting while it is %s, before the session or the body', async (_l, on) => {
      setUploadSetting(on);
      const res = await harness.app.inject({
        method: 'POST',
        // A session that does not exist, and a body that is not multipart: either would be
        // refused later (404, 400), so a 403 shows the gate ran first.
        url: '/api/sessions/no-such-session/files/upload?path=docs',
        headers: { host: 'codeman.test', origin: 'http://codeman.test', 'content-type': 'text/plain' },
        payload: 'not a multipart body',
      });
      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ success: false, errorCode: 'FORBIDDEN' });
      expect(res.json().error).toBe(FILES_PANEL_UPLOAD_DISABLED_MESSAGE);
      expect(res.json().error).toContain('filesPanelUploadEnabled');

      const real = await upload(undefined, 'a.txt', Buffer.from('x'));
      expect(real.statusCode).toBe(403);
      expect(readdirSync(workDir)).toEqual([]);
    });

    it('spends no rate while off, and uploads once it is on', async () => {
      setUploadSetting(false);
      for (let i = 0; i < 35; i++)
        expect((await upload(undefined, `o${i}.txt`, Buffer.from('x'))).statusCode).toBe(403);
      setUploadSetting(true);
      expect((await upload(undefined, 'on.txt', Buffer.from('x'))).statusCode).toBe(200);
      expect(readdirSync(workDir)).toEqual(['on.txt']);
    });
  });

  describe("Codeman's data dir and Claude's config dir (409)", () => {
    let prevDataDir: string | undefined;
    beforeEach(() => {
      prevDataDir = process.env.CODEMAN_DATA_DIR;
    });
    afterEach(() => {
      if (prevDataDir === undefined) delete process.env.CODEMAN_DATA_DIR;
      else process.env.CODEMAN_DATA_DIR = prevDataDir;
    });

    it('refuses a target folder at or inside the data dir, also through a linked spelling', async () => {
      mkdirSync(join(workDir, '.codeman', 'sub'), { recursive: true });
      // The settings file stays where the harness reads it; only the dir under test moves.
      process.env.CODEMAN_DATA_DIR = join(workDir, '.codeman');
      for (const path of ['.codeman', '.codeman/sub']) {
        const res = await upload(path, 'clis.json', Buffer.from('{}'));
        expect(res.statusCode, path).toBe(409);
        expect(res.json().errorCode).toBe('CONFLICT');
      }
      symlinkSync(join(workDir, '.codeman'), join(base, 'data-link'));
      process.env.CODEMAN_DATA_DIR = join(base, 'data-link');
      expect((await upload('.codeman', 'linked-cases.json', Buffer.from('{}'))).statusCode).toBe(409);
      expect(readdirSync(join(workDir, '.codeman'))).toEqual(['sub']);
      expect(readdirSync(join(workDir, '.codeman', 'sub'))).toEqual([]);
    });

    it('refuses before reading the body: an oversized file into the data dir is 409, not 413', async () => {
      mkdirSync(join(workDir, '.codeman'));
      process.env.CODEMAN_DATA_DIR = join(workDir, '.codeman');
      const res = await upload('.codeman', 'big.txt', Buffer.alloc(FILE_CAP + 10, 'a'));
      expect(res.statusCode).toBe(409);
      expect(readdirSync(join(workDir, '.codeman'))).toEqual([]);
    });

    it('keeps uploading into a workspace that lies inside the data dir (~/.codeman/app)', async () => {
      process.env.CODEMAN_DATA_DIR = base;
      expect((await upload(undefined, 'a.txt', Buffer.from('x'))).statusCode).toBe(200);
    });

    it("refuses a session's relocated Claude config dir", async () => {
      mkdirSync(join(workDir, 'client-a'));
      (harness.ctx._session as unknown as { claudeConfigDirOverride?: string }).claudeConfigDirOverride = join(
        workDir,
        'client-a'
      );
      expect((await upload('client-a', 'settings.json', Buffer.from('{}'))).statusCode).toBe(409);
      expect(readdirSync(join(workDir, 'client-a'))).toEqual([]);
    });
  });

  it('refuses a protected name in any letter case (.ENV.md is a dotenv file on macOS)', async () => {
    for (const name of ['.ENV.md', '.Env.local.txt']) {
      const res = await upload(undefined, name, Buffer.from('x'));
      expect(res.statusCode, name).toBe(403);
    }
    expect(readdirSync(workDir)).toEqual([]);
  });

  it('answers "Empty file" for 0 bytes, like the prompt upload', async () => {
    const res = await upload(undefined, 'notes.md', Buffer.alloc(0));
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('Empty file');
    expect(readdirSync(workDir)).toEqual([]);
  });

  it('takes the folder and the name as the user gives them: a dot-named config file is a document', async () => {
    mkdirSync(join(workDir, '.github', 'workflows'), { recursive: true });
    expect((await upload(undefined, '.gitlab-ci.yml', Buffer.from('stages: []\n'))).statusCode).toBe(200);
    expect((await upload('.github/workflows', 'ci.yml', Buffer.from('on: push\n'))).statusCode).toBe(200);
  });

  it('refuses a repeated path query with 400', async () => {
    const res = await harness.app.inject({
      method: 'POST',
      url: `/api/sessions/${harness.ctx._sessionId}/files/upload?path=a&path=b`,
      headers: {
        host: 'codeman.test',
        origin: 'http://codeman.test',
        'content-type': `multipart/form-data; boundary=${BOUNDARY}`,
      },
      payload: body('a.txt', Buffer.from('x')),
    });
    expect(res.statusCode).toBe(400);
    expect(readdirSync(workDir)).toEqual([]);
  });

  /** Upload notes.md into `path`, running `midBody` once the route waits on the rest of the body. */
  const uploadWithChange = (path: string, midBody: () => void) => {
    const payload = body('notes.md', Buffer.from('# streamed\n'));
    const stream = new PassThrough();
    stream.write(payload.subarray(0, payload.length - 20));
    setTimeout(() => {
      midBody();
      stream.end(payload.subarray(payload.length - 20));
    }, 300);
    return harness.app.inject({
      method: 'POST',
      url: `/api/sessions/${harness.ctx._sessionId}/files/upload?path=${encodeURIComponent(path)}`,
      headers: {
        host: 'codeman.test',
        origin: 'http://codeman.test',
        'content-type': `multipart/form-data; boundary=${BOUNDARY}`,
      },
      payload: stream,
    });
  };

  it.each([
    ['outside the workspace', 'outside'],
    ['to another folder in the workspace', 'inside'],
  ] as const)(
    'refuses (409) when the folder is swapped for a symlink %s while the body streams in',
    async (_l, where) => {
      mkdirSync(join(workDir, 'docs'));
      mkdirSync(join(workDir, 'other'));
      const linkTo = where === 'outside' ? outsideDir : join(workDir, 'other');
      // The route has run its early checks and is waiting on the rest of the body: move the folder
      // aside and put a link to a folder outside the workspace in its place, then finish the body.
      const res = await uploadWithChange('docs', () => {
        renameSync(join(workDir, 'docs'), join(workDir, 'docs-old'));
        symlinkSync(linkTo, join(workDir, 'docs'));
      });

      expect(res.statusCode).toBe(409);
      expect(res.json().errorCode).toBe('CONFLICT');
      expect(readdirSync(linkTo)).toEqual([]);
      expect(readdirSync(join(workDir, 'docs-old'))).toEqual([]);
    }
  );

  it('answers 422 when the mount stops answering while the body streams in (#516)', async () => {
    mkdirSync(join(workDir, 'docs'));
    const release: Array<() => void> = [];
    const realStat = fsp.stat.bind(fsp) as (...a: unknown[]) => Promise<unknown>;
    try {
      const res = await uploadWithChange('docs', () => {
        vi.spyOn(fsp, 'stat').mockImplementation(((...args: unknown[]) =>
          resolve(String(args[0])) === workDir
            ? new Promise((done) => release.push(() => done(undefined)))
            : realStat(...args)) as never);
      });

      expect(res.statusCode).toBe(422);
      expect(release.length).toBeGreaterThan(0);
      expect(readdirSync(join(workDir, 'docs'))).toEqual([]);
    } finally {
      for (const done of release) done();
    }
  });

  it('removes the half-written file and answers 507 when the disk is full', async () => {
    const realOpen = fsp.open.bind(fsp);
    vi.spyOn(fsp, 'open').mockImplementation(async (...args: Parameters<typeof fsp.open>) => {
      const handle = await realOpen(...args);
      const realWrite = handle.writeFile.bind(handle);
      handle.writeFile = (async (...writeArgs: Parameters<typeof handle.writeFile>) => {
        await realWrite(...writeArgs);
        throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
      }) as typeof handle.writeFile;
      return handle;
    });

    const res = await upload(undefined, 'notes.md', Buffer.from('# full\n'));

    expect(fsp.open).toHaveBeenCalled();
    expect(res.statusCode).toBe(507);
    expect(res.json()).toMatchObject({ success: false, errorCode: 'OPERATION_FAILED' });
    expect(res.json().error).toContain('ENOSPC');
    expect(existsSync(join(workDir, 'notes.md'))).toBe(false);
  });

  describe('a worktree outside the session folder', () => {
    let sibling: string;
    beforeEach(() => {
      sibling = join(base, 'ws-feature');
      mkdirSync(sibling);
      Object.assign(harness.ctx._session, { liveWorktree: { name: 'ws-feature', path: sibling, outside: true } });
    });

    it('uploads into an absolute folder inside it', async () => {
      const res = await upload(sibling, 'a.txt', Buffer.from('x'));
      expect(res.statusCode).toBe(200);
      expect(res.json().data.path).toBe(join(sibling, 'a.txt'));
      expect(readFileSync(join(sibling, 'a.txt'), 'utf8')).toBe('x');
    });

    it('writes nothing there once the session left it while the body streamed in (409)', async () => {
      const res = await uploadWithChange(sibling, () => {
        Object.assign(harness.ctx._session, { liveWorktree: undefined });
      });
      expect(res.statusCode).toBe(409);
      expect(res.json().errorCode).toBe('CONFLICT');
      expect(readdirSync(sibling)).toEqual([]);
    });

    it('reaches nothing there once workspace confinement is turned on', async () => {
      setUploadSetting(true, { attachmentConfineToWorkspace: true });
      expect((await upload(sibling, 'a.txt', Buffer.from('x'))).statusCode).toBe(404);
      expect(readdirSync(sibling)).toEqual([]);
    });
  });

  describe('image watcher integration', () => {
    /** Names announced by ImageWatcher over `dir` when chokidar fires `add` for `files`. */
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

    it('skips uploaded images and documents (including via symlinked dir), while emitting agent files', async () => {
      expect((await upload(undefined, 'mine.png', PNG)).statusCode).toBe(200);
      expect((await upload(undefined, 'mine.jpg', JPEG)).statusCode).toBe(200);
      expect((await upload(undefined, 'mine.pdf', PDF)).statusCode).toBe(200);
      writeFileSync(join(workDir, 'agent.png'), PNG);
      writeFileSync(join(workDir, 'agent.pdf'), PDF);

      const alias = join(base, 'ws-alias');
      symlinkSync(workDir, alias);
      for (const dir of [workDir, alias]) {
        expect(await announced(dir, ['mine.png', 'mine.jpg', 'mine.pdf', 'agent.png', 'agent.pdf'])).toEqual([
          'agent.pdf',
          'agent.png',
        ]);
      }
    });

    it('emits an uploaded file again once modified in place afterwards', async () => {
      expect((await upload(undefined, 'chart.png', PNG)).statusCode).toBe(200);
      const beforeIno = (await fsp.stat(join(workDir, 'chart.png'))).ino;

      writeFileSync(join(workDir, 'chart.png'), Buffer.concat([PNG, Buffer.from('redrawn by agent')]));
      expect((await fsp.stat(join(workDir, 'chart.png'))).ino).toBe(beforeIno);
      expect(await announced(workDir, ['chart.png'])).toEqual(['chart.png']);
    });

    it('forgets the in-progress note when the write fails so a reused inode is not suppressed', async () => {
      let createdPath = '';
      const realOpen = fsp.open.bind(fsp);
      vi.spyOn(fsp, 'open').mockImplementation(async (...args: Parameters<typeof fsp.open>) => {
        const handle = await realOpen(...args);
        createdPath = String(args[0]);
        const realWrite = handle.writeFile.bind(handle);
        handle.writeFile = (async (...writeArgs: Parameters<typeof handle.writeFile>) => {
          await realWrite(...writeArgs);
          expect(isUserFile(createdPath)).toBe(true);
          throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
        }) as typeof handle.writeFile;
        return handle;
      });

      const res = await upload(undefined, 'fail.png', PNG);
      expect(res.statusCode).toBe(507);
      expect(existsSync(join(workDir, 'fail.png'))).toBe(false);

      // If the kernel hands the freed inode to a new file right away, it must still be announced.
      const next = join(workDir, 'after.png');
      writeFileSync(next, PNG);
      expect(isUserFile(next)).toBe(false);
      expect(await announced(workDir, ['after.png'])).toEqual(['after.png']);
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

    it("answers 404 for another user's session and spends none of its rate", async () => {
      const bob = await createRouteTestHarness(registerWithMultipart, { authUser: { username: 'bob', role: 'user' } });
      try {
        bob.ctx._session.workingDir = workDir;
        (bob.ctx._session as unknown as { owner?: string }).owner = 'alice';
        for (let i = 0; i < 35; i++) {
          expect((await upload(undefined, `b${i}.txt`, Buffer.from('x'), { h: bob })).statusCode).toBe(404);
        }
        expect(readdirSync(workDir)).toEqual([]);
        expect((await upload(undefined, 'alice.txt', Buffer.from('x'))).statusCode).toBe(200);
      } finally {
        await bob.app.close();
      }
    });
  });
});
