/**
 * Reading codex's own rollout store for Past Sessions rows.
 *
 * Three of these assertions exist because the obvious implementation was
 * measured to be wrong against real files (codex CLI 0.152.1):
 *
 * - codex 0.152.1 emits NO `event_msg`/`user_message` rows at all. It writes
 *   `event_msg`/`item_completed` carrying an `item.type` of `UserMessage`
 *   instead, so a scanner that knew only the older shape found a prompt for
 *   July rollouts and nothing for September ones.
 * - the `response_item` fallback sees codex's injected context, and on a real
 *   store the FIRST such row is the repository's AGENTS.md every time. Taking
 *   it literally titled every row with the same instructions block.
 * - codex spawns sub-agent threads into the same store, stamped
 *   `thread_source: 'subagent'`. On the store this was built against they
 *   outnumbered the threads a person can actually resume.
 */
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { appendFile, mkdtemp, mkdir, writeFile, rm, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  scanCodexSessionsHistory,
  codexThreadBySessionId,
  readCodexPaneConversation,
  __clearCodexIdentityCache,
} from '../src/codex-transcript.js';

let home: string;
let prevCodexHome: string | undefined;

/** A rollout's opening line, as codex writes it. */
const sessionMeta = (opts: {
  id: string;
  cwd?: string;
  threadSource?: string;
  originator?: string;
  /** `session_meta.source`: a string (`'cli'`, `'vscode'`, `'exec'`) or a `{ subagent: ... }` object. */
  source?: unknown;
}) =>
  JSON.stringify({
    timestamp: '2026-09-02T07:05:37.421Z',
    type: 'session_meta',
    payload: {
      id: opts.id,
      session_id: opts.id,
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      originator: opts.originator ?? 'codex-tui',
      ...(opts.source !== undefined ? { source: opts.source } : {}),
      ...(opts.threadSource ? { thread_source: opts.threadSource } : {}),
      // The real thing embeds full base instructions here; padded so the file
      // clears the size floor and exercises the head window.
      base_instructions: { text: 'x'.repeat(500) },
    },
  });

/** codex 0.152.1's user-input row. */
const itemCompletedUser = (text: string) =>
  JSON.stringify({
    type: 'event_msg',
    payload: { type: 'item_completed', item: { type: 'UserMessage', id: 'i1', content: [{ type: 'text', text }] } },
  });

/** The shape older codex versions wrote. */
const legacyUserMessage = (text: string) =>
  JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: text } });

/** The last-resort shape, which also carries codex's injected context. */
const responseItemUser = (text: string) =>
  JSON.stringify({ type: 'response_item', payload: { role: 'user', content: [{ type: 'text', text }] } });

async function writeRollout(id: string, lines: string[], mtime?: Date): Promise<string> {
  const dir = join(home, 'sessions', '2026', '09', '02');
  await mkdir(dir, { recursive: true });
  const path = join(dir, `rollout-2026-09-02T09-05-37-${id}.jsonl`);
  await writeFile(path, lines.join('\n') + '\n', 'utf-8');
  if (mtime) await utimes(path, mtime, mtime);
  return path;
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'codex-transcript-'));
  prevCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  __clearCodexIdentityCache();
});

afterEach(async () => {
  if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = prevCodexHome;
  await rm(home, { recursive: true, force: true });
});

