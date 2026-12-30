/**
 * @fileoverview Claude transcript normalization tests for the response viewer.
 *
 * Uses app.inject() with a temporary HOME; no real ports or user transcripts.
 * Port: N/A
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installRouteErrorHandler } from '../../src/web/route-error-handler.js';
import { JSDOM } from 'jsdom';
import { attachmentRegistry } from '../../src/attachment-registry.js';
import { upsertAttachmentHistory } from '../../src/session-attachment-history.js';
import { registerFileRoutes } from '../../src/web/routes/file-routes.js';
import { registerSessionRoutes } from '../../src/web/routes/session-routes.js';
import { ApiErrorCode, httpStatusForErrorCode } from '../../src/types.js';
import { createMockRouteContext, type MockRouteContext } from '../mocks/index.js';
import { KEEP_WARM_NUDGE } from '../../src/prompt-cache-keepwarm.js';

interface LocalHarness {
  app: FastifyInstance;
  ctx: MockRouteContext & {
    syncSentFiles?: NonNullable<Parameters<typeof registerSessionRoutes>[1]['syncSentFiles']>;
  };
}

async function createEnvelopeHarness(): Promise<LocalHarness> {
  const app = Fastify({ logger: false });
  await app.register(fastifyCookie);
  const ctx = createMockRouteContext();
  Object.assign(ctx._session, {
    upsertAttachmentHistory(item: Parameters<typeof upsertAttachmentHistory>[1]) {
      ctx._session.attachmentHistory = upsertAttachmentHistory(ctx._session.attachmentHistory, item);
    },
  });
  app.addHook('onRequest', async (req) => {
    const username = req.headers['x-test-user'];
    if (typeof username === 'string') req.authUser = { username, role: 'user' } as typeof req.authUser;
  });
  registerSessionRoutes(app, ctx);
  registerFileRoutes(app, ctx);

  app.addHook('preSerialization', (req, reply, payload: unknown, done) => {
    if (!req.url.startsWith('/api') || payload === null || typeof payload !== 'object') {
      return done(null, payload);
    }
    const response = payload as { success?: unknown; errorCode?: unknown };
    if (response.success === false) {
      if (reply.statusCode === 200 && typeof response.errorCode === 'string') {
        reply.code(httpStatusForErrorCode(response.errorCode as ApiErrorCode));
      }
      return done(null, payload);
    }
    if (response.success === true) return done(null, payload);
    return done(null, { success: true, data: payload });
  });

  installRouteErrorHandler(app);
  await app.ready();
  return { app, ctx };
}

const userEntry = (text: string, extras: Record<string, unknown> = {}) => ({
  type: 'user',
  timestamp: '2026-07-21T00:00:00Z',
  message: { content: [{ type: 'text', text }] },
  ...extras,
});

function sendEntries(id: string, paths: string[], caption = '', name = 'SendUserFile') {
  return [
    { type: 'assistant', message: { content: [{ type: 'tool_use', id, name }] } },
    {
      type: 'user',
      timestamp: '2026-07-21T00:00:02Z',
      message: { content: [{ type: 'tool_result', tool_use_id: id }] },
      toolUseResult: {
        caption,
        attachments: paths.map((path) => ({ path, size: 60, image_width: 40, image_height: 30 })),
      },
    },
  ];
}

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jQioAAAAASUVORK5CYII=',
  'base64'
);

const assistantEntry = (text: string, timestamp: string) => ({
  type: 'assistant',
  timestamp,
  message: { content: [{ type: 'text', text }] },
});

/**
 * A prompt typed while Claude is working. Shape copied from a real CLI 2.1.251
 * row: the CLI's own queue entries carry commandMode 'task-notification' and no
 * `origin` key at all, which is what separates them from the human's.
 */
const queuedEntry = (prompt: string, timestamp: string, kind: 'human' | 'task-notification' = 'human') => ({
  type: 'attachment',
  timestamp,
  attachment: {
    type: 'queued_command',
    prompt,
    source_uuid: `src-${timestamp}`,
    commandMode: kind === 'human' ? 'prompt' : 'task-notification',
    ...(kind === 'human' ? { origin: { kind: 'human' } } : {}),
    timestamp,
  },
});

