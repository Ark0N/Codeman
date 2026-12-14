/**
 * Which codex conversation a dead pane was holding, for reboot restore
 * (`resolveCodexPaneThreads()` in src/codex-transcript.ts).
 *
 * The answer resumes a conversation in a new pane, so a wrong one is worse than
 * none: every case below that is not an exact match must answer `null`. The
 * fixtures copy the STRUCTURE of a real rollout's opening line (key order, the
 * originator a few hundred bytes in, base instructions of about 19 KB after it),
 * never real conversation text.
 */
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm, utimes, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

/**
 * The bounded probe the cwd comparison runs first, observable: a test can make it answer
 * what a mount that stopped answering answers, without needing one.
 */
const probe = vi.hoisted(() => ({ override: undefined as undefined | ((path: string) => string | undefined) }));
vi.mock('../src/utils/bounded-path-probe.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/utils/bounded-path-probe.js')>();
  return {
    ...real,
    probePathKind: vi.fn(async (path: string, options?: Parameters<typeof real.probePathKind>[1]) => {
      const forced = probe.override?.(path);
      return forced ?? real.probePathKind(path, options);
    }),
  };
});

import { resolveCodexPaneThreads, __clearCodexIdentityCache } from '../src/codex-transcript.js';
import { probePathKind } from '../src/utils/bounded-path-probe.js';

let home: string;
let workspace: string;
let prevCodexHome: string | undefined;

const PANE = 'aaaaaaa1-1111-4111-8111-111111111111';
const OTHER_PANE = 'bbbbbbb2-2222-4222-8222-222222222222';
const T0 = Date.UTC(2026, 10, 1, 12, 0, 0);
const MIN = 60_000;

let seq = 0;
/** A thread id that sorts and reads like codex's own. */
const threadId = () => `019a${String(++seq).padStart(4, '0')}-0361-7f91-abde-b283020db0d7`;

/** A rollout's opening line, in the key order codex 0.175 writes. */
function sessionMeta(opts: { id: string; cwd: string; originator?: string; threadSource?: string }): string {
  return JSON.stringify({
    timestamp: '2026-11-01T12:00:00.000Z',
    ordinal: 0,
    type: 'session_meta',
    payload: {
      session_id: opts.id,
      id: opts.id,
      timestamp: '2026-11-01T12:00:00.000Z',
      cwd: opts.cwd,
      originator: opts.originator ?? 'codex-tui',
      cli_version: '0.175.0',
      source: 'cli',
      ...(opts.threadSource ? { thread_source: opts.threadSource } : {}),
      base_instructions: { text: 'x'.repeat(19_000) },
    },
  });
}

async function writeRollout(opts: {
  id?: string;
  cwd?: string;
  originator?: string;
  threadSource?: string;
  mtime: number;
  ext?: string;
  firstLine?: string;
}): Promise<string> {
  const id = opts.id ?? threadId();
  const dir = join(home, 'sessions', '2026', '11', '01');
  await mkdir(dir, { recursive: true });
  const path = join(dir, `rollout-2026-11-01T12-00-00-${id}${opts.ext ?? '.jsonl'}`);
  const first =
    opts.firstLine ??
    sessionMeta({ id, cwd: opts.cwd ?? workspace, originator: opts.originator, threadSource: opts.threadSource });
  await writeFile(path, first + '\n' + JSON.stringify({ type: 'turn_context', payload: { cwd: opts.cwd } }) + '\n');
  await utimes(path, new Date(opts.mtime), new Date(opts.mtime));
  return path;
}

const owned = (sessionId = PANE) => `codeman_${sessionId}`;
const request = (
  over: Partial<{
    sessionId: string;
    workingDir: string;
    createdAt: number;
    resumeId: string;
    lastSubmitAt: number;
  }> = {}
) => ({
  sessionId: PANE,
  workingDir: workspace,
  createdAt: T0,
  ...over,
});

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'codex-pane-threads-'));
  workspace = await mkdtemp(join(tmpdir(), 'codex-pane-ws-'));
  prevCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  __clearCodexIdentityCache();
  probe.override = undefined;
  vi.mocked(probePathKind).mockClear();
});

afterEach(async () => {
  if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = prevCodexHome;
  await rm(home, { recursive: true, force: true });
  await rm(workspace, { recursive: true, force: true });
});

