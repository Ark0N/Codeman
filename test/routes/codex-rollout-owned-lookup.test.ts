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
import { codexDateDirBefore } from '../../src/codex-rollout-format.js';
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

  /**
   * A rollout whose session_meta names `cwd` and, optionally, a Codeman originator. Codex files a
   * rollout under the date it was created: by default the date of `mtimeSec`, else `createdDir`.
   */
  function rollout(uuid: string, originator: string | undefined, mtimeSec: number, createdDir?: string): string {
    const dir =
      createdDir ??
      join(home, '.codex', 'sessions', ...new Date(mtimeSec * 1000).toISOString().slice(0, 10).split('-'));
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `rollout-2026-12-01T12-00-00-${uuid}.jsonl`);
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

  /** A history.jsonl line crediting thread `uuid` with an Enter at the session's lastSubmitAt. */
  function historyEntry(uuid: string, submitMs: number): void {
    const line = { session_id: uuid, ts: Math.floor(submitMs / 1000), text: 'synthetic' };
    writeFileSync(join(home, '.codex', 'history.jsonl'), `${JSON.stringify(line)}\n`);
  }

  it('refuses a history-matched rollout that another codex owns', async () => {
    // A codex Codeman did not start submitted at the same moment; its rollout is
    // the newest in the folder and is what the history correlation names.
    session.lastSubmitAt = 1_800_000_050_000;
    const foreign = '66666666-6666-4666-8666-666666666666';
    rollout(foreign, 'codex_cli_rs', 1_800_000_100);
    historyEntry(foreign, session.lastSubmitAt);
    expect(await lookup()).toBeNull();
  });

  it('takes a history-matched rollout stamped with this session', async () => {
    session.lastSubmitAt = 1_800_000_050_000;
    const own = '77777777-7777-4777-8777-777777777777';
    const file = rollout(own, `codeman_${session.id}`, 1_800_000_100);
    historyEntry(own, session.lastSubmitAt);
    expect(await lookup()).toBe(file);
  });

  it('takes a history-matched rollout whose id is the resume id', async () => {
    session.lastSubmitAt = 1_800_000_050_000;
    const resumed = '88888888-8888-4888-8888-888888888888';
    const file = rollout(resumed, 'codex_cli_rs', 1_800_000_100);
    session.codexConfig = { resumeSessionId: resumed };
    historyEntry(resumed, session.lastSubmitAt);
    expect(await lookup()).toBe(file);
  });

  it('applies the time floor to a history-matched rollout', async () => {
    session.lastSubmitAt = 1_800_000_050_000;
    const own = '99999999-9999-4999-8999-999999999999';
    rollout(own, `codeman_${session.id}`, 1_800_000_000);
    historyEntry(own, session.lastSubmitAt);
    expect(await lookup(1_800_000_000 * 1000 + 1)).toBeNull();
  });

  it('applies the time floor to a resume-id match', async () => {
    rollout('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'codex_cli_rs', 1_800_000_000);
    session.codexConfig = { resumeSessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' };
    expect(await lookup(1_800_000_000 * 1000 + 1)).toBeNull();
  });

  it('does not list date folders created before the session', async () => {
    // Written now, but filed under a day long before the session started: no rollout this
    // session stamped can be there, so the walk never opens the folder.
    const misfiled = rollout('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', `codeman_${session.id}`, 1_800_000_000, dayDir);
    expect(await lookup(1_800_000_000 * 1000 - 1)).toBeNull();
    // Without a floor the whole store is walked, as the response viewer does.
    expect(await lookup()).toBe(misfiled);
  });

  it('still finds a resumed rollout in a date folder older than the session', async () => {
    const resumedId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const resumed = rollout(resumedId, 'codex_cli_rs', 1_800_000_000, dayDir);
    session.codexConfig = { resumeSessionId: resumedId };
    expect(await lookup(1_800_000_000 * 1000 - 1)).toBe(resumed);
    // Its path is remembered, and checked again on the next lookup.
    expect(await lookup(1_800_000_000 * 1000 - 1)).toBe(resumed);
    rmSync(resumed);
    expect(await lookup(1_800_000_000 * 1000 - 1)).toBeNull();
  });
});

describe('codexDateDirBefore', () => {
  const floor = Date.UTC(2026, 11, 10, 12, 0, 0);

  it('skips only folders whose every day is more than a day before the floor', () => {
    expect(codexDateDirBefore(['2026', '12', '07'], floor)).toBe(true);
    expect(codexDateDirBefore(['2026', '11'], floor)).toBe(true);
    expect(codexDateDirBefore(['2025'], floor)).toBe(true);
    // A day of margin for the time zone codex named the folder in.
    expect(codexDateDirBefore(['2026', '12', '09'], floor)).toBe(false);
    expect(codexDateDirBefore(['2026', '12', '10'], floor)).toBe(false);
    expect(codexDateDirBefore(['2026', '12'], floor)).toBe(false);
    expect(codexDateDirBefore(['2026'], floor)).toBe(false);
  });

  it('never skips a folder that is not a date', () => {
    expect(codexDateDirBefore(['archive'], floor)).toBe(false);
    expect(codexDateDirBefore(['2020', 'x'], floor)).toBe(false);
    expect(codexDateDirBefore(['2020', '01', '01', 'deeper'], floor)).toBe(false);
    expect(codexDateDirBefore([], floor)).toBe(false);
  });
});