describe('GET /api/sessions/:id/last-response (claude)', () => {
  let harness: LocalHarness;
  let testHome: string;
  let previousHome: string | undefined;

  beforeEach(async () => {
    testHome = mkdtempSync(join(tmpdir(), 'codeman-claude-rv-'));
    previousHome = process.env.HOME;
    process.env.HOME = testHome;
    harness = await createEnvelopeHarness();
  });

  afterEach(async () => {
    attachmentRegistry.clearSession(harness.ctx._session.id);
    vi.unstubAllEnvs();
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    rmSync(testHome, { recursive: true, force: true });
    await harness.app.close();
  });

  function writeTranscript(sessionId: string, entries: unknown[]): void {
    const projectDir = join(testHome, '.claude', 'projects', '-workspace');
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(projectDir, `${sessionId}.jsonl`), entries.map((entry) => JSON.stringify(entry)).join('\n'));
  }

  async function getLastResponse(sessionId: string, full = false) {
    const response = await harness.app.inject({
      method: 'GET',
      url: `/api/sessions/${sessionId}/last-response${full ? '?context=full' : ''}`,
    });
    return { response, body: JSON.parse(response.body) };
  }

  function createWorkspace(owner?: string) {
    const session = harness.ctx._session;
    const id = session.id;
    session.mode = 'claude';
    session.workingDir = join(testHome, 'workspace');
    Object.assign(session, { claudeSessionId: id, owner });
    mkdirSync(session.workingDir);
    return session;
  }

  it('registers files before Chat opens and keeps their paths private', async () => {
    const session = createWorkspace();
    const picture = join(session.workingDir, 'one.png');
    writeFileSync(picture, PNG);
    writeTranscript(session.id, [userEntry('show me'), ...sendEntries('one', [picture], `See ${picture}`)]);
    const list = await harness.app.inject(`/api/sessions/${session.id}/attachments`);
    const [item] = list.json().data.items;
    expect(item).toMatchObject({ fileName: 'one.png', attachmentType: 'image', missing: false });
    expect(list.body).not.toContain(picture);
    expect(item).not.toHaveProperty('sentFile');

    const { response, body } = await getLastResponse(session.id, true);
    expect(response.body).not.toContain(picture);
    expect(body.data.sentFiles).toEqual([
      {
        after: 1,
        turn: 1,
        timestamp: '2026-07-21T00:00:02Z',
        caption: 'See one.png',
        files: [
          {
            name: 'one.png',
            width: 40,
            height: 30,
            size: PNG.length,
            image: true,
            attachmentId: item.attachmentId,
            url: item.rawUrl,
          },
        ],
      },
    ]);
    expect(session.getAttachmentHistoryForPersist()).toMatchObject([
      { externalPath: picture, timestamp: Date.parse('2026-07-21T00:00:02Z'), sentFile: true },
    ]);
    expect(harness.ctx.persistSessionState).toHaveBeenCalledTimes(1);
    expect((await getLastResponse(session.id)).body.data.sentFiles).toBeUndefined();
    expect(
      (await harness.app.inject(`/api/sessions/${session.id}/last-response?context=turn`)).json().data.sentFiles
    ).toBeUndefined();
  });

  it('checks ownership before reading or registering sent files', async () => {
    vi.stubEnv('CODEMAN_MULTIUSER', '1');
    const session = createWorkspace('owner');
    const picture = join(session.workingDir, 'one.png');
    writeFileSync(picture, PNG);
    writeTranscript(session.id, sendEntries('one', [picture]));
    const sync = vi.spyOn(harness.ctx, 'syncSentFiles');
    for (const endpoint of ['last-response?context=full', 'attachments']) {
      const response = await harness.app.inject({
        url: `/api/sessions/${session.id}/${endpoint}`,
        headers: { 'x-test-user': 'other' },
      });
      expect(response.statusCode).toBe(404);
    }
    expect(sync).not.toHaveBeenCalled();
    expect(session.attachmentHistory).toEqual([]);
    const allowed = await harness.app.inject({
      url: `/api/sessions/${session.id}/attachments`,
      headers: { 'x-test-user': 'owner' },
    });
    expect(allowed.statusCode).toBe(200);
    expect(sync).toHaveBeenCalledOnce();
    const [item] = allowed.json().data.items;
    const deniedRaw = await harness.app.inject({ url: item.rawUrl, headers: { 'x-test-user': 'other' } });
    expect(deniedRaw.statusCode).toBe(404);
  });

  it('rechecks missing files, changed content, and symlinks on the list and by-id routes', async () => {
    const session = createWorkspace();
    const picture = join(session.workingDir, 'one.png');
    const other = join(testHome, 'outside.png');
    writeFileSync(other, PNG);
    writeFileSync(picture, PNG);
    writeTranscript(session.id, sendEntries('one', [picture]));
    const initial = await getLastResponse(session.id, true);
    const { url } = initial.body.data.sentFiles[0].files[0];
    expect((await harness.app.inject(url)).rawPayload).toEqual(PNG);

    const refused = async () => {
      expect((await harness.app.inject(url)).statusCode).toBe(404);
      const list = (await harness.app.inject(`/api/sessions/${session.id}/attachments`)).json().data.items;
      expect(list[0]).toMatchObject({ missing: true, fileName: 'one.png' });
      expect(list[0]).not.toHaveProperty('rawUrl');
      const chat = await getLastResponse(session.id, true);
      expect(chat.body.data.sentFiles[0].files).toEqual([{ name: 'one.png' }]);
    };

    writeFileSync(picture, '<svg onload="alert(1)"></svg>');
    await refused();
    unlinkSync(picture);
    await refused();
    symlinkSync(other, picture);
    await refused();
  });

  it('keeps an unreadable sent file unavailable without reporting it missing', async () => {
    const session = createWorkspace();
    const picture = join(session.workingDir, 'one.png');
    writeFileSync(picture, PNG);
    writeTranscript(session.id, sendEntries('one', [picture]));
    const initial = await getLastResponse(session.id, true);
    const { url } = initial.body.data.sentFiles[0].files[0];
    const stat = fsPromises.stat;
    const probe = vi.spyOn(fsPromises, 'stat').mockImplementation(async (path, options) => {
      if (path === picture) throw Object.assign(new Error('unavailable'), { code: 'EIO' });
      return stat(path, options);
    });
    try {
      expect((await harness.app.inject(url)).statusCode).toBe(503);
      const list = (await harness.app.inject(`/api/sessions/${session.id}/attachments`)).json().data.items;
      expect(list[0]).toMatchObject({ missing: false, fileName: 'one.png' });
      expect(list[0]).not.toHaveProperty('rawUrl');
      const chat = await getLastResponse(session.id, true);
      expect(chat.body.data.sentFiles[0].files).toEqual([{ name: 'one.png' }]);
    } finally {
      probe.mockRestore();
    }
  });

  it('sweeps 220 transcript calls against actual attachment bytes and Chat rendering', async () => {
    const session = createWorkspace();
    const fixture = (name: string, data: string | Buffer) => {
      const path = join(session.workingDir, name);
      writeFileSync(path, data);
      return path;
    };
    const missing = join(session.workingDir, 'missing.png');
    const png = fixture('image.png', PNG);
    const jpeg = fixture('image.jpeg', Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(20)]));
    const webp = fixture('image.webp', 'RIFF....WEBPimage fixture');
    const gif = fixture('image.gif', 'GIF89a image fixture');
    const pdf = fixture('paper.pdf', '%PDF-1.7 document fixture');
    const txt = fixture('notes.txt', 'Plain text');
    const csv = fixture('data.csv', 'a,b\n1,2\n');
    const svg = fixture('active.svg', '<svg><script>alert(1)</script></svg>');
    const zip = fixture('bundle.zip', 'PK\x03\x04 archive fixture');
    const exe = fixture('program.exe', 'MZ binary fixture');
    const html = fixture('active.html', '<html><script>alert(1)</script></html>');
    const binary = fixture('binary.txt', Buffer.from([0x00, 0xff, 0xfe]));
    const spoof = fixture('spoof.png', '<img src=x onerror=alert(1)>');
    const payload = '<img src=x onerror=alert(1)>';
    const unsafeName = fixture(`${payload}.txt`, 'A file with a literal name');
    const outer = join(testHome, 'outside.png');
    writeFileSync(outer, PNG);
    const escape = join(session.workingDir, 'escape.png');
    symlinkSync(outer, escape);
    const blockedDir = join(session.workingDir, 'blocked');
    mkdirSync(blockedDir);
    const blocked = fixture('blocked/image.png', PNG);
    vi.stubEnv('CODEMAN_ATTACHMENT_BLOCKED_PATHS', blockedDir);
    const entries: unknown[] = [userEntry('Send the files')];
    const expected: Array<{ files: Array<[string, boolean]>; caption: string }> = [];

    for (let round = 0; round < 10; round++) {
      const cases: Array<{ kind: string; files: Array<[string, boolean]>; caption?: string }> = [
        { kind: 'png', files: [[png, true]] },
        { kind: 'jpeg', files: [[jpeg, true]] },
        { kind: 'webp', files: [[webp, true]] },
        { kind: 'gif', files: [[gif, true]] },
        { kind: 'pdf', files: [[pdf, true]] },
        { kind: 'txt', files: [[txt, true]] },
        { kind: 'csv', files: [[csv, true]] },
        { kind: 'svg', files: [[svg, false]] },
        { kind: 'zip', files: [[zip, false]] },
        { kind: 'missing', files: [[missing, false]] },
        { kind: 'traversal', files: [[`${session.workingDir}/../outside.png`, false]] },
        { kind: 'symlink', files: [[escape, false]] },
        { kind: 'exe', files: [[exe, false]] },
        { kind: 'html', files: [[html, false]] },
        { kind: 'binary-text', files: [[binary, false]] },
        { kind: 'spoof', files: [[spoof, false]] },
        { kind: 'blocked-tree', files: [[blocked, false]] },
        { kind: 'xss', files: [[unsafeName, true]], caption: payload },
        { kind: 'duplicate', files: [[png, true]] },
        {
          kind: 'multi',
          files: [
            [pdf, true],
            [txt, true],
            [missing, false],
          ],
        },
      ];
      for (const { kind, files, caption = kind } of cases) {
        const pair = sendEntries(
          `${round}-${kind}`,
          files.map(([path]) => path),
          caption
        );
        entries.push(...pair);
        expected.push({ files, caption });
        if (kind === 'duplicate') entries.push(...pair);
      }
      entries.push(...sendEntries(`${round}-ignored`, [png], 'Ignore', 'Read'));
    }

    writeTranscript(session.id, entries);
    const { response, body } = await getLastResponse(session.id, true);
    expect(response.statusCode).toBe(200);
    expect((entries.length - 1) / 2).toBe(220);
    expect(body.data.sentFiles).toHaveLength(200);
    expect(response.body).not.toContain(testHome);
    const dom = new JSDOM('', { runScripts: 'outside-only' });
    const source = (name: string) => readFileSync(join(process.cwd(), 'src/web/public', name), 'utf8');
    const app = dom.window.eval(`
      class CodemanApp {
        _buildResponseViewerMessage(text) {
          const row = document.createElement('div');
          const caption = document.createElement('div');
          caption.className = 'rv-text';
          caption.innerHTML = text;
          row.append(caption);
          return row;
        }
        _chatViewT(text) { return text; }
        formatFileSize(n) { return String(n); }
      }
      ${source('chat-view.js')}
      new CodemanApp();
    `);
    app._chatView = { sessionId: session.id };
    const checked = new Map<string, Buffer>();
    let allowed = 0;
    let omitted = 0;
    try {
      for (const [index, { files, caption }] of expected.entries()) {
        const group = body.data.sentFiles[index];
        expect(group.caption).toBe(caption);
        expect(group.files).toHaveLength(files.length);
        const node = app._chatViewBuildMessage({ kind: 'files', text: group.caption, files: group.files }, 'Session');
        expect(node.querySelector('.rv-text').textContent).toBe(caption);
        expect(node.querySelector('[onerror], [onload], script, svg, img[src="x"]')).toBeNull();
        for (const [fileIndex, [path, serve]] of files.entries()) {
          const file = group.files[fileIndex];
          expect(file.name).toBe(path.split('/').at(-1));
          if (!serve) {
            expect(file).toEqual({ name: file.name });
            omitted++;
            continue;
          }
          expect(file.attachmentId).toBeTruthy();
          expect(file.url).toBe(`/api/sessions/${session.id}/attachments/${file.attachmentId}/raw`);
          if (!checked.has(file.url)) {
            const raw = await harness.app.inject(file.url);
            expect(raw.statusCode).toBe(200);
            expect(raw.headers['x-content-type-options']).toBe('nosniff');
            checked.set(file.url, raw.rawPayload);
          }
          expect(checked.get(file.url)).toEqual(readFileSync(path));
          allowed++;
        }
      }
    } finally {
      dom.window.close();
    }
    expect({ allowed, omitted, distinctServed: checked.size }).toEqual({
      allowed: 110,
      omitted: 110,
      distinctServed: 8,
    });
    expect(session.attachmentHistory).toHaveLength(8);
  });

  it('draws a typed slash command as typed, leaves out the skill body and /clear', async () => {
    const id = harness.ctx._session.id;
    (harness.ctx._session as typeof harness.ctx._session & { claudeSessionId: string }).claudeSessionId = id;
    harness.ctx._session.mode = 'claude';
    writeTranscript(id, [
      // Claude Code 2.1.331's rows for a typed skill: the command, then the skill body as a meta row.
      userEntry('<command-message>dual-review</command-message>\n<command-name>/dual-review</command-name>'),
      userEntry('Base directory for this skill: /x/.claude/skills/dual-review\n\n# Dual review', { isMeta: true }),
      assistantEntry('Both reviews are done.', '2026-07-21T00:00:01Z'),
      // A built-in with arguments, and a /clear.
      userEntry(
        '<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>opus</command-args>'
      ),
      userEntry(
        '<command-name>/clear</command-name>\n<command-message>clear</command-message>\n<command-args></command-args>'
      ),
      userEntry(
        '<command-name>/clear</command-name>\n<command-message>clear</command-message>\n<command-args>my name</command-args>'
      ),
    ]);
    const full = await getLastResponse(id, true);
    expect(full.body.data.messages.map((m: { role: string; text: string }) => [m.role, m.text])).toEqual([
      ['user', '/dual-review'],
      ['assistant', 'Both reviews are done.'],
      ['user', '/model opus'],
    ]);
  });

  it('draws a `!` command as typed, and its output as a code block Claude did not write', async () => {
    const id = harness.ctx._session.id;
    (harness.ctx._session as typeof harness.ctx._session & { claudeSessionId: string }).claudeSessionId = id;
    harness.ctx._session.mode = 'claude';
    writeTranscript(id, [
      // Claude Code 2.1.331's rows for `!git status`: the command, then its output.
      userEntry('<bash-input>git status</bash-input>'),
      userEntry('<bash-stdout>On branch main</bash-stdout><bash-stderr></bash-stderr>'),
      // The same command again is a second run, and a command that printed nothing draws no output.
      userEntry('<bash-input>git status</bash-input>'),
      userEntry('<bash-stdout>On branch main</bash-stdout><bash-stderr></bash-stderr>'),
      userEntry('<bash-input>true</bash-input>'),
      userEntry('<bash-stdout></bash-stdout><bash-stderr></bash-stderr>'),
    ]);
    const full = await getLastResponse(id, true);
    const messages = full.body.data.messages as { role: string; text: string; shellOutput?: boolean }[];
    expect(messages.map((m) => [m.role, m.text, !!m.shellOutput])).toEqual([
      ['user', '!git status', false],
      ['assistant', '```\nOn branch main\n```', true],
      ['user', '!git status', false],
      ['assistant', '```\nOn branch main\n```', true],
      ['user', '!true', false],
    ]);
    // Shell output is never Claude's last message.
    const last = await getLastResponse(id);
    expect(last.body.data.text ?? '').not.toContain('On branch main');
  });

  it('draws a replayed typed command once, and a repeat after a reply twice', async () => {
    const id = harness.ctx._session.id;
    (harness.ctx._session as typeof harness.ctx._session & { claudeSessionId: string }).claudeSessionId = id;
    harness.ctx._session.mode = 'claude';
    const typedRows = (full: { body: { data: { messages: { role: string; text: string }[] } } }) =>
      full.body.data.messages.filter((m) => m.role === 'user' && m.text === '/compact').length;

    // A restore replays the command row before any assistant text: it is drawn once.
    writeTranscript(id, [
      userEntry('<command-name>/compact</command-name>'),
      userEntry('<command-name>/compact</command-name>'),
    ]);
    expect(typedRows(await getLastResponse(id, true))).toBe(1);

    // The same command typed again after a reply is a second turn: it is drawn twice.
    writeTranscript(id, [
      userEntry('<command-name>/compact</command-name>'),
      assistantEntry('Compacted.', '2026-07-21T00:00:01Z'),
      userEntry('<command-name>/compact</command-name>'),
    ]);
    expect(typedRows(await getLastResponse(id, true))).toBe(2);
  });

  it('recovers a placeholder tmux session by UUID prefix and renders one message per model message', async () => {
    const restoredId = 'restored-40568a29';
    const conversationId = '40568a29-d4eb-4eb6-b671-8401428e4f39';
    const session = harness.ctx._session as typeof harness.ctx._session & {
      claudeSessionId: string;
      adoptClaudeSessionId: ReturnType<typeof vi.fn>;
    };
    harness.ctx.sessions.delete(session.id);
    session.id = restoredId;
    session.mode = 'claude';
    session.workingDir = '/wrong/recovered/cwd';
    session.claudeSessionId = restoredId;
    session.adoptClaudeSessionId = vi.fn((newId: string) => {
      session.claudeSessionId = newId;
    });
    harness.ctx.sessions.set(restoredId, session);

    writeTranscript(conversationId, [
      userEntry('first prompt'),
      userEntry('first prompt'), // restore replay before any assistant output
      { type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'hidden' }] } },
      assistantEntry('Checking the files.', '2026-07-21T00:00:01Z'),
      { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tool-1' }] } },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tool-1' }] } },
      assistantEntry('Checking the files.', '2026-07-21T00:00:02Z'), // replayed snapshot
      assistantEntry('The first result is ready.', '2026-07-21T00:00:03Z'),
      userEntry('[Image dimensions generated by the CLI]', { isMeta: true }),
      userEntry('<command-name>/status</command-name>'),
      userEntry('Another Claude session sent a message: <teammate-message>done</teammate-message>'),
      userEntry('<task-notification>background agent completed</task-notification>'),
      userEntry('This session is being continued from a previous conversation', { isCompactSummary: true }),
      userEntry('second prompt'),
      assistantEntry('First half.', '2026-07-21T00:00:04Z'),
      { ...assistantEntry('sidechain text', '2026-07-21T00:00:05Z'), isSidechain: true },
      assistantEntry('Second half.', '2026-07-21T00:00:06Z'),
    ]);

    const full = await getLastResponse(restoredId, true);
    expect(full.response.statusCode).toBe(200);
    expect(full.body.data).toEqual({
      text: 'Second half.',
      timestamp: '2026-07-21T00:00:06Z',
      // #169's guarantees all still hold and this array proves them: the replayed
      // 'first prompt' row, the replayed 'Checking the files.' snapshot, the
      // sidechain row and the four synthetic rows are absent. The typed `/status`
      // command shows as the user typed it, in the same turn as the prompt after it.
      // Only the GROUPING
      // UNIT narrows, from one card per human turn to one card per model
      // message, carried by `turn` instead of by a '\n\n' joiner.
      messages: [
        {
          kind: 'prompt',
          label: 'Prompt',
          role: 'user',
          text: 'first prompt',
          timestamp: '2026-07-21T00:00:00Z',
          turn: 1,
        },
        {
          kind: 'response',
          label: 'Response',
          role: 'assistant',
          text: 'Checking the files.',
          timestamp: '2026-07-21T00:00:01Z',
          turn: 1,
        },
        {
          kind: 'response',
          label: 'Response',
          role: 'assistant',
          text: 'The first result is ready.',
          timestamp: '2026-07-21T00:00:03Z',
          turn: 1,
        },
        {
          kind: 'prompt',
          label: 'Prompt',
          role: 'user',
          text: '/status',
          timestamp: '2026-07-21T00:00:00Z',
          turn: 2,
        },
        {
          kind: 'prompt',
          label: 'Prompt',
          role: 'user',
          text: 'second prompt',
          timestamp: '2026-07-21T00:00:00Z',
          turn: 2,
        },
        {
          kind: 'response',
          label: 'Response',
          role: 'assistant',
          text: 'First half.',
          timestamp: '2026-07-21T00:00:04Z',
          turn: 2,
        },
        {
          kind: 'response',
          label: 'Response',
          role: 'assistant',
          text: 'Second half.',
          timestamp: '2026-07-21T00:00:06Z',
          turn: 2,
        },
      ],
    });
    expect(session.adoptClaudeSessionId).toHaveBeenCalledWith(conversationId);

    const brief = await getLastResponse(restoredId);
    expect(brief.body.data).toEqual({ text: 'Second half.', timestamp: '2026-07-21T00:00:06Z' });
  });

  it('keeps an identical user prompt when it occurs again after an assistant response', async () => {
    const sessionId = harness.ctx._session.id;
    const session = harness.ctx._session as typeof harness.ctx._session & {
      claudeSessionId: string;
      adoptClaudeSessionId: ReturnType<typeof vi.fn>;
    };
    session.claudeSessionId = sessionId;
    session.adoptClaudeSessionId = vi.fn();
    writeTranscript(sessionId, [
      userEntry('continue'),
      assistantEntry('First answer.', '2026-07-21T00:00:01Z'),
      userEntry('continue'),
      assistantEntry('Second answer.', '2026-07-21T00:00:02Z'),
    ]);

    const { body } = await getLastResponse(sessionId, true);
    expect(body.data.messages.map((message: { role: string; text: string }) => [message.role, message.text])).toEqual([
      ['user', 'continue'],
      ['assistant', 'First answer.'],
      ['user', 'continue'],
      ['assistant', 'Second answer.'],
    ]);
  });

  it('starts a transcript watcher for the chat view when the session has none, and only then', async () => {
    const sessionId = harness.ctx._session.id;
    const session = harness.ctx._session as typeof harness.ctx._session & {
      claudeSessionId: string;
      adoptClaudeSessionId: ReturnType<typeof vi.fn>;
    };
    session.claudeSessionId = sessionId;
    session.adoptClaudeSessionId = vi.fn();
    writeTranscript(sessionId, [userEntry('Hi'), assistantEntry('Hello.', '2026-07-21T00:00:01Z')]);
    const start = harness.ctx.startTranscriptWatcher as ReturnType<typeof vi.fn>;
    const current = harness.ctx.getTranscriptPath as ReturnType<typeof vi.fn>;

    // The brief view and agent pollers read without starting anything.
    await getLastResponse(sessionId, false);
    expect(start).not.toHaveBeenCalled();

    await getLastResponse(sessionId, true);
    expect(start).toHaveBeenCalledTimes(1);
    expect(start.mock.calls[0][0]).toBe(sessionId);
    expect(String(start.mock.calls[0][1])).toMatch(new RegExp(`${sessionId}\\.jsonl$`));

    // A watcher already running (a hook reported its path) is left alone.
    current.mockReturnValue('/some/path.jsonl');
    await getLastResponse(sessionId, true);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('moves a watcher it started itself to the new file after /clear', async () => {
    const sessionId = harness.ctx._session.id;
    const session = harness.ctx._session as typeof harness.ctx._session & {
      claudeSessionId: string;
      adoptClaudeSessionId: ReturnType<typeof vi.fn>;
    };
    session.claudeSessionId = sessionId;
    session.adoptClaudeSessionId = vi.fn();
    writeTranscript(sessionId, [userEntry('Hi'), assistantEntry('Hello.', '2026-07-21T00:00:01Z')]);
    const start = harness.ctx.startTranscriptWatcher as ReturnType<typeof vi.fn>;
    const current = harness.ctx.getTranscriptPath as ReturnType<typeof vi.fn>;

    await getLastResponse(sessionId, true);
    expect(start).toHaveBeenCalledTimes(1);
    const fileA = String(start.mock.calls[0][1]);
    current.mockReturnValue(fileA);

    // The same file again: nothing to move.
    await getLastResponse(sessionId, true);
    expect(start).toHaveBeenCalledTimes(1);

    // A /clear starts a new conversation file, and no hook moves the watcher onto it.
    const clearedId = 'b0c1d2e3-0000-4000-8000-000000000001';
    session.claudeSessionId = clearedId;
    writeTranscript(clearedId, [userEntry('After clear'), assistantEntry('Fresh.', '2026-07-21T00:00:02Z')]);
    await getLastResponse(sessionId, true);
    expect(start).toHaveBeenCalledTimes(2);
    expect(start.mock.calls[1][0]).toBe(sessionId);
    expect(String(start.mock.calls[1][1])).toMatch(new RegExp(`${clearedId}\\.jsonl$`));
  });

  it('never moves a watcher whose path a hook set', async () => {
    const sessionId = harness.ctx._session.id;
    const session = harness.ctx._session as typeof harness.ctx._session & {
      claudeSessionId: string;
      adoptClaudeSessionId: ReturnType<typeof vi.fn>;
    };
    session.claudeSessionId = sessionId;
    session.adoptClaudeSessionId = vi.fn();
    writeTranscript(sessionId, [userEntry('Hi'), assistantEntry('Hello.', '2026-07-21T00:00:01Z')]);
    const start = harness.ctx.startTranscriptWatcher as ReturnType<typeof vi.fn>;
    const current = harness.ctx.getTranscriptPath as ReturnType<typeof vi.fn>;

    // A hook started the watcher on a path this read never recorded.
    current.mockReturnValue('/hook/reported.jsonl');
    await getLastResponse(sessionId, true);
    const clearedId = 'b0c1d2e3-0000-4000-8000-000000000002';
    session.claudeSessionId = clearedId;
    writeTranscript(clearedId, [userEntry('After clear'), assistantEntry('Fresh.', '2026-07-21T00:00:02Z')]);
    await getLastResponse(sessionId, true);
    expect(start).not.toHaveBeenCalled();
  });

  it('leaves a watcher it started alone once a hook moved it', async () => {
    const sessionId = harness.ctx._session.id;
    const session = harness.ctx._session as typeof harness.ctx._session & {
      claudeSessionId: string;
      adoptClaudeSessionId: ReturnType<typeof vi.fn>;
    };
    session.claudeSessionId = sessionId;
    session.adoptClaudeSessionId = vi.fn();
    writeTranscript(sessionId, [userEntry('Hi'), assistantEntry('Hello.', '2026-07-21T00:00:01Z')]);
    const start = harness.ctx.startTranscriptWatcher as ReturnType<typeof vi.fn>;
    const current = harness.ctx.getTranscriptPath as ReturnType<typeof vi.fn>;

    // The read starts the watcher on transcript A.
    current.mockReturnValue(null);
    await getLastResponse(sessionId, true);
    expect(start).toHaveBeenCalledTimes(1);

    // A hook then moves it to B, and a /clear leaves the conversation in C.
    current.mockReturnValue('/hook/moved.jsonl');
    const clearedId = 'b0c1d2e3-0000-4000-8000-000000000003';
    session.claudeSessionId = clearedId;
    writeTranscript(clearedId, [userEntry('After clear'), assistantEntry('Fresh.', '2026-07-21T00:00:02Z')]);
    await getLastResponse(sessionId, true);
    expect(start).toHaveBeenCalledTimes(1);

    // The read forgot its record, so a later read leaves the hook's watcher alone too.
    await getLastResponse(sessionId, true);
    expect(start).toHaveBeenCalledTimes(1);

    // Even once the watcher is back on the path the read first recorded, and the conversation
    // moved on to a new file: a read that still held its record would move the watcher there.
    current.mockReturnValue(String(start.mock.calls[0][1]));
    const laterId = 'b0c1d2e3-0000-4000-8000-000000000004';
    session.claudeSessionId = laterId;
    writeTranscript(laterId, [userEntry('Later'), assistantEntry('Later still.', '2026-07-21T00:00:03Z')]);
    await getLastResponse(sessionId, true);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('starts no transcript watcher for a session removed while the read was in flight', async () => {
    const sessionId = harness.ctx._session.id;
    const session = harness.ctx._session as typeof harness.ctx._session & {
      claudeSessionId: string;
      adoptClaudeSessionId: ReturnType<typeof vi.fn>;
    };
    session.claudeSessionId = sessionId;
    session.adoptClaudeSessionId = vi.fn();
    writeTranscript(sessionId, [userEntry('Hi'), assistantEntry('Hello.', '2026-07-21T00:00:01Z')]);
    const start = harness.ctx.startTranscriptWatcher as ReturnType<typeof vi.fn>;

    // A delete or detach between the route's lookup and the transcript scan leaves the
    // session out of the server's map; nothing would ever stop a watcher started for it.
    harness.ctx.sessions.delete(sessionId);
    const result = await harness.ctx.lastResponseFor!(session as never, 'full');
    expect(start).not.toHaveBeenCalled();
    expect((result as { messages?: unknown[] }).messages?.length).toBeGreaterThan(0);
  });

  it('remembers where a transcript was found, and scans again once the file moved', async () => {
    const sessionId = harness.ctx._session.id;
    const session = harness.ctx._session as typeof harness.ctx._session & {
      claudeSessionId: string;
      adoptClaudeSessionId: ReturnType<typeof vi.fn>;
    };
    session.claudeSessionId = sessionId;
    session.adoptClaudeSessionId = vi.fn();
    writeTranscript(sessionId, [userEntry('Hi'), assistantEntry('Hello.', '2026-07-21T00:00:01Z')]);
    const projectsDir = join(testHome, '.claude', 'projects');
    const readdir = vi.spyOn(fsPromises, 'readdir');
    const projectScans = () => readdir.mock.calls.filter((call) => String(call[0]) === projectsDir).length;
    try {
      await getLastResponse(sessionId, true);
      expect(projectScans()).toBe(1);

      const second = await getLastResponse(sessionId, true);
      expect(projectScans()).toBe(1);
      expect(second.body.data.text).toBe('Hello.');

      // The file moves to another project folder: the remembered path fails, the scan finds it.
      const movedDir = join(projectsDir, '-elsewhere');
      mkdirSync(movedDir, { recursive: true });
      renameSync(join(projectsDir, '-workspace', `${sessionId}.jsonl`), join(movedDir, `${sessionId}.jsonl`));
      const third = await getLastResponse(sessionId, true);
      expect(projectScans()).toBe(2);
      expect(third.body.data.text).toBe('Hello.');
    } finally {
      readdir.mockRestore();
    }
  });

  it("marks Codeman's keep-warm turns so the chat view can leave them out", async () => {
    const sessionId = harness.ctx._session.id;
    const session = harness.ctx._session as typeof harness.ctx._session & {
      claudeSessionId: string;
      adoptClaudeSessionId: ReturnType<typeof vi.fn>;
    };
    session.claudeSessionId = sessionId;
    session.adoptClaudeSessionId = vi.fn();
    writeTranscript(sessionId, [
      userEntry('Fix the bug'),
      assistantEntry('Fixed.', '2026-07-21T00:00:01Z'),
      userEntry(KEEP_WARM_NUDGE),
      assistantEntry('ok', '2026-07-21T00:00:02Z'),
      userEntry('Thanks'),
      assistantEntry('You are welcome.', '2026-07-21T00:00:03Z'),
    ]);

    const { body } = await getLastResponse(sessionId, true);
    expect(
      body.data.messages.map((message: { role: string; text: string; keepAlive?: boolean }) => [
        message.role,
        message.text,
        message.keepAlive === true,
      ])
    ).toEqual([
      ['user', 'Fix the bug', false],
      ['assistant', 'Fixed.', false],
      ['user', KEEP_WARM_NUDGE, true],
      ['assistant', 'ok', true],
      ['user', 'Thanks', false],
      ['assistant', 'You are welcome.', false],
    ]);
  });

  it('keeps a prompt the user queued during a keep-warm turn, and the answer to it', async () => {
    const sessionId = harness.ctx._session.id;
    const session = harness.ctx._session as typeof harness.ctx._session & {
      claudeSessionId: string;
      adoptClaudeSessionId: ReturnType<typeof vi.fn>;
    };
    session.claudeSessionId = sessionId;
    session.adoptClaudeSessionId = vi.fn();
    writeTranscript(sessionId, [
      userEntry(KEEP_WARM_NUDGE),
      queuedEntry('Also run the tests', '2026-07-21T00:00:01Z'),
      assistantEntry('ok. Tests pass.', '2026-07-21T00:00:02Z'),
    ]);

    const { body } = await getLastResponse(sessionId, true);
    expect(
      body.data.messages.map((message: { text: string; keepAlive?: boolean }) => [
        message.text,
        message.keepAlive === true,
      ])
    ).toEqual([
      [KEEP_WARM_NUDGE, true],
      ['Also run the tests', false],
      ['ok. Tests pass.', false],
    ]);
  });

  it('opens a keep-warm turn of its own after a turn that ended without assistant text', async () => {
    const sessionId = harness.ctx._session.id;
    const session = harness.ctx._session as typeof harness.ctx._session & {
      claudeSessionId: string;
      adoptClaudeSessionId: ReturnType<typeof vi.fn>;
    };
    session.claudeSessionId = sessionId;
    session.adoptClaudeSessionId = vi.fn();
    writeTranscript(sessionId, [
      userEntry('Fix the bug'),
      { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tool-1' }] } },
      userEntry(KEEP_WARM_NUDGE),
      assistantEntry('ok', '2026-07-21T00:00:02Z'),
    ]);

    const { body } = await getLastResponse(sessionId, true);
    const messages = body.data.messages as Array<{ role: string; text: string; turn: number; keepAlive?: boolean }>;
    const prompt = messages.find((message) => message.text === 'Fix the bug');
    const reply = messages.find((message) => message.text === 'ok');
    expect(prompt?.keepAlive).toBeUndefined();
    expect(reply?.keepAlive).toBe(true);
    expect(reply?.turn).not.toBe(prompt?.turn);
  });

  /**
   * A prompt typed while Claude is working is absorbed mid-turn and recorded
   * ONLY as an attachment row — 160 of the 347 user cards across a real
   * ~/.claude/projects. Reading only `user` rows lost them outright AND lost the
   * turn boundary they carry, which is what let an assistant run fuse.
   */
  it('surfaces a prompt the user queued while Claude was working', async () => {
    const sessionId = harness.ctx._session.id;
    const session = harness.ctx._session as typeof harness.ctx._session & {
      claudeSessionId: string;
      adoptClaudeSessionId: ReturnType<typeof vi.fn>;
    };
    session.claudeSessionId = sessionId;
    session.adoptClaudeSessionId = vi.fn();
    writeTranscript(sessionId, [
      userEntry('start the job'),
      assistantEntry('Working on it.', '2026-07-21T00:00:01Z'),
      queuedEntry('actually use PowerShell', '2026-07-21T00:00:02Z'),
      queuedEntry('background agent finished', '2026-07-21T00:00:03Z', 'task-notification'),
      // The most common attachment subtype; it carries no prompt/origin at all.
      { type: 'attachment', attachment: { type: 'total_tokens_reminder', tokens: 1 } },
      assistantEntry('Switched to PowerShell.', '2026-07-21T00:00:04Z'),
    ]);

    const { body } = await getLastResponse(sessionId, true);
    const messages = body.data.messages as Array<{ role: string; text: string; turn: number; queued?: boolean }>;
    expect(messages.map((message) => [message.role, message.text, message.turn])).toEqual([
      ['user', 'start the job', 1],
      ['assistant', 'Working on it.', 1],
      ['user', 'actually use PowerShell', 2],
      ['assistant', 'Switched to PowerShell.', 2],
    ]);
    expect(messages[2].queued).toBe(true);
    expect(messages[0].queued).toBeUndefined();
  });

  /**
   * Mostly forward insurance. A queued prompt re-emitted as a `user` row AFTER
   * its attachment row — the shape that would double-render — is not observed on
   * CLI 2.1.220-2.1.251 (0 of 163 measured 2026-09-01). The only exact-text
   * collisions are three occurrences of the same one-character nudge in a single
   * transcript, and the guard fires on one of them, which is why 163 human
   * queued rows yield 162 cards. The guard exists so a CLI that starts writing
   * both rows does not double every absorbed prompt.
   */
  it('renders an absorbed prompt once when the CLI also writes it as a user row', async () => {
    const sessionId = harness.ctx._session.id;
    const session = harness.ctx._session as typeof harness.ctx._session & {
      claudeSessionId: string;
      adoptClaudeSessionId: ReturnType<typeof vi.fn>;
    };
    session.claudeSessionId = sessionId;
    session.adoptClaudeSessionId = vi.fn();
    writeTranscript(sessionId, [
      userEntry('go'),
      assistantEntry('OK.', '2026-07-21T00:00:01Z'),
      queuedEntry('switch to PowerShell', '2026-07-21T00:00:02Z'),
      userEntry('switch to PowerShell'),
      assistantEntry('Done.', '2026-07-21T00:00:03Z'),
    ]);

    const { body } = await getLastResponse(sessionId, true);
    const messages = body.data.messages as Array<{ role: string; text: string; queued?: boolean }>;
    const absorbed = messages.filter((message) => message.role === 'user' && message.text === 'switch to PowerShell');
    expect(absorbed).toHaveLength(1);
    expect(absorbed[0].queued).toBe(true);
  });

  /**
   * The brief response is what agent pollers hash (skills/codeman/preamble.sh
   * last_text()). It must stay the last assistant row and must NEVER be derived
   * from messages.at(-1), which can be the user's own queued prompt.
   */
  it('keeps the brief response on the last assistant row while a turn is in flight', async () => {
    const sessionId = harness.ctx._session.id;
    const session = harness.ctx._session as typeof harness.ctx._session & {
      claudeSessionId: string;
      adoptClaudeSessionId: ReturnType<typeof vi.fn>;
    };
    session.claudeSessionId = sessionId;
    session.adoptClaudeSessionId = vi.fn();
    writeTranscript(sessionId, [
      userEntry('go'),
      assistantEntry('Let me look.', '2026-07-21T00:00:01Z'),
      { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'x' }] } },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'x' }] } },
    ]);

    const brief = await getLastResponse(sessionId);
    expect(brief.body.data).toEqual({ text: 'Let me look.', timestamp: '2026-07-21T00:00:01Z' });

    const { body } = await getLastResponse(sessionId, true);
    const messages = body.data.messages as Array<{ role: string; text: string }>;
    expect(messages.at(-1)).toMatchObject({ role: 'assistant', text: 'Let me look.' });
    expect(body.data.text).toBe('Let me look.');
  });

  it('answers context=turn with the last answered turn only, text still on the last row', async () => {
    const sessionId = harness.ctx._session.id;
    const session = harness.ctx._session as typeof harness.ctx._session & {
      claudeSessionId: string;
      adoptClaudeSessionId: ReturnType<typeof vi.fn>;
    };
    session.claudeSessionId = sessionId;
    session.adoptClaudeSessionId = vi.fn();
    writeTranscript(sessionId, [
      userEntry('first'),
      assistantEntry('Old answer.', '2026-07-21T00:00:01Z'),
      userEntry('second'),
      assistantEntry('Looking at the file.', '2026-07-21T00:00:02Z'),
      { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'x' }] } },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'x' }] } },
      assistantEntry('The bug is on line 3.', '2026-07-21T00:00:03Z'),
      assistantEntry('Done.', '2026-07-21T00:00:04Z'),
      // A prompt queued after the answer opens a new, unanswered turn.
      queuedEntry('third', '2026-07-21T00:00:05Z'),
    ]);

    const response = await harness.app.inject({
      method: 'GET',
      url: `/api/sessions/${sessionId}/last-response?context=turn`,
    });
    expect(response.statusCode).toBe(200);
    const data = JSON.parse(response.body).data as {
      text: string;
      timestamp: string;
      messages: Array<{ role: string; text: string; turn: number }>;
    };
    // The frozen brief contract holds: still the last assistant row.
    expect(data.text).toBe('Done.');
    expect(data.timestamp).toBe('2026-07-21T00:00:04Z');
    // The turn view is that row's whole turn, assistant rows only, and not the
    // queued prompt that has no answer yet.
    expect(data.messages.map((m) => [m.role, m.text, m.turn])).toEqual([
      ['assistant', 'Looking at the file.', 2],
      ['assistant', 'The bug is on line 3.', 2],
      ['assistant', 'Done.', 2],
    ]);

    const brief = await getLastResponse(sessionId);
    expect(brief.body.data).toEqual({ text: 'Done.', timestamp: '2026-07-21T00:00:04Z' });
  });

  it("answers context=turn with Claude's last answer, not a later `!` command's output", async () => {
    const sessionId = harness.ctx._session.id;
    const session = harness.ctx._session as typeof harness.ctx._session & {
      claudeSessionId: string;
      adoptClaudeSessionId: ReturnType<typeof vi.fn>;
    };
    session.claudeSessionId = sessionId;
    session.adoptClaudeSessionId = vi.fn();
    writeTranscript(sessionId, [
      userEntry('first'),
      assistantEntry('The answer.', '2026-07-21T00:00:01Z'),
      userEntry('<bash-input>ls</bash-input>'),
      userEntry('<bash-stdout>src</bash-stdout><bash-stderr></bash-stderr>'),
    ]);
    const response = await harness.app.inject({
      method: 'GET',
      url: `/api/sessions/${sessionId}/last-response?context=turn`,
    });
    const data = JSON.parse(response.body).data as { text: string; messages: Array<{ role: string; text: string }> };
    expect(data.text).toBe('The answer.');
    expect(data.messages.map((m) => [m.role, m.text])).toEqual([['assistant', 'The answer.']]);
  });

  it('answers context=turn with an empty list when nothing has been answered yet', async () => {
    const sessionId = harness.ctx._session.id;
    const session = harness.ctx._session as typeof harness.ctx._session & {
      claudeSessionId: string;
      adoptClaudeSessionId: ReturnType<typeof vi.fn>;
    };
    session.claudeSessionId = sessionId;
    session.adoptClaudeSessionId = vi.fn();
    writeTranscript(sessionId, [userEntry('go')]);

    const response = await harness.app.inject({
      method: 'GET',
      url: `/api/sessions/${sessionId}/last-response?context=turn`,
    });
    expect(JSON.parse(response.body).data).toEqual({ text: '', timestamp: '', messages: [] });
  });

  /**
   * A multi-line paste absorbed mid-turn arrives as N queued rows within a few
   * hundred milliseconds (observed: 5 rows inside ~360ms). They are one turn, so
   * the viewer renders them under one badge instead of N.
   */
  it('groups a burst of queued prompts into one turn', async () => {
    const sessionId = harness.ctx._session.id;
    const session = harness.ctx._session as typeof harness.ctx._session & {
      claudeSessionId: string;
      adoptClaudeSessionId: ReturnType<typeof vi.fn>;
    };
    session.claudeSessionId = sessionId;
    session.adoptClaudeSessionId = vi.fn();
    writeTranscript(sessionId, [
      userEntry('go'),
      assistantEntry('OK.', '2026-07-21T00:00:01Z'),
      queuedEntry('one more thing', '2026-07-21T00:00:02.100Z'),
      queuedEntry('and the requirements are', '2026-07-21T00:00:02.360Z'),
      queuedEntry('finally, keep it fast', '2026-07-21T00:00:02.480Z'),
      assistantEntry('Understood.', '2026-07-21T00:00:05Z'),
    ]);

    const { body } = await getLastResponse(sessionId, true);
    const messages = body.data.messages as Array<{ role: string; turn: number }>;
    expect(messages.map((message) => [message.role, message.turn])).toEqual([
      ['user', 1],
      ['assistant', 1],
      ['user', 2],
      ['user', 2],
      ['user', 2],
      ['assistant', 2],
    ]);
  });
});