describe('resolveCodexPaneThreads: exact matches', () => {
  it('names the rollout this pane stamped with its own originator', async () => {
    const id = threadId();
    await writeRollout({ id, originator: owned(), mtime: T0 + 5 * MIN });
    expect((await resolveCodexPaneThreads([request()])).get(PANE)).toBe(id);
  });

  it('takes the newest of several owned rollouts, which is where /new left the pane', async () => {
    await writeRollout({ originator: owned(), mtime: T0 + 5 * MIN });
    const newer = threadId();
    await writeRollout({ id: newer, originator: owned(), mtime: T0 + 9 * MIN });
    expect((await resolveCodexPaneThreads([request()])).get(PANE)).toBe(newer);
  });

  it('passes over a sub-agent thread the pane spawned, even when it was written last', async () => {
    const main = threadId();
    await writeRollout({ id: main, originator: owned(), mtime: T0 + 5 * MIN });
    await writeRollout({ originator: owned(), threadSource: 'subagent', mtime: T0 + 9 * MIN });
    expect((await resolveCodexPaneThreads([request()])).get(PANE)).toBe(main);
  });

  it('resumes the thread the pane was launched on when it created none of its own', async () => {
    // A resumed rollout keeps the session_meta of the pane that created it.
    const resumed = threadId();
    await writeRollout({ id: resumed, originator: 'codex-tui', mtime: T0 - 3 * 24 * 60 * MIN });
    expect((await resolveCodexPaneThreads([request({ resumeId: resumed })])).get(PANE)).toBe(resumed);
  });

  it('prefers whichever of the resumed and the owned rollout was written last', async () => {
    const resumed = threadId();
    const fresh = threadId();
    await writeRollout({ id: resumed, mtime: T0 + 2 * MIN });
    await writeRollout({ id: fresh, originator: owned(), mtime: T0 + 6 * MIN });
    expect((await resolveCodexPaneThreads([request({ resumeId: resumed })])).get(PANE)).toBe(fresh);

    __clearCodexIdentityCache();
    await utimes(
      join(home, 'sessions', '2026', '11', '01', `rollout-2026-11-01T12-00-00-${resumed}.jsonl`),
      new Date(T0 + 8 * MIN),
      new Date(T0 + 8 * MIN)
    );
    expect((await resolveCodexPaneThreads([request({ resumeId: resumed })])).get(PANE)).toBe(resumed);
  });

  it('accepts the workspace under another spelling that resolves to the same folder', async () => {
    const alias = join(home, 'alias-to-ws');
    await symlink(workspace, alias);
    const id = threadId();
    await writeRollout({ id, originator: owned(), cwd: alias, mtime: T0 + 5 * MIN });
    expect((await resolveCodexPaneThreads([request()])).get(PANE)).toBe(id);
  });

  it('answers each pane from one walk, without mixing them up', async () => {
    const mine = threadId();
    const theirs = threadId();
    await writeRollout({ id: mine, originator: owned(), mtime: T0 + 5 * MIN });
    await writeRollout({ id: theirs, originator: owned(OTHER_PANE), mtime: T0 + 7 * MIN });
    const out = await resolveCodexPaneThreads([request(), request({ sessionId: OTHER_PANE })]);
    expect(out.get(PANE)).toBe(mine);
    expect(out.get(OTHER_PANE)).toBe(theirs);
  });
});

