/**
 * Reboot-restore route tests (src/web/routes/reboot-restore-routes.ts) via
 * app.inject(), no live port.
 *
 * Every entry these tests put on offer names a workspace that does not exist, so
 * the route's click-time workspace check rejects it before any `Session` is
 * constructed. That keeps the tests on the route's own guards — taking, scoping,
 * single-flighting and re-checking — and leaves pane creation to
 * test/reboot-restore.test.ts, which drives a real `Session` for it.
 *
 * The routes read the process-wide `rebootRestoreRegistry` singleton, so every
 * test resets it; a leaked entry would bleed into the next one.
 */
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import { registerRebootRestoreRoutes } from '../../src/web/routes/reboot-restore-routes.js';
import { rebootRestoreRegistry } from '../../src/web/reboot-restore-registry.js';
import { installRouteErrorHandler } from '../../src/web/route-error-handler.js';
import { httpStatusForErrorCode, type ApiErrorCode } from '../../src/types.js';
import { createMockRouteContext } from '../mocks/index.js';
import type { RebootRestoreEntry } from '../../src/reboot-restore.js';
import type { SessionState } from '../../src/types.js';

async function createHarness(authUser?: { username: string; role: 'admin' | 'user' }): Promise<FastifyInstance> {
  return createHarnessWithCtx(createMockRouteContext(), authUser);
}

async function createHarnessWithCtx(
  ctx: ReturnType<typeof createMockRouteContext>,
  authUser?: { username: string; role: 'admin' | 'user' }
): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(fastifyCookie);
  if (authUser) {
    app.addHook('onRequest', async (req) => {
      (req as unknown as { authUser: typeof authUser }).authUser = authUser;
    });
  }
  registerRebootRestoreRoutes(app, ctx as never);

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

  installRouteErrorHandler(app);
  await app.ready();
  return app;
}

/** An entry whose workspace is deliberately absent, so no pane is ever created. */
function offerEntry(sessionId: string, owner?: string): RebootRestoreEntry {
  return {
    sessionId,
    name: `session ${sessionId}`,
    workingDir: `/tmp/codeman-reboot-restore-missing/${sessionId}`,
    owner,
    mode: 'claude',
    resumeConversationId: `conv-${sessionId}`,
    state: {
      id: sessionId,
      pid: null,
      status: 'idle',
      workingDir: `/tmp/codeman-reboot-restore-missing/${sessionId}`,
      currentTaskId: null,
      createdAt: 1_760_000_000_000,
      mode: 'claude',
      owner,
    } as SessionState,
  };
}

afterEach(() => {
  rebootRestoreRegistry.reset();
});

