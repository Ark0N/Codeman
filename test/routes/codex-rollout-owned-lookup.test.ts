/**
 * @fileoverview The owned-rollout lookup the session routes publish for Read My Mind
 * (`ctx.codexRolloutPathFor`): the response viewer's Codex rollout finder with its
 * same-folder guess turned off, since intent capture WRITES what it reads.
 *
 * Uses a temporary HOME and CODEX_HOME holding synthetic rollouts (the structure of
 * real ones, no real text); no ports.
 * Port: N/A
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installRouteErrorHandler } from '../../src/web/route-error-handler.js';
import { registerSessionRoutes } from '../../src/web/routes/session-routes.js';
import { createMockRouteContext, type MockRouteContext } from '../mocks/index.js';
import type { Session } from '../../src/session.js';

async function createHarness(): Promise<{ app: FastifyInstance; ctx: MockRouteContext }> {
  const app = Fastify({ logger: false });
  await app.register(fastifyCookie);
  const ctx = createMockRouteContext();
  registerSessionRoutes(app, ctx);
  installRouteErrorHandler(app);
  await app.ready();
  return { app, ctx };
}

describe('codexRolloutPathFor (owned rollouts only)', () => {
  let harness: { app: FastifyInstance; ctx: MockRouteContext };
  let home: string;
  let prevCodexHome: string | undefined;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let session: any;
  let dayDir: string;
  let workdir: string;

  /** A rollout whose session_meta names `cwd` and, optionally, a Codeman originator. */
  function rollout(uuid: string, originator: string | undefined, mtimeSec: number): string {
    const file = join(dayDir, `rollout-2026-12-01T12-00-00-${uuid}.jsonl`);
    const meta = {
      timestamp: '2026-12-01T12:00:00Z',
      type: 'session_meta',
      payload: { id: uuid, cwd: workdir, originator },
    };
    const prompt = {
      timestamp: '2026-12-01T12:00:01Z',
      type: 'event_msg',
      payload: { type: 'user_message', message: 'a synthetic prompt long enough to pass the size floor' },
    };
    writeFileSync(file, `${JSON.stringify(meta)}\n${JSON.stringify(prompt)}\n`);
    utimesSync(file, mtimeSec, mtimeSec);
    return file;
  }

  const lookup = (sinceMs?: number) =>
    (
      harness.ctx as unknown as { codexRolloutPathFor: (s: Session, since?: number) => Promise<string | null> }
    ).codexRolloutPathFor(session as Session, sinceMs);

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'codeman-rmm-owned-'));
    prevCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = join(home, '.codex');
    dayDir = join(home, '.codex', 'sessions', '2026', '12', '01');
    mkdirSync(dayDir, { recursive: true });
    workdir = join(home, 'work');
    mkdirSync(workdir, { recursive: true });
    harness = await createHarness();
    session = harness.ctx._session;
    session.mode = 'codex';
    session.workingDir = workdir;
    session.lastSubmitAt = 0;
  });

  afterEach(async () => {
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    rmSync(home, { recursive: true, force: true });
    await harness.app.close();
  });

  it('returns the rollout stamped with this session, never a newer unstamped one in the same folder', async () => {
    const own = rollout('11111111-1111-4111-8111-111111111111', `codeman_${session.id}`, 1_800_000_000);
    rollout('22222222-2222-4222-8222-222222222222', undefined, 1_800_000_100);
    expect(await lookup()).toBe(own);
  });

  it('answers null where the response viewer would guess by folder', async () => {
    rollout('33333333-3333-4333-8333-333333333333', undefined, 1_800_000_000);
    expect(await lookup()).toBeNull();
  });

  it('takes a resumed rollout by its id', async () => {
    const resumed = rollout('44444444-4444-4444-8444-444444444444', 'codex_cli_rs', 1_800_000_000);
    session.codexConfig = { resumeSessionId: '44444444-4444-4444-8444-444444444444' };
    expect(await lookup()).toBe(resumed);
  });

  it('skips rollouts not written since the given time', async () => {
    rollout('55555555-5555-4555-8555-555555555555', `codeman_${session.id}`, 1_800_000_000);
    expect(await lookup(1_800_000_000 * 1000 + 1)).toBeNull();
    expect(await lookup(1_800_000_000 * 1000 - 1)).not.toBeNull();
  });
});