describe('resolveCodexPaneThreads: no exact answer is null', () => {
  it('never takes the newest rollout in the workspace when none is the pane own', async () => {
    await writeRollout({ originator: 'codex-tui', mtime: T0 + 5 * MIN });
    await writeRollout({ originator: owned(OTHER_PANE), mtime: T0 + 6 * MIN });
    expect((await resolveCodexPaneThreads([request()])).get(PANE)).toBeNull();
  });

  it('refuses an owned rollout whose cwd is another folder, and does not fall back to an older one', async () => {
    await writeRollout({ originator: owned(), mtime: T0 + 3 * MIN });
    await writeRollout({ originator: owned(), cwd: '/somewhere/else', mtime: T0 + 5 * MIN });
    expect((await resolveCodexPaneThreads([request()])).get(PANE)).toBeNull();
  });

  it('refuses an owned rollout older than the session itself', async () => {
    await writeRollout({ originator: owned(), mtime: T0 - 10 * MIN });
    expect((await resolveCodexPaneThreads([request()])).get(PANE)).toBeNull();
  });

  it('refuses two owned rollouts written in the same millisecond', async () => {
    await writeRollout({ originator: owned(), mtime: T0 + 5 * MIN });
    await writeRollout({ originator: owned(), mtime: T0 + 5 * MIN });
    expect((await resolveCodexPaneThreads([request()])).get(PANE)).toBeNull();
  });

  it('refuses a resume id whose rollout is not in the store', async () => {
    expect((await resolveCodexPaneThreads([request({ resumeId: threadId() })])).get(PANE)).toBeNull();
  });

  it('refuses a resume id whose rollout belongs to another folder', async () => {
    const resumed = threadId();
    await writeRollout({ id: resumed, cwd: '/somewhere/else', mtime: T0 + 2 * MIN });
    expect((await resolveCodexPaneThreads([request({ resumeId: resumed })])).get(PANE)).toBeNull();
  });

  it('does not read a compressed rollout, even one named for the thread', async () => {
    const resumed = threadId();
    await writeRollout({ id: resumed, ext: '.jsonl.zst', mtime: T0 + 2 * MIN });
    await writeRollout({ originator: owned(), ext: '.jsonl.zst', mtime: T0 + 3 * MIN });
    expect((await resolveCodexPaneThreads([request({ resumeId: resumed })])).get(PANE)).toBeNull();
  });

  it('answers null for every pane when the store is missing', async () => {
    process.env.CODEX_HOME = join(home, 'nope');
    expect((await resolveCodexPaneThreads([request()])).get(PANE)).toBeNull();
  });

  it('answers null when a budget runs out before the store was read back to the session start', async () => {
    // The resumed thread is found by its name, without reading, but the pane may
    // have moved on with /new to a rollout the budget never reached. Guessing the
    // resumed thread here would reopen the conversation the user left.
    const resumed = threadId();
    await writeRollout({ id: resumed, mtime: T0 + 2 * MIN });
    await writeRollout({ originator: owned(), mtime: T0 + 5 * MIN });
    for (let i = 0; i < 5; i++) await writeRollout({ originator: owned(OTHER_PANE), mtime: T0 + (20 - i) * MIN });
    const out = await resolveCodexPaneThreads([request({ resumeId: resumed })], {
      maxPrefixReads: 3,
      maxHeadReads: 100,
    });
    expect(out.get(PANE)).toBeNull();
  });
});

describe('resolveCodexPaneThreads: bounded reads', () => {
  it('needs no full head read for a rollout whose prefix names another originator', async () => {
    // 200 foreign rollouts inside the window and a head budget of 1: only the
    // pane's own rollout may cost a head read, or the budget runs out.
    for (let i = 0; i < 200; i++) await writeRollout({ originator: owned(OTHER_PANE), mtime: T0 + (300 - i) * 1000 });
    const id = threadId();
    await writeRollout({ id, originator: owned(), mtime: T0 + 30_000 });
    const out = await resolveCodexPaneThreads([request()], { maxPrefixReads: 1000, maxHeadReads: 1 });
    expect(out.get(PANE)).toBe(id);
  });

  it('stops at the session start: rollouts older than it are never read', async () => {
    const id = threadId();
    await writeRollout({ id, originator: owned(), mtime: T0 + 5 * MIN });
    // Older than the pane, so the walk must end before reaching them.
    for (let i = 0; i < 50; i++) await writeRollout({ originator: 'codex-tui', mtime: T0 - (10 + i) * MIN });
    const out = await resolveCodexPaneThreads([request()], { maxPrefixReads: 2, maxHeadReads: 2 });
    expect(out.get(PANE)).toBe(id);
  });

  it('reads the full head when the prefix does not show the originator key', async () => {
    // An older shape: the originator sits after a long field, out of the prefix window.
    const id = threadId();
    const line = JSON.stringify({
      timestamp: '2026-11-01T12:00:00.000Z',
      type: 'session_meta',
      payload: { id, cwd: workspace, notes: 'y'.repeat(6000), originator: owned() },
    });
    await writeRollout({ id, firstLine: line, mtime: T0 + 5 * MIN });
    expect((await resolveCodexPaneThreads([request()])).get(PANE)).toBe(id);
  });
});