describe('GET /api/reboot-restore', () => {
  it('reports nothing when no reboot left anything behind', async () => {
    const app = await createHarness();
    const res = await app.inject({ method: 'GET', url: '/api/reboot-restore' });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.sessions).toEqual([]);
    await app.close();
  });

  it('names what is on offer, and says the scrollback is not coming back', async () => {
    rebootRestoreRegistry.set([offerEntry('a'), offerEntry('b')]);
    const app = await createHarness();
    const body = (await app.inject({ method: 'GET', url: '/api/reboot-restore' })).json().data;
    expect(body.sessions.map((s: { id: string }) => s.id)).toEqual(['a', 'b']);
    expect(body.skipped).toEqual([]);
    expect(body.scrollbackRestored).toBe(false);
    await app.close();
  });

  it('filters offers using only each live session current claudeSessionId', async () => {
    const byActive = offerEntry('from-active');
    byActive.resumeConversationId = 'conv-active';
    const byOldChain = offerEntry('from-old-chain');
    byOldChain.resumeConversationId = 'conv-old-chain';
    const byLaunchResume = offerEntry('from-launch-resume');
    byLaunchResume.resumeConversationId = 'conv-launch-resume';
    const byStaleCodex = offerEntry('from-stale-codex');
    byStaleCodex.mode = 'codex';
    byStaleCodex.resumeConversationId = 'conv-stale-codex';
    rebootRestoreRegistry.set([byActive, byOldChain, byLaunchResume, byStaleCodex]);

    const ctx = createMockRouteContext({ sessionId: 'live-1' });
    const live = ctx.sessions.get('live-1')!;
    live.claudeSessionId = 'conv-active';
    live.claudeSessionChain = ['conv-old-chain', 'conv-active'];
    live.toState = () => ({
      id: 'live-1',
      workingDir: '/tmp/live',
      status: 'idle',
      mode: 'codex',
      resumeSessionId: 'conv-launch-resume',
      codexConfig: { resumeSessionId: 'conv-stale-codex' },
    });
    const app = await createHarnessWithCtx(ctx);

    const body = (await app.inject({ method: 'GET', url: '/api/reboot-restore' })).json().data;
    expect(body.sessions.map((s: { id: string }) => s.id)).toEqual([
      'from-old-chain',
      'from-launch-resume',
      'from-stale-codex',
    ]);
    expect(rebootRestoreRegistry.list(() => true).map((e) => e.sessionId)).toEqual([
      'from-old-chain',
      'from-launch-resume',
      'from-stale-codex',
    ]);
    await app.close();
  });

  it('returns actionable skipped items with name and workspace path, scoped by owner', async () => {
    const prevMultiuser = process.env.CODEMAN_MULTIUSER;
    process.env.CODEMAN_MULTIUSER = '1';
    try {
      rebootRestoreRegistry.set(
        [],
        [
          {
            sessionId: 'a',
            name: 'alice-app',
            owner: 'alice',
            reason: 'workspace-missing',
            workingDir: '/tmp/codeman-reboot-restore-missing/a',
          },
          {
            sessionId: 'b',
            name: 'bob-app',
            owner: 'bob',
            reason: 'workspace-missing',
            workingDir: '/tmp/codeman-reboot-restore-missing/b',
          },
        ]
      );
      const app = await createHarness({ username: 'alice', role: 'user' });

      const body = (await app.inject({ method: 'GET', url: '/api/reboot-restore' })).json().data;
      expect(body.skipped).toEqual([
        {
          id: 'a',
          name: 'alice-app',
          reason: 'workspace-missing',
          workingDir: '/tmp/codeman-reboot-restore-missing/a',
        },
      ]);
      await app.close();
    } finally {
      if (prevMultiuser === undefined) delete process.env.CODEMAN_MULTIUSER;
      else process.env.CODEMAN_MULTIUSER = prevMultiuser;
    }
  });

  it('never carries the persisted record itself to the browser', async () => {
    rebootRestoreRegistry.set([offerEntry('a', 'alice')]);
    const app = await createHarness({ username: 'alice', role: 'admin' });
    const body = (await app.inject({ method: 'GET', url: '/api/reboot-restore' })).json().data;
    expect(Object.keys(body.sessions[0]).sort()).toEqual(['id', 'mode', 'name', 'owner', 'workingDir']);
    expect(body.sessions[0].state).toBeUndefined();
    await app.close();
  });
});

describe('POST /api/reboot-restore/restore', () => {
  it('reports a workspace that is gone, and keeps offering it in case it comes back', async () => {
    rebootRestoreRegistry.set([offerEntry('a')]);
    const app = await createHarness();

    const first = (await app.inject({ method: 'POST', url: '/api/reboot-restore/restore', payload: {} })).json().data;
    expect(first.restored).toEqual([]);
    expect(first.skipped).toEqual([
      { sessionId: 'a', reason: 'workspace-missing', workingDir: '/tmp/codeman-reboot-restore-missing/a' },
    ]);

    // Nothing was built, so the entry goes back: a repo can be restored from a
    // backup between two clicks, and losing the offer would be unrecoverable.
    const left = (await app.inject({ method: 'GET', url: '/api/reboot-restore' })).json().data;
    expect(left.sessions.map((s: { id: string }) => s.id)).toEqual(['a']);
    await app.close();
  });

  it('never re-offers a conversation that is already open', async () => {
    const entry = offerEntry('a');
    rebootRestoreRegistry.set([entry]);
    const app = await createHarness();
    const ctx = createMockRouteContext({ sessionId: entry.sessionId });
    // A session with that id is live, which is what the Resume list would produce.
    const liveApp = await createHarnessWithCtx(ctx);

    const res = (await liveApp.inject({ method: 'POST', url: '/api/reboot-restore/restore', payload: {} })).json().data;
    expect(res.skipped).toEqual([{ sessionId: 'a', reason: 'already-live' }]);

    // Unlike a missing workspace, this one is dropped: it cannot stop being true.
    const left = (await liveApp.inject({ method: 'GET', url: '/api/reboot-restore' })).json().data;
    expect(left.sessions).toEqual([]);
    await liveApp.close();
    await app.close();
  });

  it('spends only the sessions the click named', async () => {
    rebootRestoreRegistry.set([offerEntry('a'), offerEntry('b')]);
    const app = await createHarness();

    const res = await app.inject({
      method: 'POST',
      url: '/api/reboot-restore/restore',
      payload: { sessionIds: ['b'] },
    });
    expect(res.json().data.skipped).toEqual([
      { sessionId: 'b', reason: 'workspace-missing', workingDir: '/tmp/codeman-reboot-restore-missing/b' },
    ]);

    // 'a' was never taken, and 'b' came back because no pane was built for it.
    const left = (await app.inject({ method: 'GET', url: '/api/reboot-restore' })).json().data;
    expect(left.sessions.map((s: { id: string }) => s.id).sort()).toEqual(['a', 'b']);
    await app.close();
  });

  it('refuses a body it does not recognise rather than guessing', async () => {
    const app = await createHarness();
    const res = await app.inject({
      method: 'POST',
      url: '/api/reboot-restore/restore',
      payload: { sessionIds: 'not-an-array' },
    });
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    await app.close();
  });

  it('turns a second concurrent restore away rather than interleaving it', async () => {
    rebootRestoreRegistry.set([offerEntry('a')]);
    // Claimed by a restore already in flight for this same owner (undefined in
    // single-user mode, which is what the harness runs as).
    expect(rebootRestoreRegistry.beginSpending(undefined)).toBe(true);
    const app = await createHarness();
    const res = await app.inject({ method: 'POST', url: '/api/reboot-restore/restore', payload: {} });
    expect(res.statusCode).toBe(409);
    rebootRestoreRegistry.endSpending(undefined);
    await app.close();
  });
});

