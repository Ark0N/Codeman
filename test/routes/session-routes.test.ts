/**
 * @fileoverview Tests for session route handlers.
 *
 * Uses app.inject() (Fastify's built-in test helper) — no real HTTP ports needed.
 * Port: N/A (app.inject doesn't open ports)
 *
 * These tests assert the UNIFORM response envelope (stable HTTP contract):
 *   success -> 2xx, { success: true, data: <payload> }
 *   error   -> 4xx/5xx, { success: false, error, errorCode }
 * The production server applies this via a preSerialization hook (server.ts).
 * The shared route harness doesn't install it, so we build a local harness here
 * that mirrors production: the same preSerialization envelope hook + the shared
 * route error handler, so assertions match the real wire format.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import fastifyMultipart from '@fastify/multipart';
import { dirname, extname, join } from 'node:path';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { registryFilePath, reloadCliRegistry } from '../../src/config/cli-registry/registry.js';
import fs, { mkdtemp, rm, mkdir, writeFile, readFile, readdir, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createMockRouteContext, type MockRouteContext } from '../mocks/index.js';
import { installRouteErrorHandler } from '../../src/web/route-error-handler.js';
import { ApiErrorCode, httpStatusForErrorCode } from '../../src/types.js';
import { GuardedInputBusyError, Session } from '../../src/session.js';
import { agentInbox } from '../../src/web/agent-inbox.js';

// Mock execFile so the send-key route's `tmux` invocation is observable (not run for real).
const { execFile } = vi.hoisted(() => ({ execFile: vi.fn() }));
// The real converter spawns a worker thread (TS worker file — not loadable
// under vitest); the conversion pipeline itself is covered by
// test/heic-jpeg-core.test.ts against the real heic-decode WASM.
const heicConvert = vi.hoisted(() => vi.fn(async () => Buffer.from('ffd8ffe000104a4649460001', 'hex')));
vi.mock('node:child_process', async (orig) => {
  const actual = await orig<typeof import('node:child_process')>();
  return { ...actual, execFile };
});
vi.mock('../../src/web/heic-jpeg-converter.js', () => ({ convertHeicToJpeg: heicConvert }));
// A tiny video cap so the streamed path's truncation branch is reachable in-process.
vi.mock('../../src/config/buffer-limits.js', async (orig) => ({
  ...(await orig<typeof import('../../src/config/buffer-limits.js')>()),
  MAX_PASTE_VIDEO_BYTES: 64,
}));

// In-memory remote store so remote-case tests can inject hosts/cases without real JSON files.
const remoteStore = vi.hoisted(() => ({
  hosts: [] as unknown[],
  cases: [] as unknown[],
  tmuxCheck: { ok: true, tmuxPath: '/usr/bin/tmux' } as { ok: boolean; tmuxPath?: string; error?: string },
}));
vi.mock('../../src/remote-hosts.js', async (orig) => {
  const actual = await orig<typeof import('../../src/remote-hosts.js')>();
  return {
    ...actual,
    readRemoteHosts: vi.fn(async () => remoteStore.hosts),
    readRemoteCases: vi.fn(async () => remoteStore.cases),
    // Stub the remote-tmux prereq probe so quick-start never shells out to ssh.
    checkRemoteTmuxAvailable: vi.fn(async () => remoteStore.tmuxCheck),
  };
});

// The remote scrollback read is an ssh round trip; the route only decides when to
// ask and what to do with the answer.
const remoteScrollback = vi.hoisted(() => vi.fn(async (): Promise<string | null> => null));
vi.mock('../../src/remote-pane-history.js', () => ({ fetchRemoteScrollback: remoteScrollback }));

// Bounded path probe: a live session's workspace can sit on a network mount that
// stopped answering, and the paste-image route probes it before the first disk
// touch (#516). Default is call-through so the real probe runs for the other
// routes here (create / quick-start); the paste-image tests drive the result via
// pathProbe.kind (reset to null right after, since it is process-wide).
const pathProbe = vi.hoisted(() => ({
  kind: null as import('../../src/utils/bounded-path-probe.js').PathProbeKind | null,
}));
vi.mock('../../src/utils/bounded-path-probe.js', async (orig) => {
  const actual = await orig<typeof import('../../src/utils/bounded-path-probe.js')>();
  return {
    ...actual,
    probePathKind: vi.fn((path: string, opts?: { pastCap?: boolean }) =>
      pathProbe.kind !== null ? Promise.resolve(pathProbe.kind) : actual.probePathKind(path, opts)
    ),
  };
});

import { registerSessionRoutes, _resetPasteRateBuckets } from '../../src/web/routes/session-routes.js';
import { RemoteWakeRegistry, REMOTE_WAKE_REQUEST_READY_TIMEOUT_MS } from '../../src/remote-wake.js';
import { resolveTerminalHistoryConfig } from '../../src/config/terminal-history.js';
import { describeUnknownPath, probePathKind } from '../../src/utils/bounded-path-probe.js';

interface LocalHarness {
  app: FastifyInstance;
  ctx: MockRouteContext;
}

// Wake-on-LAN seam: the production registry opens a real TCP connection to the host
// and can run a real wake command, so every route registered here gets a fake one
// (the same seam `test/routes/session-remote-wake.test.ts` uses). Default: the host
// answers, so nothing ever wakes.
const wakeProbe = vi.fn(async () => true);
const wakeCommandRun = vi.fn(async () => true);
const wakeWaitUntilReady = vi.fn(async () => true);
let wakeRegistry: RemoteWakeRegistry;

/**
 * Build a Fastify instance that mirrors production's uniform-envelope behavior
 * (server.ts preSerialization hook) so the test wire format matches the contract:
 * bare payloads become { success: true, data }, and { success:false } error
 * envelopes get the conventional HTTP status from their errorCode.
 */
async function createEnvelopeHarness(
  registerFn: (app: FastifyInstance, ctx: MockRouteContext) => void
): Promise<LocalHarness> {
  const app = Fastify({ logger: false });
  await app.register(fastifyCookie);
  await app.register(fastifyMultipart, {
    limits: { fileSize: 10 * 1024 * 1024, files: 1, fields: 4, parts: 5 },
  });

  const ctx = createMockRouteContext();
  registerFn(app, ctx);

  // Mirror production uniform response envelope (server.ts).
  app.addHook('preSerialization', (req, reply, payload: unknown, done) => {
    if (!req.url.startsWith('/api')) return done(null, payload);
    if (payload === null || typeof payload !== 'object') return done(null, payload);
    if (Buffer.isBuffer(payload) || typeof (payload as { pipe?: unknown }).pipe === 'function') {
      return done(null, payload);
    }
    const p = payload as { success?: unknown; errorCode?: unknown };
    if (p.success === false) {
      if (reply.statusCode === 200 && typeof p.errorCode === 'string') {
        reply.code(httpStatusForErrorCode(p.errorCode as ApiErrorCode));
      }
      return done(null, payload);
    }
    if (p.success === true) return done(null, payload);
    return done(null, { success: true, data: payload });
  });

  installRouteErrorHandler(app);
  await app.ready();

  return { app, ctx };
}