describe('resolveCodexPaneThreads: the workspace is probed bounded (#516)', () => {
  it('answers null when the workspace probe times out, even for the exact spelling', async () => {
    const id = threadId();
    await writeRollout({ id, originator: owned(), mtime: T0 + 5 * MIN });
    // What a mount that stopped answering reads as: the probe gave up, not "absent".
    probe.override = (path) => (path === workspace ? 'unknown' : undefined);
    expect((await resolveCodexPaneThreads([request()])).get(PANE)).toBeNull();
    expect(vi.mocked(probePathKind)).toHaveBeenCalledWith(workspace);
  });

  it('answers null when the rollout cwd probe times out', async () => {
    const id = threadId();
    const alias = join(home, 'alias');
    await symlink(workspace, alias);
    await writeRollout({ id, originator: owned(), cwd: alias, mtime: T0 + 5 * MIN });
    probe.override = (path) => (path === alias ? 'unknown' : undefined);
    expect((await resolveCodexPaneThreads([request()])).get(PANE)).toBeNull();
    expect(vi.mocked(probePathKind)).toHaveBeenCalledWith(alias);
  });

  it('answers null for a workspace that is gone, even when the rollout names it exactly', async () => {
    const id = threadId();
    await writeRollout({ id, originator: owned(), mtime: T0 + 5 * MIN });
    await rm(workspace, { recursive: true, force: true });
    expect((await resolveCodexPaneThreads([request()])).get(PANE)).toBeNull();
  });

  it('answers null when the workspace is a file rather than a directory', async () => {
    const id = threadId();
    const file = join(home, 'not-a-dir');
    await writeFile(file, 'x');
    await writeRollout({ id, originator: owned(), cwd: file, mtime: T0 + 5 * MIN });
    expect((await resolveCodexPaneThreads([request({ workingDir: file })])).get(PANE)).toBeNull();
  });
});

describe('resolveCodexPaneThreads: a thread switched with /resume inside the TUI', () => {
  // Codex appends to a thread resumed from inside the TUI without restamping its
  // session_meta, so the thread the pane moved to is neither owned nor the launch
  // resume id. What gives it away is the pane's last Enter: later than the last
  // write to the thread it left.
  it('answers null for an owned rollout last written before the pane last submitted', async () => {
    await writeRollout({ originator: owned(), mtime: T0 + 5 * MIN });
    // The thread the pane moved to: another pane's, or a plain codex-tui one.
    await writeRollout({ originator: 'codex-tui', mtime: T0 + 20 * MIN });
    const out = await resolveCodexPaneThreads([request({ lastSubmitAt: T0 + 19 * MIN })]);
    expect(out.get(PANE)).toBeNull();
  });

  it('answers null for the launch resume id in the same case', async () => {
    const resumed = threadId();
    await writeRollout({ id: resumed, mtime: T0 + 2 * MIN });
    await writeRollout({ originator: 'codex-tui', mtime: T0 + 20 * MIN });
    const out = await resolveCodexPaneThreads([request({ resumeId: resumed, lastSubmitAt: T0 + 19 * MIN })]);
    expect(out.get(PANE)).toBeNull();
  });

  it('still names an ordinary idle pane, whose rollout was written after its last Enter', async () => {
    const id = threadId();
    await writeRollout({ id, originator: owned(), mtime: T0 + 5 * MIN });
    expect((await resolveCodexPaneThreads([request({ lastSubmitAt: T0 + 4 * MIN })])).get(PANE)).toBe(id);
  });

  it('allows an Enter a few seconds after the last write (a menu key, an approval answer)', async () => {
    const id = threadId();
    await writeRollout({ id, originator: owned(), mtime: T0 + 5 * MIN });
    const out = await resolveCodexPaneThreads([request({ lastSubmitAt: T0 + 5 * MIN + 4_000 })]);
    expect(out.get(PANE)).toBe(id);
  });

  it('still names a pane that never submitted (no lastSubmitAt)', async () => {
    const id = threadId();
    await writeRollout({ id, originator: owned(), mtime: T0 + 5 * MIN });
    expect((await resolveCodexPaneThreads([request({ lastSubmitAt: 0 })])).get(PANE)).toBe(id);
  });
});

describe('resolveCodexPaneThreads: a caller that gave up', () => {
  it('answers null for every pane once its signal is aborted', async () => {
    await writeRollout({ originator: owned(), mtime: T0 + 5 * MIN });
    const controller = new AbortController();
    controller.abort();
    const out = await resolveCodexPaneThreads([request()], undefined, { signal: controller.signal });
    expect(out.get(PANE)).toBeNull();
  });

  it('looks at the signal before every rollout it reads, so a give-up stops the reads', async () => {
    for (let i = 0; i < 20; i++) await writeRollout({ originator: 'codex-tui', mtime: T0 + (30 - i) * MIN });
    let looks = 0;
    const signal = {
      get aborted() {
        looks++;
        return false;
      },
    } as AbortSignal;
    await resolveCodexPaneThreads([request()], undefined, { signal });
    expect(looks).toBeGreaterThanOrEqual(20);
  });
});