describe('POST /api/reboot-restore/restore: multi-user workspace confinement', () => {
  const saved: Record<string, string | undefined> = {};
  let realDir: string;

  beforeEach(() => {
    saved.CODEMAN_MULTIUSER = process.env.CODEMAN_MULTIUSER;
    process.env.CODEMAN_MULTIUSER = '1';
    // This branch sits AFTER the existsSync check, so the workspace has to be
    // real for the confinement rule to be the thing that rejects the entry.
    realDir = mkdtempSync(join(tmpdir(), 'codeman-reboot-restore-real-'));
  });

  afterEach(() => {
    if (saved.CODEMAN_MULTIUSER === undefined) delete process.env.CODEMAN_MULTIUSER;
    else process.env.CODEMAN_MULTIUSER = saved.CODEMAN_MULTIUSER;
    rmSync(realDir, { recursive: true, force: true });
  });

  it("refuses a workspace outside the OWNER's case space, and leaves it on offer", async () => {
    const entry = offerEntry('a', 'alice');
    entry.workingDir = realDir;
    (entry.state as { workingDir: string }).workingDir = realDir;
    rebootRestoreRegistry.set([entry]);

    // An admin does the clicking. The confinement is still resolved against
    // alice, the entry's OWNER: `isWorkingDirAllowed` waves an admin through, so
    // reading the caller here would hand an admin the power to rebuild another
    // user's session anywhere on the box.
    const app = await createHarness({ username: 'root-user', role: 'admin' });
    const res = await app.inject({ method: 'POST', url: '/api/reboot-restore/restore', payload: {} });

    expect(res.statusCode).toBe(200);
    expect(res.json().data.restored).toEqual([]);
    expect(res.json().data.skipped).toEqual([{ sessionId: 'a', reason: 'workspace-forbidden' }]);

    // A withdrawn grant can be given back, so unlike `already-live` this is not
    // the permanent kind of refusal and the entry stays claimable.
    const left = (await app.inject({ method: 'GET', url: '/api/reboot-restore' })).json().data;
    expect(left.sessions.map((s: { id: string }) => s.id)).toEqual(['a']);
    await app.close();
  });
});

describe('POST /api/reboot-restore/dismiss', () => {
  it('drops the offer and leaves the banner with nothing to show', async () => {
    rebootRestoreRegistry.set([offerEntry('a'), offerEntry('b')]);
    const app = await createHarness();

    const res = await app.inject({ method: 'POST', url: '/api/reboot-restore/dismiss', payload: {} });
    expect(res.json().data.dismissed).toBe(2);

    const after = (await app.inject({ method: 'GET', url: '/api/reboot-restore' })).json().data;
    expect(after.sessions).toEqual([]);
    await app.close();
  });

  it('drops skipped items alongside offered sessions and counts them in dismissed', async () => {
    rebootRestoreRegistry.set(
      [offerEntry('a')],
      [{ sessionId: 'skip-1', reason: 'workspace-missing', workingDir: '/tmp/codeman-reboot-restore-missing/skip-1' }]
    );
    const app = await createHarness();

    const res = await app.inject({ method: 'POST', url: '/api/reboot-restore/dismiss', payload: {} });
    expect(res.json().data.dismissed).toBe(2);

    const after = (await app.inject({ method: 'GET', url: '/api/reboot-restore' })).json().data;
    expect(after.sessions).toEqual([]);
    expect(after.skipped).toEqual([]);
    await app.close();
  });
});

