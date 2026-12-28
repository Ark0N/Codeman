/**
 * How much of each rollout the Past Sessions scan reads and parses.
 *
 * A real store is mostly `codex exec` runs and threads codex spawned for
 * itself, and the first scan after a restart classifies every one of them. The
 * scan reads a 32 KiB first window, stops parsing at the `session_meta` line
 * that marks a rollout internal, and reads on to the 128 KiB head window only
 * when the first one did not settle it. These tests pin both halves, and that
 * a `session_meta` line larger than the first window still parses.
 * It also pins how many head reads the scan keeps in flight.
 *
 * `node:fs/promises` is wrapped so the reads the scanner issues can be counted;
 * every call still goes to the real file system.
 */
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import type { FileHandle } from 'node:fs/promises';

const reads: Array<{ path: string; length: number; position: number }> = [];
let inFlight = 0;
let maxInFlight = 0;

vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  const open = async (...args: Parameters<typeof real.open>): Promise<FileHandle> => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    let fh: FileHandle;
    try {
      fh = await real.open(...args);
    } catch (err) {
      inFlight--;
      throw err;
    }
    const path = String(args[0]);
    return new Proxy(fh, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target) as unknown;
        if (prop === 'read') {
          return (buf: Buffer, offset: number, length: number, position: number) => {
            reads.push({ path, length, position });
            return target.read(buf, offset, length, position);
          };
        }
        if (prop === 'close') {
          return async () => {
            inFlight--;
            return target.close();
          };
        }
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
  };
  return { ...real, open, default: { ...real, open } };
});

const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises');
const { join } = await import('node:path');
const { tmpdir } = await import('node:os');
const { scanCodexSessionsHistory, __clearCodexIdentityCache } = await import('../src/codex-transcript.js');

const FIRST_WINDOW = 32768;
const HEAD_WINDOW = 131072;

let home: string;
let prevCodexHome: string | undefined;

/** A `session_meta` line padded to `size` bytes, the way base instructions pad the real one. */
function sessionMeta(opts: {
  id: string;
  size: number;
  cwd?: string;
  source?: unknown;
  threadSource?: string;
  originator?: string;
}): string {
  const payload: Record<string, unknown> = {
    id: opts.id,
    session_id: opts.id,
    cwd: opts.cwd ?? '/repo/window',
    originator: opts.originator ?? 'codex-tui',
    ...(opts.source !== undefined ? { source: opts.source } : {}),
    ...(opts.threadSource ? { thread_source: opts.threadSource } : {}),
    base_instructions: { text: '' },
  };
  const bare = JSON.stringify({ type: 'session_meta', payload }).length;
  (payload.base_instructions as { text: string }).text = 'x'.repeat(Math.max(0, opts.size - bare));
  return JSON.stringify({ type: 'session_meta', payload });
}

const itemCompletedUser = (text: string) =>
  JSON.stringify({
    type: 'event_msg',
    payload: { type: 'item_completed', item: { type: 'UserMessage', id: 'i1', content: [{ type: 'text', text }] } },
  });

/** Lines a real rollout carries after `session_meta`: developer context, token counts. */
const filler = (count: number) =>
  Array.from({ length: count }, (_, i) =>
    JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', n: i, pad: 'y'.repeat(900) } })
  );

async function writeRollout(id: string, lines: string[]): Promise<string> {
  const dir = join(home, 'sessions', '2026', '11', '02');
  await mkdir(dir, { recursive: true });
  const path = join(dir, `rollout-2026-11-02T09-05-37-${id}.jsonl`);
  await writeFile(path, lines.join('\n') + '\n', 'utf-8');
  return path;
}

const readsOf = (path: string) =>
  reads.filter((r) => r.path === path).map(({ length, position }) => ({ length, position }));

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'codex-head-window-'));
  prevCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  __clearCodexIdentityCache();
  reads.length = 0;
  inFlight = 0;
  maxInFlight = 0;
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = prevCodexHome;
  await rm(home, { recursive: true, force: true });
});