describe('readCodexPaneConversation', () => {
  it.each(['environment', 'session override'])('resolves relative CODEX_HOME from the pane (%s)', async (source) => {
    const workingDir = join(home, 'workspace');
    await mkdir(workingDir);
    const id = '11111111-1111-4111-8111-111111111111';
    const request = { sessionId: 'owned-pane', workingDir, createdAt: Date.now() - 1000 };
    await writeRollout(id, [
      sessionMeta({ id, cwd: workingDir, originator: 'codeman_owned-pane' }),
      itemCompletedUser('Review invoice totals'),
    ]);
    const override = source === 'session override' ? '..' : undefined;
    process.env.CODEX_HOME = override ? join(home, 'unrelated') : '..';

    expect(await readCodexPaneConversation(request, override)).toEqual({
      owned: true,
      messages: [{ role: 'user', text: 'Review invoice totals' }],
    });
  });

  it('keeps heading and XML user prompts and an assistant heading while filtering injected user context', async () => {
    const id = '11111111-1111-4111-8111-111111111111';
    await writeRollout(id, [
      sessionMeta({ id, cwd: home, originator: 'codeman_owned-pane' }),
      responseItemUser('<environment_context>Injected workspace context</environment_context>'),
      legacyUserMessage('# Task\nImplement the change'),
      itemCompletedUser('<task>Fix the bug</task>'),
      JSON.stringify({ type: 'response_item', payload: { role: 'assistant', content: '# Summary\nDone' } }),
    ]);

    const request = { sessionId: 'owned-pane', workingDir: home, createdAt: Date.now() - 1000 };
    expect(await readCodexPaneConversation(request)).toEqual({
      owned: true,
      messages: [
        { role: 'user', text: '# Task\nImplement the change' },
        { role: 'user', text: '<task>Fix the bug</task>' },
        { role: 'assistant', text: '# Summary\nDone' },
      ],
    });
  });
});