describe('session-routes', () => {
  let harness: LocalHarness;

  beforeEach(async () => {
    wakeProbe.mockReset().mockResolvedValue(true);
    wakeCommandRun.mockReset().mockResolvedValue(true);
    wakeWaitUntilReady.mockReset().mockResolvedValue(true);
    wakeRegistry = new RemoteWakeRegistry({
      probe: wakeProbe,
      wake: wakeCommandRun,
      waitUntilReady: wakeWaitUntilReady,
      delay: async () => {},
      log: () => {},
    });
    harness = await createEnvelopeHarness((app, ctx) => registerSessionRoutes(app, ctx, { remoteWake: wakeRegistry }));
    // Reset remote store so tests start with empty hosts/cases and a passing tmux probe
    remoteStore.hosts = [];
    remoteStore.cases = [];
    remoteStore.tmuxCheck = { ok: true, tmuxPath: '/usr/bin/tmux' };
  });

  afterEach(async () => {
    await harness.app.close();
  });

  // ========== POST /api/sessions/:id/send-key ==========

  describe('POST /api/sessions/:id/send-key', () => {
    it('refuses a tagged non-holder before dispatching a key', async () => {
      execFile.mockReset();
      harness.ctx.uiPriority.claim('admin', { tabId: 'tab-bbbb', label: '', viewport: 'mobile' });
      const res = await harness.app.inject({
        method: 'POST',
        url: '/api/sessions/test-session-1/send-key',
        headers: { 'x-codeman-tab': 'tab-aaaa' },
        payload: { key: 'S-Enter' },
      });
      expect(res.statusCode).toBe(409);
      expect(res.json().errorCode).toBe('NOT_PRIORITY_HOLDER');
      expect(execFile).not.toHaveBeenCalled();
      harness.ctx.uiPriority.dispose();
    });

    it('revalidates a send-key held behind a guarded lease', async () => {
      execFile.mockReset();
      harness.ctx.uiPriority.claim('admin', { tabId: 'tab-aaaa', label: '', viewport: 'desktop' });
      const queued = Promise.withResolvers<() => Promise<void>>();
      vi.spyOn(harness.ctx._session, 'performAuxiliaryInput').mockImplementation(async (operation) => {
        queued.resolve(operation);
        const run = await resumed.promise;
        await run();
      });
      const resumed = Promise.withResolvers<() => Promise<void>>();
      const response = harness.app.inject({
        method: 'POST',
        url: '/api/sessions/test-session-1/send-key',
        headers: { 'x-codeman-tab': 'tab-aaaa' },
        payload: { key: 'S-Enter' },
      });
      const result = response.then((res) => res);
      const operation = await queued.promise;
      harness.ctx.uiPriority.claim('admin', { tabId: 'tab-bbbb', label: '', viewport: 'mobile' });
      resumed.resolve(operation);
      expect((await result).statusCode).toBe(409);
      expect(execFile).not.toHaveBeenCalled();
      harness.ctx.uiPriority.dispose();
    });
    it('routes tmux send-keys through the dedicated Codeman socket (-L)', async () => {
      // Regression guard: bare `tmux` would hit the user's default server and never
      // find a session that lives only on the Codeman socket (#80 regression class).
      execFile.mockReset();
      execFile.mockImplementation((_bin: string, _argv: string[], _opts: unknown, cb: (e: Error | null) => void) =>
        cb(null)
      );

      const res = await harness.app.inject({
        method: 'POST',
        url: '/api/sessions/test-session-1/send-key',
        payload: { key: 'S-Enter' },
      });

      expect(res.statusCode).toBe(200);
      expect(execFile).toHaveBeenCalledTimes(1);
      const [bin, argv] = execFile.mock.calls[0];
      expect(bin).toBe('tmux');
      expect((argv as string[]).slice(0, 2)).toEqual(['-L', 'codeman']);
      expect(argv).toContain('send-keys');
      expect(argv).toContain('-H');
    });

    describe('newline chord comes from the CLI registry (capabilities.newline)', () => {
      const sentHex = async (mode: string, key: string): Promise<string[]> => {
        execFile.mockReset();
        execFile.mockImplementation((_bin: string, _argv: string[], _opts: unknown, cb: (e: Error | null) => void) =>
          cb(null)
        );
        const session = harness.ctx._session as unknown as { mode: string };
        const before = session.mode;
        session.mode = mode;
        try {
          const res = await harness.app.inject({
            method: 'POST',
            url: '/api/sessions/test-session-1/send-key',
            payload: { key },
          });
          expect(res.statusCode).toBe(200);
        } finally {
          session.mode = before;
        }
        const argv = execFile.mock.calls[0][1] as string[];
        return argv.slice(argv.indexOf('-H') + 3); // after "-H -t <pane>"
      };

      it('sends a line feed for Shift+Enter to a CLI that declares nothing', async () => {
        expect(await sentHex('claude', 'S-Enter')).toEqual(['0a']);
        expect(await sentHex('opencode', 'S-Enter')).toEqual(['0a']);
      });

      it('sends a line feed to Codex too: no stock CLI declares a chord', async () => {
        expect(await sentHex('codex', 'S-Enter')).toEqual(['0a']);
      });

      describe('a CLI that declares esc-enter (here via a user clis.json override of codex)', () => {
        beforeEach(() => {
          const file = registryFilePath();
          mkdirSync(dirname(file), { recursive: true });
          writeFileSync(
            file,
            JSON.stringify({ schemaVersion: 1, clis: { codex: { capabilities: { newline: 'esc-enter' } } } }),
            { mode: 0o600 }
          );
          reloadCliRegistry();
        });
        afterEach(() => {
          rmSync(registryFilePath(), { force: true });
          reloadCliRegistry();
        });

        it('sends Esc+Enter for Shift+Enter, and only to that CLI', async () => {
          expect(await sentHex('codex', 'S-Enter')).toEqual(['1b', '0d']);
          expect(await sentHex('claude', 'S-Enter')).toEqual(['0a']);
        });

        it('still sends a line feed for Ctrl+Enter', async () => {
          expect(await sentHex('codex', 'C-Enter')).toEqual(['0a']);
        });
      });

      it('always sends a line feed for Ctrl+Enter', async () => {
        expect(await sentHex('codex', 'C-Enter')).toEqual(['0a']);
        expect(await sentHex('claude', 'C-Enter')).toEqual(['0a']);
      });

      it('falls back to a line feed for a mode the registry does not know', async () => {
        expect(await sentHex('no-such-cli', 'S-Enter')).toEqual(['0a']);
      });
    });

    it('answers 409 CONFLICT, without an error log, when a guarded submit cannot hold the key', async () => {
      execFile.mockReset();
      const session = harness.ctx._session as unknown as {
        performAuxiliaryInput: (op: () => Promise<void>) => Promise<void>;
      };
      const original = session.performAuxiliaryInput;
      session.performAuxiliaryInput = async () => {
        throw new GuardedInputBusyError();
      };
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const res = await harness.app.inject({
          method: 'POST',
          url: '/api/sessions/test-session-1/send-key',
          payload: { key: 'S-Enter' },
        });
        expect(res.statusCode).toBe(409);
        expect(res.json()).toMatchObject({ success: false, errorCode: 'CONFLICT' });
        expect(res.json().error).toMatch(/guarded submit is in progress.*nothing was written/);
        expect(errors).not.toHaveBeenCalled();
        expect(execFile).not.toHaveBeenCalled();
      } finally {
        errors.mockRestore();
        session.performAuxiliaryInput = original;
      }
    });

    it('rejects keys outside the hex allowlist without invoking tmux', async () => {
      execFile.mockReset();
      const res = await harness.app.inject({
        method: 'POST',
        url: '/api/sessions/test-session-1/send-key',
        payload: { key: 'rm -rf' },
      });
      expect(JSON.parse(res.body).success).toBe(false);
      expect(execFile).not.toHaveBeenCalled();
    });
  });

  // ========== POST /api/sessions/:id/paste-image ==========

  describe('POST /api/sessions/:id/paste-image', () => {
    // Rate buckets are process-global; clear them so one test's uploads cannot
    // exhaust another's budget (the video bucket is only 3/min).
    beforeEach(() => _resetPasteRateBuckets());

    function imageUploadBody(boundary: string, filename: string, mimetype: string, imageBytes: Buffer): Buffer {
      return Buffer.concat([
        Buffer.from(
          `--${boundary}\r\n` +
            `Content-Disposition: form-data; name="image"; filename="${filename}"\r\n` +
            `Content-Type: ${mimetype}\r\n\r\n`
        ),
        imageBytes,
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]);
    }

    it('converts HEIC paste images to JPEG attachments when browser-side normalization falls back', async () => {
      const workDir = await mkdtemp(join(tmpdir(), 'codeman-heic-'));
      harness.ctx._session.workingDir = workDir;
      heicConvert.mockClear();

      const boundary = 'codeman-test-boundary';
      const heic = Buffer.from('00000034667479706865696300000000', 'hex');
      const res = await harness.app.inject({
        method: 'POST',
        url: `/api/sessions/${harness.ctx._sessionId}/paste-image`,
        headers: {
          host: 'codeman.test',
          origin: 'http://codeman.test',
          'content-type': `multipart/form-data; boundary=${boundary}`,
        },
        payload: imageUploadBody(boundary, 'IMG_4996.HEIC', 'image/heic', heic),
      });

      await rm(workDir, { recursive: true });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(true);
      expect(body.data.path).toMatch(/\/\.codeman-uploads\/paste-\d+-[a-f0-9]{8}\.jpg$/);
      expect(heicConvert).toHaveBeenCalledWith(heic);
    });

    it('converts mislabeled HEIC (declared image/jpeg, HEIF bytes — the MIUI/Android case) via magic sniff', async () => {
      const workDir = await mkdtemp(join(tmpdir(), 'codeman-heic-mislabel-'));
      harness.ctx._session.workingDir = workDir;
      heicConvert.mockClear();

      const boundary = 'codeman-test-boundary';
      // ftyp brand mif1 — HEIF bytes hiding under a JPEG filename + MIME.
      const heic = Buffer.from('000000346674797061696631000000006d69663168656963', 'hex');
      heic.write('mif1', 8, 'ascii'); // major brand
      const res = await harness.app.inject({
        method: 'POST',
        url: `/api/sessions/${harness.ctx._sessionId}/paste-image`,
        headers: {
          host: 'codeman.test',
          origin: 'http://codeman.test',
          'content-type': `multipart/form-data; boundary=${boundary}`,
        },
        payload: imageUploadBody(boundary, 'IMG_2001.jpg', 'image/jpeg', heic),
      });

      await rm(workDir, { recursive: true });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(true);
      expect(body.data.path).toMatch(/\/\.codeman-uploads\/paste-\d+-[a-f0-9]{8}\.jpg$/);
      expect(heicConvert).toHaveBeenCalledWith(heic);
    });

    const jpeg = Buffer.from('ffd8ffe000104a46494600010100', 'hex');
    const uploadImage = (name: string, mime: string, bytes: Buffer) =>
      harness.app.inject({
        method: 'POST',
        url: `/api/sessions/${harness.ctx._sessionId}/paste-image`,
        headers: {
          host: 'codeman.test',
          origin: 'http://codeman.test',
          'content-type': 'multipart/form-data; boundary=codeman-test-boundary',
        },
        payload: imageUploadBody('codeman-test-boundary', name, mime, bytes),
      });

    it('writes into .codeman-uploads with a self-ignoring .gitignore, written once and never over a file already there', async () => {
      const workDir = await mkdtemp(join(tmpdir(), 'codeman-uploads-'));
      harness.ctx._session.workingDir = workDir;
      try {
        const first = await uploadImage('shot.jpg', 'image/jpeg', jpeg);
        expect(first.statusCode).toBe(200);
        expect(JSON.parse(first.body).data.path).toMatch(/\/\.codeman-uploads\/paste-\d+-[a-f0-9]{8}\.jpg$/);
        expect(await readdir(workDir)).toEqual(['.codeman-uploads']);
        expect(await readFile(join(workDir, '.codeman-uploads', '.gitignore'), 'utf8')).toBe('*\n');

        await writeFile(join(workDir, '.codeman-uploads', '.gitignore'), 'theirs\n');
        expect((await uploadImage('shot.jpg', 'image/jpeg', jpeg)).statusCode).toBe(200);
        expect(await readFile(join(workDir, '.codeman-uploads', '.gitignore'), 'utf8')).toBe('theirs\n');
      } finally {
        await rm(workDir, { recursive: true });
      }
    });

    it('takes back an ignore file whose write failed, so the next upload writes a real one', async () => {
      const workDir = await mkdtemp(join(tmpdir(), 'codeman-uploads-'));
      harness.ctx._session.workingDir = workDir;
      const ignoreFile = join(workDir, '.codeman-uploads', '.gitignore');
      // The exclusive create succeeds and the two-byte write fails, as on a full disk.
      const spy = vi.spyOn(fs, 'writeFile').mockImplementationOnce(async (path) => {
        await writeFile(path as string, '');
        throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
      });
      try {
        expect((await uploadImage('shot.jpg', 'image/jpeg', jpeg)).statusCode).toBe(500);
        expect(existsSync(ignoreFile)).toBe(false);
        expect((await uploadImage('shot.jpg', 'image/jpeg', jpeg)).statusCode).toBe(200);
        expect(await readFile(ignoreFile, 'utf8')).toBe('*\n');
      } finally {
        spy.mockRestore();
        await rm(workDir, { recursive: true });
      }
    });

    it('refuses a planted symlink at .codeman-uploads and writes nothing through it', async () => {
      const workDir = await mkdtemp(join(tmpdir(), 'codeman-uploads-'));
      const elsewhere = await mkdtemp(join(tmpdir(), 'codeman-elsewhere-'));
      harness.ctx._session.workingDir = workDir;
      await symlink(elsewhere, join(workDir, '.codeman-uploads'));
      try {
        const res = await uploadImage('shot.jpg', 'image/jpeg', jpeg);
        expect(res.statusCode).toBe(403);
        expect(JSON.parse(res.body).error).toBe('.codeman-uploads is not a regular directory');
        expect(await readdir(elsewhere)).toEqual([]);
      } finally {
        await rm(workDir, { recursive: true });
        await rm(elsewhere, { recursive: true });
      }
    });

    it('refuses an upload for a remote session before touching disk', async () => {
      const workDir = await mkdtemp(join(tmpdir(), 'codeman-uploads-'));
      harness.ctx._session.workingDir = workDir;
      // A remote session's workingDir is the REMOTE path: a file written here is unreadable there.
      (harness.ctx._session as unknown as { remote: unknown }).remote = { hostId: 'gpu-box' };
      try {
        const res = await uploadImage('shot.jpg', 'image/jpeg', jpeg);
        expect(res.statusCode).toBe(400);
        expect(JSON.parse(res.body).error).toMatch(/remote/);
        expect(await readdir(workDir)).toEqual([]);
      } finally {
        (harness.ctx._session as unknown as { remote: unknown }).remote = undefined;
        await rm(workDir, { recursive: true });
      }
    });

    it('returns 415 with the error envelope when HEIC conversion fails', async () => {
      heicConvert.mockClear();
      heicConvert.mockRejectedValueOnce(new Error('HEIC dimensions 30000x30000 exceed the 64MP decode limit'));

      const boundary = 'codeman-test-boundary';
      const heic = Buffer.from('00000034667479706865696300000000', 'hex');
      const res = await harness.app.inject({
        method: 'POST',
        url: `/api/sessions/${harness.ctx._sessionId}/paste-image`,
        headers: {
          host: 'codeman.test',
          origin: 'http://codeman.test',
          'content-type': `multipart/form-data; boundary=${boundary}`,
        },
        payload: imageUploadBody(boundary, 'IMG_4997.HEIC', 'image/heic', heic),
      });

      expect(res.statusCode).toBe(415);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(false);
      expect(body.errorCode).toBe('INVALID_INPUT');
      expect(body.error).toMatch(/HEIC/);
    });

    it('rejects ftyp brands heic-decode cannot convert (e.g. heim) without invoking the converter', async () => {
      heicConvert.mockClear();

      const boundary = 'codeman-test-boundary';
      const heim = Buffer.from('00000034667479706865696d00000000', 'hex');
      const res = await harness.app.inject({
        method: 'POST',
        url: `/api/sessions/${harness.ctx._sessionId}/paste-image`,
        headers: {
          host: 'codeman.test',
          origin: 'http://codeman.test',
          'content-type': `multipart/form-data; boundary=${boundary}`,
        },
        payload: imageUploadBody(boundary, 'IMG_4998.HEIC', 'image/heic', heim),
      });

      expect(res.statusCode).toBe(415);
      expect(JSON.parse(res.body).success).toBe(false);
      expect(heicConvert).not.toHaveBeenCalled();
    });

    it('probes the session workspace past the stall cap before writing (#516)', async () => {
      const workDir = await mkdtemp(join(tmpdir(), 'codeman-uploads-'));
      harness.ctx._session.workingDir = workDir;
      try {
        // Clear right before the request so only THIS upload's call can satisfy the pin.
        vi.mocked(probePathKind).mockClear();
        const res = await upload('shot.jpg', 'image/jpeg', jpeg);
        expect(res.statusCode).toBe(200);
        expect(probePathKind).toHaveBeenCalledWith(workDir, { pastCap: true });
      } finally {
        await rm(workDir, { recursive: true });
      }
    });

    it('refuses with the describeUnknownPath message, and writes nothing, when the workspace does not answer', async () => {
      const workDir = await mkdtemp(join(tmpdir(), 'codeman-uploads-'));
      harness.ctx._session.workingDir = workDir;
      pathProbe.kind = 'unknown';
      try {
        const res = await upload('shot.jpg', 'image/jpeg', jpeg);
        expect(res.statusCode).toBe(422);
        const body = JSON.parse(res.body);
        expect(body.errorCode).toBe('OPERATION_FAILED');
        expect(body.error).toBe(describeUnknownPath('Workspace', workDir, { pastCap: true }));
        expect(await readdir(workDir)).toEqual([]);
      } finally {
        pathProbe.kind = null;
        await rm(workDir, { recursive: true });
      }
    });

    // `?kind=video`: the phone Attach button's camera-roll videos. Streamed to
    // disk under their own cap; without the flag the route stays image-only.
    const boundary = 'codeman-test-boundary';
    const movHeaders = {
      host: 'codeman.test',
      origin: 'http://codeman.test',
      'content-type': `multipart/form-data; boundary=${boundary}`,
    };
    // size + ftyp + "qt  " brand, as an iPhone writes it, padded past the 12-byte sniff.
    const qtMov = Buffer.concat([Buffer.from('0000001466747970717420200000000071742020', 'hex'), Buffer.alloc(20)]);

    it('streams a ?kind=video upload to .codeman-uploads under the video extension', async () => {
      const workDir = await mkdtemp(join(tmpdir(), 'codeman-video-'));
      harness.ctx._session.workingDir = workDir;
      const res = await harness.app.inject({
        method: 'POST',
        url: `/api/sessions/${harness.ctx._sessionId}/paste-image?kind=video`,
        headers: movHeaders,
        payload: imageUploadBody(boundary, 'IMG_0001.MOV', 'video/quicktime', qtMov),
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.data.path).toMatch(/\/\.codeman-uploads\/paste-\d+-[a-f0-9]{8}\.mov$/);
      expect(await readFile(body.data.path)).toEqual(qtMov);
      await rm(workDir, { recursive: true });
    });

    it('accepts the registry video containers across their magic families (m4v, webm, ogv)', async () => {
      // The admitted set is VIDEO_ATTACHMENT_EXTENSIONS (mp4/webm/mov/m4v/ogv); mov is
      // covered above. These three exercise the three sniff families: ISO BMFF (m4v),
      // EBML (webm) and Ogg (ogv). Three per session stays inside the 3/min video budget.
      const workDir = await mkdtemp(join(tmpdir(), 'codeman-video-'));
      harness.ctx._session.workingDir = workDir;
      const m4v = Buffer.concat([Buffer.from('00000018667479706d703432', 'hex'), Buffer.alloc(16)]); // ftyp mp42
      const webm = Buffer.concat([Buffer.from('1a45dfa3a3428681', 'hex'), Buffer.alloc(16)]); // EBML
      const ogv = Buffer.concat([Buffer.from('4f67675300020000', 'hex'), Buffer.alloc(16)]); // "OggS"
      for (const [name, mime, bytes, ext] of [
        ['VID_0001.m4v', 'video/x-m4v', m4v, '.m4v'],
        ['VID_0002.webm', 'video/webm', webm, '.webm'],
        ['VID_0003.ogv', '', ogv, '.ogv'], // no MIME type: the name's extension carries it
      ] as const) {
        const res = await harness.app.inject({
          method: 'POST',
          url: `/api/sessions/${harness.ctx._sessionId}/paste-image?kind=video`,
          headers: movHeaders,
          payload: imageUploadBody(boundary, name, mime || 'application/octet-stream', bytes),
        });
        expect(res.statusCode, name).toBe(200);
        expect(JSON.parse(res.body).data.filename.endsWith(ext), name).toBe(true);
      }
      await rm(workDir, { recursive: true });
    });

    it('refuses 3gp and mkv, which a phone camera roll does not produce and the viewer cannot play', async () => {
      const workDir = await mkdtemp(join(tmpdir(), 'codeman-video-'));
      harness.ctx._session.workingDir = workDir;
      const threeGp = Buffer.concat([Buffer.from('0000001866747970336770340000000033677034', 'hex'), Buffer.alloc(20)]);
      const mkv = Buffer.concat([Buffer.from('1a45dfa3a3428681', 'hex'), Buffer.alloc(24)]);
      for (const [name, mime, bytes] of [
        ['VID.3gp', 'video/3gpp', threeGp],
        ['VID.mkv', 'video/x-matroska', mkv],
      ] as const) {
        const res = await harness.app.inject({
          method: 'POST',
          url: `/api/sessions/${harness.ctx._sessionId}/paste-image?kind=video`,
          headers: movHeaders,
          payload: imageUploadBody(boundary, name, mime, bytes),
        });
        expect(res.statusCode, name).toBe(400);
        expect(JSON.parse(res.body).error, name).toMatch(/Unsupported video type/);
      }
      await rm(workDir, { recursive: true });
    });

    it('rejects a video without the flag, so the image path stays image-only', async () => {
      const res = await harness.app.inject({
        method: 'POST',
        url: `/api/sessions/${harness.ctx._sessionId}/paste-image`,
        headers: movHeaders,
        payload: imageUploadBody(boundary, 'IMG_0001.MOV', 'video/quicktime', qtMov),
      });
      // Named as a type the image path does not take: once the sniff fails, refused by name.
      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body).error).toMatch(/Unsupported file type: \.mov/);
    });

    it('refuses an image declared under ?kind=video, so nothing rides the video cap through memory', async () => {
      const res = await harness.app.inject({
        method: 'POST',
        url: `/api/sessions/${harness.ctx._sessionId}/paste-image?kind=video`,
        headers: movHeaders,
        payload: imageUploadBody(boundary, 'a.png', 'image/png', qtMov),
      });
      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body).error).toMatch(/Unsupported video type/);
    });

    it('unlinks a ?kind=video upload whose bytes are not a video container', async () => {
      const workDir = await mkdtemp(join(tmpdir(), 'codeman-video-'));
      harness.ctx._session.workingDir = workDir;
      const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(24)]);
      const res = await harness.app.inject({
        method: 'POST',
        url: `/api/sessions/${harness.ctx._sessionId}/paste-image?kind=video`,
        headers: movHeaders,
        payload: imageUploadBody(boundary, 'fake.mov', 'video/quicktime', png),
      });
      expect(res.statusCode).toBe(415);
      expect(await readdir(join(workDir, '.codeman-uploads'))).toEqual(['.gitignore']); // the folder's own ignore file, no upload
      await rm(workDir, { recursive: true });
    });

    it('leaves no partial file behind when a ?kind=video transfer ends early', async () => {
      const workDir = await mkdtemp(join(tmpdir(), 'codeman-video-'));
      harness.ctx._session.workingDir = workDir;
      // The body stops mid-part: no closing boundary ever arrives.
      const cut = imageUploadBody(boundary, 'IMG_0003.MOV', 'video/quicktime', qtMov).subarray(0, -12);
      const res = await harness.app.inject({
        method: 'POST',
        url: `/api/sessions/${harness.ctx._sessionId}/paste-image?kind=video`,
        headers: movHeaders,
        payload: cut,
      });
      expect(res.statusCode).toBeGreaterThanOrEqual(400); // "Premature close" out of the write loop
      expect(await readdir(join(workDir, '.codeman-uploads'))).toEqual(['.gitignore']); // the folder's own ignore file, no upload
      await rm(workDir, { recursive: true });
    });

    it('unlinks a ?kind=video upload over the video cap and answers 413', async () => {
      const workDir = await mkdtemp(join(tmpdir(), 'codeman-video-'));
      harness.ctx._session.workingDir = workDir;
      const big = Buffer.concat([qtMov, Buffer.alloc(200)]); // cap is mocked to 64 bytes
      const res = await harness.app.inject({
        method: 'POST',
        url: `/api/sessions/${harness.ctx._sessionId}/paste-image?kind=video`,
        headers: movHeaders,
        payload: imageUploadBody(boundary, 'IMG_0002.MOV', 'video/quicktime', big),
      });
      expect(res.statusCode).toBe(413);
      expect(JSON.parse(res.body).error).toMatch(/too large/);
      expect(await readdir(join(workDir, '.codeman-uploads'))).toEqual(['.gitignore']); // the folder's own ignore file, no upload
      await rm(workDir, { recursive: true });
    });

    it('judges a ?kind=video upload on its header, before the body has landed on disk', async () => {
      const workDir = await mkdtemp(join(tmpdir(), 'codeman-video-'));
      harness.ctx._session.workingDir = workDir;
      // Mislabeled AND over the (64-byte) cap: the header verdict comes first, so the
      // answer is 415, never the 413 that would mean the whole body was taken in.
      const big = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(200)]);
      const res = await harness.app.inject({
        method: 'POST',
        url: `/api/sessions/${harness.ctx._sessionId}/paste-image?kind=video`,
        headers: movHeaders,
        payload: imageUploadBody(boundary, 'fake.mov', 'video/quicktime', big),
      });
      expect(res.statusCode).toBe(415);
      expect(await readdir(join(workDir, '.codeman-uploads'))).toEqual(['.gitignore']); // the folder's own ignore file, no upload
      await rm(workDir, { recursive: true });
    });

    it('refuses an upload for a remote session before touching disk, video or image', async () => {
      const workDir = await mkdtemp(join(tmpdir(), 'codeman-video-'));
      harness.ctx._session.workingDir = workDir;
      // A remote session's workingDir is the REMOTE path: a file written here is unreadable there.
      (harness.ctx._session as unknown as { remote: unknown }).remote = { hostId: 'gpu-box' };
      for (const [url, name, mime, bytes] of [
        [`/api/sessions/${harness.ctx._sessionId}/paste-image?kind=video`, 'IMG_0001.MOV', 'video/quicktime', qtMov],
        [
          `/api/sessions/${harness.ctx._sessionId}/paste-image`,
          'shot.png',
          'image/png',
          Buffer.from('89504e470d0a1a0a00000000', 'hex'),
        ],
      ] as const) {
        const res = await harness.app.inject({
          method: 'POST',
          url,
          headers: movHeaders,
          payload: imageUploadBody(boundary, name, mime, bytes),
        });
        expect(res.statusCode).toBe(400);
        expect(JSON.parse(res.body).error).toMatch(/remote/);
      }
      (harness.ctx._session as unknown as { remote: unknown }).remote = undefined;
      expect(await readdir(workDir)).toEqual([]);
      await rm(workDir, { recursive: true });
    });

    it('keeps the image path on its own size cap: a valid image past the video cap is accepted without the flag', async () => {
      const workDir = await mkdtemp(join(tmpdir(), 'codeman-uploads-'));
      harness.ctx._session.workingDir = workDir;
      try {
        // A real PNG far larger than the mocked 64-byte video cap but well under the
        // harness's 10MB image cap. If the video path's per-call cap override leaked
        // onto the image path, @fastify/multipart would truncate this and the magic
        // check would fail; without ?kind=video it must be accepted whole.
        const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(4096)]);
        const res = await harness.app.inject({
          method: 'POST',
          url: `/api/sessions/${harness.ctx._sessionId}/paste-image`,
          headers: movHeaders,
          payload: imageUploadBody(boundary, 'shot.png', 'image/png', png),
        });
        expect(res.statusCode).toBe(200);
        const body = JSON.parse(res.body);
        expect(body.data.path).toMatch(/\/\.codeman-uploads\/paste-\d+-[a-f0-9]{8}\.png$/);
        expect(await readFile(body.data.path)).toEqual(png);
      } finally {
        await rm(workDir, { recursive: true });
      }
    });

    it('caps ?kind=video at 3 per minute per session, far below the image rate, on its own bucket', async () => {
      const workDir = await mkdtemp(join(tmpdir(), 'codeman-uploads-'));
      harness.ctx._session.workingDir = workDir;
      try {
        for (let i = 0; i < 3; i++) {
          const ok = await harness.app.inject({
            method: 'POST',
            url: `/api/sessions/${harness.ctx._sessionId}/paste-image?kind=video`,
            headers: movHeaders,
            payload: imageUploadBody(boundary, `IMG_000${i}.MOV`, 'video/quicktime', qtMov),
          });
          expect(ok.statusCode).toBe(200);
        }
        const limited = await harness.app.inject({
          method: 'POST',
          url: `/api/sessions/${harness.ctx._sessionId}/paste-image?kind=video`,
          headers: movHeaders,
          payload: imageUploadBody(boundary, 'IMG_0004.MOV', 'video/quicktime', qtMov),
        });
        expect(limited.statusCode).toBe(429);
        expect(JSON.parse(limited.body).error).toMatch(/3 video uploads\/min/);
        // The image bucket is independent, so an image still goes through.
        const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(24)]);
        const img = await harness.app.inject({
          method: 'POST',
          url: `/api/sessions/${harness.ctx._sessionId}/paste-image`,
          headers: movHeaders,
          payload: imageUploadBody(boundary, 'shot.png', 'image/png', png),
        });
        expect(img.statusCode).toBe(200);
      } finally {
        await rm(workDir, { recursive: true });
      }
    });

    // Documents: admitted by the name's extension, judged on the bytes, buffered
    // like an image, saved with a sanitized stem of the original name.
    const pdf = Buffer.concat([Buffer.from('%PDF-1.4\n%'), Buffer.alloc(16)]);
    const zip = Buffer.concat([Buffer.from('504b0304140000000800', 'hex'), Buffer.alloc(16)]);
    const upload = (name: string, mime: string, bytes: Buffer) =>
      harness.app.inject({
        method: 'POST',
        url: `/api/sessions/${harness.ctx._sessionId}/paste-image`,
        headers: movHeaders,
        payload: imageUploadBody(boundary, name, mime, bytes),
      });

    it('accepts a PDF, an OOXML document and a text file into .codeman-uploads with the name kept', async () => {
      const workDir = await mkdtemp(join(tmpdir(), 'codeman-doc-'));
      harness.ctx._session.workingDir = workDir;
      for (const [name, mime, bytes, saved] of [
        ['Q3 report.pdf', 'application/pdf', pdf, /\/\.codeman-uploads\/paste-\d+-[a-f0-9]{8}-Q3-report\.pdf$/],
        ['notes.docx', 'application/octet-stream', zip, /-notes\.docx$/], // no usable MIME: the name decides
        ['todo.md', 'text/markdown', Buffer.from('# héllo\n- [ ] one\n'), /-todo\.md$/],
        ['data.csv', 'application/octet-stream', Buffer.from('a,b\n1,2\n'), /-data\.csv$/],
        ['archive.zip', 'application/zip', zip, /-archive\.zip$/],
      ] as const) {
        const res = await upload(name, mime, bytes);
        expect(res.statusCode, name).toBe(200);
        const body = JSON.parse(res.body);
        expect(body.data.path, name).toMatch(saved);
        expect(await readFile(body.data.path), name).toEqual(bytes);
      }
      // The workspace-side convention: the dir ignores itself, the old dir is not created.
      expect(await readFile(join(workDir, '.codeman-uploads', '.gitignore'), 'utf8')).toBe('*\n');
      expect(await readdir(workDir)).toEqual(['.codeman-uploads']);
      await rm(workDir, { recursive: true });
    });

    it('keeps only [A-Za-z0-9._-] of the original stem, capped at 40 chars', async () => {
      const workDir = await mkdtemp(join(tmpdir(), 'codeman-doc-'));
      harness.ctx._session.workingDir = workDir;
      const res = await upload('../..\\ (final) ' + 'x'.repeat(60) + '.v2.PDF', 'application/pdf', pdf);
      expect(res.statusCode).toBe(200);
      const { filename } = JSON.parse(res.body).data;
      expect(filename).toMatch(/^paste-\d+-[a-f0-9]{8}-final-x{34}\.pdf$/);
      await rm(workDir, { recursive: true });
    });

    it('refuses a script or an HTML page by name, with a message that says so', async () => {
      const workDir = await mkdtemp(join(tmpdir(), 'codeman-doc-'));
      harness.ctx._session.workingDir = workDir;
      for (const [name, mime] of [
        ['run.sh', 'text/x-shellscript'],
        ['page.html', 'text/html'],
        ['app.py', 'text/x-python'],
      ] as const) {
        const res = await upload(name, mime, Buffer.from('#!/bin/sh\necho hi\n'));
        expect(res.statusCode, name).toBe(400);
        expect(JSON.parse(res.body).error, name).toMatch(/Unsupported file type/);
      }
      expect(await readdir(workDir)).toEqual([]);
      await rm(workDir, { recursive: true });
    });

    it('keeps the image path for an image MIME under a document name and for HEIC under a generic name', async () => {
      const workDir = await mkdtemp(join(tmpdir(), 'codeman-doc-'));
      harness.ctx._session.workingDir = workDir;
      heicConvert.mockClear();
      const gif = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(10)]);
      const heic = Buffer.from('00000034667479706865696300000000', 'hex');
      for (const [name, mime, bytes, ext] of [
        ['animation.txt', 'image/gif', gif, '.gif'], // the MIME type wins over the name, as on the client
        ['camera.pdf', 'image/heic', heic, '.jpg'],
        ['camera.bin', 'application/octet-stream', heic, '.jpg'], // sniffed, as it was before documents
      ] as const) {
        const res = await upload(name, mime, bytes);
        expect(res.statusCode, name).toBe(200);
        expect(JSON.parse(res.body).data.filename.endsWith(ext), name).toBe(true);
      }
      expect(heicConvert).toHaveBeenCalledTimes(2);
      await rm(workDir, { recursive: true });
    });

    it('logs why a text upload was refused without printing its bytes', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const secret = Buffer.from('token=SECRET\u0000');
        expect((await upload('notes.txt', 'text/plain', secret)).statusCode).toBe(415);
        const line = warn.mock.calls.map((c) => String(c[0])).find((l) => l.includes('declaredExt=.txt'));
        expect(line).toMatch(/reason=nul-byte/);
        expect(line).not.toContain(secret.toString('hex'));
        expect(line).not.toContain('SECRET');
      } finally {
        warn.mockRestore();
      }
    });

    it('refuses document bytes that do not match the declared type', async () => {
      const workDir = await mkdtemp(join(tmpdir(), 'codeman-doc-'));
      harness.ctx._session.workingDir = workDir;
      const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(24)]);
      for (const [name, bytes] of [
        ['fake.pdf', png], // PNG bytes under a PDF name
        ['fake.docx', pdf], // a PDF under an OOXML name
      ] as const) {
        const res = await upload(name, 'application/octet-stream', bytes);
        expect(res.statusCode, name).toBe(415);
        expect(JSON.parse(res.body).error, name).toBe(`File bytes do not match declared type ${extname(name)}`);
      }
      expect(await readdir(workDir)).toEqual([]);
      await rm(workDir, { recursive: true });
    });

    it('refuses non-UTF-8 text by naming the encoding, UTF-16 when a BOM says so', async () => {
      const workDir = await mkdtemp(join(tmpdir(), 'codeman-doc-'));
      harness.ctx._session.workingDir = workDir;
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const notUtf8 = (ext: string) => `This ${ext} file is not UTF-8 text; save it as UTF-8 and attach it again`;
      const utf16 = (ext: string) => `This ${ext} file is UTF-16 text, not UTF-8; save it as UTF-8 and attach it again`;
      try {
        for (const [name, bytes, error, reason] of [
          // Excel "Unicode Text" / Notepad "Unicode": UTF-16LE with its BOM.
          ['export.txt', Buffer.from('\ufeffa\tb\n', 'utf16le'), utf16('.txt'), 'utf16-bom'],
          ['export.csv', Buffer.from([0xfe, 0xff, 0x00, 0x61, 0x00, 0x0a]), utf16('.csv'), 'utf16-bom'], // UTF-16BE
          ['binary.txt', Buffer.from('hello\u0000world'), notUtf8('.txt'), 'nul-byte'], // NUL, no BOM
          ['latin1.csv', Buffer.from('a,René\n', 'latin1'), notUtf8('.csv'), 'not-utf8'], // Excel's default CSV
        ] as const) {
          warn.mockClear();
          const res = await upload(name, 'application/octet-stream', bytes);
          expect(res.statusCode, name).toBe(415);
          expect(JSON.parse(res.body).error, name).toBe(error);
          expect(String(warn.mock.calls[0]?.[0]), name).toMatch(
            new RegExp(`declaredExt=\\S+ size=\\d+ reason=${reason}$`)
          );
        }
      } finally {
        warn.mockRestore();
      }
      expect(await readdir(workDir)).toEqual([]);
      await rm(workDir, { recursive: true });
    });
  });

  // ========== GET /api/sessions ==========

  describe('GET /api/sessions', () => {
    it('returns session list when sessions exist', async () => {
      const res = await harness.app.inject({ method: 'GET', url: '/api/sessions' });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(Array.isArray(body.data)).toBe(true);
      expect(body.data).toHaveLength(1);
    });

    it('returns empty array when no sessions', async () => {
      harness.ctx.sessions.clear();
      const res = await harness.app.inject({ method: 'GET', url: '/api/sessions' });
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body).data).toEqual([]);
    });
  });

  // ========== GET /api/sessions/:id ==========

  describe('GET /api/sessions/:id', () => {
    it('returns session state for existing session', async () => {
      const res = await harness.app.inject({
        method: 'GET',
        url: `/api/sessions/${harness.ctx._sessionId}`,
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.data.id).toBe(harness.ctx._sessionId);
    });

    it('returns error for unknown session', async () => {
      const res = await harness.app.inject({
        method: 'GET',
        url: '/api/sessions/nonexistent',
      });
      expect(res.statusCode).toBe(404);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(false);
      expect(body.error).toBeDefined();
    });
  });

  // ========== DELETE /api/sessions/:id ==========

  describe('DELETE /api/sessions/:id', () => {
    it('deletes existing session', async () => {
      const res = await harness.app.inject({
        method: 'DELETE',
        url: `/api/sessions/${harness.ctx._sessionId}`,
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(true);
      expect(harness.ctx.cleanupSession).toHaveBeenCalledWith(harness.ctx._sessionId, true, 'user_delete');
    });

    it('returns error for unknown session', async () => {
      const res = await harness.app.inject({
        method: 'DELETE',
        url: '/api/sessions/nonexistent',
      });
      expect(res.statusCode).toBe(404);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(false);
    });

    it('removes a persisted-only session (not live) via the state store, without touching cleanupSession', async () => {
      vi.mocked(harness.ctx.store.getSession).mockReturnValueOnce({
        id: 'ghost-session',
        owner: undefined,
      } as never);
      const res = await harness.app.inject({
        method: 'DELETE',
        url: '/api/sessions/ghost-session',
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(true);
      expect(harness.ctx.store.demoteOrRemoveSession).toHaveBeenCalledWith('ghost-session');
      expect(harness.ctx.cleanupSession).not.toHaveBeenCalled();
      // Ark0N/Codeman#353 review: the persisted-only branch used to demote/remove
      // with no broadcast, so other open tabs kept showing the retired row until
      // their next unrelated fetch.
      expect(harness.ctx.broadcast).toHaveBeenCalledWith('session:deleted', { id: 'ghost-session' });
      // Its stored edit history (diffs can hold secrets) goes with the record.
      expect(harness.ctx.forgetEditHistory).toHaveBeenCalledWith('ghost-session');
    });

    it('keeps the edit history of a pinned persisted-only session whose record is only demoted', async () => {
      vi.mocked(harness.ctx.store.getSession).mockReturnValueOnce({ id: 'pinned-ghost', owner: undefined } as never);
      vi.mocked(harness.ctx.store.demoteOrRemoveSession).mockReturnValueOnce('preserved');
      const res = await harness.app.inject({ method: 'DELETE', url: '/api/sessions/pinned-ghost' });
      expect(res.statusCode).toBe(200);
      expect(harness.ctx.forgetEditHistory).not.toHaveBeenCalled();
    });

    it('a persisted-only delete drops the agent inbox the detach kept', async () => {
      // Detach (killMux=false) keeps the inbox; retiring the row afterwards is the delete.
      agentInbox.resetForTests();
      agentInbox.post('ghost-session', null, 'mail from before the detach');
      vi.mocked(harness.ctx.store.getSession).mockReturnValueOnce({ id: 'ghost-session', owner: undefined } as never);
      const res = await harness.app.inject({ method: 'DELETE', url: '/api/sessions/ghost-session' });
      expect(res.statusCode).toBe(200);
      expect(agentInbox.pendingCount('ghost-session')).toBe(0);
      agentInbox.resetForTests();
    });

    it('404s a persisted-only session id the state store does not recognize either', async () => {
      vi.mocked(harness.ctx.store.getSession).mockReturnValueOnce(null);
      const res = await harness.app.inject({
        method: 'DELETE',
        url: '/api/sessions/truly-nonexistent',
      });
      expect(res.statusCode).toBe(404);
      expect(harness.ctx.store.demoteOrRemoveSession).not.toHaveBeenCalled();
    });
  });

  // ========== DELETE /api/sessions (delete all) ==========

  describe('DELETE /api/sessions', () => {
    it('deletes all sessions', async () => {
      const res = await harness.app.inject({
        method: 'DELETE',
        url: '/api/sessions',
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(true);
      expect(body.data.killed).toBe(1);
      expect(harness.ctx.cleanupSession).toHaveBeenCalled();
    });
  });

  // ========== PUT /api/sessions/:id/name ==========

  describe('PUT /api/sessions/:id/name', () => {
    it('renames session', async () => {
      const res = await harness.app.inject({
        method: 'PUT',
        url: `/api/sessions/${harness.ctx._sessionId}/name`,
        payload: { name: 'new-name' },
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(true);
      expect(body.data.name).toBe('new-name');
      expect(harness.ctx.persistSessionState).toHaveBeenCalled();
      expect(harness.ctx.broadcast).toHaveBeenCalledWith('session:updated', expect.anything());
    });

    it('returns error for unknown session', async () => {
      const res = await harness.app.inject({
        method: 'PUT',
        url: '/api/sessions/nonexistent/name',
        payload: { name: 'test' },
      });
      expect(res.statusCode).toBe(404);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(false);
    });
  });

  // ========== PUT /api/sessions/:id/color ==========

  describe('PUT /api/sessions/:id/color', () => {
    it('sets session color', async () => {
      const res = await harness.app.inject({
        method: 'PUT',
        url: `/api/sessions/${harness.ctx._sessionId}/color`,
        payload: { color: 'blue' },
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(true);
      expect(body.data.color).toBe('blue');
    });

    it('rejects invalid color', async () => {
      const res = await harness.app.inject({
        method: 'PUT',
        url: `/api/sessions/${harness.ctx._sessionId}/color`,
        payload: { color: 'neon-rainbow' },
      });
      expect(res.statusCode).toBe(400);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(false);
    });
  });

  // ========== POST /api/sessions/:id/auto-resume ==========

  describe('POST /api/sessions/:id/auto-resume', () => {
    it('enables auto-resume on usage limit', async () => {
      const res = await harness.app.inject({
        method: 'POST',
        url: `/api/sessions/${harness.ctx._sessionId}/auto-resume`,
        payload: { enabled: true },
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(true);
      expect(body.data.autoResume.enabled).toBe(true);
      const session = harness.ctx.sessions.get(harness.ctx._sessionId)!;
      expect(session.setAutoResume).toHaveBeenCalledWith(true);
      expect(harness.ctx.persistSessionState).toHaveBeenCalled();
      expect(harness.ctx.broadcast).toHaveBeenCalledWith('session:updated', expect.anything());
    });

    it('disables auto-resume', async () => {
      const session = harness.ctx.sessions.get(harness.ctx._sessionId)!;
      session.autoResumeEnabled = true;
      const res = await harness.app.inject({
        method: 'POST',
        url: `/api/sessions/${harness.ctx._sessionId}/auto-resume`,
        payload: { enabled: false },
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.data.autoResume.enabled).toBe(false);
      expect(session.setAutoResume).toHaveBeenCalledWith(false);
    });

    it('rejects invalid body', async () => {
      const res = await harness.app.inject({
        method: 'POST',
        url: `/api/sessions/${harness.ctx._sessionId}/auto-resume`,
        payload: { enabled: 'yes' },
      });
      expect(res.statusCode).toBe(400);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(false);
      expect(body.errorCode).toBe(ApiErrorCode.INVALID_INPUT);
    });

    it('returns 404 for unknown session', async () => {
      const res = await harness.app.inject({
        method: 'POST',
        url: '/api/sessions/nonexistent/auto-resume',
        payload: { enabled: true },
      });
      expect(res.statusCode).toBe(404);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(false);
    });
  });

  // ========== POST /api/sessions/:id/input ==========

  describe('POST /api/sessions/:id/input', () => {
    it('sends input to session', async () => {
      const res = await harness.app.inject({
        method: 'POST',
        url: `/api/sessions/${harness.ctx._sessionId}/input`,
        payload: { input: 'hello' },
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(true);
    });

    it('returns error for unknown session', async () => {
      const res = await harness.app.inject({
        method: 'POST',
        url: '/api/sessions/nonexistent/input',
        payload: { input: 'hello' },
      });
      expect(res.statusCode).toBe(404);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(false);
    });

    it('rejects empty payload', async () => {
      const res = await harness.app.inject({
        method: 'POST',
        url: `/api/sessions/${harness.ctx._sessionId}/input`,
        payload: {},
      });
      expect(res.statusCode).toBe(400);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(false);
    });

    it('applies a tagged (clientId, seq) input exactly once on redelivery', async () => {
      const url = `/api/sessions/${harness.ctx._sessionId}/input`;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const session = harness.ctx.sessions.get(harness.ctx._sessionId) as any;
      session.writeBuffer.length = 0;

      const post = (payload: unknown) => harness.app.inject({ method: 'POST', url, payload });

      // First delivery of seq 1 — applied (200, written once).
      const first = await post({ input: 'prompt', seq: 1, clientId: 'cid-1' });
      expect(first.statusCode).toBe(200);

      // Redelivery of the SAME seq (client never saw the ACK) — still 200, but
      // must NOT write again.
      const dup = await post({ input: 'prompt', seq: 1, clientId: 'cid-1' });
      expect(dup.statusCode).toBe(200);

      // A genuinely new seq — applied.
      const next = await post({ input: '\r', seq: 2, clientId: 'cid-1' });
      expect(next.statusCode).toBe(200);

      expect(session.writeBuffer).toEqual(['prompt', '\r']);
    });

    it('refuses tagged input with 409 and gives the seq back while a guarded submit holds the input lease', async () => {
      const url = `/api/sessions/${harness.ctx._sessionId}/input`;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const session = harness.ctx.sessions.get(harness.ctx._sessionId) as any;
      session.writeBuffer.length = 0;
      const post = (payload: unknown) => harness.app.inject({ method: 'POST', url, payload });
      session.guardedInputHeld = true;
      for (const payload of [
        { input: 'tagged', seq: 7, clientId: 'cid-guard' },
        { input: 'prompt\r', useMux: true, seq: 1, clientId: 'cid-guard-mux' },
      ]) {
        const refused = await post(payload);
        expect(refused.statusCode, JSON.stringify(payload)).toBe(409);
        expect(refused.json()).toMatchObject({ success: false, errorCode: 'CONFLICT' });
        expect(refused.json().error).toMatch(/guarded submit is in progress.*nothing was written/);
      }
      expect(session.writeBuffer).toEqual([]);
      expect(session.heldGuardedInput).toEqual([]);
      // Once the lease is released the browser's retry of the same seq is applied, not
      // rejected as a duplicate.
      session.releaseGuardedLease();
      expect((await post({ input: 'tagged', seq: 7, clientId: 'cid-guard' })).statusCode).toBe(200);
      expect(session.writeBuffer).toEqual(['tagged']);
    });

    it('holds an untagged raw POST during a guarded submit and writes it once the lease is released', async () => {
      // The phone accessory keys and the Stop button's Ctrl+C are untagged, fire-and-forget
      // POSTs that never read the answer, so a 409 here silently lost the tap.
      const url = `/api/sessions/${harness.ctx._sessionId}/input`;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const session = harness.ctx.sessions.get(harness.ctx._sessionId) as any;
      session.writeBuffer.length = 0;
      session.guardedInputHeld = true;
      try {
        for (const input of ['\x03', '\x1b[A']) {
          const res = await harness.app.inject({ method: 'POST', url, payload: { input } });
          expect(res.statusCode, JSON.stringify(input)).toBe(200);
          expect(res.json()).toMatchObject({ success: true });
        }
        expect(session.writeBuffer).toEqual([]);
        session.releaseGuardedLease();
        expect(session.writeBuffer).toEqual(['\x03', '\x1b[A']);
      } finally {
        session.releaseGuardedLease();
      }
    });

    it('lets untagged mux input wait its own turn behind the lease instead of refusing it', async () => {
      const url = `/api/sessions/${harness.ctx._sessionId}/input`;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const session = harness.ctx.sessions.get(harness.ctx._sessionId) as any;
      session.writeBuffer.length = 0;
      const post = (payload: unknown) => harness.app.inject({ method: 'POST', url, payload });
      session.guardedInputHeld = true;
      try {
        // Fire-and-forget `useMux`: answered at once, written in its turn.
        expect((await post({ input: 'x', useMux: true })).statusCode).toBe(200);
        // A plain prompt's mux write is awaited, so it answers once written.
        const prompt = post({ input: 'prompt\r' });
        await vi.waitFor(() => expect(session.heldGuardedInput).toHaveLength(2));
        expect(session.writeBuffer).toEqual([]);
        session.releaseGuardedLease();
        expect((await prompt).statusCode).toBe(200);
        expect(session.writeBuffer).toEqual(['x', 'prompt\r']);
      } finally {
        session.releaseGuardedLease();
      }
    });

    it('refuses an untagged raw POST with 409 only when the hold queue is full', async () => {
      const url = `/api/sessions/${harness.ctx._sessionId}/input`;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const session = harness.ctx.sessions.get(harness.ctx._sessionId) as any;
      session.writeBuffer.length = 0;
      session.guardedInputHeld = true;
      session.holdForGuardedLease = () => 'full';
      try {
        const res = await harness.app.inject({ method: 'POST', url, payload: { input: '\x03' } });
        expect(res.statusCode).toBe(409);
        expect(res.json()).toMatchObject({ success: false, errorCode: 'CONFLICT' });
        expect(session.writeBuffer).toEqual([]);
      } finally {
        delete session.holdForGuardedLease;
        session.releaseGuardedLease();
      }
    });

    it('always applies untagged input (curl/legacy, no dedup)', async () => {
      const url = `/api/sessions/${harness.ctx._sessionId}/input`;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const session = harness.ctx.sessions.get(harness.ctx._sessionId) as any;
      session.writeBuffer.length = 0;

      const post = () => harness.app.inject({ method: 'POST', url, payload: { input: 'x' } });
      await post();
      await post();
      // No seq/clientId ⇒ no dedup ⇒ both writes land.
      expect(session.writeBuffer).toEqual(['x', 'x']);
    });
  });

  // ========== POST /api/sessions/:id/resize ==========

  describe('POST /api/sessions/:id/resize', () => {
    it('refuses a tagged non-holder and makes holder geometry authoritative', async () => {
      const priority = harness.ctx.uiPriority;
      priority.claim('admin', { tabId: 'tab-bbbb', label: '', viewport: 'mobile' });
      const denied = await harness.app.inject({
        method: 'POST',
        url: '/api/sessions/test-session-1/resize',
        headers: { 'x-codeman-tab': 'tab-aaaa' },
        payload: { cols: 50, rows: 20, viewportType: 'mobile' },
      });
      expect(denied.statusCode).toBe(409);
      expect(denied.json().errorCode).toBe('NOT_PRIORITY_HOLDER');
      expect(harness.ctx._session.resize).not.toHaveBeenCalled();
      const accepted = await harness.app.inject({
        method: 'POST',
        url: '/api/sessions/test-session-1/resize',
        headers: { 'x-codeman-tab': 'tab-bbbb' },
        payload: { cols: 50, rows: 20, viewportType: 'mobile' },
      });
      expect(accepted.statusCode).toBe(200);
      expect(harness.ctx._session.resize).toHaveBeenCalledWith(50, 20, {
        viewportType: 'mobile',
        force: undefined,
        authoritative: true,
        valid: expect.any(Function),
      });
      priority.dispose();
    });
    it('resizes session terminal', async () => {
      const res = await harness.app.inject({
        method: 'POST',
        url: `/api/sessions/${harness.ctx._sessionId}/resize`,
        payload: { cols: 120, rows: 40 },
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(true);
      expect(harness.ctx._session.resize).toHaveBeenCalledWith(120, 40, { viewportType: undefined, force: undefined });
    });

    it('passes viewport type through for resize arbitration', async () => {
      const res = await harness.app.inject({
        method: 'POST',
        url: `/api/sessions/${harness.ctx._sessionId}/resize`,
        payload: { cols: 48, rows: 28, viewportType: 'mobile' },
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(true);
      expect(harness.ctx._session.resize).toHaveBeenCalledWith(48, 28, { viewportType: 'mobile', force: undefined });
    });

    it('passes force resize through for redraw requests', async () => {
      const res = await harness.app.inject({
        method: 'POST',
        url: `/api/sessions/${harness.ctx._sessionId}/resize`,
        payload: { cols: 120, rows: 40, force: true },
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(true);
      expect(harness.ctx._session.resize).toHaveBeenCalledWith(120, 40, { viewportType: undefined, force: true });
    });

    it('rejects cols exceeding max (500)', async () => {
      const res = await harness.app.inject({
        method: 'POST',
        url: `/api/sessions/${harness.ctx._sessionId}/resize`,
        payload: { cols: 501, rows: 24 },
      });
      expect(res.statusCode).toBe(400);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(false);
    });

    it('rejects rows exceeding max (200)', async () => {
      const res = await harness.app.inject({
        method: 'POST',
        url: `/api/sessions/${harness.ctx._sessionId}/resize`,
        payload: { cols: 80, rows: 201 },
      });
      expect(res.statusCode).toBe(400);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(false);
    });

    it('rejects zero dimensions', async () => {
      const res = await harness.app.inject({
        method: 'POST',
        url: `/api/sessions/${harness.ctx._sessionId}/resize`,
        payload: { cols: 0, rows: 24 },
      });
      expect(res.statusCode).toBe(400);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(false);
    });
  });

  // ========== GET /api/sessions/:id/terminal ==========

  describe('GET /api/sessions/:id/terminal', () => {
    it('returns terminal buffer', async () => {
      harness.ctx._session.terminalBuffer = 'hello world';
      const res = await harness.app.inject({
        method: 'GET',
        url: `/api/sessions/${harness.ctx._sessionId}/terminal`,
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.data.terminalBuffer).toBeDefined();
    });

    // ── #258: a single `truncated` boolean could not distinguish "we tailed for
    // speed, the rest is still there" from "the oldest bytes are gone". The UI
    // needs that difference to know whether offering "Load full history" is a
    // promise it can keep.
    describe('truncation reason (#258)', () => {
      const lines = (n: number) => Array.from({ length: n }, (_, i) => `history line ${i}`).join('\n');

      beforeEach(() => {
        (harness.ctx.mux as { captureActivePaneBuffer?: unknown }).captureActivePaneBuffer = vi.fn(() => null);
        harness.ctx._session.mode = 'shell';
      });

      it('reports no reason when nothing was cut', async () => {
        harness.ctx._session.terminalBuffer = 'short buffer';
        const res = await harness.app.inject({
          method: 'GET',
          url: `/api/sessions/${harness.ctx._sessionId}/terminal`,
        });
        const body = JSON.parse(res.body);
        expect(body.data.truncated).toBe(false);
        expect(body.data.truncationReason).toBeNull();
        expect(body.data.retainedBytes).toBe(body.data.terminalBuffer.length);
      });

      it("reports 'tail' for an intentional partial replay", async () => {
        harness.ctx._session.terminalBuffer = lines(4000);
        const res = await harness.app.inject({
          method: 'GET',
          url: `/api/sessions/${harness.ctx._sessionId}/terminal?tail=500`,
        });
        const body = JSON.parse(res.body);
        expect(body.data.truncated).toBe(true);
        expect(body.data.truncationReason).toBe('tail');
        // fullSize describes what existed, retainedBytes what was sent.
        expect(body.data.retainedBytes).toBeLessThan(body.data.fullSize);
      });

      it("reports 'capped' when the byte ceiling dropped the oldest output", async () => {
        harness.ctx.getTerminalHistoryConfig = vi.fn(async () => ({
          ...resolveTerminalHistoryConfig({}),
          terminalBufferMaxBytes: 2000,
        }));
        harness.ctx._session.terminalBuffer = lines(4000);

        const res = await harness.app.inject({
          method: 'GET',
          url: `/api/sessions/${harness.ctx._sessionId}/terminal`,
        });
        const body = JSON.parse(res.body);
        expect(body.data.truncated).toBe(true);
        expect(body.data.truncationReason).toBe('capped');
      });

      it("keeps 'capped' when a tail cut lands on top of it", async () => {
        // Both sites fire. 'capped' is the stronger statement (bytes are gone),
        // so a subsequent tail must not downgrade it to the recoverable reason.
        harness.ctx.getTerminalHistoryConfig = vi.fn(async () => ({
          ...resolveTerminalHistoryConfig({}),
          terminalBufferMaxBytes: 2000,
        }));
        harness.ctx._session.terminalBuffer = lines(4000);

        const res = await harness.app.inject({
          method: 'GET',
          url: `/api/sessions/${harness.ctx._sessionId}/terminal?tail=500`,
        });
        const body = JSON.parse(res.body);
        expect(body.data.truncationReason).toBe('capped');
      });
    });

    it('does not strip VPA-like shell scrollback as Ink redraw bloat', async () => {
      const shellHistory = Array.from(
        { length: 3000 },
        (_, index) => `SHELL_SCROLLBACK_${String(index + 1).padStart(6, '0')} payload payload payload \x1b[1d`
      ).join('\n');
      harness.ctx._session.terminalBuffer = shellHistory;
      harness.ctx._session.mode = 'shell';
      (harness.ctx.mux as { captureActivePaneBuffer?: unknown }).captureActivePaneBuffer = vi.fn(() => null);

      const res = await harness.app.inject({
        method: 'GET',
        url: `/api/sessions/${harness.ctx._sessionId}/terminal`,
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.data.terminalBuffer).toContain('SHELL_SCROLLBACK_000001');
      expect(body.data.terminalBuffer).toContain('SHELL_SCROLLBACK_003000');
    });

    it('preserves accumulated history before the live mux pane snapshot for Codex TUI replay', async () => {
      harness.ctx._session.terminalBuffer = 'hello world\nlater accumulated history';
      harness.ctx._session.mode = 'codex';
      (harness.ctx.mux as { captureActivePaneBuffer?: unknown }).captureActivePaneBuffer = vi.fn(
        () => 'visible tmux pane only\n› current prompt'
      );

      const res = await harness.app.inject({
        method: 'GET',
        url: `/api/sessions/${harness.ctx._sessionId}/terminal`,
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.data.terminalBuffer).toContain('hello world');
      expect(body.data.terminalBuffer).toContain('later accumulated history');
      expect(body.data.terminalBuffer).toContain('\x1b[H\x1b[2Jvisible tmux pane only');
      expect(body.data.terminalBuffer.indexOf('hello world')).toBeLessThan(
        body.data.terminalBuffer.indexOf('visible tmux pane only')
      );
      // No ?full=1 → visible-frame capture (no fullHistory opts).
      expect(harness.ctx.mux.captureActivePaneBuffer).toHaveBeenCalledWith(
        harness.ctx._session.muxName,
        expect.not.objectContaining({ fullHistory: true })
      );
    });

    // ── The geometry a capture was taken at ──
    //
    // A visible-frame capture repaints each row at an absolute position
    // (`\x1b[<row>;1H`). A terminal with fewer rows than the pane clamps every
    // address past its own height onto its last line, so the overflow rows
    // overwrite each other and the rows they land on are lost. The client can
    // only notice that if the response says what height the frame was built
    // for, which is what captureRows/captureCols carry.

    it('reports the geometry the capture was really taken at', async () => {
      harness.ctx._session.terminalBuffer = '';
      (harness.ctx.mux as { captureActivePaneBuffer?: unknown }).captureActivePaneBuffer = vi.fn(
        (_name: string, opts?: { capturedGeometry?: { cols: number; rows: number } }) => {
          // Stand in for TmuxManager, which fills this from the pane itself.
          if (opts) opts.capturedGeometry = { cols: 100, rows: 50 };
          return 'visible frame';
        }
      );

      const res = await harness.app.inject({
        method: 'GET',
        url: `/api/sessions/${harness.ctx._sessionId}/terminal`,
      });

      const body = JSON.parse(res.body);
      expect(body.data.source).toBe('mux-visible');
      expect(body.data.captureCols).toBe(100);
      expect(body.data.captureRows).toBe(50);
    });

    it('omits the geometry when the capture reports none', async () => {
      // The cursor query can fail, and a byte-history response never captures
      // at all. Neither frame was positioned, so neither can be damaged by a
      // terminal of the wrong size. Naming the session's own PTY size here
      // would describe a geometry no frame was built for, and the client would
      // read it as a mismatch worth replaying for.
      harness.ctx._session.terminalBuffer = 'byte history only';
      (harness.ctx.mux as { captureActivePaneBuffer?: unknown }).captureActivePaneBuffer = vi.fn(() => null);

      const res = await harness.app.inject({
        method: 'GET',
        url: `/api/sessions/${harness.ctx._sessionId}/terminal`,
      });

      const body = JSON.parse(res.body);
      expect(body.data.source).toBe('history');
      expect(body.data.captureCols).toBeUndefined();
      expect(body.data.captureRows).toBeUndefined();
    });

    it('omits the geometry when the capture reported a size but returned nothing', async () => {
      // A capture can report geometry and still hand back no frame. The
      // full-history path writes `capturedGeometry` from the cursor query, then
      // returns '' for a pane holding nothing visible, which drops the source
      // to `history` with the geometry already recorded. Reporting it there
      // would name a size for a body that is the byte stream.
      harness.ctx._session.terminalBuffer = 'byte history only';
      (harness.ctx.mux as { captureActivePaneBuffer?: unknown }).captureActivePaneBuffer = vi.fn(
        (_name: string, opts?: { capturedGeometry?: { cols: number; rows: number } }) => {
          if (opts) opts.capturedGeometry = { cols: 100, rows: 50 };
          return '';
        }
      );

      const res = await harness.app.inject({
        method: 'GET',
        url: `/api/sessions/${harness.ctx._sessionId}/terminal?full=1`,
      });

      const body = JSON.parse(res.body);
      expect(body.data.source).toBe('history');
      expect(body.data.captureCols).toBeUndefined();
      expect(body.data.captureRows).toBeUndefined();
    });

    it('reports how many scrollback rows tmux holds for the captured pane', async () => {
      // `truncated` measures the byte stream; this is what a `full=1` pull can
      // return. 0 (a fullscreen CLI in the alternate screen) is the case where
      // the client must not offer to load the rest.
      harness.ctx._session.terminalBuffer = 'x'.repeat(4096);
      (harness.ctx.mux as { captureActivePaneBuffer?: unknown }).captureActivePaneBuffer = vi.fn(
        (
          _name: string,
          opts?: { capturedGeometry?: { cols: number; rows: number }; capturedHistoryLines?: number }
        ) => {
          if (opts) {
            opts.capturedGeometry = { cols: 100, rows: 50 };
            opts.capturedHistoryLines = 0;
          }
          return 'visible frame';
        }
      );

      const res = await harness.app.inject({
        method: 'GET',
        url: `/api/sessions/${harness.ctx._sessionId}/terminal?tail=1024`,
      });

      const body = JSON.parse(res.body);
      expect(body.data.truncated).toBe(true);
      expect(body.data.paneHistoryLines).toBe(0);
    });

    it("omits paneHistoryLines for a remote session, whose local pane's 0 is not the remote history", async () => {
      // The local pane hosts the remote tmux client in the alternate screen, so it
      // reports 0, while full=1 reads the real scrollback from the remote tmux.
      const session = harness.ctx._session as unknown as { remote?: unknown };
      session.remote = { hostId: 'h1', label: 'proxx', host: 'proxx.lan', username: 'tim', remotePath: '/home/tim' };
      harness.ctx._session.terminalBuffer = 'x'.repeat(4096);
      (harness.ctx.mux as { captureActivePaneBuffer?: unknown }).captureActivePaneBuffer = vi.fn(
        (_name: string, opts?: { capturedHistoryLines?: number }) => {
          if (opts) opts.capturedHistoryLines = 0;
          return 'visible frame';
        }
      );
      try {
        const res = await harness.app.inject({
          method: 'GET',
          url: `/api/sessions/${harness.ctx._sessionId}/terminal?tail=1024`,
        });
        const body = JSON.parse(res.body);
        expect(body.data.truncated).toBe(true);
        expect(body.data.paneHistoryLines).toBeUndefined();
      } finally {
        session.remote = undefined;
      }
    });

    it('omits paneHistoryLines when the body is the byte history, not a capture', async () => {
      harness.ctx._session.terminalBuffer = 'byte history only';
      (harness.ctx.mux as { captureActivePaneBuffer?: unknown }).captureActivePaneBuffer = vi.fn(
        (_name: string, opts?: { capturedHistoryLines?: number }) => {
          if (opts) opts.capturedHistoryLines = 12;
          return null;
        }
      );

      const res = await harness.app.inject({
        method: 'GET',
        url: `/api/sessions/${harness.ctx._sessionId}/terminal`,
      });

      const body = JSON.parse(res.body);
      expect(body.data.source).toBe('history');
      expect(body.data.paneHistoryLines).toBeUndefined();
    });

    // ── COD-47: full tmux scrollback replay on full page reload ──
    it('full reload (?full=1) requests full tmux history and replays boundary markers', async () => {
      // A realistic scrollback-length capture: ~5000 lines, well past one screen.
      const firstLine = 'SCROLLBACK_FIRST_LINE_0001';
      const lastLine = 'SCROLLBACK_LAST_LINE_5000';
      const lines: string[] = [firstLine];
      for (let i = 2; i <= 4999; i++) {
        lines.push(`scrollback line ${String(i).padStart(4, '0')} lorem ipsum payload`);
      }
      lines.push(lastLine);
      const fullHistoryCapture = lines.join('\n');

      harness.ctx._session.mode = 'shell';
      harness.ctx._session.terminalBuffer = '';
      const captureSpy = vi.fn((_name: string, opts?: { fullHistory?: boolean }) =>
        opts?.fullHistory ? fullHistoryCapture : 'only the visible frame'
      );
      (harness.ctx.mux as { captureActivePaneBuffer?: unknown }).captureActivePaneBuffer = captureSpy;

      const res = await harness.app.inject({
        method: 'GET',
        url: `/api/sessions/${harness.ctx._sessionId}/terminal?full=1`,
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      // Full reload asked tmux for the entire scrollback, with the configured
      // capture bounds (history-line limit + byte cap for exec maxBuffer).
      expect(captureSpy).toHaveBeenCalledWith(
        harness.ctx._session.muxName,
        expect.objectContaining({
          fullHistory: true,
          historyLimitLines: expect.any(Number),
          maxCaptureBytes: expect.any(Number),
        })
      );
      // Both boundary markers survived the capture → route pipeline.
      expect(body.data.terminalBuffer).toContain(firstLine);
      expect(body.data.terminalBuffer).toContain(lastLine);
      expect(body.data.source).toBe('mux-full-history');
      expect(typeof body.data.fullSize).toBe('number');
      expect(res.headers['server-timing']).toMatch(/^capture;dur=\d+\.\d, prepare;dur=\d+\.\d, total;dur=\d+\.\d$/);
    });

    it('full reload with a tail (?full=1&tail=) cuts the full capture to its newest bytes, cursor restore intact', async () => {
      // A Shell scroll-to-top asks for exactly this (`_maybeRefetchFullHistory`):
      // tmux's whole scrollback, bounded to the tab-switch tail size. The client
      // relies on all three answers below, so a refactor that dropped the tail on
      // a full capture (an unbounded pull from an ordinary scroll) or cut off the
      // closing cursor move (a caret parked below the prompt) must fail here.
      const tail = 1024 * 1024;
      const oldestMarker = 'BOUNDED_OLDEST_LINE_00001';
      const newestMarker = 'BOUNDED_NEWEST_LINE_40000';
      const rows: string[] = [oldestMarker];
      for (let i = 2; i < 40_000; i++) rows.push(`shell history line ${String(i).padStart(5, '0')} lorem ipsum`);
      rows.push(newestMarker);
      // What formatCursorRestore appends: up from the last row, then the column.
      const cursorRestore = '\x1b[3A\r\x1b[2C';
      const fullHistoryCapture = `${rows.join('\r\n')}${cursorRestore}`;
      expect(fullHistoryCapture.length).toBeGreaterThan(tail);

      harness.ctx._session.mode = 'shell';
      harness.ctx._session.terminalBuffer = '';
      const captureSpy = vi.fn((_name: string, opts?: { fullHistory?: boolean }) =>
        opts?.fullHistory ? fullHistoryCapture : 'only the visible frame'
      );
      (harness.ctx.mux as { captureActivePaneBuffer?: unknown }).captureActivePaneBuffer = captureSpy;

      const res = await harness.app.inject({
        method: 'GET',
        url: `/api/sessions/${harness.ctx._sessionId}/terminal?full=1&tail=${tail}`,
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      // Still the scrollback, not the visible frame a plain `?tail=` gets.
      expect(captureSpy).toHaveBeenCalledWith(
        harness.ctx._session.muxName,
        expect.objectContaining({ fullHistory: true })
      );
      expect(body.data.source).toBe('mux-full-history');
      // Recoverable, not 'capped': Load full history can still bring the rest back.
      expect(body.data.truncated).toBe(true);
      expect(body.data.truncationReason).toBe('tail');
      expect(body.data.fullSize).toBe(fullHistoryCapture.length);
      expect(body.data.terminalBuffer.length).toBeLessThanOrEqual(tail);
      expect(body.data.terminalBuffer).toContain(newestMarker);
      expect(body.data.terminalBuffer).not.toContain(oldestMarker);
      expect(body.data.terminalBuffer.endsWith(`${newestMarker}${cursorRestore}`)).toBe(true);
    });

    it('`lines=` bounds the history a full capture reads, clamped to the configured limit', async () => {
      // Grid tiles send it (TerminalTile._historyLinesQuery): without it a full
      // capture reads the whole history limit synchronously, and `tail` cuts it
      // only afterwards. Absent or malformed, the limit itself, as before.
      const limit = (await harness.ctx.getTerminalHistoryConfig()).tmuxHistoryLimit;
      harness.ctx._session.mode = 'claude';
      const captureSpy = vi.fn((_name: string, _opts?: { historyLimitLines?: number }) => 'captured frame');
      (harness.ctx.mux as { captureActivePaneBuffer?: unknown }).captureActivePaneBuffer = captureSpy;
      const linesFor = async (query: string) => {
        captureSpy.mockClear();
        await harness.app.inject({ method: 'GET', url: `/api/sessions/${harness.ctx._sessionId}/terminal?${query}` });
        return captureSpy.mock.calls[0]?.[1]?.historyLimitLines;
      };

      expect(await linesFor(`full=1&tail=${1024 * 1024}&lines=10040`)).toBe(10040);
      expect(await linesFor('full=1&lines=1')).toBe(1);
      expect(await linesFor('full=1')).toBe(limit);
      expect(await linesFor(`full=1&lines=${limit + 5}`)).toBe(limit);
      for (const bad of ['0', '-5', 'abc', '1.5', '', '1e4', '9999999999']) {
        expect(await linesFor(`full=1&lines=${bad}`), `lines=${bad}`).toBe(limit);
      }
    });

    it("a remote session's full capture takes its scrollback from the remote tmux", async () => {
      const remote = { hostId: 'h1', label: 'proxx', host: 'proxx.lan', username: 'tim', remotePath: '/home/tim' };
      (harness.ctx._session as unknown as { remote?: unknown }).remote = remote;
      harness.ctx._session.mode = 'shell';
      const captureSpy = vi.fn((_name: string, _opts?: { scrollbackOverride?: string }) => 'captured frame');
      (harness.ctx.mux as { captureActivePaneBuffer?: unknown }).captureActivePaneBuffer = captureSpy;
      const load = async (query: string) => {
        captureSpy.mockClear();
        remoteScrollback.mockClear();
        await harness.app.inject({ method: 'GET', url: `/api/sessions/${harness.ctx._sessionId}/terminal?${query}` });
        return captureSpy.mock.calls[0]?.[1];
      };

      remoteScrollback.mockResolvedValueOnce({
        scrollback: 'remote line 1\nremote line 2\n',
        screen: 'remote screen\n',
      });
      const opts = await load('full=1&lines=500');
      expect(remoteScrollback).toHaveBeenCalledWith(remote, harness.ctx._sessionId, 500, expect.any(Number));
      expect(opts).toEqual(
        expect.objectContaining({
          fullHistory: true,
          historyLimitLines: 500,
          scrollbackOverride: 'remote line 1\nremote line 2\n',
          scrollbackOverrideScreen: 'remote screen\n',
        })
      );

      // Unreachable host / back-off: the local capture, unchanged.
      remoteScrollback.mockResolvedValueOnce(null);
      expect(await load('full=1&lines=500')).not.toHaveProperty('scrollbackOverride');

      // A visible-frame load reads no history, so it never asks the remote.
      await load(`tail=${1024 * 1024}`);
      expect(remoteScrollback).not.toHaveBeenCalled();

      // A local session never asks either.
      (harness.ctx._session as unknown as { remote?: unknown }).remote = undefined;
      await load('full=1');
      expect(remoteScrollback).not.toHaveBeenCalled();
    });

    it('`lines=` leaves a visible-frame capture (no full=1) exactly as it was', async () => {
      harness.ctx._session.mode = 'shell';
      const captureSpy = vi.fn(() => 'only the visible frame');
      (harness.ctx.mux as { captureActivePaneBuffer?: unknown }).captureActivePaneBuffer = captureSpy;
      await harness.app.inject({
        method: 'GET',
        url: `/api/sessions/${harness.ctx._sessionId}/terminal?tail=${1024 * 1024}&lines=500`,
      });
      expect(captureSpy).toHaveBeenCalledWith(harness.ctx._session.muxName, {});
    });

    // A shell's tab-select load reads a `lines=` window SMALLER than xterm's
    // scrollback, so a cut there is real: the client must hear that tmux holds
    // more, or it treats the window as the whole history and scroll-to-top
    // stops offering the rest. tmux reports its history depth on the capture.
    it('reports a `lines=` cut of tmux history as a recoverable tail truncation', async () => {
      harness.ctx._session.mode = 'shell';
      const lineCountFor = async (lines: number, historySize: number | undefined) => {
        (harness.ctx.mux as { captureActivePaneBuffer?: unknown }).captureActivePaneBuffer = vi.fn(
          (_name: string, opts?: { capturedHistoryLines?: number }) => {
            if (opts && historySize !== undefined) opts.capturedHistoryLines = historySize;
            return 'captured rows\r\nlast row';
          }
        );
        const res = await harness.app.inject({
          method: 'GET',
          url: `/api/sessions/${harness.ctx._sessionId}/terminal?full=1&tail=${1024 * 1024}&lines=${lines}`,
        });
        const data = JSON.parse(res.body).data;
        return { truncated: data.truncated, reason: data.truncationReason, linesCut: data.historyLinesCut };
      };

      expect(await lineCountFor(10000, 25000)).toEqual({ truncated: true, reason: 'tail', linesCut: true });
      expect(await lineCountFor(10000, 10000)).toEqual({ truncated: false, reason: null, linesCut: false });
      expect(await lineCountFor(10000, 400)).toEqual({ truncated: false, reason: null, linesCut: false });
      // No depth reported (an older tmux, a failed query): nothing is claimed.
      expect(await lineCountFor(10000, undefined)).toEqual({ truncated: false, reason: null, linesCut: false });
    });

    // Without `lines=` the bound is the configured ceiling. On tmux before 3.7 a
    // live pane keeps history deeper than a lowered ceiling, which no request
    // can read, so reporting it as a recoverable cut would offer Load full
    // history on a pull that can never return more.
    it('reports no cut for a full capture without `lines=`, nor for `lines=` at the ceiling', async () => {
      harness.ctx._session.mode = 'shell';
      const limit = (await harness.ctx.getTerminalHistoryConfig()).tmuxHistoryLimit;
      (harness.ctx.mux as { captureActivePaneBuffer?: unknown }).captureActivePaneBuffer = vi.fn(
        (_name: string, opts?: { capturedHistoryLines?: number }) => {
          if (opts) opts.capturedHistoryLines = limit * 5;
          return 'captured rows\r\nlast row';
        }
      );
      for (const query of ['full=1', `full=1&tail=${1024 * 1024}`, `full=1&lines=${limit}`]) {
        const res = await harness.app.inject({
          method: 'GET',
          url: `/api/sessions/${harness.ctx._sessionId}/terminal?${query}`,
        });
        const data = JSON.parse(res.body).data;
        expect({ truncated: data.truncated, reason: data.truncationReason }, query).toEqual({
          truncated: false,
          reason: null,
        });
      }
    });

    // A nested tmux (remote SSH and Docker cases, or `tmux` run by hand in a
    // shell) holds the pane in the alternate screen, where tmux keeps no
    // history: the full capture is one screen. `alt=recording` (a shell's
    // automatic load) then gets the visible frame over the byte recording,
    // which still carries the scrollback.
    describe('alt=recording on a pane in the alternate screen', () => {
      const install = (alternateOn: boolean | undefined) => {
        const spy = vi.fn((_name: string, opts?: { fullHistory?: boolean; capturedAlternateOn?: boolean }) => {
          if (opts?.fullHistory) {
            if (alternateOn !== undefined) opts.capturedAlternateOn = alternateOn;
            return 'one screen of full capture';
          }
          return 'visible frame';
        });
        (harness.ctx.mux as { captureActivePaneBuffer?: unknown }).captureActivePaneBuffer = spy;
        return spy;
      };
      const load = async (query: string) => {
        const res = await harness.app.inject({
          method: 'GET',
          url: `/api/sessions/${harness.ctx._sessionId}/terminal?${query}`,
        });
        return JSON.parse(res.body).data;
      };

      beforeEach(() => {
        harness.ctx._session.mode = 'shell';
        harness.ctx._session.terminalBuffer = 'recorded scrollback\r\n';
      });

      it('falls back to the visible frame over the tailed byte recording', async () => {
        const spy = install(true);
        const data = await load(`full=1&tail=${1024 * 1024}&alt=recording&lines=10000`);
        expect(spy).toHaveBeenCalledTimes(2);
        expect(spy.mock.calls[1][1]).toEqual({});
        expect(data.source).toBe('mux-visible');
        expect(data.terminalBuffer).toContain('recorded scrollback');
        expect(data.terminalBuffer).toContain('visible frame');
        expect(data.terminalBuffer).not.toContain('one screen of full capture');
      });

      it('keeps the full capture when the pane is in the normal screen or tmux did not say', async () => {
        for (const alternateOn of [false, undefined]) {
          const spy = install(alternateOn);
          const data = await load(`full=1&tail=${1024 * 1024}&alt=recording&lines=10000`);
          expect(spy, String(alternateOn)).toHaveBeenCalledTimes(1);
          expect(data.source).toBe('mux-full-history');
          expect(data.terminalBuffer).toContain('one screen of full capture');
        }
      });

      it("keeps a remote session's spliced remote scrollback, and falls back only when that read failed", async () => {
        // The remote session's local pane hosts the remote tmux client, so it is
        // always in the alternate screen; the history comes from the remote tmux.
        const spy = install(true);
        const session = harness.ctx._session as unknown as { remote?: unknown };
        session.remote = { hostId: 'h1', label: 'proxx', host: 'proxx.lan', username: 'tim', remotePath: '/home/tim' };
        try {
          remoteScrollback.mockResolvedValueOnce({ scrollback: 'remote line 1\n', screen: '' } as never);
          const spliced = await load(`full=1&tail=${1024 * 1024}&alt=recording&lines=10000`);
          expect(spy).toHaveBeenCalledTimes(1);
          expect(spliced.source).toBe('mux-full-history');

          spy.mockClear();
          remoteScrollback.mockResolvedValueOnce(null);
          const fallback = await load(`full=1&tail=${1024 * 1024}&alt=recording&lines=10000`);
          expect(spy).toHaveBeenCalledTimes(2);
          expect(fallback.source).toBe('mux-visible');
        } finally {
          session.remote = undefined;
        }
      });

      it('keeps the full capture without the opt-in (agents, Load full history, scroll pulls)', async () => {
        const spy = install(true);
        const data = await load(`full=1&tail=${1024 * 1024}&lines=10000`);
        expect(spy).toHaveBeenCalledTimes(1);
        expect(data.source).toBe('mux-full-history');
      });
    });

    it('lets the byte cap outrank a `lines=` cut: the oldest bytes of the window are gone for good', async () => {
      harness.ctx._session.mode = 'shell';
      const { terminalBufferMaxBytes } = await harness.ctx.getTerminalHistoryConfig();
      (harness.ctx.mux as { captureActivePaneBuffer?: unknown }).captureActivePaneBuffer = vi.fn(
        (_name: string, opts?: { capturedHistoryLines?: number }) => {
          if (opts) opts.capturedHistoryLines = 25000;
          return `${'x'.repeat(100)}\r\n`.repeat(Math.ceil(terminalBufferMaxBytes / 102) + 10);
        }
      );
      const res = await harness.app.inject({
        method: 'GET',
        url: `/api/sessions/${harness.ctx._sessionId}/terminal?full=1&lines=10000`,
      });
      const data = JSON.parse(res.body).data;
      expect(data.truncated).toBe(true);
      expect(data.truncationReason).toBe('capped');
    });

    it('a capture bounded by `lines=` is still a full capture: rows kept, cursor restore last', async () => {
      // Only how much history tmux reads changes. The row-preserving skips key
      // on isFullCapture, and the relative cursor move must still end it.
      const cursorRestore = '\x1b[3A\r\x1b[2C';
      const capture = `\r\n${['first row', 'second row', 'last row'].join('\r\n')}${cursorRestore}`;
      harness.ctx._session.mode = 'claude';
      harness.ctx._session.terminalBuffer = 'byte history that must not be prepended';
      const captureSpy = vi.fn((_name: string, opts?: { fullHistory?: boolean }) =>
        opts?.fullHistory ? capture : 'only the visible frame'
      );
      (harness.ctx.mux as { captureActivePaneBuffer?: unknown }).captureActivePaneBuffer = captureSpy;
      const res = await harness.app.inject({
        method: 'GET',
        url: `/api/sessions/${harness.ctx._sessionId}/terminal?full=1&tail=${1024 * 1024}&lines=40`,
      });
      const body = JSON.parse(res.body);
      expect(body.data.source).toBe('mux-full-history');
      expect(body.data.terminalBuffer.startsWith('\r\nfirst row')).toBe(true);
      expect(body.data.terminalBuffer.endsWith(`last row${cursorRestore}`)).toBe(true);
      expect(body.data.terminalBuffer).not.toContain('byte history');
    });

    it('full reload (?full=1) returns the tmux capture ALONE — byte history is not duplicated', async () => {
      // The full-history capture is the rendered form of everything already in
      // the byte buffer; prepending the byte history would replay the whole
      // conversation twice (\x1b[2J clears the viewport, not xterm scrollback).
      harness.ctx._session.mode = 'claude';
      harness.ctx._session.terminalBuffer = 'BYTE_BUFFER_COPY of the conversation';
      const rendered = 'BYTE_BUFFER_COPY of the conversation\r\nplus older scrollback\r\n› prompt';
      const captureSpy = vi.fn((_name: string, opts?: { fullHistory?: boolean }) =>
        opts?.fullHistory ? rendered : 'visible frame only'
      );
      (harness.ctx.mux as { captureActivePaneBuffer?: unknown }).captureActivePaneBuffer = captureSpy;

      const res = await harness.app.inject({
        method: 'GET',
        url: `/api/sessions/${harness.ctx._sessionId}/terminal?full=1`,
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.data.source).toBe('mux-full-history');
      expect(body.data.terminalBuffer).toContain('plus older scrollback');
      // Capture alone: no history+clear-viewport concat, and the byte-buffer
      // content appears exactly once (from the capture, not a duplicate prepend).
      expect(body.data.terminalBuffer).not.toContain('\x1b[H\x1b[2J');
      expect(body.data.terminalBuffer.indexOf('BYTE_BUFFER_COPY')).toBe(
        body.data.terminalBuffer.lastIndexOf('BYTE_BUFFER_COPY')
      );
    });

    it('full reload (?full=1) keeps every leading row so the restored cursor lands on the right line', async () => {
      // The capture ends with an absolute cursor move, so its rows and the pane's
      // rows must line up one for one. Three transforms used to run over it and
      // each could delete a leading line: redraw-bloat stripping, the trim that
      // cuts everything above the Claude banner, and a leading-whitespace strip.
      // Any one of them shifted the frame up and left the caret a row off.
      harness.ctx._session.mode = 'claude';
      harness.ctx._session.terminalBuffer = '';
      // A blank first row, then the banner — the shape a real pane has.
      const rendered = ['', '\x1b[1mClaude Code v2.1.266', 'conversation', '\u276f ', '\x1b[4;3H'].join('\r\n');
      (harness.ctx.mux as { captureActivePaneBuffer?: unknown }).captureActivePaneBuffer = vi.fn(
        (_name: string, opts?: { fullHistory?: boolean }) => (opts?.fullHistory ? rendered : 'visible frame')
      );

      const res = await harness.app.inject({
        method: 'GET',
        url: `/api/sessions/${harness.ctx._sessionId}/terminal?full=1`,
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.data.source).toBe('mux-full-history');
      // The blank first row survives, so row N of the reply is row N of the pane.
      expect(body.data.terminalBuffer.startsWith('\r\n')).toBe(true);
      expect(body.data.terminalBuffer.split('\r\n')).toHaveLength(rendered.split('\r\n').length);
    });

    it('full reload (?full=1) still strips the byte history when no capture came back', async () => {
      // The row-preserving skips exist for a rendered pane. When the capture is
      // unavailable the reply IS the byte stream — successive Ink frames, no row
      // alignment to protect — so keying the skips on the query parameter rather
      // than on the capture returned it unstripped, which is the whole reason
      // stripInkRedrawBloat exists. A session with no mux takes this path on
      // every first selection, not just during an outage.
      harness.ctx._session.mode = 'claude';
      // A VPA cluster the stripper will collapse: >= 10 sequences, spanning the
      // 32KB minimum, with real content after it.
      const frame = '\x1b[12d' + 'spinner frame '.repeat(240);
      harness.ctx._session.terminalBuffer = frame.repeat(20) + 'REAL CONTENT AFTER THE BLOAT';
      (harness.ctx.mux as { captureActivePaneBuffer?: unknown }).captureActivePaneBuffer = vi.fn(() => null);

      const res = await harness.app.inject({
        method: 'GET',
        url: `/api/sessions/${harness.ctx._sessionId}/terminal?full=1`,
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.data.source).toBe('history');
      expect(body.data.terminalBuffer).toContain('REAL CONTENT AFTER THE BLOAT');
      // Stripped, not passed through whole.
      expect(body.data.terminalBuffer.length).toBeLessThan(harness.ctx._session.terminalBuffer.length);
    });

    it('full reload (?full=1) keeps the byte history when the capture is empty', async () => {
      // Pins the contract the capture side relies on: an empty capture means
      // "nothing to replay" and the byte history survives. capturePaneBuffer
      // returns '' for an all-blank pane precisely to reach this branch, since
      // retaining trailing blank rows and appending a cursor move would
      // otherwise make a blank screen non-empty and replace the history with it.
      // (The blank-pane decision itself is unit-tested on hasVisibleContent —
      // capturePaneBuffer short-circuits under IS_TEST_MODE and cannot run here.)
      harness.ctx._session.mode = 'claude';
      harness.ctx._session.terminalBuffer = 'a real conversation worth keeping';
      (harness.ctx.mux as { captureActivePaneBuffer?: unknown }).captureActivePaneBuffer = vi.fn(
        (_name: string, opts?: { fullHistory?: boolean }) => (opts?.fullHistory ? '' : 'visible frame')
      );

      const res = await harness.app.inject({
        method: 'GET',
        url: `/api/sessions/${harness.ctx._sessionId}/terminal?full=1`,
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.data.source).toBe('history');
      expect(body.data.terminalBuffer).toContain('a real conversation worth keeping');
    });

    it('full reload (?full=1) falls back to the byte history when the capture is unavailable', async () => {
      harness.ctx._session.mode = 'claude';
      harness.ctx._session.terminalBuffer = 'byte history survives';
      (harness.ctx.mux as { captureActivePaneBuffer?: unknown }).captureActivePaneBuffer = vi.fn(() => null);

      const res = await harness.app.inject({
        method: 'GET',
        url: `/api/sessions/${harness.ctx._sessionId}/terminal?full=1`,
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.data.source).toBe('history');
      expect(body.data.terminalBuffer).toContain('byte history survives');
    });

    it('full reload forwards the configured history-line limit and byte cap to the capture', async () => {
      harness.ctx.getTerminalHistoryConfig = vi.fn(async () => ({
        terminalScrollbackLines: 60_000,
        tmuxHistoryLimit: 123_456,
        terminalBufferMaxBytes: 5 * 1024 * 1024,
        terminalBufferTrimBytes: 4 * 1024 * 1024,
      }));
      const captureSpy = vi.fn(() => 'full scrollback');
      (harness.ctx.mux as { captureActivePaneBuffer?: unknown }).captureActivePaneBuffer = captureSpy;

      const res = await harness.app.inject({
        method: 'GET',
        url: `/api/sessions/${harness.ctx._sessionId}/terminal?full=1`,
      });

      expect(res.statusCode).toBe(200);
      expect(captureSpy).toHaveBeenCalledWith(harness.ctx._session.muxName, {
        fullHistory: true,
        historyLimitLines: 123_456,
        maxCaptureBytes: 5 * 1024 * 1024,
      });
    });

    it('tab switch (with tail) uses the visible frame, not full history', async () => {
      harness.ctx._session.mode = 'codex';
      harness.ctx._session.terminalBuffer = 'accumulated history';
      const captureSpy = vi.fn((_name: string, opts?: { fullHistory?: boolean }) =>
        opts?.fullHistory ? 'FULL_HISTORY_SHOULD_NOT_APPEAR' : 'visible frame only\n› prompt'
      );
      (harness.ctx.mux as { captureActivePaneBuffer?: unknown }).captureActivePaneBuffer = captureSpy;

      const res = await harness.app.inject({
        method: 'GET',
        url: `/api/sessions/${harness.ctx._sessionId}/terminal?tail=65536`,
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      // Tail/tab-switch must NOT request fullHistory (undefined opts).
      expect(captureSpy).toHaveBeenCalledWith(
        harness.ctx._session.muxName,
        expect.not.objectContaining({ fullHistory: true })
      );
      expect(body.data.terminalBuffer).toContain('visible frame only');
      expect(body.data.terminalBuffer).not.toContain('FULL_HISTORY_SHOULD_NOT_APPEAR');
      expect(body.data.source).toBe('mux-visible');
    });

    it('caps huge full-history at the configured terminal buffer limit and marks truncated', async () => {
      // Shrink the cap so the test can exceed it without allocating 32MB.
      harness.ctx.getTerminalHistoryConfig = vi.fn(async () => ({
        terminalScrollbackLines: 100_000,
        tmuxHistoryLimit: 100_000,
        terminalBufferMaxBytes: 4096,
        terminalBufferTrimBytes: 4096,
      }));
      harness.ctx._session.mode = 'shell';
      harness.ctx._session.terminalBuffer = '';
      const oldestMarker = 'OLDEST_EVICTED_MARKER';
      const newestMarker = 'NEWEST_KEPT_MARKER';
      const filler = Array.from({ length: 400 }, (_, i) => `line ${i} ${'x'.repeat(30)}`).join('\n');
      const huge = `${oldestMarker}\n${filler}\n${newestMarker}`;
      (harness.ctx.mux as { captureActivePaneBuffer?: unknown }).captureActivePaneBuffer = vi.fn(
        (_name: string, opts?: { fullHistory?: boolean }) => (opts?.fullHistory ? huge : 'visible')
      );

      const res = await harness.app.inject({
        method: 'GET',
        url: `/api/sessions/${harness.ctx._sessionId}/terminal?full=1`,
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.data.truncated).toBe(true);
      expect(body.data.fullSize).toBeGreaterThan(4096);
      expect(body.data.terminalBuffer.length).toBeLessThanOrEqual(4096);
      // Cap keeps the most RECENT bytes: newest marker survives, oldest is dropped.
      expect(body.data.terminalBuffer).toContain(newestMarker);
      expect(body.data.terminalBuffer).not.toContain(oldestMarker);
    });

    it('treats stale Codex scrollback config as TUI replay', async () => {
      harness.ctx._session.terminalBuffer = 'hello world\nlater accumulated history';
      harness.ctx._session.mode = 'codex';
      harness.ctx._session.codexConfig = { renderMode: 'scrollback' } as any;
      (harness.ctx.mux as { captureActivePaneBuffer?: unknown }).captureActivePaneBuffer = vi.fn(
        () => 'visible tmux pane only\n› current prompt'
      );

      const res = await harness.app.inject({
        method: 'GET',
        url: `/api/sessions/${harness.ctx._sessionId}/terminal`,
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.data.terminalBuffer).toContain('hello world');
      expect(body.data.terminalBuffer).toContain('later accumulated history');
      expect(body.data.terminalBuffer).toContain('\x1b[H\x1b[2Jvisible tmux pane only');
      expect(body.data.terminalBuffer.indexOf('hello world')).toBeLessThan(
        body.data.terminalBuffer.indexOf('visible tmux pane only')
      );
      expect(harness.ctx.mux.captureActivePaneBuffer).toHaveBeenCalledWith(
        harness.ctx._session.muxName,
        expect.not.objectContaining({ fullHistory: true })
      );
    });

    it('preserves one-time OAuth authorization URLs in Codex TUI replay history', async () => {
      const authUrl =
        'https://auth.atlassian.com/authorize?response_type=code&client_id=abc&redirect_uri=http%3A%2F%2F127.0.0.1%3A35547%2Fcallback%2Fxyz';
      harness.ctx._session.terminalBuffer =
        'Authorize `atlassian` by opening this URL in your browser:\n' +
        authUrl +
        '\n(Browser launch failed; please copy the URL above manually.)\n';
      harness.ctx._session.mode = 'codex';
      (harness.ctx.mux as { captureActivePaneBuffer?: unknown }).captureActivePaneBuffer = vi.fn(
        () => 'visible tmux pane only\n› current prompt'
      );

      const res = await harness.app.inject({
        method: 'GET',
        url: `/api/sessions/${harness.ctx._sessionId}/terminal`,
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.data.terminalBuffer).toContain(authUrl);
      expect(body.data.terminalBuffer).toContain('visible tmux pane only');
      expect(body.data.terminalBuffer.indexOf(authUrl)).toBeLessThan(
        body.data.terminalBuffer.indexOf('visible tmux pane only')
      );
    });

    it('preserves incidental OAuth URL mentions as ordinary Codex TUI history', async () => {
      const authUrl =
        'https://auth.atlassian.com/authorize?response_type=code&client_id=abc&redirect_uri=http%3A%2F%2F127.0.0.1%3A35547%2Fcallback%2Fxyz';
      harness.ctx._session.terminalBuffer =
        'Root cause: URLs like ' +
        authUrl +
        ' could be present in history but missing from browser-rendered terminal replay.\n' +
        "+        'Authorize `atlassian` by opening this URL in your browser:\\n' +\n";
      harness.ctx._session.mode = 'codex';
      (harness.ctx.mux as { captureActivePaneBuffer?: unknown }).captureActivePaneBuffer = vi.fn(
        () => 'visible tmux pane only\n› current prompt'
      );

      const res = await harness.app.inject({
        method: 'GET',
        url: `/api/sessions/${harness.ctx._sessionId}/terminal`,
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.data.terminalBuffer).toContain(authUrl);
      expect(body.data.terminalBuffer).toContain('visible tmux pane only');
    });

    it('preserves accumulated history before a live mux pane snapshot for non-Codex sessions', async () => {
      harness.ctx._session.terminalBuffer = 'hello world\nlater accumulated history';
      harness.ctx._session.mode = 'claude';
      (harness.ctx.mux as { captureActivePaneBuffer?: unknown }).captureActivePaneBuffer = vi.fn(
        () => 'visible tmux pane only\n› current prompt'
      );

      const res = await harness.app.inject({
        method: 'GET',
        url: `/api/sessions/${harness.ctx._sessionId}/terminal`,
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.data.terminalBuffer).toContain('hello world');
      expect(body.data.terminalBuffer).toContain('later accumulated history');
      expect(body.data.terminalBuffer).toContain('visible tmux pane only');
      expect(body.data.terminalBuffer).toContain('\x1b[H\x1b[2Jvisible tmux pane only');
      expect(body.data.terminalBuffer.indexOf('hello world')).toBeLessThan(
        body.data.terminalBuffer.indexOf('visible tmux pane only')
      );
      expect(harness.ctx.mux.captureActivePaneBuffer).toHaveBeenCalledWith(
        harness.ctx._session.muxName,
        expect.not.objectContaining({ fullHistory: true })
      );
    });

    it('uses live mux pane capture only when the accumulated buffer is empty', async () => {
      harness.ctx._session.terminalBuffer = '';
      harness.ctx._session.mode = 'codex';
      (harness.ctx.mux as { captureActivePaneBuffer?: unknown }).captureActivePaneBuffer = vi.fn(
        () => 'visible restored tmux pane\n› current prompt'
      );

      const res = await harness.app.inject({
        method: 'GET',
        url: `/api/sessions/${harness.ctx._sessionId}/terminal`,
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.data.terminalBuffer).toContain('visible restored tmux pane');
      expect(body.data.terminalBuffer).toContain('› current prompt');
      expect(harness.ctx.mux.captureActivePaneBuffer).toHaveBeenCalledWith(
        harness.ctx._session.muxName,
        expect.not.objectContaining({ fullHistory: true })
      );
    });

    it('returns error for unknown session', async () => {
      const res = await harness.app.inject({
        method: 'GET',
        url: '/api/sessions/nonexistent/terminal',
      });
      expect(res.statusCode).toBe(404);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(false);
    });

    it('prepends the live tmux pane buffer (cleared) before the byte history', async () => {
      harness.ctx._session.terminalBuffer = 'history-bytes';
      harness.ctx.mux.captureActivePaneBuffer = vi.fn(() => 'LIVE-PANE-FRAME');

      const res = await harness.app.inject({
        method: 'GET',
        url: `/api/sessions/${harness.ctx._sessionId}/terminal`,
      });
      expect(res.statusCode).toBe(200);
      const buf = JSON.parse(res.body).data.terminalBuffer as string;
      // history, then a viewport clear, then the live pane frame
      expect(buf).toContain('history-bytes');
      expect(buf).toContain('\x1b[H\x1b[2J');
      expect(buf).toContain('LIVE-PANE-FRAME');
      expect(buf.indexOf('history-bytes')).toBeLessThan(buf.indexOf('LIVE-PANE-FRAME'));
      expect(harness.ctx.mux.captureActivePaneBuffer).toHaveBeenCalledWith(
        harness.ctx._session.muxName,
        expect.not.objectContaining({ fullHistory: true })
      );
    });

    it('falls back to the byte history when no live pane buffer is available', async () => {
      harness.ctx._session.terminalBuffer = 'history-only';
      // Empty string (the test-mode return) and null both mean "no live frame".
      harness.ctx.mux.captureActivePaneBuffer = vi.fn(() => '');

      const res = await harness.app.inject({
        method: 'GET',
        url: `/api/sessions/${harness.ctx._sessionId}/terminal`,
      });
      expect(res.statusCode).toBe(200);
      const buf = JSON.parse(res.body).data.terminalBuffer as string;
      expect(buf).toContain('history-only');
      expect(buf).not.toContain('\x1b[H\x1b[2J');
    });
  });

  // ========== POST /api/sessions/:id/run ==========

  describe('POST /api/sessions/:id/run', () => {
    it('runs prompt on session', async () => {
      const res = await harness.app.inject({
        method: 'POST',
        url: `/api/sessions/${harness.ctx._sessionId}/run`,
        payload: { prompt: 'do something' },
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(true);
    });

    it('rejects empty prompt', async () => {
      const res = await harness.app.inject({
        method: 'POST',
        url: `/api/sessions/${harness.ctx._sessionId}/run`,
        payload: { prompt: '' },
      });
      expect(res.statusCode).toBe(400);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(false);
    });

    it('returns error for unknown session', async () => {
      const res = await harness.app.inject({
        method: 'POST',
        url: '/api/sessions/nonexistent/run',
        payload: { prompt: 'test' },
      });
      expect(res.statusCode).toBe(404);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(false);
    });

    it('returns error if session is busy', async () => {
      harness.ctx._session.isBusy.mockReturnValue(true);
      const res = await harness.app.inject({
        method: 'POST',
        url: `/api/sessions/${harness.ctx._sessionId}/run`,
        payload: { prompt: 'test' },
      });
      expect(res.statusCode).toBe(409);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(false);
    });
  });

  // ========== POST /api/sessions/:id/interactive ==========

  describe('POST /api/sessions/:id/interactive', () => {
    it('starts interactive mode', async () => {
      const res = await harness.app.inject({
        method: 'POST',
        url: `/api/sessions/${harness.ctx._sessionId}/interactive`,
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(true);
      expect(harness.ctx._session.startInteractive).toHaveBeenCalled();
    });

    it('returns error for unknown session', async () => {
      const res = await harness.app.inject({
        method: 'POST',
        url: '/api/sessions/nonexistent/interactive',
      });
      expect(res.statusCode).toBe(404);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(false);
    });

    // Ark0N/Codeman#446: starting a command in the pane retracts `paneExit`, and
    // the pane-exit watcher cannot write that retraction for us — its next tick
    // finds the field already cleared, reports no change and persists nothing.
    // Broadcasting without persisting leaves state.json saying the agent exited.
    it('persists the session, not just broadcasts it', async () => {
      const res = await harness.app.inject({
        method: 'POST',
        url: `/api/sessions/${harness.ctx._sessionId}/interactive`,
      });
      expect(res.statusCode).toBe(200);
      expect(harness.ctx.persistSessionState).toHaveBeenCalledWith(harness.ctx._session);
    });

    it('returns error if session is busy', async () => {
      harness.ctx._session.isBusy.mockReturnValue(true);
      const res = await harness.app.inject({
        method: 'POST',
        url: `/api/sessions/${harness.ctx._sessionId}/interactive`,
      });
      expect(res.statusCode).toBe(409);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(false);
    });

    // COD-118: this endpoint is ALSO the frontend's automatic re-attach path, so it
    // must never clear a tripped PTY-exit breaker unless the request explicitly asks.
    it('does NOT clear the PTY-exit breaker on an automatic re-attach (no body)', async () => {
      const res = await harness.app.inject({
        method: 'POST',
        url: `/api/sessions/${harness.ctx._sessionId}/interactive`,
      });
      expect(res.statusCode).toBe(200);
      expect(harness.ctx._session.resetRespawnBreaker).not.toHaveBeenCalled();
      expect(harness.ctx._session.startInteractive).toHaveBeenCalled();
    });

    it('clears the PTY-exit breaker when the explicit restart flag is sent (COD-118)', async () => {
      const res = await harness.app.inject({
        method: 'POST',
        url: `/api/sessions/${harness.ctx._sessionId}/interactive`,
        payload: { clearBreaker: true },
      });
      expect(res.statusCode).toBe(200);
      expect(harness.ctx._session.resetRespawnBreaker).toHaveBeenCalledTimes(1);
      expect(harness.ctx._session.startInteractive).toHaveBeenCalled();
    });

    it('rejects a non-boolean clearBreaker flag', async () => {
      const res = await harness.app.inject({
        method: 'POST',
        url: `/api/sessions/${harness.ctx._sessionId}/interactive`,
        payload: { clearBreaker: 'yes' },
      });
      expect(res.statusCode).toBe(400);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(false);
      expect(body.errorCode).toBe(ApiErrorCode.INVALID_INPUT);
      expect(harness.ctx._session.resetRespawnBreaker).not.toHaveBeenCalled();
      expect(harness.ctx._session.startInteractive).not.toHaveBeenCalled();
    });

    // COD-118: the wiring exit handler detaches ALL session listeners on PTY exit;
    // re-attach must restore them or later trips/output go unobserved.
    it('re-runs session listener wiring before starting', async () => {
      const res = await harness.app.inject({
        method: 'POST',
        url: `/api/sessions/${harness.ctx._sessionId}/interactive`,
      });
      expect(res.statusCode).toBe(200);
      expect(harness.ctx.setupSessionListeners).toHaveBeenCalledWith(harness.ctx._session);
    });
  });

  // ========== POST /api/sessions/:id/shell ==========

  describe('POST /api/sessions/:id/shell', () => {
    it('starts shell mode', async () => {
      const res = await harness.app.inject({
        method: 'POST',
        url: `/api/sessions/${harness.ctx._sessionId}/shell`,
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(true);
      expect(harness.ctx._session.startShell).toHaveBeenCalled();
      // COD-118: re-attach restores listener wiring detached by a prior PTY exit.
      expect(harness.ctx.setupSessionListeners).toHaveBeenCalledWith(harness.ctx._session);
    });

    // Same reason as /interactive above (Ark0N/Codeman#446).
    it('persists the session, not just broadcasts it', async () => {
      const res = await harness.app.inject({
        method: 'POST',
        url: `/api/sessions/${harness.ctx._sessionId}/shell`,
      });
      expect(res.statusCode).toBe(200);
      expect(harness.ctx.persistSessionState).toHaveBeenCalledWith(harness.ctx._session);
    });

    it('returns error if session is busy', async () => {
      harness.ctx._session.isBusy.mockReturnValue(true);
      const res = await harness.app.inject({
        method: 'POST',
        url: `/api/sessions/${harness.ctx._sessionId}/shell`,
      });
      expect(res.statusCode).toBe(409);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(false);
    });
  });

  // ========== GET /api/sessions/:id/output ==========

  describe('GET /api/sessions/:id/output', () => {
    it('returns session output data', async () => {
      const res = await harness.app.inject({
        method: 'GET',
        url: `/api/sessions/${harness.ctx._sessionId}/output`,
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(true);
      expect(body.data).toHaveProperty('textOutput');
      expect(body.data).toHaveProperty('messages');
      expect(body.data).toHaveProperty('errorBuffer');
    });

    it('returns error for unknown session', async () => {
      const res = await harness.app.inject({
        method: 'GET',
        url: '/api/sessions/nonexistent/output',
      });
      expect(res.statusCode).toBe(404);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(false);
    });
  });

  // ========== GET /api/sessions/:id/ralph-state ==========

  describe('GET /api/sessions/:id/ralph-state', () => {
    it('returns ralph state data', async () => {
      const res = await harness.app.inject({
        method: 'GET',
        url: `/api/sessions/${harness.ctx._sessionId}/ralph-state`,
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(true);
      expect(body.data).toHaveProperty('loop');
      expect(body.data).toHaveProperty('todos');
      expect(body.data).toHaveProperty('todoStats');
    });
  });

  // ========== GET /api/sessions/:id/active-tools ==========

  describe('GET /api/sessions/:id/active-tools', () => {
    it('returns active tools', async () => {
      const res = await harness.app.inject({
        method: 'GET',
        url: `/api/sessions/${harness.ctx._sessionId}/active-tools`,
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(true);
      expect(body.data).toHaveProperty('tools');
    });
  });

  // ========== POST /api/logout ==========

  describe('POST /api/logout', () => {
    it('returns success', async () => {
      const res = await harness.app.inject({
        method: 'POST',
        url: '/api/logout',
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(true);
    });
  });

  // ========== GET /api/history/sessions ==========

  describe('GET /api/history/sessions', () => {
    it('returns sessions array', async () => {
      const res = await harness.app.inject({
        method: 'GET',
        url: '/api/history/sessions',
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.data).toHaveProperty('sessions');
      expect(Array.isArray(body.data.sessions)).toBe(true);
    });

    it('sessions have required fields', async () => {
      const res = await harness.app.inject({
        method: 'GET',
        url: '/api/history/sessions',
      });
      const body = JSON.parse(res.body);
      for (const session of body.data.sessions) {
        expect(session).toHaveProperty('sessionId');
        expect(session).toHaveProperty('workingDir');
        expect(session).toHaveProperty('projectKey');
        expect(session).toHaveProperty('sizeBytes');
        expect(session).toHaveProperty('lastModified');
        // sessionId must be a valid UUID
        expect(session.sessionId).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/);
      }
    });

    it('sessions are sorted by lastModified descending', async () => {
      const res = await harness.app.inject({
        method: 'GET',
        url: '/api/history/sessions',
      });
      const body = JSON.parse(res.body);
      const dates = body.data.sessions.map((s: { lastModified: string }) => new Date(s.lastModified).getTime());
      for (let i = 1; i < dates.length; i++) {
        expect(dates[i - 1]).toBeGreaterThanOrEqual(dates[i]);
      }
    });

    it('returns at most 50 sessions', async () => {
      const res = await harness.app.inject({
        method: 'GET',
        url: '/api/history/sessions',
      });
      const body = JSON.parse(res.body);
      expect(body.data.sessions.length).toBeLessThanOrEqual(50);
    });

    it('decodes a dotdir working directory (e.g. ~/.codeman) instead of falling back to $HOME', async () => {
      // Claude Code's project-key encoding maps both '/' and '.' to '-', so
      // "/home/x/.dotcase" and "/home/x/dotcase" collapse to the same-looking
      // dash run except for a doubled dash. decodeProjectKey() must still
      // recover the real (dotdir) path rather than silently falling back to
      // bare $HOME (COD bug: 2026-08-01, ~/.codeman resumed sessions got
      // workingDir "/home/timkjr" instead of "/home/timkjr/.codeman").
      const home = process.env.HOME as string;
      const realDir = join(home, '.dotcase');
      await mkdir(realDir, { recursive: true });

      const projectKey = realDir.replace(/\//g, '-').replace(/\./g, '-');
      const projDir = join(home, '.claude', 'projects', projectKey);
      await mkdir(projDir, { recursive: true });

      const sessionId = '12345678-1234-1234-1234-123456789012';
      const transcriptLine = JSON.stringify({ type: 'user', message: { role: 'user', content: 'hello world' } }) + '\n';
      // scanProjectDir skips files under 4000 bytes.
      const padding = '#'.repeat(4200 - transcriptLine.length);
      await writeFile(join(projDir, `${sessionId}.jsonl`), transcriptLine + padding);

      const res = await harness.app.inject({
        method: 'GET',
        url: `/api/history/sessions?projectKey=${projectKey}`,
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      const row = body.data.sessions.find((s: { sessionId: string }) => s.sessionId === sessionId);
      expect(row).toBeDefined();
      expect(row.workingDir).toBe(realDir);
      expect(row.workingDir).not.toBe(home);
    });

    it("resumes a renamed case's conversation in the new folder, not the stale cwd in the transcript", async () => {
      const home = process.env.HOME as string;
      const realDir = join(home, 'renamed-case');
      await mkdir(realDir, { recursive: true });

      const projectKey = realDir.replace(/[^a-zA-Z0-9]/g, '-');
      const projDir = join(home, '.claude', 'projects', projectKey);
      await mkdir(projDir, { recursive: true });

      const sessionId = '33333333-3333-3333-3333-333333333333';
      const line =
        JSON.stringify({ type: 'user', cwd: join(home, 'old-case-name'), message: { role: 'user', content: 'hi' } }) +
        '\n';
      await writeFile(join(projDir, `${sessionId}.jsonl`), line + '#'.repeat(4200 - line.length));

      const res = await harness.app.inject({ method: 'GET', url: `/api/history/sessions?projectKey=${projectKey}` });
      const row = JSON.parse(res.body).data.sessions.find((s: { sessionId: string }) => s.sessionId === sessionId);
      expect(row.workingDir).toBe(realDir);
    });

    it('prefers the dotdir over a same-named non-dot sibling, and never emits a "//" path', async () => {
      // A doubled dash also lets the decoder read the empty split segment as a
      // directory NAME. `isDir(current + '/' + '')` stats `current + '/'`, which
      // always succeeds, so `~/.sib` + `~/sib` both existing used to resolve to
      // "/home/x//sib": the wrong directory, spelled with a double slash that
      // then fails every string comparison against session.workingDir. The empty
      // candidate is never a real path component, so it is skipped outright,
      // which is also what lets the dotdir branch below it run at all.
      const home = process.env.HOME as string;
      const dotDir = join(home, '.sib');
      await mkdir(dotDir, { recursive: true });
      await mkdir(join(home, 'sib'), { recursive: true });

      const projectKey = dotDir.replace(/\//g, '-').replace(/\./g, '-');
      const projDir = join(home, '.claude', 'projects', projectKey);
      await mkdir(projDir, { recursive: true });

      const sessionId = '22222222-2222-2222-2222-222222222222';
      const line = JSON.stringify({ type: 'user', message: { role: 'user', content: 'hello world' } }) + '\n';
      await writeFile(join(projDir, `${sessionId}.jsonl`), line + '#'.repeat(4200 - line.length));

      const res = await harness.app.inject({ method: 'GET', url: `/api/history/sessions?projectKey=${projectKey}` });
      expect(res.statusCode).toBe(200);
      const row = JSON.parse(res.body).data.sessions.find((s: { sessionId: string }) => s.sessionId === sessionId);
      expect(row).toBeDefined();
      expect(row.workingDir).toBe(dotDir);
      expect(row.workingDir).not.toContain('//');
    });

    it('excludes non-interactive (SDK-driven) transcripts from the history list', async () => {
      // CI review bots and other automated tools write transcripts into the same
      // ~/.claude/projects tree as interactive sessions (entrypoint "sdk-py" etc.)
      // but were never something a user can resume into — no PTY, no running
      // process. They cluttered Past Sessions as blank rows or identical
      // boilerplate ("Review this change for security vulnerabilities...").
      const home = process.env.HOME as string;
      const projPath = join(home, '.claude', 'projects', 'proj-entrypoint-test');
      await mkdir(projPath, { recursive: true });

      const cliId = '33333333-3333-3333-3333-333333333333';
      const sdkId = '44444444-4444-4444-4444-444444444444';
      const noEntrypointId = '55555555-5555-5555-5555-555555555555';

      const cliLine =
        JSON.stringify({ type: 'user', entrypoint: 'cli', message: { role: 'user', content: 'a real question' } }) +
        '\n';
      const sdkLine =
        JSON.stringify({
          type: 'user',
          entrypoint: 'sdk-py',
          message: { role: 'user', content: 'Review this change for security vulnerabilities.' },
        }) + '\n';
      // Older transcripts predate the entrypoint field entirely — must still show.
      const noEntrypointLine =
        JSON.stringify({ type: 'user', message: { role: 'user', content: 'a pre-entrypoint session' } }) + '\n';

      await writeFile(join(projPath, `${cliId}.jsonl`), cliLine + '#'.repeat(4200 - cliLine.length));
      await writeFile(join(projPath, `${sdkId}.jsonl`), sdkLine + '#'.repeat(4200 - sdkLine.length));
      await writeFile(
        join(projPath, `${noEntrypointId}.jsonl`),
        noEntrypointLine + '#'.repeat(4200 - noEntrypointLine.length)
      );

      const res = await harness.app.inject({
        method: 'GET',
        url: '/api/history/sessions?projectKey=proj-entrypoint-test',
      });
      expect(res.statusCode).toBe(200);
      const ids = JSON.parse(res.body).data.sessions.map((s: { sessionId: string }) => s.sessionId);
      expect(ids).toContain(cliId);
      expect(ids).toContain(noEntrypointId);
      expect(ids).not.toContain(sdkId);
    });

    it('ignores a bookkeeping line that happens to mention "entrypoint" outside a real message record', async () => {
      // Scanning must anchor on "type":"user"/"assistant" lines specifically,
      // not any line that happens to contain the substring "entrypoint".
      const home = process.env.HOME as string;
      const projPath = join(home, '.claude', 'projects', 'proj-entrypoint-bookkeeping-test');
      await mkdir(projPath, { recursive: true });

      const sessionId = '77777777-7777-7777-7777-777777777777';
      const bookkeepingLine = JSON.stringify({ type: 'mode', mode: 'normal', entrypoint: 'sdk-py' }) + '\n';
      const realLine =
        JSON.stringify({ type: 'user', entrypoint: 'cli', message: { role: 'user', content: 'a real message' } }) +
        '\n';

      // scanProjectDir skips files under 4000 bytes.
      const body = bookkeepingLine + realLine;
      await writeFile(join(projPath, `${sessionId}.jsonl`), body + '#'.repeat(4200 - body.length));

      const res = await harness.app.inject({
        method: 'GET',
        url: '/api/history/sessions?projectKey=proj-entrypoint-bookkeeping-test',
      });
      expect(res.statusCode).toBe(200);
      const ids = JSON.parse(res.body).data.sessions.map((s: { sessionId: string }) => s.sessionId);
      expect(ids).toContain(sessionId);
    });

    it('shows a session with ANY interactive (cli) message, even if an earlier message was automated', async () => {
      // "First field wins" would have misattributed this: an old transcript
      // whose true first message predates the entrypoint field, later resumed
      // under something automated (entrypoint: 'sdk-py' on message 2), then
      // continued interactively by a real person (entrypoint: 'cli' on message
      // 3). Stopping at the first entrypoint-bearing line found ('sdk-py')
      // would wrongly exclude a session a human genuinely used. One real
      // interactive message anywhere is enough to keep it visible.
      const home = process.env.HOME as string;
      const projPath = join(home, '.claude', 'projects', 'proj-entrypoint-any-cli-test');
      await mkdir(projPath, { recursive: true });

      const sessionId = '99999999-9999-9999-9999-999999999999';
      const firstLine =
        JSON.stringify({ type: 'user', message: { role: 'user', content: 'pre-entrypoint-field message' } }) + '\n';
      const automatedLine =
        JSON.stringify({
          type: 'user',
          entrypoint: 'sdk-py',
          message: { role: 'user', content: 'an automated follow-up' },
        }) + '\n';
      const interactiveLine =
        JSON.stringify({
          type: 'user',
          entrypoint: 'cli',
          message: { role: 'user', content: 'a real person continued this' },
        }) + '\n';

      const body = firstLine + automatedLine + interactiveLine;
      await writeFile(join(projPath, `${sessionId}.jsonl`), body + '#'.repeat(4200 - body.length));

      const res = await harness.app.inject({
        method: 'GET',
        url: '/api/history/sessions?projectKey=proj-entrypoint-any-cli-test',
      });
      expect(res.statusCode).toBe(200);
      const ids = JSON.parse(res.body).data.sessions.map((s: { sessionId: string }) => s.sessionId);
      expect(ids).toContain(sessionId);
    });

    it('still excludes a session where every entrypoint-bearing message is automated', async () => {
      // Mirror of the previous test with no 'cli' message anywhere — proves the
      // "any cli wins" fix isn't just failing open unconditionally.
      const home = process.env.HOME as string;
      const projPath = join(home, '.claude', 'projects', 'proj-entrypoint-all-automated-test');
      await mkdir(projPath, { recursive: true });

      const sessionId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
      const firstLine =
        JSON.stringify({
          type: 'user',
          entrypoint: 'sdk-py',
          message: { role: 'user', content: 'Review this change for security vulnerabilities.' },
        }) + '\n';
      const secondLine =
        JSON.stringify({
          type: 'assistant',
          entrypoint: 'sdk-py',
          message: { role: 'assistant', content: [{ type: 'text', text: 'Looking at the diff...' }] },
        }) + '\n';

      const body = firstLine + secondLine;
      await writeFile(join(projPath, `${sessionId}.jsonl`), body + '#'.repeat(4200 - body.length));

      const res = await harness.app.inject({
        method: 'GET',
        url: '/api/history/sessions?projectKey=proj-entrypoint-all-automated-test',
      });
      expect(res.statusCode).toBe(200);
      const ids = JSON.parse(res.body).data.sessions.map((s: { sessionId: string }) => s.sessionId);
      expect(ids).not.toContain(sessionId);
    });

    it('keeps a session whose entrypoint is an unrecognized non-SDK value (fail open)', async () => {
      // The exclusion is a blocklist on the SDK shape, NOT an allowlist on 'cli'.
      // An allowlist fails CLOSED on any value Claude Code has not shipped yet:
      // the day it stamps a new interactive entrypoint, nothing matches 'cli' and
      // the entire Past Sessions list silently goes blank. Excluding only what we
      // positively recognize as automated fails open instead — a few noisy rows,
      // not a dead feature.
      const home = process.env.HOME as string;
      const projPath = join(home, '.claude', 'projects', 'proj-entrypoint-unknown-test');
      await mkdir(projPath, { recursive: true });

      const sessionId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
      const line =
        JSON.stringify({
          type: 'user',
          entrypoint: 'cli-next',
          message: { role: 'user', content: 'a question from a future interactive host' },
        }) + '\n';
      await writeFile(join(projPath, `${sessionId}.jsonl`), line + '#'.repeat(4200 - line.length));

      const res = await harness.app.inject({
        method: 'GET',
        url: '/api/history/sessions?projectKey=proj-entrypoint-unknown-test',
      });
      expect(res.statusCode).toBe(200);
      const ids = JSON.parse(res.body).data.sessions.map((s: { sessionId: string }) => s.sessionId);
      expect(ids).toContain(sessionId);
    });

    it('finds the real first prompt past a large run of pre-message bookkeeping lines', async () => {
      // A session restarted many times over a long conversation accumulates a batch
      // of small bookkeeping lines (mode/permission-mode/last-prompt/queue-operation)
      // per restart, ahead of the real first message. With enough restarts these can
      // push the genuine first prompt past a 16KB head-read window even though the
      // message itself is tiny — the row showed up blank despite having real content.
      const home = process.env.HOME as string;
      const projPath = join(home, '.claude', 'projects', 'proj-bookkeeping-test');
      await mkdir(projPath, { recursive: true });

      const sessionId = '66666666-6666-6666-6666-666666666666';
      const bookkeepingLine = JSON.stringify({ type: 'mode', mode: 'normal', sessionId }) + '\n';
      // > 16KB (the old head-read size) but well under 128KB (the new one).
      const prefix = bookkeepingLine.repeat(Math.ceil(20000 / bookkeepingLine.length));
      const realLine =
        JSON.stringify({
          type: 'user',
          entrypoint: 'cli',
          message: { role: 'user', content: 'the real first message' },
        }) + '\n';
      expect(prefix.length).toBeGreaterThan(16384);

      await writeFile(join(projPath, `${sessionId}.jsonl`), prefix + realLine);

      const res = await harness.app.inject({
        method: 'GET',
        url: '/api/history/sessions?projectKey=proj-bookkeeping-test',
      });
      expect(res.statusCode).toBe(200);
      const row = JSON.parse(res.body).data.sessions.find((s: { sessionId: string }) => s.sessionId === sessionId);
      expect(row).toBeDefined();
      expect(row.firstPrompt).toBe('the real first message');
    });

    it('still falls back to the tail read when bookkeeping alone exceeds the new 128KB head window', async () => {
      // Raising the head buffer to 128KB helps most restart-heavy sessions, but an
      // even more extreme case (many more restarts) can still exceed it. This
      // proves the tail-read fallback itself is intact after the threshold
      // rewrite (`fileStat.size > headBuf.length` replacing the old hardcoded
      // 16384/65536) — the fallback's own logic, not the exact threshold value,
      // is what could have silently broken (e.g. a copy-paste slip that dropped
      // the `> headBuf.length` check entirely). The real message sits near the
      // end of the file, well inside the 32KB tail window, so a working fallback
      // finds it; a broken one leaves the row blank exactly like the bug this
      // whole fix addresses.
      const home = process.env.HOME as string;
      const projPath = join(home, '.claude', 'projects', 'proj-tail-fallback-test');
      await mkdir(projPath, { recursive: true });

      const sessionId = '88888888-8888-8888-8888-888888888888';
      const bookkeepingLine = JSON.stringify({ type: 'mode', mode: 'normal', sessionId }) + '\n';
      // Comfortably past the new 128KB head window (was 16KB), so the head read
      // never reaches a single "type":"user"/"assistant"/"summary" line.
      const prefix = bookkeepingLine.repeat(Math.ceil(140000 / bookkeepingLine.length));
      const realLine =
        JSON.stringify({
          type: 'user',
          entrypoint: 'cli',
          message: { role: 'user', content: 'found via tail fallback' },
        }) + '\n';
      expect(prefix.length).toBeGreaterThan(131072);

      await writeFile(join(projPath, `${sessionId}.jsonl`), prefix + realLine);

      const res = await harness.app.inject({
        method: 'GET',
        url: '/api/history/sessions?projectKey=proj-tail-fallback-test',
      });
      expect(res.statusCode).toBe(200);
      const row = JSON.parse(res.body).data.sessions.find((s: { sessionId: string }) => s.sessionId === sessionId);
      expect(row).toBeDefined();
      expect(row.firstPrompt).toBe('found via tail fallback');
    });
  });

  // ========== POST /api/sessions (with resumeSessionId) ==========

  describe('POST /api/sessions with resumeSessionId', () => {
    it('creates session from a remote case without local stat validation', async () => {
      // Remote cases go through /api/quick-start which skips local stat() of the workingDir.
      // /api/sessions always requires workingDir to exist on the local filesystem.
      const startShell = vi.spyOn(Session.prototype, 'startShell').mockResolvedValue(undefined);
      try {
        remoteStore.hosts = [
          {
            id: 'gpu-box',
            label: 'GPU Box',
            host: '10.0.0.42',
            username: 'ubuntu',
            commands: { codex: 'exec codx personal' },
          },
        ];
        remoteStore.cases = [{ name: 'gpu-work', type: 'remote', hostId: 'gpu-box', remotePath: '/home/ubuntu/work' }];

        const res = await harness.app.inject({
          method: 'POST',
          url: '/api/quick-start',
          payload: { caseName: 'gpu-work', mode: 'shell', name: 'Remote Shell' },
        });

        expect(res.statusCode).toBe(200);
        const body = JSON.parse(res.body);
        expect(body.success).toBe(true);
        expect(body.data.casePath).toBe('/home/ubuntu/work');
        const session = [...harness.ctx.sessions.values()].find((item) => item.id === body.data.sessionId);
        expect(session?.toState()).toMatchObject({
          workingDir: '/home/ubuntu/work',
          remote: expect.objectContaining({
            hostId: 'gpu-box',
            host: '10.0.0.42',
            username: 'ubuntu',
            remotePath: '/home/ubuntu/work',
            commands: { codex: 'exec codx personal' },
          }),
        });
      } finally {
        startShell.mockRestore();
      }
    });

    it('quick-start creates remote case sessions through ssh metadata', async () => {
      const startShell = vi.spyOn(Session.prototype, 'startShell').mockResolvedValue(undefined);
      try {
        remoteStore.hosts = [
          {
            id: 'gpu-box',
            label: 'GPU Box',
            host: '10.0.0.42',
            username: 'ubuntu',
            commands: { codex: 'exec codx personal' },
          },
        ];
        remoteStore.cases = [{ name: 'gpu-work', type: 'remote', hostId: 'gpu-box', remotePath: '/home/ubuntu/work' }];

        const res = await harness.app.inject({
          method: 'POST',
          url: '/api/quick-start',
          payload: { caseName: 'gpu-work', mode: 'shell' },
        });

        expect(res.statusCode).toBe(200);
        const body = JSON.parse(res.body);
        expect(body.success).toBe(true);
        expect(body.data.casePath).toBe('/home/ubuntu/work');
        const session = [...harness.ctx.sessions.values()].find((item) => item.id === body.data.sessionId);
        expect(session?.toState()).toMatchObject({
          workingDir: '/home/ubuntu/work',
          remote: expect.objectContaining({
            hostId: 'gpu-box',
            host: '10.0.0.42',
            username: 'ubuntu',
            remotePath: '/home/ubuntu/work',
          }),
        });
      } finally {
        startShell.mockRestore();
      }
    });

    it('rejects a remote quick-start that carries envOverrides (inert over ssh)', async () => {
      remoteStore.hosts = [{ id: 'gpu-box', label: 'GPU Box', host: '10.0.0.42', username: 'ubuntu' }];
      remoteStore.cases = [{ name: 'gpu-work', type: 'remote', hostId: 'gpu-box', remotePath: '/home/ubuntu/work' }];

      const res = await harness.app.inject({
        method: 'POST',
        url: '/api/quick-start',
        payload: { caseName: 'gpu-work', mode: 'claude', envOverrides: { CLAUDE_CODE_FOO: 'bar' } },
      });

      expect(res.statusCode).toBe(httpStatusForErrorCode(ApiErrorCode.INVALID_INPUT));
      expect(JSON.parse(res.body)).toMatchObject({ success: false, errorCode: ApiErrorCode.INVALID_INPUT });
    });

    it('rejects a remote quick-start when the remote host lacks tmux', async () => {
      remoteStore.hosts = [{ id: 'gpu-box', label: 'GPU Box', host: '10.0.0.42', username: 'ubuntu' }];
      remoteStore.cases = [{ name: 'gpu-work', type: 'remote', hostId: 'gpu-box', remotePath: '/home/ubuntu/work' }];
      remoteStore.tmuxCheck = {
        ok: false,
        error: 'remote host 10.0.0.42 needs tmux installed for durable remote sessions',
      };

      const res = await harness.app.inject({
        method: 'POST',
        url: '/api/quick-start',
        payload: { caseName: 'gpu-work', mode: 'shell' },
      });

      expect(res.statusCode).toBe(httpStatusForErrorCode(ApiErrorCode.OPERATION_FAILED));
      expect(JSON.parse(res.body)).toMatchObject({ success: false, errorCode: ApiErrorCode.OPERATION_FAILED });
    });

    describe('remote create/attach wakes a sleeping host (Wake-on-LAN)', () => {
      const host = (extra: Record<string, unknown> = {}) => ({
        id: 'hufflepuff',
        label: 'Hufflepuff',
        host: '192.168.50.137',
        username: 'j',
        wakeMac: '04:d9:f5:80:c6:58',
        ...extra,
      });
      const remoteCase = { name: 'hufflepuff-work', type: 'remote', hostId: 'hufflepuff', remotePath: '/home/j/work' };
      const quickStart = () =>
        harness.app.inject({
          method: 'POST',
          url: '/api/quick-start',
          payload: { caseName: 'hufflepuff-work', mode: 'shell' },
        });

      it('wakes the host before the tmux probe when the user runs a remote case', async () => {
        const startShell = vi.spyOn(Session.prototype, 'startShell').mockResolvedValue(undefined);
        try {
          remoteStore.hosts = [host()];
          remoteStore.cases = [remoteCase];
          wakeProbe.mockResolvedValue(false); // asleep

          const res = await quickStart();

          expect(res.statusCode).toBe(200);
          expect(JSON.parse(res.body).success).toBe(true);
          expect(wakeCommandRun).toHaveBeenCalledWith({ kind: 'mac', macs: [[4, 217, 245, 128, 198, 88]] });
          // The request budget, not the 90 s session default: the reverse proxy would
          // cut the request at 60 s while the session was still being built.
          expect(wakeWaitUntilReady).toHaveBeenCalledWith(expect.objectContaining({ hostId: 'hufflepuff' }), {
            timeoutMs: expect.any(Number),
            // The shutdown signal rides along so `WebServer.stop()` can end the poll.
            signal: expect.any(AbortSignal),
          });
          // Not asserted to the millisecond: the wake's own elapsed time is subtracted,
          // so a slow runner lands a few ms under the budget.
          const [, readyOpts] = wakeWaitUntilReady.mock.calls[0] as unknown as [unknown, { timeoutMs: number }];
          expect(readyOpts.timeoutMs).toBeLessThanOrEqual(REMOTE_WAKE_REQUEST_READY_TIMEOUT_MS);
          expect(readyOpts.timeoutMs).toBeGreaterThan(REMOTE_WAKE_REQUEST_READY_TIMEOUT_MS - 1_000);
        } finally {
          startShell.mockRestore();
        }
      });

      it('does not wake a host that answers, and never probes a host without a wake target', async () => {
        const startShell = vi.spyOn(Session.prototype, 'startShell').mockResolvedValue(undefined);
        try {
          remoteStore.hosts = [host()];
          remoteStore.cases = [remoteCase];
          // The fake probe answers `true` by default — a reachable host.
          expect((await quickStart()).statusCode).toBe(200);
          expect(wakeCommandRun).not.toHaveBeenCalled();

          // No wake target at all: not even a probe, so hosts without WoL keep the
          // exact behavior (and latency) they had before this feature.
          wakeProbe.mockClear();
          remoteStore.hosts = [host({ wakeMac: undefined })];
          expect((await quickStart()).statusCode).toBe(200);
          expect(wakeProbe).not.toHaveBeenCalled();
          expect(wakeCommandRun).not.toHaveBeenCalled();
        } finally {
          startShell.mockRestore();
        }
      });

      it('refuses the run when the host never comes back, and starts no session', async () => {
        remoteStore.hosts = [host()];
        remoteStore.cases = [remoteCase];
        wakeProbe.mockResolvedValue(false);
        wakeWaitUntilReady.mockResolvedValue(false);
        const sessionsBefore = harness.ctx.sessions.size;

        const res = await quickStart();

        expect(res.statusCode).toBe(httpStatusForErrorCode(ApiErrorCode.OPERATION_FAILED));
        expect(JSON.parse(res.body).error).toMatch(/did not come back after a wake-on-LAN request/);
        // No half-created session: the failure is the answer, not a dead tab.
        expect(harness.ctx.sessions.size).toBe(sessionsBefore);
      });

      it('blames the sleeping host, not tmux, when the host has no wake target', async () => {
        remoteStore.hosts = [host({ wakeMac: undefined })];
        remoteStore.cases = [remoteCase];
        remoteStore.tmuxCheck = {
          ok: false,
          error: 'remote host 192.168.50.137 needs tmux installed for durable remote sessions',
        };
        wakeProbe.mockResolvedValue(false);

        const res = await quickStart();

        expect(res.statusCode).toBe(httpStatusForErrorCode(ApiErrorCode.OPERATION_FAILED));
        expect(JSON.parse(res.body).error).toMatch(/has no wake-on-LAN target/);
      });

      it('keeps the tmux error when the host is up but tmux is really missing', async () => {
        remoteStore.hosts = [host()];
        remoteStore.cases = [remoteCase];
        remoteStore.tmuxCheck = {
          ok: false,
          error: 'remote host 192.168.50.137 needs tmux installed for durable remote sessions',
        };
        // Probe answers `true`: the ssh failure is genuinely about tmux.

        const res = await quickStart();

        expect(JSON.parse(res.body).error).toMatch(/needs tmux installed/);
      });

      it('wakes the host when attaching to a discovered remote session', async () => {
        const startInteractive = vi.spyOn(Session.prototype, 'startInteractive').mockResolvedValue(undefined);
        const startShell = vi.spyOn(Session.prototype, 'startShell').mockResolvedValue(undefined);
        try {
          remoteStore.hosts = [host()];
          wakeProbe.mockResolvedValue(false);

          const res = await harness.app.inject({
            method: 'POST',
            url: '/api/sessions',
            payload: { attachRemoteSession: { hostId: 'hufflepuff', remoteSessionName: 'codeman-abc12345' } },
          });

          expect(res.statusCode).toBe(200);
          expect(wakeCommandRun).toHaveBeenCalledTimes(1);
        } finally {
          startInteractive.mockRestore();
          startShell.mockRestore();
        }
      });
    });

    it('does not run local codex availability check for a remote codex case', async () => {
      // A remote codex case must NOT be blocked by the LOCAL codex availability gate
      // (the CLI runs on the remote host). Probe is stubbed ok in remoteStore.tmuxCheck.
      const startInteractive = vi.spyOn(Session.prototype, 'startInteractive').mockResolvedValue(undefined);
      try {
        remoteStore.hosts = [
          { id: 'gpu-box', label: 'GPU Box', host: '10.0.0.42', username: 'ubuntu', commands: { codex: 'exec codx' } },
        ];
        remoteStore.cases = [{ name: 'gpu-work', type: 'remote', hostId: 'gpu-box', remotePath: '/home/ubuntu/work' }];

        const res = await harness.app.inject({
          method: 'POST',
          url: '/api/quick-start',
          payload: { caseName: 'gpu-work', mode: 'codex' },
        });

        expect(res.statusCode).toBe(200);
        expect(JSON.parse(res.body).success).toBe(true);
      } finally {
        startInteractive.mockRestore();
      }
    });

    it('creates session with valid resumeSessionId', async () => {
      const res = await harness.app.inject({
        method: 'POST',
        url: '/api/sessions',
        payload: {
          name: 'resume-test',
          mode: 'claude',
          workingDir: process.env.HOME || '/tmp',
          resumeSessionId: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
        },
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(true);
      expect(body.data.session).toBeDefined();
    });

    it('rejects invalid resumeSessionId format', async () => {
      const res = await harness.app.inject({
        method: 'POST',
        url: '/api/sessions',
        payload: {
          name: 'bad-resume',
          mode: 'claude',
          workingDir: process.env.HOME || '/tmp',
          resumeSessionId: 'not-a-uuid',
        },
      });
      expect(res.statusCode).toBe(400);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(false);
    });

    it('creates session without resumeSessionId (optional field)', async () => {
      const res = await harness.app.inject({
        method: 'POST',
        url: '/api/sessions',
        payload: {
          name: 'no-resume',
          mode: 'claude',
          workingDir: process.env.HOME || '/tmp',
        },
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(true);
    });
  });
});
