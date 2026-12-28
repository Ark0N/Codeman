/**
 * @fileoverview Read My Mind route tests (src/web/routes/readmymind-routes.ts)
 * via app.inject(), no live port.
 *
 * The routes read the process-wide `intentStore` singleton, whose data file
 * resolves under this test file's temp HOME (test/setup.ts). The singleton's
 * in-memory map lives for the whole file, so each test uses a distinct
 * session workingDir to stay isolated.
 *
 * The predictor singleton is stubbed (`vi.spyOn(readMyMindPredictor,
 * 'predict')`): nothing here ever spawns tmux or the claude CLI.
 *
 * Port: SessionPort & ConfigPort & InfraPort.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { registerReadMyMindRoutes } from '../../src/web/routes/readmymind-routes.js';
import { readMyMindPredictor, type PredictionResult } from '../../src/readmymind-predictor.js';
import { createRouteTestHarness, type RouteTestHarness } from './_route-test-utils.js';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { intentStore } from '../../src/intent-store.js';

const SESSION_ID = 'test-session-1';

let harness: RouteTestHarness;
let caseCounter = 0;

beforeEach(async () => {
  harness = await createRouteTestHarness(registerReadMyMindRoutes);
  // Unique (nonexistent) workingDir per test: resolveDir falls back to the raw
  // string, so the key is stable and no other test's profile bleeds in.
  caseCounter++;
  sessionUnderTest().workingDir = `/nonexistent/readmymind-case-${caseCounter}`;
});

afterEach(async () => {
  await harness.app.close();
});

function sessionUnderTest(): { workingDir: string; owner?: string } {
  return harness.ctx.sessions.get(SESSION_ID) as unknown as { workingDir: string; owner?: string };
}

describe('GET /api/sessions/:id/intent', () => {
  it('returns an empty transient profile for a fresh case', async () => {
    const res = await harness.app.inject({ method: 'GET', url: `/api/sessions/${SESSION_ID}/intent` });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.success).toBe(true);
    expect(body.data.intent.goals).toBe('');
    expect(body.data.intent.recentPrompts).toEqual([]);
    expect(body.data.intent.updatedAt).toBe(0);
  });

  it('404s an unknown session id', async () => {
    const res = await harness.app.inject({ method: 'GET', url: '/api/sessions/nope/intent' });
    expect(res.statusCode).toBe(404);
    expect(res.json().success).toBe(false);
  });
});

describe('PUT /api/sessions/:id/intent', () => {
  it('round-trips goals through the store', async () => {
    const put = await harness.app.inject({
      method: 'PUT',
      url: `/api/sessions/${SESSION_ID}/intent`,
      payload: { goals: 'ship 1.17 with the readmymind phase 1' },
    });
    expect(put.statusCode).toBe(200);
    expect(put.json().data.intent.goals).toBe('ship 1.17 with the readmymind phase 1');
    expect(put.json().data.intent.updatedAt).toBeGreaterThan(0);

    const get = await harness.app.inject({ method: 'GET', url: `/api/sessions/${SESSION_ID}/intent` });
    expect(get.json().data.intent.goals).toBe('ship 1.17 with the readmymind phase 1');
  });

  it('rejects over-long goals and unknown keys (strict schema)', async () => {
    const tooLong = await harness.app.inject({
      method: 'PUT',
      url: `/api/sessions/${SESSION_ID}/intent`,
      payload: { goals: 'x'.repeat(8193) },
    });
    expect(tooLong.statusCode).toBe(400);

    const extraKey = await harness.app.inject({
      method: 'PUT',
      url: `/api/sessions/${SESSION_ID}/intent`,
      payload: { goals: 'ok', recentPrompts: [] },
    });
    expect(extraKey.statusCode).toBe(400);
  });
});

describe('DELETE /api/sessions/:id/intent', () => {
  it('forgets the case and reports whether anything existed', async () => {
    await harness.app.inject({
      method: 'PUT',
      url: `/api/sessions/${SESSION_ID}/intent`,
      payload: { goals: 'temporary' },
    });

    const first = await harness.app.inject({ method: 'DELETE', url: `/api/sessions/${SESSION_ID}/intent` });
    expect(first.statusCode).toBe(200);
    expect(first.json().data.deleted).toBe(true);

    const second = await harness.app.inject({ method: 'DELETE', url: `/api/sessions/${SESSION_ID}/intent` });
    expect(second.json().data.deleted).toBe(false);

    const get = await harness.app.inject({ method: 'GET', url: `/api/sessions/${SESSION_ID}/intent` });
    expect(get.json().data.intent.goals).toBe('');
  });
});

describe('POST /api/sessions/:id/readmymind', () => {
  const RESULT: PredictionResult = {
    suggestions: [{ prompt: 'run the tests', why: 'a fix just landed', kind: 'verify' }],
    durationMs: 1234,
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns the stubbed suggestions and feeds user signals into the prompt', async () => {
    const predict = vi.spyOn(readMyMindPredictor, 'predict').mockResolvedValue(RESULT);
    await harness.app.inject({
      method: 'PUT',
      url: `/api/sessions/${SESSION_ID}/intent`,
      payload: { goals: 'GOALS_MARKER ship the release' },
    });

    const res = await harness.app.inject({ method: 'POST', url: `/api/sessions/${SESSION_ID}/readmymind` });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.success).toBe(true);
    expect(body.data.suggestions).toEqual(RESULT.suggestions);
    expect(body.data.durationMs).toBe(1234);

    expect(predict).toHaveBeenCalledTimes(1);
    const options = predict.mock.calls[0][0];
    expect(options.sessionId).toBe(SESSION_ID);
    expect(options.model).toBe('claude-opus-5-5');
    expect(options.prompt).toContain('TRUST TIERS');
    expect(options.prompt).toContain('GOALS_MARKER');
  });

  it('threads steer and rejected suggestions into the rethink section', async () => {
    const predict = vi.spyOn(readMyMindPredictor, 'predict').mockResolvedValue(RESULT);
    const res = await harness.app.inject({
      method: 'POST',
      url: `/api/sessions/${SESSION_ID}/readmymind`,
      payload: { steer: 'STEER_MARKER the mobile bug', rejected: ['REJECTED_MARKER run the tests'] },
    });
    expect(res.statusCode).toBe(200);
    const prompt = predict.mock.calls[0][0].prompt;
    expect(prompt).toContain('STEER_MARKER');
    expect(prompt).toContain('REJECTED_MARKER');
  });

  it('409s while a prediction is already running for the session', async () => {
    let release: (value: PredictionResult) => void = () => {};
    // First call hangs until released; later calls resolve immediately.
    vi.spyOn(readMyMindPredictor, 'predict')
      .mockImplementationOnce(() => new Promise<PredictionResult>((resolve) => (release = resolve)))
      .mockResolvedValue(RESULT);

    const first = harness.app.inject({ method: 'POST', url: `/api/sessions/${SESSION_ID}/readmymind` });
    // Let the first request reach the in-flight registration.
    await vi.waitFor(() => expect(readMyMindPredictor.predict).toHaveBeenCalled());

    const second = await harness.app.inject({ method: 'POST', url: `/api/sessions/${SESSION_ID}/readmymind` });
    expect(second.statusCode).toBe(409);
    expect(second.json().errorCode).toBe('CONFLICT');

    release(RESULT);
    expect((await first).statusCode).toBe(200);

    // The slot frees once the prediction settles.
    const third = await harness.app.inject({ method: 'POST', url: `/api/sessions/${SESSION_ID}/readmymind` });
    expect(third.statusCode).toBe(200);
  });

  it('400s non-claude sessions', async () => {
    vi.spyOn(readMyMindPredictor, 'predict').mockResolvedValue(RESULT);
    (harness.ctx.sessions.get(SESSION_ID) as unknown as { mode: string }).mode = 'shell';
    const res = await harness.app.inject({ method: 'POST', url: `/api/sessions/${SESSION_ID}/readmymind` });
    expect(res.statusCode).toBe(400);
    expect(readMyMindPredictor.predict).not.toHaveBeenCalled();
  });

  it('502s a predictor failure with the clean error message', async () => {
    vi.spyOn(readMyMindPredictor, 'predict').mockRejectedValue(new Error('Predictor returned malformed JSON'));
    const res = await harness.app.inject({ method: 'POST', url: `/api/sessions/${SESSION_ID}/readmymind` });
    expect(res.statusCode).toBe(502);
    expect(res.json().error).toContain('malformed JSON');

    // The in-flight slot is released after a failure.
    vi.spyOn(readMyMindPredictor, 'predict').mockResolvedValue(RESULT);
    const retry = await harness.app.inject({ method: 'POST', url: `/api/sessions/${SESSION_ID}/readmymind` });
    expect(retry.statusCode).toBe(200);
  });

  it('rejects unknown body keys (strict schema)', async () => {
    vi.spyOn(readMyMindPredictor, 'predict').mockResolvedValue(RESULT);
    const res = await harness.app.inject({
      method: 'POST',
      url: `/api/sessions/${SESSION_ID}/readmymind`,
      payload: { autoSend: true },
    });
    expect(res.statusCode).toBe(400);
    expect(readMyMindPredictor.predict).not.toHaveBeenCalled();
  });

  it('404s an unknown session id', async () => {
    vi.spyOn(readMyMindPredictor, 'predict').mockResolvedValue(RESULT);
    const res = await harness.app.inject({ method: 'POST', url: '/api/sessions/nope/readmymind' });
    expect(res.statusCode).toBe(404);
  });
});

describe('POST /api/sessions/:id/readmymind on a Codex session', () => {
  const RESULT: PredictionResult = {
    suggestions: [{ prompt: 'ship it', why: 'tests passed', kind: 'continue' }],
    durationMs: 10,
  };
  const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);
  const iso = (ms: number) => new Date(ms).toISOString();

  /** A rollout with the structure of a real one (synthetic text), under the temp HOME test/setup.ts removes. */
  function writeRollout(): string {
    const home = process.env.HOME;
    if (!home) throw new Error('test/setup.ts did not set a temp HOME');
    const dir = mkdtempSync(join(home, 'rmm-route-codex-'));
    const file = join(dir, 'rollout-2026-12-01T12-00-00-00000000-0000-4000-8000-000000000001.jsonl');
    const lines = [
      { timestamp: iso(T0), type: 'session_meta', payload: { cwd: '/work/case', originator: 'codeman_x' } },
      {
        timestamp: iso(T0 + 10),
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'CODEX_PROMPT_MARKER fix it' }],
        },
      },
      {
        timestamp: iso(T0 + 10),
        type: 'event_msg',
        payload: { type: 'user_message', message: 'CODEX_PROMPT_MARKER fix it' },
      },
      {
        timestamp: iso(T0 + 20),
        type: 'response_item',
        payload: { type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: 'CODEX_TOOL_MARKER' }) },
      },
      {
        timestamp: iso(T0 + 30),
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'CODEX_ANSWER_MARKER want me to commit?' }],
        },
      },
    ];
    writeFileSync(file, lines.map((l) => `${JSON.stringify(l)}\n`).join(''));
    return file;
  }

  function codexSession() {
    const session = harness.ctx.sessions.get(SESSION_ID) as unknown as {
      mode: string;
      createdAt: number;
      remote?: unknown;
      docker?: unknown;
      isAdopted?: boolean;
    };
    session.mode = 'codex';
    session.createdAt = T0;
    return session;
  }

  function setRolloutPath(path: string | null) {
    const lookup = vi.fn(async () => path);
    (harness.ctx as unknown as { codexRolloutPathFor?: unknown }).codexRolloutPathFor = lookup;
    return lookup;
  }

  // Read My Mind switched on before the fixture's prompts (capture is never retroactive).
  beforeEach(() => {
    intentStore.noteCaptureSetting(false);
    intentStore.noteCaptureSetting(true, false, T0 - 1000);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('predicts from the rollout the session owns and captures its prompts', async () => {
    const predict = vi.spyOn(readMyMindPredictor, 'predict').mockResolvedValue(RESULT);
    codexSession();
    const lookup = setRolloutPath(writeRollout());

    const res = await harness.app.inject({ method: 'POST', url: `/api/sessions/${SESSION_ID}/readmymind` });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.suggestions).toEqual(RESULT.suggestions);
    expect(lookup).toHaveBeenCalledTimes(1);
    // Bounded: the lookup stops at rollouts older than the session.
    expect(lookup).toHaveBeenCalledWith(expect.objectContaining({ id: SESSION_ID }), T0);

    const prompt = predict.mock.calls[0][0].prompt;
    expect(prompt).toContain('CODEX_ANSWER_MARKER');
    expect(prompt).toContain('CODEX_TOOL_MARKER');
    expect(prompt).toContain('CODEX_PROMPT_MARKER');
    // The Claude transcript is never consulted for a Codex session.
    expect(harness.ctx.getTranscriptPath).not.toHaveBeenCalled();

    const get = await harness.app.inject({ method: 'GET', url: `/api/sessions/${SESSION_ID}/intent` });
    expect(get.json().data.intent.recentPrompts).toEqual([
      { ts: T0 + 10, sessionId: SESSION_ID, text: 'CODEX_PROMPT_MARKER fix it' },
    ]);
  });

  it('captures nothing with Read My Mind off, but still predicts', async () => {
    const predict = vi.spyOn(readMyMindPredictor, 'predict').mockResolvedValue(RESULT);
    codexSession();
    setRolloutPath(writeRollout());
    vi.mocked(harness.ctx.getReadMyMindEnabled).mockResolvedValue(false);

    const res = await harness.app.inject({ method: 'POST', url: `/api/sessions/${SESSION_ID}/readmymind` });
    expect(res.statusCode).toBe(200);
    expect(predict.mock.calls[0][0].prompt).toContain('CODEX_ANSWER_MARKER');
    const get = await harness.app.inject({ method: 'GET', url: `/api/sessions/${SESSION_ID}/intent` });
    expect(get.json().data.intent.recentPrompts).toEqual([]);
  });

  it('reads no rollout for a remote, Docker or adopted Codex session, and predicts without it', async () => {
    const predict = vi.spyOn(readMyMindPredictor, 'predict').mockResolvedValue(RESULT);
    const session = codexSession();
    const lookup = setRolloutPath(writeRollout());
    session.remote = { hostId: 'h' };
    expect(
      (await harness.app.inject({ method: 'POST', url: `/api/sessions/${SESSION_ID}/readmymind` })).statusCode
    ).toBe(200);
    session.remote = undefined;
    session.docker = { containerName: 'c' };
    expect(
      (await harness.app.inject({ method: 'POST', url: `/api/sessions/${SESSION_ID}/readmymind` })).statusCode
    ).toBe(200);
    session.docker = undefined;
    session.isAdopted = true;
    expect(
      (await harness.app.inject({ method: 'POST', url: `/api/sessions/${SESSION_ID}/readmymind` })).statusCode
    ).toBe(200);
    expect(lookup).not.toHaveBeenCalled();
    expect(predict.mock.calls).toHaveLength(3);
    for (const [input] of predict.mock.calls) expect(input.prompt).not.toContain('CODEX_ANSWER_MARKER');
  });

  it('never runs git on the host for a Docker session, or at or inside a Docker case workspace', async () => {
    const predict = vi.spyOn(readMyMindPredictor, 'predict').mockResolvedValue(RESULT);
    const repo = mkdtempSync(join(tmpdir(), 'rmm-docker-git-'));
    execFileSync('git', ['init', '-q', '-b', 'BRANCH_MARKER', repo]);
    let roots: () => Promise<string[]> = async () => [];
    const own = await createRouteTestHarness((app, ctx) => registerReadMyMindRoutes(app, ctx, () => roots()));
    const session = own.ctx.sessions.get(SESSION_ID) as unknown as { workingDir: string; docker?: unknown };
    session.workingDir = repo;
    const promptText = async (): Promise<string> => {
      const res = await own.app.inject({ method: 'POST', url: `/api/sessions/${SESSION_ID}/readmymind` });
      expect(res.statusCode).toBe(200);
      return predict.mock.calls.at(-1)![0].prompt;
    };
    try {
      expect(await promptText()).toContain('BRANCH_MARKER');
      session.docker = { containerName: 'c' };
      expect(await promptText()).not.toContain('BRANCH_MARKER');
      session.docker = undefined;
      roots = async () => [repo];
      expect(await promptText()).not.toContain('BRANCH_MARKER');
      roots = async () => Promise.reject(new Error('unreadable'));
      expect(await promptText()).not.toContain('BRANCH_MARKER');
    } finally {
      await own.app.close();
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('predicts with no rollout found (none owned yet)', async () => {
    vi.spyOn(readMyMindPredictor, 'predict').mockResolvedValue(RESULT);
    codexSession();
    setRolloutPath(null);
    const res = await harness.app.inject({ method: 'POST', url: `/api/sessions/${SESSION_ID}/readmymind` });
    expect(res.statusCode).toBe(200);
  });

  it('still 400s a CLI whose transcript has no reader here', async () => {
    vi.spyOn(readMyMindPredictor, 'predict').mockResolvedValue(RESULT);
    for (const mode of ['deepseek', 'opencode', 'omp']) {
      (harness.ctx.sessions.get(SESSION_ID) as unknown as { mode: string }).mode = mode;
      const res = await harness.app.inject({ method: 'POST', url: `/api/sessions/${SESSION_ID}/readmymind` });
      expect(res.statusCode, mode).toBe(400);
    }
    expect(readMyMindPredictor.predict).not.toHaveBeenCalled();
  });

  it('leaves a Claude session on its transcript: no rollout lookup', async () => {
    vi.spyOn(readMyMindPredictor, 'predict').mockResolvedValue(RESULT);
    const lookup = setRolloutPath(writeRollout());
    const res = await harness.app.inject({ method: 'POST', url: `/api/sessions/${SESSION_ID}/readmymind` });
    expect(res.statusCode).toBe(200);
    expect(lookup).not.toHaveBeenCalled();
    expect(harness.ctx.getTranscriptPath).toHaveBeenCalledWith(SESSION_ID);
    expect(harness.ctx.getReadMyMindEnabled).not.toHaveBeenCalled();
  });
});

describe('multi-user scoping', () => {
  let savedMultiuser: string | undefined;

  beforeEach(() => {
    savedMultiuser = process.env.CODEMAN_MULTIUSER;
    process.env.CODEMAN_MULTIUSER = '1';
  });

  afterEach(() => {
    if (savedMultiuser === undefined) delete process.env.CODEMAN_MULTIUSER;
    else process.env.CODEMAN_MULTIUSER = savedMultiuser;
  });

  it("404s (never 403s) another user's session", async () => {
    const scoped = await createRouteTestHarness(registerReadMyMindRoutes, {
      authUser: { username: 'bob', role: 'user' },
    });
    try {
      (scoped.ctx.sessions.get(SESSION_ID) as unknown as { owner?: string }).owner = 'alice';
      const res = await scoped.app.inject({ method: 'GET', url: `/api/sessions/${SESSION_ID}/intent` });
      expect(res.statusCode).toBe(404);
    } finally {
      await scoped.app.close();
    }
  });

  it('serves the owner normally', async () => {
    const scoped = await createRouteTestHarness(registerReadMyMindRoutes, {
      authUser: { username: 'bob', role: 'user' },
    });
    try {
      const session = scoped.ctx.sessions.get(SESSION_ID) as unknown as { owner?: string; workingDir: string };
      session.owner = 'bob';
      session.workingDir = `/nonexistent/readmymind-owned-${Date.now()}`;
      const res = await scoped.app.inject({ method: 'GET', url: `/api/sessions/${SESSION_ID}/intent` });
      expect(res.statusCode).toBe(200);
      expect(res.json().success).toBe(true);
    } finally {
      await scoped.app.close();
    }
  });
});