describe('scanCodexSessionsHistory', () => {
  it('returns nothing when the store does not exist', async () => {
    process.env.CODEX_HOME = join(home, 'nope');
    expect(await scanCodexSessionsHistory()).toEqual([]);
  });

  it('reads the thread id, working directory and opening prompt', async () => {
    await writeRollout('01a060f0-0361-7f91-abde-b283020db0d7', [
      sessionMeta({ id: '01a060f0-0361-7f91-abde-b283020db0d7', cwd: '/repo/one' }),
      itemCompletedUser('Continue the audit log architecture'),
    ]);

    const rows = await scanCodexSessionsHistory();
    expect(rows).toHaveLength(1);
    expect(rows[0].sessionId).toBe('01a060f0-0361-7f91-abde-b283020db0d7');
    expect(rows[0].workingDir).toBe('/repo/one');
    expect(rows[0].firstPrompt).toBe('Continue the audit log architecture');
    expect(rows[0].sizeBytes).toBeGreaterThan(0);
  });

  it('still reads the prompt shape older codex versions wrote', async () => {
    await writeRollout('11111111-1111-7111-8111-111111111111', [
      sessionMeta({ id: '11111111-1111-7111-8111-111111111111', cwd: '/repo/two' }),
      legacyUserMessage('$pr-review-comment-fixer 349'),
    ]);

    const rows = await scanCodexSessionsHistory();
    expect(rows[0].firstPrompt).toBe('$pr-review-comment-fixer 349');
  });

  it('skips injected context when only the fallback shape is present', async () => {
    await writeRollout('22222222-2222-7222-8222-222222222222', [
      sessionMeta({ id: '22222222-2222-7222-8222-222222222222', cwd: '/repo/three' }),
      responseItemUser('# AGENTS.md instructions for /repo/three\n<INSTRUCTIONS> ...'),
      responseItemUser('<environment_context>cwd=/repo/three</environment_context>'),
      responseItemUser('Replace PanicOnError with Require().NoError'),
    ]);

    const rows = await scanCodexSessionsHistory();
    expect(rows[0].firstPrompt).toBe('Replace PanicOnError with Require().NoError');
  });

  it('prefers a real user row over the injection-prone fallback', async () => {
    await writeRollout('33333333-3333-7333-8333-333333333333', [
      sessionMeta({ id: '33333333-3333-7333-8333-333333333333', cwd: '/repo/four' }),
      responseItemUser('Some earlier response_item row'),
      itemCompletedUser('The prompt the user actually typed'),
    ]);

    const rows = await scanCodexSessionsHistory();
    expect(rows[0].firstPrompt).toBe('The prompt the user actually typed');
  });

  it('leaves out sub-agent threads, which nobody resumes', async () => {
    await writeRollout('44444444-4444-7444-8444-444444444444', [
      sessionMeta({ id: '44444444-4444-7444-8444-444444444444', cwd: '/repo/five' }),
      itemCompletedUser('a real conversation'),
    ]);
    await writeRollout('55555555-5555-7555-8555-555555555555', [
      sessionMeta({ id: '55555555-5555-7555-8555-555555555555', cwd: '/repo/five', threadSource: 'subagent' }),
      itemCompletedUser('work codex gave itself'),
    ]);

    const rows = await scanCodexSessionsHistory();
    expect(rows.map((r) => r.sessionId)).toEqual(['44444444-4444-7444-8444-444444444444']);
  });

  it('leaves out guardian review threads, which carry the pane originator', async () => {
    // Real codex 0.15x guardian reviews stamp BOTH a `{ subagent: { other: 'guardian' } }`
    // source and `thread_source: 'guardian_review'`, and inherit the originator of
    // the Codeman pane that asked for the review. Reading `thread_source` alone let
    // them through as resumable rows.
    await writeRollout(
      '12121212-1212-7121-8121-121212121212',
      [
        sessionMeta({
          id: '12121212-1212-7121-8121-121212121212',
          cwd: '/repo/g',
          source: 'cli',
          threadSource: 'user',
          originator: 'codeman_sess-g',
        }),
        itemCompletedUser('the conversation the pane is on'),
      ],
      new Date('2026-09-04T00:00:00Z')
    );
    await writeRollout(
      '13131313-1313-7131-8131-131313131313',
      [
        sessionMeta({
          id: '13131313-1313-7131-8131-131313131313',
          cwd: '/repo/g',
          source: { subagent: { other: 'guardian' } },
          threadSource: 'guardian_review',
          originator: 'codeman_sess-g',
        }),
        itemCompletedUser('review this command before it runs'),
      ],
      new Date('2026-09-05T00:00:00Z')
    );

    const rows = await scanCodexSessionsHistory();
    expect(rows.map((r) => r.sessionId)).toEqual(['12121212-1212-7121-8121-121212121212']);
    // The newer guardian thread must not take over the pane's fold either.
    expect(codexThreadBySessionId(rows).get('sess-g')).toBe('12121212-1212-7121-8121-121212121212');
  });

  it('leaves out a guardian review that carries only thread_source, without the sub-agent object', async () => {
    await writeRollout(
      '18181818-1818-7181-8181-181818181818',
      [
        sessionMeta({
          id: '18181818-1818-7181-8181-181818181818',
          cwd: '/repo/h',
          source: 'cli',
          threadSource: 'user',
          originator: 'codeman_sess-h',
        }),
        itemCompletedUser('the conversation the pane is on'),
      ],
      new Date('2026-09-04T00:00:00Z')
    );
    await writeRollout(
      '19191919-1919-7191-8191-191919191919',
      [
        sessionMeta({
          id: '19191919-1919-7191-8191-191919191919',
          cwd: '/repo/h',
          threadSource: 'guardian_review',
          originator: 'codeman_sess-h',
        }),
        itemCompletedUser('review this command before it runs'),
      ],
      new Date('2026-09-05T00:00:00Z')
    );

    const rows = await scanCodexSessionsHistory();
    expect(rows.map((r) => r.sessionId)).toEqual(['18181818-1818-7181-8181-181818181818']);
    expect(codexThreadBySessionId(rows).get('sess-h')).toBe('18181818-1818-7181-8181-181818181818');
  });

  it('leaves out a thread whose source is a sub-agent object even when thread_source is absent', async () => {
    await writeRollout('14141414-1414-7141-8141-141414141414', [
      sessionMeta({
        id: '14141414-1414-7141-8141-141414141414',
        cwd: '/repo/g',
        source: { subagent: { thread_spawn: { parent_thread_id: '12121212-1212-7121-8121-121212121212', depth: 1 } } },
      }),
      itemCompletedUser('delegated work'),
    ]);

    expect(await scanCodexSessionsHistory()).toEqual([]);
  });

  it('leaves out non-interactive `codex exec` runs, by source or by originator', async () => {
    // On a real store `codex exec` batch runs outnumber interactive threads by two
    // orders of magnitude. They stamp `thread_source: 'user'` like a real
    // conversation, so only `source: 'exec'` / `originator: 'codex_exec'` tell them apart.
    await writeRollout('15151515-1515-7151-8151-151515151515', [
      sessionMeta({
        id: '15151515-1515-7151-8151-151515151515',
        cwd: '/repo/x',
        source: 'exec',
        threadSource: 'user',
        originator: 'codex_exec',
      }),
      itemCompletedUser('scripted prompt'),
    ]);
    await writeRollout('16161616-1616-7161-8161-161616161616', [
      sessionMeta({ id: '16161616-1616-7161-8161-161616161616', cwd: '/repo/x', source: 'exec' }),
      itemCompletedUser('exec, recognised by source alone'),
    ]);
    await writeRollout('17171717-1717-7171-8171-171717171717', [
      sessionMeta({ id: '17171717-1717-7171-8171-171717171717', cwd: '/repo/x', originator: 'codex_exec' }),
      itemCompletedUser('exec, recognised by originator alone'),
    ]);

    expect(await scanCodexSessionsHistory()).toEqual([]);
  });

  it('keeps every interactive host: cli, vscode and Codeman panes', async () => {
    const shapes = [
      { id: '18181818-1818-7181-8181-181818181818', source: 'cli', originator: 'codex-tui' },
      { id: '19191919-1919-7191-8191-191919191919', source: 'vscode', originator: 'codex-tui' },
      { id: '1a1a1a1a-1a1a-71a1-81a1-1a1a1a1a1a1a', source: 'cli', originator: 'codeman_sess-i' },
      { id: '1b1b1b1b-1b1b-71b1-81b1-1b1b1b1b1b1b', source: 'vscode', originator: 'codeman_sess-j' },
    ];
    for (const [i, shape] of shapes.entries()) {
      await writeRollout(
        shape.id,
        [
          sessionMeta({ ...shape, cwd: '/repo/i', threadSource: 'user' }),
          itemCompletedUser(`interactive ${shape.source}`),
        ],
        new Date(Date.UTC(2026, 8, 1 + i))
      );
    }

    const rows = await scanCodexSessionsHistory();
    expect(rows.map((r) => r.sessionId).sort()).toEqual(shapes.map((s) => s.id).sort());
  });

  it('does not let `codex exec` runs use up the row cap', async () => {
    // 401 newer exec runs used to fill all 400 rows, hiding every conversation behind them.
    for (let i = 0; i < 401; i++) {
      const id = `20000000-0000-7000-8000-${String(i).padStart(12, '0')}`;
      await writeRollout(
        id,
        [
          sessionMeta({ id, cwd: '/repo/batch', source: 'exec', threadSource: 'user', originator: 'codex_exec' }),
          itemCompletedUser('scripted prompt'),
        ],
        new Date('2026-09-05T00:00:00Z')
      );
    }
    await writeRollout(
      '2fffffff-ffff-7fff-8fff-ffffffffffff',
      [
        sessionMeta({ id: '2fffffff-ffff-7fff-8fff-ffffffffffff', cwd: '/repo/real', source: 'cli' }),
        itemCompletedUser('the conversation worth resuming'),
      ],
      new Date('2026-09-01T00:00:00Z')
    );

    const rows = await scanCodexSessionsHistory();
    expect(rows.map((r) => r.sessionId)).toEqual(['2fffffff-ffff-7fff-8fff-ffffffffffff']);
  });

  it('reads the head of a left-out rollout once, even before it has a prompt', async () => {
    // A rollout that is never shown cannot be changed by a prompt written later,
    // so it is cached on first sight rather than re-read on every scan. Pinned by
    // rewriting the head under the same path: a re-read would now return a row.
    const id = '1c1c1c1c-1c1c-71c1-81c1-1c1c1c1c1c1c';
    const path = await writeRollout(id, [sessionMeta({ id, cwd: '/repo/x', source: 'exec' })]);
    expect(await scanCodexSessionsHistory()).toEqual([]);

    await writeFile(
      path,
      [sessionMeta({ id, cwd: '/repo/x', source: 'cli' }), itemCompletedUser('hello')].join('\n') + '\n',
      'utf-8'
    );
    expect(await scanCodexSessionsHistory()).toEqual([]);
  });

  it('reports the most recent prompt as well as the first', async () => {
    await writeRollout('66666666-6666-7666-8666-666666666666', [
      sessionMeta({ id: '66666666-6666-7666-8666-666666666666', cwd: '/repo/six' }),
      itemCompletedUser('the opening question'),
      itemCompletedUser('a follow-up'),
      itemCompletedUser('the latest thing asked'),
    ]);

    const rows = await scanCodexSessionsHistory();
    expect(rows[0].firstPrompt).toBe('the opening question');
    expect(rows[0].lastPrompt).toBe('the latest thing asked');
  });

  it('orders rows newest first', async () => {
    await writeRollout(
      '77777777-7777-7777-8777-777777777777',
      [sessionMeta({ id: '77777777-7777-7777-8777-777777777777', cwd: '/repo/old' }), itemCompletedUser('older')],
      new Date('2026-08-01T00:00:00Z')
    );
    await writeRollout(
      '88888888-8888-7888-8888-888888888888',
      [sessionMeta({ id: '88888888-8888-7888-8888-888888888888', cwd: '/repo/new' }), itemCompletedUser('newer')],
      new Date('2026-09-05T00:00:00Z')
    );

    const rows = await scanCodexSessionsHistory();
    expect(rows.map((r) => r.workingDir)).toEqual(['/repo/new', '/repo/old']);
  });

  it('ignores a file too short to hold a session_meta line', async () => {
    const dir = join(home, 'sessions', '2026', '09', '02');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'rollout-2026-09-02T09-05-37-short.jsonl'), '{}\n', 'utf-8');

    expect(await scanCodexSessionsHistory()).toEqual([]);
  });

  it('survives a rollout whose lines are malformed', async () => {
    await writeRollout('99999999-9999-7999-8999-999999999999', [
      sessionMeta({ id: '99999999-9999-7999-8999-999999999999', cwd: '/repo/seven' }),
      '{not json at all',
      itemCompletedUser('still found me'),
    ]);

    const rows = await scanCodexSessionsHistory();
    expect(rows[0].firstPrompt).toBe('still found me');
  });

  it('reports the originator, which is how a fresh pane finds its own rollout', async () => {
    await writeRollout('bbbbbbbb-bbbb-7bbb-8bbb-bbbbbbbbbbbb', [
      sessionMeta({
        id: 'bbbbbbbb-bbbb-7bbb-8bbb-bbbbbbbbbbbb',
        cwd: '/repo/nine',
        originator: 'codeman_2f1c9a44-1111-2222-3333-444455556666',
      }),
      itemCompletedUser('hello'),
    ]);

    const rows = await scanCodexSessionsHistory();
    expect(rows[0].originator).toBe('codeman_2f1c9a44-1111-2222-3333-444455556666');
  });

  it('drops a rollout that records no working directory', async () => {
    // Emitting workingDir: '' would make a click post an empty directory.
    await writeRollout('cccccccc-cccc-7ccc-8ccc-cccccccccccc', [
      sessionMeta({ id: 'cccccccc-cccc-7ccc-8ccc-cccccccccccc' }),
      itemCompletedUser('nowhere to resume into'),
    ]);

    expect(await scanCodexSessionsHistory()).toEqual([]);
  });

  it('picks up a prompt written after an earlier scan saw none', async () => {
    // The bug this pins: the identity cache was written as soon as the thread id
    // was known, but codex writes the first UserMessage only when the user
    // submits. Any scan in that window — the home screen, the command palette,
    // the search-index refresh — pinned `firstPrompt: undefined` until restart.
    const id = 'dddddddd-dddd-7ddd-8ddd-dddddddddddd';
    const path = await writeRollout(id, [sessionMeta({ id, cwd: '/repo/ten' })]);

    const before = await scanCodexSessionsHistory();
    expect(before).toHaveLength(1);
    expect(before[0].firstPrompt).toBeUndefined();

    await appendFile(path, itemCompletedUser('the prompt, typed a moment later') + '\n', 'utf-8');

    const after = await scanCodexSessionsHistory();
    expect(after[0].firstPrompt).toBe('the prompt, typed a moment later');
  });

  it('does not spend the lastPrompt budget on rollouts it never returns', async () => {
    // The budget used to count file index, so a store whose newest files are all
    // sub-agent threads exhausted it before the first row that needed it.
    for (let i = 0; i < 3; i++) {
      await writeRollout(
        `eeeeeeee-eeee-7eee-8eee-00000000000${i}`,
        [
          sessionMeta({ id: `eeeeeeee-eeee-7eee-8eee-00000000000${i}`, cwd: '/repo/sub', threadSource: 'subagent' }),
          itemCompletedUser('subagent work'),
        ],
        new Date('2026-09-05T00:00:00Z')
      );
    }
    await writeRollout(
      'ffffffff-ffff-7fff-8fff-ffffffffffff',
      [
        sessionMeta({ id: 'ffffffff-ffff-7fff-8fff-ffffffffffff', cwd: '/repo/real' }),
        itemCompletedUser('opening'),
        itemCompletedUser('the latest thing asked'),
      ],
      new Date('2026-09-04T00:00:00Z')
    );

    const rows = await scanCodexSessionsHistory();
    expect(rows).toHaveLength(1);
    expect(rows[0].lastPrompt).toBe('the latest thing asked');
  });

  it('collapses a long prompt to a single capped line', async () => {
    await writeRollout('aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa', [
      sessionMeta({ id: 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa', cwd: '/repo/eight' }),
      itemCompletedUser('line one\nline two\n' + 'y'.repeat(500)),
    ]);

    const rows = await scanCodexSessionsHistory();
    expect(rows[0].firstPrompt).not.toContain('\n');
    expect(rows[0].firstPrompt!.length).toBeLessThanOrEqual(201);
    expect(rows[0].firstPrompt!.endsWith('…')).toBe(true);
  });
});

describe('codexThreadBySessionId', () => {
  const row = (sessionId: string, originator?: string) =>
    ({ sessionId, originator, workingDir: '/w', sizeBytes: 1, lastModified: '2026-09-02T00:00:00.000Z' }) as never;

  it('maps a Codeman-spawned pane to the thread it is writing', () => {
    const map = codexThreadBySessionId([row('thread-a', 'codeman_sess-1')]);
    expect(map.get('sess-1')).toBe('thread-a');
  });

  it('ignores a rollout codex started on its own', () => {
    expect(codexThreadBySessionId([row('thread-a', 'codex-tui')]).size).toBe(0);
    expect(codexThreadBySessionId([row('thread-a', undefined)]).size).toBe(0);
  });

  it('keeps the newest rollout when a pane has several', () => {
    // `/new` inside the codex TUI leaves the pane's originator on more than one
    // rollout; the pane is on the most recent, and rows arrive newest-first.
    const map = codexThreadBySessionId([row('thread-new', 'codeman_sess-1'), row('thread-old', 'codeman_sess-1')]);
    expect(map.get('sess-1')).toBe('thread-new');
  });
});
