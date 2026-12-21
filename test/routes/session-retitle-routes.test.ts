import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMockRouteContext, createMockSession, type MockRouteContext } from '../mocks/index.js';
import { SETTINGS_PATH } from '../../src/web/route-helpers.js';
import { registerSessionRoutes } from '../../src/web/routes/session-routes.js';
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

  function makeSession(props: { id: string; name: string; mode: string; workingDir?: string }) {
    const session = createMockSession(props.id);
    session.name = props.name;
    session.mode = props.mode as typeof session.mode;
    if (props.workingDir) session.workingDir = props.workingDir;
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

  it('applies a typed title without calling the model and appends custom-title', async () => {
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
      payload: { title: 'Title: "Fix login redirect."' },
    });
    expect(res.statusCode).toBe(200);
    expect(spy).not.toHaveBeenCalled();
    expect(res.json().data).toEqual({
      title: 'Fix login redirect',
      name: 'w1-app: Fix login redirect',
      outcome: 'updated',
      surfaces: { codeman: 'updated', native: 'updated' },
    });
    expect(readFileSync(transcriptPath, 'utf8')).toContain('"type":"custom-title"');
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

  it('rejects model-written retitle on non-Claude sessions and returns 400', async () => {
    setRetitleEnabled(true);
    const { app, ctx } = await createHarness();
    const session = makeSession({ id: 's3', name: 'shell', mode: 'shell' });
    ctx.sessions.set('s3', session as never);

    const res = await app.inject({ method: 'POST', url: '/api/sessions/s3/retitle', payload: {} });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it('returns 502 when the title model fails', async () => {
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
    await app.close();
  });
});
