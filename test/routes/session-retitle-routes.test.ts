import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMockRouteContext, createMockSession, type MockRouteContext } from '../mocks/index.js';
import { SETTINGS_PATH } from '../../src/web/route-helpers.js';
import { registerSessionRoutes } from '../../src/web/routes/session-routes.js';
import * as registry from '../../src/config/cli-registry/registry.js';
import { retitleRunner } from '../../src/session-retitle.js';
import { ApiErrorCode, httpStatusForErrorCode } from '../../src/types.js';

interface Harness {
  app: FastifyInstance;
  ctx: MockRouteContext;
}

async function createHarness(): Promise<Harness> {
  const app = Fastify({ logger: false });
  await app.register(fastifyCookie);
  const ctx = createMockRouteContext();
  registerSessionRoutes(app, ctx);
  app.addHook('preSerialization', (req, reply, payload: unknown, done) => {
    if (!req.url.startsWith('/api')) return done(null, payload);
    if (payload === null || typeof payload !== 'object') return done(null, payload);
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
  await app.ready();
  return { app, ctx };
}

function setRetitleEnabled(enabled: boolean): void {
  mkdirSync(join(SETTINGS_PATH, '..'), { recursive: true });
  writeFileSync(SETTINGS_PATH, JSON.stringify({ retitleSessionEnabled: enabled }));
}

describe('POST /api/sessions/:id/retitle', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    setRetitleEnabled(false);
    while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  function makeTranscript(lines: unknown[]): string {
    const dir = mkdtempSync(join(tmpdir(), 'codeman-retitle-route-'));
    tempDirs.push(dir);
    const path = join(dir, 'conv-123.jsonl');
    writeFileSync(path, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    return path;
  }

  function makeCodexStore(): { workspace: string; rollouts: string } {
    const workspace = mkdtempSync(join(tmpdir(), 'codeman-retitle-codex-'));
    tempDirs.push(workspace);
    const home = join(workspace, 'codex');
    vi.stubEnv('CODEX_HOME', home);
    const rollouts = join(home, 'sessions');
    mkdirSync(rollouts, { recursive: true });
    return { workspace, rollouts };
  }

  function makeSession(props: { id: string; name: string; mode: string; workingDir?: string; isAdopted?: boolean }) {
    const session = createMockSession(props.id);
    session.name = props.name;
    session.mode = props.mode as typeof session.mode;
    if (props.workingDir) session.workingDir = props.workingDir;
    if (props.isAdopted) session.isAdopted = true;
    return session;
  }

  it('refuses with 403 when retitleSessionEnabled is off', async () => {
    setRetitleEnabled(false);
    const { app, ctx } = await createHarness();
    const session = makeSession({ id: 's1', name: 'w1-app', mode: 'claude' });
    ctx.sessions.set('s1', session as never);

    const res = await app.inject({ method: 'POST', url: '/api/sessions/s1/retitle', payload: {} });
    expect(res.statusCode).toBe(403);
    expect(res.json().errorCode).toBe(ApiErrorCode.FORBIDDEN);
    expect(res.json().error).toContain('retitleSessionEnabled');
    await app.close();
  });

  it('applies a typed title with only one-line/length normalization and appends custom-title', async () => {
    setRetitleEnabled(true);
    const spy = vi.spyOn(retitleRunner, 'run');
    const transcriptPath = makeTranscript([
      {
        type: 'user',
        uuid: 'u1',
        parentUuid: null,
        message: { role: 'user', content: 'Fix login redirect' },
      },
    ]);
    const { app, ctx } = await createHarness();
    const session = makeSession({ id: 's1', name: 'w1-app: old', mode: 'claude' });
    ctx.sessions.set('s1', session as never);
    ctx.getTranscriptPath = () => transcriptPath;

    const res = await app.inject({
      method: 'POST',
      url: '/api/sessions/s1/retitle',
      payload: { title: 'Name-based "foo" and "bar"' },
    });
    expect(res.statusCode).toBe(200);
    expect(spy).not.toHaveBeenCalled();
    expect(res.json().data).toEqual({
      title: 'Name-based "foo" and "bar"',
      name: 'w1-app: Name-based "foo" and "bar"',
      outcome: 'updated',
      surfaces: { codeman: 'updated', native: 'updated' },
    });
    expect(readFileSync(transcriptPath, 'utf8')).toContain('"type":"custom-title"');
    await app.close();
  });

  it('strips a generated prefix from a typed title and refuses a prefix-only one', async () => {
    setRetitleEnabled(true);
    const transcriptPath = makeTranscript([
      { type: 'user', uuid: 'u1', parentUuid: null, message: { role: 'user', content: 'Fix the login loop' } },
    ]);
    const { app, ctx } = await createHarness();
    const session = makeSession({ id: 's-typed', name: 'w1-app: old', mode: 'claude' });
    ctx.sessions.set('s-typed', session as never);
    ctx.getTranscriptPath = () => transcriptPath;
    const url = '/api/sessions/s-typed/retitle';

    const res = await app.inject({ method: 'POST', url, payload: { title: 'w1-app: Fix login loop' } });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ title: 'Fix login loop', name: 'w1-app: Fix login loop' });
    const lastRow = readFileSync(transcriptPath, 'utf8').trim().split('\n').at(-1)!;
    expect(JSON.parse(lastRow)).toMatchObject({ type: 'custom-title', customTitle: 'Fix login loop' });

    const prefixOnly = await app.inject({ method: 'POST', url, payload: { title: 'w1-app' } });
    expect(prefixOnly.statusCode).toBe(400);
    expect(session.name).toBe('w1-app: Fix login loop');
    await app.close();
  });

  it('applies a typed title on a non-Claude session as codeman-only', async () => {
    setRetitleEnabled(true);
    const { app, ctx } = await createHarness();
    const session = makeSession({ id: 'sh1', name: 'shell', mode: 'shell' });
    ctx.sessions.set('sh1', session as never);

    const res = await app.inject({
      method: 'POST',
      url: '/api/sessions/sh1/retitle',
      payload: { title: 'Deploy scripts' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toEqual({
      title: 'Deploy scripts',
      name: 'Deploy scripts',
      outcome: 'updated',
      surfaces: { codeman: 'updated', native: 'unsupported' },
    });
    await app.close();
  });

  it('rejects adopted sessions with 400 for both typed and model-written retitles', async () => {
    setRetitleEnabled(true);
    const { app, ctx } = await createHarness();
    const session = makeSession({ id: 'ad1', name: 'w1-app', mode: 'claude', isAdopted: true });
    ctx.sessions.set('ad1', session as never);

    for (const payload of [{}, { title: 'Custom title' }]) {
      const res = await app.inject({ method: 'POST', url: '/api/sessions/ad1/retitle', payload });
      expect(res.statusCode).toBe(400);
      expect(res.json().errorCode).toBe(ApiErrorCode.INVALID_INPUT);
    }
    await app.close();
  });

  it('does not double the tab prefix when renaming first and retitling second', async () => {
    setRetitleEnabled(true);
    const transcriptPath = makeTranscript([
      {
        type: 'user',
        uuid: 'u1',
        parentUuid: null,
        message: { role: 'user', content: 'Fix the login loop' },
      },
      // Simulate an older transcript that stored a prefixed custom-title.
      { type: 'custom-title', customTitle: 'w1-app: Fix login loop', sessionId: 'conv-123' },
    ]);
    let seenPrompt = '';
    vi.spyOn(retitleRunner, 'run').mockImplementation(async (_shape, opts) => {
      seenPrompt = opts.prompt;
      const line = opts.prompt.split('\n').find((l) => l.includes('"agentTitle"'));
      const agentTitle = line ? (JSON.parse(line) as { agentTitle: string }).agentTitle : '';
      return { value: agentTitle, durationMs: 10 };
    });
    const { app, ctx } = await createHarness();
    const session = makeSession({ id: 's-dup', name: 'w1-app: old', mode: 'claude' });
    ctx.sessions.set('s-dup', session as never);
    ctx.getTranscriptPath = () => transcriptPath;

    const renameRes = await app.inject({
      method: 'PUT',
      url: '/api/sessions/s-dup/name',
      payload: { name: 'w1-app: Fix login loop' },
    });
    expect(renameRes.statusCode).toBe(200);
    // PUT /name writes bare title to transcript.
    const rows = readFileSync(transcriptPath, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { type?: string; customTitle?: string });
    expect(rows.at(-1)?.customTitle).toBe('Fix login loop');

    // Now test retitle directly against a legacy prefixed native title too.
    const legacyPath = makeTranscript([
      {
        type: 'user',
        uuid: 'u1',
        parentUuid: null,
        message: { role: 'user', content: 'Fix the login loop' },
      },
      { type: 'custom-title', customTitle: 'w1-app: Fix login loop', sessionId: 'conv-123' },
    ]);
    ctx.getTranscriptPath = () => legacyPath;

    const res = await app.inject({ method: 'POST', url: '/api/sessions/s-dup/retitle', payload: {} });
    expect(res.statusCode).toBe(200);
    expect(seenPrompt).toContain(JSON.stringify({ agentTitle: 'Fix login loop' }));
    expect(seenPrompt).not.toContain(JSON.stringify({ agentTitle: 'w1-app: Fix login loop' }));
    expect(res.json().data.name).toBe('w1-app: Fix login loop');
    expect(res.json().data.title).toBe('Fix login loop');
    await app.close();
  });

  it('strips a generated prefix returned by a stubbed runner', async () => {
    setRetitleEnabled(true);
    const transcriptPath = makeTranscript([
      {
        type: 'user',
        uuid: 'u1',
        parentUuid: null,
        message: { role: 'user', content: 'Fix the login loop' },
      },
    ]);
    vi.spyOn(retitleRunner, 'run').mockResolvedValue({ value: 'w1-app: Fix login loop', durationMs: 10 });
    const { app, ctx } = await createHarness();
    const session = makeSession({ id: 's-strip', name: 'w1-app: old', mode: 'claude' });
    ctx.sessions.set('s-strip', session as never);
    ctx.getTranscriptPath = () => transcriptPath;

    const res = await app.inject({ method: 'POST', url: '/api/sessions/s-strip/retitle', payload: {} });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.name).toBe('w1-app: Fix login loop');
    expect(res.json().data.title).toBe('Fix login loop');
    await app.close();
  });

  it('returns 409 when renamed while the model is running without overwriting the rename', async () => {
    setRetitleEnabled(true);
    const transcriptPath = makeTranscript([
      {
        type: 'user',
        uuid: 'u1',
        parentUuid: null,
        message: { role: 'user', content: 'Investigate race condition' },
      },
    ]);
    let resolveModel!: (value: { value: string; durationMs: number }) => void;
    vi.spyOn(retitleRunner, 'run').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveModel = resolve;
        })
    );
    const { app, ctx } = await createHarness();
    const session = makeSession({ id: 's-race', name: 'w1-app: old', mode: 'claude' });
    ctx.sessions.set('s-race', session as never);
    ctx.getTranscriptPath = () => transcriptPath;

    const retitlePromise = app.inject({ method: 'POST', url: '/api/sessions/s-race/retitle', payload: {} });
    await vi.waitFor(() => expect(resolveModel).toBeTypeOf('function'));

    const renameRes = await app.inject({
      method: 'PUT',
      url: '/api/sessions/s-race/name',
      payload: { name: 'w1-app: Manual rename' },
    });
    expect(renameRes.statusCode).toBe(200);

    resolveModel({ value: 'Model title', durationMs: 50 });
    const retitleRes = await retitlePromise;
    expect(retitleRes.statusCode).toBe(409);
    expect(retitleRes.json().errorCode).toBe(ApiErrorCode.CONFLICT);
    expect(session.name).toBe('w1-app: Manual rename');
    expect(readFileSync(transcriptPath, 'utf8')).not.toContain('Model title');
    await app.close();
  });

  it('returns 409 when a retitle is already running or the session closes while retitling', async () => {
    setRetitleEnabled(true);
    const { app, ctx } = await createHarness();

    const validTr = makeTranscript([
      {
        type: 'user',
        uuid: 'u1',
        parentUuid: null,
        message: { role: 'user', content: 'Hello' },
      },
    ]);
    let finish!: (value: { value: string; durationMs: number }) => void;
    vi.spyOn(retitleRunner, 'run').mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    const inflight = makeSession({ id: 's-fly', name: 'w1-app', mode: 'claude' });
    ctx.sessions.set('s-fly', inflight as never);
    ctx.getTranscriptPath = () => validTr;

    const first = app.inject({ method: 'POST', url: '/api/sessions/s-fly/retitle', payload: {} });
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    const second = await app.inject({ method: 'POST', url: '/api/sessions/s-fly/retitle', payload: {} });
    expect(second.statusCode).toBe(409);

    ctx.sessions.delete('s-fly');
    finish({ value: 'New title', durationMs: 20 });
    const firstRes = await first;
    expect(firstRes.statusCode).toBe(409);
    await app.close();
  });

  it('generates a title via isolated Haiku runner for local Claude sessions', async () => {
    setRetitleEnabled(true);
    const spy = vi.spyOn(retitleRunner, 'run').mockResolvedValue({
      value: 'Plan billing migration',
      durationMs: 120,
    });
    const transcriptPath = makeTranscript([
      {
        type: 'user',
        uuid: 'u1',
        parentUuid: null,
        message: { role: 'user', content: 'Help me plan the Q3 billing migration' },
      },
      {
        type: 'assistant',
        uuid: 'a1',
        parentUuid: 'u1',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Let us break down the steps.' }] },
      },
    ]);
    const { app, ctx } = await createHarness();
    const session = makeSession({ id: 's2', name: 'w2-billing', mode: 'claude', workingDir: '/repo/billing' });
    ctx.sessions.set('s2', session as never);
    ctx.getTranscriptPath = () => transcriptPath;

    const res = await app.inject({ method: 'POST', url: '/api/sessions/s2/retitle', payload: {} });
    expect(res.statusCode).toBe(200);
    expect(spy).toHaveBeenCalledTimes(1);
    const [shape, opts] = spy.mock.calls[0];
    expect(shape.claudeIsolated).toBe(true);
    expect(shape.prefix).toBe('rtl');
    expect(opts.model).toBe('haiku');
    expect(res.json().data).toEqual({
      title: 'Plan billing migration',
      name: 'w2-billing: Plan billing migration',
      outcome: 'updated',
      surfaces: { codeman: 'updated', native: 'updated' },
    });
    await app.close();
  });

  it.each(['codex', 'custom-coding-agent'])(
    'reads an owned Codex rollout for %s and updates the tab only',
    async (mode) => {
      setRetitleEnabled(true);
      const { workspace, rollouts } = makeCodexStore();
      const { app, ctx } = await createHarness();
      const session = Object.assign(makeSession({ id: 's-cdx', name: 'w1-case', mode, workingDir: workspace }), {
        createdAt: Date.now() - 1000,
      });
      ctx.sessions.set(session.id, session);
      const captureTitleText = vi.fn(async () => ({ text: 'Unrelated terminal contents', shellScreen: null }));
      Object.assign(ctx.mux, { captureTitleText });

      if (mode !== 'codex') {
        const stock = registry.getCli('codex')!;
        const lookup = registry.getCli;
        vi.spyOn(registry, 'getCli').mockImplementation((id) =>
          id === mode ? { ...stock, capabilities: { ...stock.capabilities, transcript: 'codex-rollout' } } : lookup(id)
        );
      }

      const writeRollout = (id: string, originator: string, prompt: string) => {
        const path = join(rollouts, 'rollout-' + id + '.jsonl');
        const original =
          [
            { type: 'session_meta', payload: { id, cwd: workspace, originator } },
            { type: 'event_msg', payload: { type: 'user_message', message: prompt } },
            {
              type: 'response_item',
              payload: {
                type: 'message',
                role: 'user',
                content: [{ type: 'input_text', text: '<environment_context>Injected context</environment_context>' }],
              },
            },
            { type: 'event_msg', payload: { type: 'agent_message', message: 'Render a kanban column' } },
          ]
            .map((row) => JSON.stringify(row))
            .join('\n') + '\n';
        writeFileSync(path, original);
        return { path, original };
      };
      const owned = writeRollout('11111111-1111-4111-8111-111111111111', 'codeman_s-cdx', 'Improve board layout');
      writeRollout('22222222-2222-4222-8222-222222222222', 'other', 'Unrelated conversation');
      const spy = vi.spyOn(retitleRunner, 'run').mockResolvedValue({ value: 'Improve board layout', durationMs: 10 });
      const res = await app.inject({ method: 'POST', url: '/api/sessions/s-cdx/retitle', payload: {} });
      expect(res.statusCode).toBe(200);
      expect(spy.mock.calls[0][1].prompt).toContain('{"user":"Improve board layout"}');
      expect(spy.mock.calls[0][1].prompt).toContain('{"agent":"Render a kanban column"}');
      expect(spy.mock.calls[0][1].prompt).not.toMatch(/Injected context|Unrelated conversation/);
      expect(captureTitleText).not.toHaveBeenCalled();
      expect(res.json().data).toEqual({
        title: 'Improve board layout',
        name: 'w1-case: Improve board layout',
        outcome: 'updated',
        surfaces: { codeman: 'updated', native: 'unsupported' },
      });
      expect(readFileSync(owned.path, 'utf8')).toBe(owned.original);
      await app.close();
    }
  );

  it.each([
    ['a fresh tab', null, 'Welcome to Claude Code\nTry "refactor <filepath>"'],
    ['an assistant-only transcript', [], 'Claude is ready'],
    ['a slash-only session', ['/model opus'], '❯ /model opus\nSet model to Opus'],
    [
      'a !-only session',
      ['<bash-input>cat ~/.pgpass</bash-input>', '<bash-stdout>orchard:5432:billing:bob:soft violet</bash-stdout>'],
      '! cat ~/.pgpass\norchard:5432:billing:bob:soft violet',
    ],
  ])('returns 409 without capturing the Claude pane for %s', async (_, inputs, pane) => {
    setRetitleEnabled(true);
    const { app, ctx } = await createHarness();
    const session = makeSession({ id: 's-claude', name: 'w1-app', mode: 'claude' });
    ctx.sessions.set(session.id, session);
    const transcript =
      inputs &&
      makeTranscript([
        ...inputs.map((content, i) => ({ type: 'user', uuid: `u${i}`, message: { role: 'user', content } })),
        { type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [{ type: 'text', text: 'Ready' }] } },
      ]);
    ctx.getTranscriptPath = () => transcript;
    const captureTitleText = vi.fn(async () => ({ text: pane, shellScreen: null }));
    Object.assign(ctx.mux, { captureTitleText });
    const runner = vi.spyOn(retitleRunner, 'run').mockResolvedValue({ value: 'Thread topic', durationMs: 10 });

    const res = await app.inject({ method: 'POST', url: '/api/sessions/s-claude/retitle', payload: {} });
    expect(res.statusCode).toBe(409);
    expect(res.json().errorCode).toBe(ApiErrorCode.CONFLICT);
    expect(captureTitleText).not.toHaveBeenCalled();
    expect(runner).not.toHaveBeenCalled();
    expect(session.name).toBe('w1-app');
    await app.close();
  });

  it('returns 409 without capturing the pane when an owned Codex rollout has no usable prompt', async () => {
    setRetitleEnabled(true);
    const { workspace, rollouts } = makeCodexStore();
    const { app, ctx } = await createHarness();
    const session = Object.assign(
      makeSession({ id: 's-owned', name: 'w1-app', mode: 'codex', workingDir: workspace }),
      {
        createdAt: Date.now() - 1000,
      }
    );
    ctx.sessions.set(session.id, session);
    const id = '11111111-1111-4111-8111-111111111111';
    writeFileSync(
      join(rollouts, `rollout-${id}.jsonl`),
      JSON.stringify({ type: 'session_meta', payload: { id, cwd: workspace, originator: 'codeman_s-owned' } }) + '\n'
    );
    const captureTitleText = vi.fn(async () => ({ text: 'Welcome to Codex', shellScreen: null }));
    Object.assign(ctx.mux, { captureTitleText });
    const runner = vi.spyOn(retitleRunner, 'run').mockResolvedValue({ value: 'Thread topic', durationMs: 10 });

    const res = await app.inject({ method: 'POST', url: '/api/sessions/s-owned/retitle', payload: {} });
    expect(res.statusCode).toBe(409);
    expect(res.json().errorCode).toBe(ApiErrorCode.CONFLICT);
    expect(captureTitleText).not.toHaveBeenCalled();
    expect(runner).not.toHaveBeenCalled();
    expect(session.name).toBe('w1-app');
    await app.close();
  });

  it.each([
    ['uses', 'Review invoice totals', 200],
    ['rejects', '/status', 409],
  ] as const)(
    '%s an owned Codex rollout older than the last Enter without capturing the pane',
    async (_, prompt, status) => {
      setRetitleEnabled(true);
      const { workspace, rollouts } = makeCodexStore();
      vi.stubEnv('CODEX_HOME', join(workspace, 'unrelated'));
      const { app, ctx } = await createHarness();
      const rolloutWrittenAt = new Date(Date.now() - 60_000);
      const session = Object.assign(
        makeSession({ id: 's-stale', name: 'w1-app', mode: 'codex', workingDir: workspace }),
        {
          createdAt: rolloutWrittenAt.getTime() - 1000,
          lastSubmitAt: rolloutWrittenAt.getTime() + 60_000,
          getCodexHomeOverride: () => 'codex',
        }
      );
      ctx.sessions.set(session.id, session);
      const id = '33333333-3333-4333-8333-333333333333';
      const path = join(rollouts, 'rollout-' + id + '.jsonl');
      const rows = [
        { type: 'session_meta', payload: { id, cwd: workspace, originator: 'codeman_s-stale' } },
        { type: 'event_msg', payload: { type: 'user_message', message: prompt } },
      ];
      writeFileSync(path, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
      utimesSync(path, rolloutWrittenAt, rolloutWrittenAt);
      const captureTitleText = vi.fn(async () => ({
        text: '\u203a !cat fake.pgpass\n\u2022 You ran cat fake.pgpass\n  \u2514 server:5432:billing:bob:silk meadow violet\n\u203a /status',
        shellScreen: null,
      }));
      Object.assign(ctx.mux, { captureTitleText });
      const runner = vi
        .spyOn(retitleRunner, 'run')
        .mockResolvedValue({ value: 'Review invoice totals', durationMs: 10 });

      const res = await app.inject({ method: 'POST', url: '/api/sessions/s-stale/retitle', payload: {} });
      expect(res.statusCode).toBe(status);
      expect(captureTitleText).not.toHaveBeenCalled();
      if (status === 200) {
        expect(runner).toHaveBeenCalledTimes(1);
        const titlePrompt = runner.mock.calls[0][1].prompt;
        expect(titlePrompt).toContain('{"user":"Review invoice totals"}');
        expect(titlePrompt).not.toMatch(/fake\.pgpass|silk meadow violet/);
      } else {
        expect(res.json().error).toBe('Session has no usable user prompt yet');
        expect(runner).not.toHaveBeenCalled();
        expect(session.name).toBe('w1-app');
      }
      await app.close();
    }
  );

  it.each(['shell', 'codex'])(
    'uses masked pane text for %s when no transcript ownership is established',
    async (mode) => {
      setRetitleEnabled(true);
      const { app, ctx } = await createHarness();
      const { workspace, rollouts } = makeCodexStore();
      const session = Object.assign(makeSession({ id: 's-fallback', name: 'w1-app', mode, workingDir: workspace }), {
        createdAt: Date.now() - 1000,
      });
      ctx.sessions.set(session.id, session);
      const id = '22222222-2222-4222-8222-222222222222';
      const unrelated = [
        { type: 'session_meta', payload: { id, cwd: workspace, originator: 'codeman_another-pane' } },
        { type: 'event_msg', payload: { type: 'user_message', message: 'Unrelated conversation' } },
      ];
      writeFileSync(
        join(rollouts, `rollout-${id}.jsonl`),
        unrelated.map((line) => JSON.stringify(line)).join('\n') + '\n'
      );
      const captureTitleText = vi.fn(async () => ({
        shellScreen: '$ export BUILD_PASSWORD="silk meadow violet"\n$ npm run build\n',
        text:
          mode === 'codex'
            ? '\u203a !cat fake.pgpass\n\u2022 You ran cat fake.pgpass\n  \u2514 orchard:5432:billing:bob:linen cloud amber\n\u203a npm run build\nCompiling invoice templates\n'
            : 'Compiling invoice templates\n',
      }));
      Object.assign(ctx.mux, { captureTitleText });
      const spy = vi
        .spyOn(retitleRunner, 'run')
        .mockResolvedValue({ value: 'Build invoice templates', durationMs: 10 });
      const res = await app.inject({ method: 'POST', url: '/api/sessions/s-fallback/retitle', payload: {} });
      expect(res.statusCode).toBe(200);
      expect(captureTitleText).toHaveBeenCalledWith(session.muxName);
      const prompt = spy.mock.calls[0][1].prompt;
      expect(prompt).toContain('{"terminal":"$ export BUILD_PASSWORD=[hidden]"}');
      expect(prompt).toContain('{"terminal":"Compiling invoice templates"}');
      expect(prompt).not.toMatch(/silk meadow violet|linen cloud amber|Unrelated conversation/);
      expect(res.json().data.surfaces.native).toBe('unsupported');
      await app.close();
    }
  );

  it.each(['remote', 'docker'] as const)('rejects model-written retitle on %s sessions', async (location) => {
    setRetitleEnabled(true);
    const { app, ctx } = await createHarness();
    const session = makeSession({ id: 's3', name: 'shell', mode: 'shell' });
    session[location] = {};
    ctx.sessions.set('s3', session);
    const captureTitleText = vi.fn();
    Object.assign(ctx.mux, { captureTitleText });
    const res = await app.inject({ method: 'POST', url: '/api/sessions/s3/retitle', payload: {} });
    expect(res.statusCode).toBe(400);
    expect(captureTitleText).not.toHaveBeenCalled();
    await app.close();
  });

  it('returns 502 without double-prefixing Retitle failed when the title model fails', async () => {
    setRetitleEnabled(true);
    vi.spyOn(retitleRunner, 'run').mockRejectedValue(new Error('timeout'));
    const transcriptPath = makeTranscript([
      {
        type: 'user',
        uuid: 'u1',
        parentUuid: null,
        message: { role: 'user', content: 'Investigate slow test' },
      },
    ]);
    const { app, ctx } = await createHarness();
    const session = makeSession({ id: 's4', name: 'w4-app', mode: 'claude' });
    ctx.sessions.set('s4', session as never);
    ctx.getTranscriptPath = () => transcriptPath;

    const res = await app.inject({ method: 'POST', url: '/api/sessions/s4/retitle', payload: {} });
    expect(res.statusCode).toBe(502);
    expect(res.json().errorCode).toBe(ApiErrorCode.OPERATION_FAILED);
    expect(res.json().error).toBe('timeout');
    await app.close();
  });
});