describe('Past Sessions scan head window', () => {
  it('stops parsing at a session_meta line that marks the rollout internal', async () => {
    const lines = filler(150);
    const cases: Array<{ id: string; meta: Parameters<typeof sessionMeta>[0] }> = [
      {
        id: 'a0000000-0000-7000-8000-000000000001',
        meta: { id: '', size: 22000, source: 'exec', threadSource: 'user' },
      },
      {
        id: 'a0000000-0000-7000-8000-000000000002',
        meta: { id: '', size: 22000, source: 'cli', originator: 'codex_exec' },
      },
      {
        id: 'a0000000-0000-7000-8000-000000000003',
        meta: { id: '', size: 22000, source: { subagent: { thread_spawn: { depth: 1 } } }, threadSource: 'subagent' },
      },
      {
        // A guardian review without the sub-agent source object is internal on thread_source alone.
        id: 'a0000000-0000-7000-8000-000000000004',
        meta: { id: '', size: 22000, source: 'cli', threadSource: 'guardian_review', originator: 'codeman_pane' },
      },
    ];
    for (const c of cases) {
      await writeRollout(c.id, [sessionMeta({ ...c.meta, id: c.id }), ...lines, itemCompletedUser('scripted')]);
    }

    const parse = vi.spyOn(JSON, 'parse');
    expect(await scanCodexSessionsHistory()).toEqual([]);
    // One parse per rollout: its session_meta line, and nothing behind it.
    expect(parse.mock.calls.length).toBe(cases.length);
  });

  it('keeps parsing a rollout session_meta does not mark internal', async () => {
    const id = 'b0000000-0000-7000-8000-000000000001';
    await writeRollout(id, [
      sessionMeta({ id, size: 22000, source: 'cli', threadSource: 'user' }),
      ...filler(10),
      itemCompletedUser('the conversation worth resuming'),
    ]);

    const rows = await scanCodexSessionsHistory();
    expect(rows.map((r) => [r.sessionId, r.firstPrompt])).toEqual([[id, 'the conversation worth resuming']]);
  });

  it('classifies an internal rollout from the first window alone', async () => {
    const id = 'c0000000-0000-7000-8000-000000000001';
    const path = await writeRollout(id, [
      sessionMeta({ id, size: 23400, source: 'exec', originator: 'codex_exec' }),
      ...filler(200),
    ]);

    expect(await scanCodexSessionsHistory()).toEqual([]);
    expect(readsOf(path)).toEqual([{ length: FIRST_WINDOW, position: 0 }]);
  });

  it('reads on from where the first window stopped when it did not settle the rollout', async () => {
    const id = 'c0000000-0000-7000-8000-000000000002';
    const path = await writeRollout(id, [
      sessionMeta({ id, size: 22000, source: 'cli' }),
      ...filler(70),
      itemCompletedUser('found behind the first window'),
      ...filler(100),
    ]);

    const rows = await scanCodexSessionsHistory();
    expect(rows.map((r) => r.firstPrompt)).toEqual(['found behind the first window']);
    // The two head reads come first; the tail read for lastPrompt follows them.
    expect(readsOf(path).slice(0, 2)).toEqual([
      { length: FIRST_WINDOW, position: 0 },
      { length: HEAD_WINDOW - FIRST_WINDOW, position: FIRST_WINDOW },
    ]);
  });

  it('still parses a session_meta line larger than the first window', async () => {
    const shown = 'd0000000-0000-7000-8000-000000000001';
    const left = 'd0000000-0000-7000-8000-000000000002';
    await writeRollout(shown, [
      sessionMeta({ id: shown, size: 48000, cwd: '/repo/big-meta', source: 'cli' }),
      itemCompletedUser('behind a big session_meta'),
      ...filler(100),
    ]);
    await writeRollout(left, [
      sessionMeta({ id: left, size: 48000, source: 'exec', originator: 'codex_exec' }),
      itemCompletedUser('scripted'),
      ...filler(100),
    ]);

    const rows = await scanCodexSessionsHistory();
    expect(rows.map((r) => [r.sessionId, r.workingDir, r.firstPrompt])).toEqual([
      [shown, '/repo/big-meta', 'behind a big session_meta'],
    ]);
  });

  it('leaves out a fork whose parent session_meta, past the first window, marks it a sub-agent', async () => {
    // A forked rollout carries its own session_meta, then its parent's. Every field
    // is first-wins, so the parent's line only fills what the fork's left unset.
    const id = 'e0000000-0000-7000-8000-000000000001';
    await writeRollout(id, [
      sessionMeta({ id, size: 22000 }),
      sessionMeta({
        id: 'e0000000-0000-7000-8000-0000000000ff',
        size: 22000,
        source: { subagent: { thread_spawn: { depth: 1 } } },
        threadSource: 'subagent',
      }),
      itemCompletedUser('the parent prompt'),
      ...filler(100),
    ]);

    expect(await scanCodexSessionsHistory()).toEqual([]);
  });

  it('keeps two head reads in flight, never more', async () => {
    // Overlapping the next head read with the current one is most of what is
    // left of a first scan's cost; more than two would let a dead mount under
    // CODEX_HOME hold more of libuv's shared threadpool.
    for (let i = 0; i < 12; i++) {
      const id = `a1000000-0000-7000-8000-${String(i).padStart(12, '0')}`;
      await writeRollout(id, [sessionMeta({ id, size: 22000, source: 'exec' }), ...filler(40)]);
    }

    expect(await scanCodexSessionsHistory()).toEqual([]);
    expect(reads).toHaveLength(12);
    expect(maxInFlight).toBe(2);
  });

  it('decodes a character that straddles the first window boundary', async () => {
    // The opening prompt's first character is 3 bytes long and starts one byte
    // before the boundary, so a window decoded on its own would split it.
    const id = 'f0000000-0000-7000-8000-000000000001';
    const opening = itemCompletedUser('');
    const textOffset = opening.indexOf('"text":""') + '"text":"'.length;
    const meta = sessionMeta({ id, size: FIRST_WINDOW - 2 - textOffset, source: 'cli' });
    expect(Buffer.byteLength(meta + '\n') + textOffset).toBe(FIRST_WINDOW - 1);
    await writeRollout(id, [meta, itemCompletedUser('\u20ac straddles the window'), ...filler(100)]);

    const rows = await scanCodexSessionsHistory();
    expect(rows.map((r) => r.firstPrompt)).toEqual(['\u20ac straddles the window']);
  });
});
