/**
 * @fileoverview Route tests for the Antigravity (`antigravity-jsonl`) branch of
 * `GET /api/sessions/:id/last-response` using a real `Session` instance and `app.inject()`.
 *
 * Port: N/A (app.inject does not bind a socket).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createMockRouteContext, type MockRouteContext } from '../mocks/index.js';
import { installRouteErrorHandler } from '../../src/web/route-error-handler.js';
import { ApiErrorCode, httpStatusForErrorCode } from '../../src/types.js';
import { Session } from '../../src/session.js';
import { registerSessionRoutes } from '../../src/web/routes/session-routes.js';

interface LocalHarness {
  app: FastifyInstance;
  ctx: MockRouteContext;
}

async function createEnvelopeHarness(
  registerFn: (app: FastifyInstance, ctx: MockRouteContext) => void
): Promise<LocalHarness> {
  const app = Fastify({ logger: false });
  await app.register(fastifyCookie);

  const ctx = createMockRouteContext();
  registerFn(app, ctx);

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

const CONV_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

describe('GET /api/sessions/:id/last-response (antigravity-jsonl with real Session)', () => {
  let harness: LocalHarness;
  let agyHome: string;
  let prevAgyHome: string | undefined;
  let workdir: string;

  beforeEach(async () => {
    agyHome = mkdtempSync(join(tmpdir(), 'codeman-agy-route-home-'));
    workdir = mkdtempSync(join(tmpdir(), 'codeman-agy-route-work-'));
    prevAgyHome = process.env.ANTIGRAVITY_HOME;
    process.env.ANTIGRAVITY_HOME = agyHome;
    harness = await createEnvelopeHarness(registerSessionRoutes);
  });

  afterEach(async () => {
    await harness.app.close();
    if (prevAgyHome === undefined) delete process.env.ANTIGRAVITY_HOME;
    else process.env.ANTIGRAVITY_HOME = prevAgyHome;
    rmSync(agyHome, { recursive: true, force: true });
    rmSync(workdir, { recursive: true, force: true });
  });

  function writeTranscript(conversationId: string, entries: unknown[]): void {
    const logsDir = join(agyHome, 'brain', conversationId, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(
      join(logsDir, 'transcript_full.jsonl'),
      entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n',
      'utf8'
    );
  }

  it('reads native transcript_full.jsonl for a real Session via antigravityConfig.resumeConversationId', async () => {
    writeTranscript(CONV_ID, [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: '2026-12-20T10:00:00Z',
        content: '<USER_REQUEST>\n分析性能瓶颈并给方案\n</USER_REQUEST>',
      },
      {
        step_index: 5,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-20T10:01:00Z',
        tool_calls: [
          {
            name: 'write_file',
            args: {
              Path: '/tmp/perf_plan.md',
              Content: '# Plan',
              ArtifactMetadata: {
                UserFacing: true,
                RequestFeedback: true,
                Summary: '完整性能剖析与优化方案。',
              },
            },
          },
        ],
      },
      {
        step_index: 6,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-20T10:01:30Z',
        content: '请确认是否按方案 A 执行？',
        tool_calls: [
          {
            name: 'ask_question',
            args: {
              questions: [
                {
                  question: '采用哪套方案？',
                  options: ['(Recommended) 方案 A', '方案 B'],
                },
              ],
            },
          },
        ],
      },
      {
        step_index: 7,
        source: 'MODEL',
        type: 'GENERIC',
        created_at: '2026-12-20T10:02:00Z',
        content: 'Created At: 2026-12-20\nCompleted At: 2026-12-20\nA1: (Recommended) 方案 A',
      },
      {
        step_index: 8,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-20T10:03:00Z',
        content: '已按方案 A 落地并通过测试。',
      },
    ]);

    const realSession = new Session({
      workingDir: workdir,
      mode: 'antigravity',
      antigravityConfig: { resumeConversationId: CONV_ID },
    });
    expect(realSession.launchResumeId).toBe(CONV_ID);
    harness.ctx.sessions.set(realSession.id, realSession as never);

    const briefRes = await harness.app.inject({
      method: 'GET',
      url: `/api/sessions/${realSession.id}/last-response`,
    });
    expect(briefRes.statusCode).toBe(200);
    const brief = JSON.parse(briefRes.body).data;
    expect(brief.text).toBe('已按方案 A 落地并通过测试。');
    expect(brief.hasContext).toBe(true);
    expect(brief.messages).toBeUndefined();

    const turnRes = await harness.app.inject({
      method: 'GET',
      url: `/api/sessions/${realSession.id}/last-response?context=turn`,
    });
    expect(turnRes.statusCode).toBe(200);
    const turn = JSON.parse(turnRes.body).data;
    expect(turn.messages.map((m: { text: string }) => m.text)).toEqual(['已按方案 A 落地并通过测试。']);

    const fullRes = await harness.app.inject({
      method: 'GET',
      url: `/api/sessions/${realSession.id}/last-response?context=full`,
    });
    expect(fullRes.statusCode).toBe(200);
    const full = JSON.parse(fullRes.body).data;
    expect(full.messages).toHaveLength(5);
    expect(full.messages[0]).toMatchObject({ role: 'user', text: '分析性能瓶颈并给方案' });
    expect(full.messages[1].text).toContain(
      '**Artifact (Review Requested):** [perf_plan.md](file:///tmp/perf_plan.md)'
    );
    expect(full.messages[2].text).toContain('**Question:** 采用哪套方案？');
    expect(full.messages[3]).toMatchObject({ role: 'user', text: 'A1: (Recommended) 方案 A' });
    expect(full.messages[4]).toMatchObject({ role: 'assistant', text: '已按方案 A 落地并通过测试。' });
  });

  it('falls back to pane capture for remote Antigravity sessions instead of reading local ANTIGRAVITY_HOME', async () => {
    writeTranscript(CONV_ID, [
      {
        step_index: 0,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-20T10:00:00Z',
        content: 'LOCAL_ONLY_TRANSCRIPT',
      },
    ]);

    const rule = '─'.repeat(44);
    const capturePaneText = vi.fn(
      () => `> remote prompt\n▸ Thought for 3s, 50 tokens\n  Remote pane answer.\n${rule}\n>\n${rule}\n? for shortcuts`
    );
    (harness.ctx.mux as unknown as { capturePaneText: typeof capturePaneText }).capturePaneText = capturePaneText;

    const remoteSession = {
      ...harness.ctx._session,
      id: 'remote-agy-1',
      mode: 'antigravity',
      muxName: 'codeman-remote-agy',
      remote: { hostId: 'box-1' },
      launchResumeId: CONV_ID,
      terminalBuffer: '',
    };
    harness.ctx.sessions.set(remoteSession.id, remoteSession as never);

    const res = await harness.app.inject({
      method: 'GET',
      url: `/api/sessions/${remoteSession.id}/last-response`,
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body).data;
    expect(body.text).toBe('Remote pane answer.');
    expect(body.text).not.toContain('LOCAL_ONLY_TRANSCRIPT');
    expect(capturePaneText).toHaveBeenCalledWith('codeman-remote-agy', undefined, { historyLimitLines: 10000 });
  });
});