describe('POST /api/reboot-restore/restore: unified conversation deduplication', () => {
  it('deduplicates against live claudeSessionId without blocking superseded chain or launch ids', async () => {
    const activeEntry = offerEntry('active-offer');
    activeEntry.resumeConversationId = 'conv-active';
    const oldChainEntry = offerEntry('old-chain-offer');
    oldChainEntry.resumeConversationId = 'conv-in-chain';
    const staleCodexEntry = offerEntry('stale-codex-offer');
    staleCodexEntry.mode = 'codex';
    staleCodexEntry.resumeConversationId = 'conv-in-codex';
    rebootRestoreRegistry.set([activeEntry, oldChainEntry, staleCodexEntry]);

    const ctx = createMockRouteContext({ sessionId: 'live-1' });
    const live = ctx.sessions.get('live-1')!;
    live.claudeSessionId = 'conv-active';
    live.claudeSessionChain = ['conv-in-chain', 'conv-active'];
    live.toState = () => ({
      id: 'live-1',
      workingDir: '/tmp/live',
      status: 'idle',
      mode: 'codex',
      codexConfig: { resumeSessionId: 'conv-in-codex' },
    });
    const app = await createHarnessWithCtx(ctx);

    const res = (await app.inject({ method: 'POST', url: '/api/reboot-restore/restore', payload: {} })).json().data;
    expect(res.restored).toEqual([]);
    expect(res.skipped).toEqual([
      { sessionId: 'active-offer', reason: 'already-live' },
      {
        sessionId: 'old-chain-offer',
        reason: 'workspace-missing',
        workingDir: '/tmp/codeman-reboot-restore-missing/old-chain-offer',
      },
      {
        sessionId: 'stale-codex-offer',
        reason: 'workspace-missing',
        workingDir: '/tmp/codeman-reboot-restore-missing/stale-codex-offer',
      },
    ]);
    await app.close();
  });

  it('keeps both sessions restorable after /clear (A -> Y) and reopening A as a second session', async () => {
    const s1 = offerEntry('s1');
    s1.resumeConversationId = 'conv-Y';
    s1.state.claudeSessionChain = ['conv-A', 'conv-Y'];
    s1.state.resumeSessionId = 'conv-A';

    const s2 = offerEntry('s2');
    s2.resumeConversationId = 'conv-A';
    s2.state.resumeSessionId = 'conv-A';

    rebootRestoreRegistry.set([s1, s2]);

    // Before either is restored, both are offered.
    const emptyCtx = createMockRouteContext();
    emptyCtx.sessions.clear();
    const beforeApp = await createHarnessWithCtx(emptyCtx);
    const before = (await beforeApp.inject({ method: 'GET', url: '/api/reboot-restore' })).json().data;
    expect(before.sessions.map((e: { id: string }) => e.id)).toEqual(['s1', 's2']);
    await beforeApp.close();

    // After s1 is rebuilt on Y with chain [A, Y] and launch resumeSessionId A,
    // s2 (reopened A) must not be rejected as already-live.
    const afterS1Ctx = createMockRouteContext({ sessionId: 's1' });
    const liveS1 = afterS1Ctx.sessions.get('s1')!;
    liveS1.claudeSessionId = 'conv-Y';
    liveS1.claudeSessionChain = ['conv-A', 'conv-Y'];
    liveS1.toState = () => ({
      id: 's1',
      workingDir: '/tmp/codeman-reboot-restore-missing/s1',
      status: 'idle',
      mode: 'claude',
      resumeSessionId: 'conv-A',
      claudeSessionChain: ['conv-A', 'conv-Y'],
    });
    const afterApp = await createHarnessWithCtx(afterS1Ctx);

    const offered = (await afterApp.inject({ method: 'GET', url: '/api/reboot-restore' })).json().data;
    expect(offered.sessions.map((e: { id: string }) => e.id)).toEqual(['s2']);

    const restore = (await afterApp.inject({ method: 'POST', url: '/api/reboot-restore/restore', payload: {} })).json()
      .data;
    expect(restore.skipped).toEqual([
      {
        sessionId: 's2',
        reason: 'workspace-missing',
        workingDir: '/tmp/codeman-reboot-restore-missing/s2',
      },
    ]);
    await afterApp.close();
  });
});