/**
 * Which conversation a pane is on is decided by the pane's own Enter, not by
 * "newest entry for this cwd" — a cwd is shared with every other tab on it,
 * with tabs long since closed, and with any plain `claude` the user runs in
 * their own terminal.
 */
describe('GET /api/sessions/:id/last-response (claude conversation pinning)', () => {
  let harness: LocalHarness;
  let testHome: string;
  let previousHome: string | undefined;
  const WORKDIR = '/workspace';
  const NOW = 1_770_000_000_000;

  beforeEach(async () => {
    testHome = mkdtempSync(join(tmpdir(), 'codeman-claude-pin-'));
    previousHome = process.env.HOME;
    process.env.HOME = testHome;
    harness = await createEnvelopeHarness();
  });

  afterEach(async () => {
    attachmentRegistry.clearSession(harness.ctx._session.id);
    vi.unstubAllEnvs();
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    rmSync(testHome, { recursive: true, force: true });
    await harness.app.close();
  });

  /** A transcript whose only assistant turn is `text`, stamped at `mtimeMs`. */
  function writeTranscript(conversationId: string, text: string, mtimeMs: number): void {
    const projectDir = join(testHome, '.claude', 'projects', '-workspace');
    mkdirSync(projectDir, { recursive: true });
    const path = join(projectDir, `${conversationId}.jsonl`);
    writeFileSync(
      path,
      JSON.stringify({
        type: 'assistant',
        timestamp: new Date(mtimeMs).toISOString(),
        message: { content: [{ type: 'text', text }] },
      })
    );
    utimesSync(path, mtimeMs / 1000, mtimeMs / 1000);
  }

  function writeHistory(entries: Array<{ sessionId: string; timestamp: number; project?: string }>): void {
    const claudeDir = join(testHome, '.claude');
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(
      join(claudeDir, 'history.jsonl'),
      entries
        .map((entry) => JSON.stringify({ display: 'prompt', project: entry.project ?? WORKDIR, ...entry }))
        .join('\n')
    );
  }

  /** Replaces the pre-seeded mock session with a Claude pane in WORKDIR. */
  function addPane(id: string, conversationId: string, lastSubmitAt: number, firstHand = false) {
    const base = harness.ctx._session;
    const pane = Object.create(Object.getPrototypeOf(base)) as typeof base & {
      claudeSessionId: string;
      lastSubmitAt: number;
      claudeSessionIdIsFirstHand: boolean;
      adoptClaudeSessionId: ReturnType<typeof vi.fn>;
    };
    Object.assign(pane, base, { id, mode: 'claude', workingDir: WORKDIR, docker: undefined });
    pane.claudeSessionId = conversationId;
    pane.lastSubmitAt = lastSubmitAt;
    pane.claudeSessionIdIsFirstHand = firstHand;
    pane.adoptClaudeSessionId = vi.fn((newId: string) => {
      pane.claudeSessionId = newId;
    });
    harness.ctx.sessions.set(id, pane);
    return pane;
  }

  async function getLastResponse(sessionId: string) {
    const response = await harness.app.inject({ method: 'GET', url: `/api/sessions/${sessionId}/last-response` });
    return JSON.parse(response.body).data as { text: string };
  }

  it('does not adopt a conversation from another claude process sharing the cwd', async () => {
    // The pane typed hours ago; a `claude` running in the user's own terminal
    // is the newest thing in this cwd. Before this fix the viewer followed it.
    const pane = addPane('pane-1', 'pane-conversation', NOW - 6 * 3600_000);
    writeTranscript('pane-conversation', 'my own answer', NOW - 6 * 3600_000);
    writeTranscript('someone-elses-conversation', 'a stranger answer', NOW);
    writeHistory([{ sessionId: 'someone-elses-conversation', timestamp: NOW }]);

    expect(await getLastResponse('pane-1')).toEqual({ text: 'my own answer', timestamp: expect.any(String) });
    expect(pane.adoptClaudeSessionId).not.toHaveBeenCalled();
  });

  it('follows /clear onto the new conversation the pane submitted into', async () => {
    const pane = addPane('pane-1', 'before-clear', NOW);
    writeTranscript('before-clear', 'answer before clear', NOW - 60_000);
    writeTranscript('after-clear', 'answer after clear', NOW + 500);
    writeHistory([{ sessionId: 'after-clear', timestamp: NOW + 120 }]);

    expect(await getLastResponse('pane-1')).toEqual({ text: 'answer after clear', timestamp: expect.any(String) });
    expect(pane.adoptClaudeSessionId).toHaveBeenCalledWith('after-clear');
  });

  it('stays put when the pane has never submitted through Codeman', async () => {
    const pane = addPane('pane-1', 'pane-conversation', 0);
    writeTranscript('pane-conversation', 'my own answer', NOW - 60_000);
    writeTranscript('unrelated-conversation', 'a stranger answer', NOW);
    writeHistory([{ sessionId: 'unrelated-conversation', timestamp: NOW }]);

    expect(await getLastResponse('pane-1')).toEqual({ text: 'my own answer', timestamp: expect.any(String) });
    expect(pane.adoptClaudeSessionId).not.toHaveBeenCalled();
  });

  /**
   * The whole point of the UserPromptSubmit hook: a pane driven by attaching to
   * tmux directly never bumps `lastSubmitAt` (only Codeman's own write path
   * does), so before this the correlation could not run at all for it and the
   * viewer stayed pinned to the launch conversation for the pane's whole life.
   */
  it("trusts the pane's own hook over any history correlation", async () => {
    const pane = addPane('pane-1', 'hook-conversation', 0, true);
    writeTranscript('hook-conversation', 'the answer this pane gave', NOW - 60_000);
    // A newer, closer entry that the correlation would otherwise have claimed.
    writeTranscript('decoy-conversation', 'a stranger answer', NOW);
    writeHistory([{ sessionId: 'decoy-conversation', timestamp: NOW }]);

    expect(await getLastResponse('pane-1')).toEqual({
      text: 'the answer this pane gave',
      timestamp: expect.any(String),
    });
    expect(pane.adoptClaudeSessionId).not.toHaveBeenCalled();
  });

  it('never lets a correlation override a first-hand id, even a well-anchored one', async () => {
    // Same shape as the /clear-following test above, which DOES adopt — the only
    // difference is that this pane's id came from its own hook.
    const pane = addPane('pane-1', 'before-clear', NOW, true);
    writeTranscript('before-clear', 'answer before clear', NOW - 60_000);
    writeTranscript('after-clear', 'answer after clear', NOW + 500);
    writeHistory([{ sessionId: 'after-clear', timestamp: NOW + 120 }]);

    expect(await getLastResponse('pane-1')).toEqual({
      text: 'answer before clear',
      timestamp: expect.any(String),
    });
    expect(pane.adoptClaudeSessionId).not.toHaveBeenCalled();
  });

  it('credits a shared-cwd entry to the pane whose Enter is closest to it', async () => {
    const near = addPane('pane-near', 'near-conversation', NOW);
    const far = addPane('pane-far', 'far-conversation', NOW - 4_000);
    writeTranscript('near-conversation', 'near answer', NOW - 60_000);
    writeTranscript('far-conversation', 'far answer', NOW - 60_000);
    writeTranscript('fresh-conversation', 'the freshly cleared answer', NOW + 500);
    writeHistory([{ sessionId: 'fresh-conversation', timestamp: NOW + 100 }]);

    // Both panes are inside the match window; only the closest may claim it.
    expect(await getLastResponse('pane-far')).toEqual({ text: 'far answer', timestamp: expect.any(String) });
    expect(far.adoptClaudeSessionId).not.toHaveBeenCalled();
    expect(await getLastResponse('pane-near')).toEqual({
      text: 'the freshly cleared answer',
      timestamp: expect.any(String),
    });
    expect(near.adoptClaudeSessionId).toHaveBeenCalledWith('fresh-conversation');
  });
});

describe('GET /api/sessions/:id/last-response (relocated Claude config folder, #701)', () => {
  let harness: LocalHarness;
  let testHome: string;
  let relocated: string;
  let previousHome: string | undefined;
  let previousConfigDir: string | undefined;
  const WORKDIR = '/workspace';
  const NOW = 1_770_000_000_000;

  beforeEach(async () => {
    testHome = mkdtempSync(join(tmpdir(), 'codeman-claude-relocated-'));
    relocated = join(testHome, 'claude-clients', 'acme');
    previousHome = process.env.HOME;
    previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.HOME = testHome;
    delete process.env.CLAUDE_CONFIG_DIR;
    harness = await createEnvelopeHarness();
  });

  afterEach(async () => {
    attachmentRegistry.clearSession(harness.ctx._session.id);
    vi.unstubAllEnvs();
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
    rmSync(testHome, { recursive: true, force: true });
    await harness.app.close();
  });

  /** A one-answer transcript under `<configDir>/projects`, stamped at `mtimeMs`. */
  function writeTranscript(configDir: string, conversationId: string, text: string, mtimeMs = NOW - 60_000): void {
    const projectDir = join(configDir, 'projects', '-workspace');
    mkdirSync(projectDir, { recursive: true });
    const path = join(projectDir, `${conversationId}.jsonl`);
    writeFileSync(
      path,
      JSON.stringify({
        type: 'assistant',
        timestamp: new Date(mtimeMs).toISOString(),
        message: { content: [{ type: 'text', text }] },
      })
    );
    utimesSync(path, mtimeMs / 1000, mtimeMs / 1000);
  }

  function writeHistory(configDir: string, sessionId: string, timestamp: number): void {
    mkdirSync(configDir, { recursive: true });
    writeFileSync(
      join(configDir, 'history.jsonl'),
      JSON.stringify({ display: 'prompt', project: WORKDIR, sessionId, timestamp })
    );
  }

  /** Replaces the pre-seeded mock session with a Claude pane in WORKDIR. */
  function addPane(conversationId: string, opts: { configDir?: string; lastSubmitAt?: number; docker?: boolean } = {}) {
    const base = harness.ctx._session;
    const pane = Object.create(Object.getPrototypeOf(base)) as typeof base & {
      claudeSessionId: string;
      lastSubmitAt: number;
      claudeSessionIdIsFirstHand: boolean;
      claudeConfigDirOverride: string | undefined;
      adoptClaudeSessionId: ReturnType<typeof vi.fn>;
    };
    Object.assign(pane, base, {
      id: 'pane-1',
      mode: 'claude',
      workingDir: WORKDIR,
      docker: opts.docker ? { containerName: 'codeman-case-acme' } : undefined,
    });
    pane.claudeSessionId = conversationId;
    pane.lastSubmitAt = opts.lastSubmitAt ?? 0;
    pane.claudeSessionIdIsFirstHand = false;
    pane.claudeConfigDirOverride = opts.configDir;
    pane.adoptClaudeSessionId = vi.fn((newId: string) => {
      pane.claudeSessionId = newId;
    });
    harness.ctx.sessions.set(pane.id, pane);
    return pane;
  }

  async function getLastResponse(query = '') {
    const response = await harness.app.inject({ method: 'GET', url: `/api/sessions/pane-1/last-response${query}` });
    return JSON.parse(response.body).data as { text: string; messages?: unknown[] };
  }

  it("reads the answer from the session's own config folder", async () => {
    addPane('conversation-a', { configDir: relocated });
    writeTranscript(relocated, 'conversation-a', 'the answer in the relocated folder');

    expect((await getLastResponse()).text).toBe('the answer in the relocated folder');
    expect((await getLastResponse('?context=full')).messages).toHaveLength(1);
  });

  it("reads the server's own CLAUDE_CONFIG_DIR for a session without an override", async () => {
    process.env.CLAUDE_CONFIG_DIR = relocated;
    addPane('conversation-a');
    writeTranscript(relocated, 'conversation-a', 'the answer in the server folder');

    expect((await getLastResponse()).text).toBe('the answer in the server folder');
  });

  it('never shows a conversation of the same id from ~/.claude instead', async () => {
    const home = join(testHome, '.claude');
    writeTranscript(home, 'conversation-a', 'an answer from another account');

    // The relocated folder has conversations, but not this one.
    addPane('conversation-a', { configDir: relocated });
    writeTranscript(relocated, 'another-conversation', 'not this pane');
    expect(await getLastResponse('?context=turn')).toEqual({ text: '', timestamp: '', messages: [] });

    // And a relocated folder that is not there at all.
    addPane('conversation-a', { configDir: join(testHome, 'not-created-yet') });
    expect(await getLastResponse()).toEqual({ text: '', timestamp: '' });
  });

  it("follows /clear through the relocated folder's history, not the one under ~/.claude", async () => {
    const pane = addPane('before-clear', { configDir: relocated, lastSubmitAt: NOW });
    writeTranscript(relocated, 'before-clear', 'answer before clear', NOW - 60_000);
    writeTranscript(relocated, 'after-clear', 'answer after clear', NOW + 500);
    writeHistory(relocated, 'after-clear', NOW + 120);
    // The default account typed in the same folder at the same moment.
    const home = join(testHome, '.claude');
    writeTranscript(home, 'default-account', 'an answer from the default account', NOW + 500);
    writeHistory(home, 'default-account', NOW + 100);

    expect((await getLastResponse()).text).toBe('answer after clear');
    expect(pane.adoptClaudeSessionId).toHaveBeenCalledWith('after-clear');
  });

  it('keeps a Docker session off its override, which names a folder inside the container', async () => {
    const home = join(testHome, '.claude');
    writeTranscript(home, 'conversation-a', 'what the host folder holds');
    writeTranscript(relocated, 'conversation-a', 'a host folder that only shares the path');
    addPane('conversation-a', { configDir: relocated, docker: true });

    expect((await getLastResponse()).text).toBe('what the host folder holds');
  });
});
