/**
 * The two reads the boot pass makes before it plans a reboot restore
 * (src/web/reboot-restore-boot.ts): which conversation each dead codex pane was
 * holding, and which workspaces are still there.
 *
 * The store reader and the prober are parameters, so these tests see exactly
 * which panes were asked about and can make a read fail or a mount stall
 * without a real codex store or a dead NFS mount.
 */
import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  probeRebootWorkspaces,
  REBOOT_CONVERSATION_DEADLINE_MS,
  resolveRebootConversationIds,
} from '../src/web/reboot-restore-boot.js';
import type { CodexPaneThreadRequest } from '../src/codex-transcript.js';
import type { SessionState } from '../src/types.js';

const THREAD = '019a0005-0361-7f91-abde-b283020db0d7';

function record(id: string, over: Partial<SessionState> & Record<string, unknown> = {}): SessionState {
  return {
    id,
    pid: 4242,
    status: 'idle',
    workingDir: `/work/${id}`,
    currentTaskId: null,
    createdAt: 1_760_000_000_000,
    mode: 'codex',
    ...over,
  } as SessionState;
}

/** A store reader that records what it was asked and names every pane's thread. */
function recordingReader() {
  const asked: CodexPaneThreadRequest[][] = [];
  const reader = vi.fn(async (requests: readonly CodexPaneThreadRequest[]) => {
    asked.push([...requests]);
    return new Map<string, string | null>(requests.map((r) => [r.sessionId, THREAD]));
  });
  return { asked, reader };
}

describe('resolveRebootConversationIds', () => {
  it('asks the store only about local codex panes', async () => {
    const persisted: Record<string, SessionState> = {
      local: record('local', { codexConfig: { resumeSessionId: 'launched-on' } }),
      remote: record('remote', { remote: { hostId: 'h1' } as never }),
      docker: record('docker', { docker: { caseName: 'c' } as never }),
      adopted: record('adopted', { adopt: { target: 't' } as never }),
      claude: record('claude', { mode: 'claude' }),
      nodir: record('nodir', { workingDir: '' }),
    };
    const { asked, reader } = recordingReader();

    const out = await resolveRebootConversationIds(Object.keys(persisted).concat('no-record'), persisted, reader);

    expect(asked).toHaveLength(1);
    expect(asked[0]).toEqual([
      { sessionId: 'local', workingDir: '/work/local', createdAt: 1_760_000_000_000, resumeId: 'launched-on' },
    ]);
    expect([...out.keys()]).toEqual(['local']);
  });

  it('never reads the store when no dead pane is a local codex pane', async () => {
    const persisted = { r: record('r', { remote: { hostId: 'h1' } as never }), c: record('c', { mode: 'claude' }) };
    const { reader } = recordingReader();

    const out = await resolveRebootConversationIds(['r', 'c'], persisted, reader);

    expect(reader).not.toHaveBeenCalled();
    expect(out.size).toBe(0);
  });

  it('answers null for every pane it asked about when the read fails', async () => {
    const persisted = { a: record('a'), b: record('b'), r: record('r', { docker: { caseName: 'c' } as never }) };
    const reader = vi.fn(async () => {
      throw new Error('EIO');
    });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});

    const out = await resolveRebootConversationIds(['a', 'b', 'r'], persisted, reader);

    expect(out).toEqual(
      new Map([
        ['a', null],
        ['b', null],
      ])
    );
    err.mockRestore();
  });
});

describe('resolveRebootConversationIds: only panes the plan could still offer', () => {
  it('never asks about a record the plan refuses on its own', async () => {
    const persisted: Record<string, SessionState> = {
      ok: record('ok'),
      stopped: record('stopped', { status: 'stopped' }),
      nopid: record('nopid', { pid: null }),
      exited: record('exited', { paneExit: { status: 0 } as SessionState['paneExit'] }),
      looping: record('looping', { respawnBlocked: true }),
    };
    const { asked, reader } = recordingReader();

    await resolveRebootConversationIds(Object.keys(persisted), persisted, reader);

    expect(asked[0].map((r) => r.sessionId)).toEqual(['ok']);
  });

  it('never asks about a pane whose workspace is gone', async () => {
    const persisted = { here: record('here'), gone: record('gone') };
    const { asked, reader } = recordingReader();

    await resolveRebootConversationIds(['here', 'gone'], persisted, reader, {
      workspaceOk: (dir) => dir === '/work/here',
    });

    expect(asked[0].map((r) => r.sessionId)).toEqual(['here']);
  });

  it("passes the pane's last Enter, so a thread left with /resume is not named", async () => {
    const persisted = { a: record('a', { lastSubmitAt: 1_760_000_123_000 }) };
    const { asked, reader } = recordingReader();

    await resolveRebootConversationIds(['a'], persisted, reader);

    expect(asked[0][0].lastSubmitAt).toBe(1_760_000_123_000);
  });
});

describe('resolveRebootConversationIds: the deadline', () => {
  it('answers null for every pane when the store walk does not finish in time, and stops it', async () => {
    const persisted = { a: record('a'), b: record('b') };
    let signal: AbortSignal | undefined;
    // A walk stuck on a mount that stopped answering: it never settles.
    const reader = vi.fn(
      (_requests: readonly CodexPaneThreadRequest[], _budget?: unknown, opts?: { signal?: AbortSignal }) => {
        signal = opts?.signal;
        return new Promise<Map<string, string | null>>(() => {});
      }
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const started = Date.now();
    const out = await resolveRebootConversationIds(['a', 'b'], persisted, reader, { deadlineMs: 50 });

    expect(Date.now() - started).toBeLessThan(5_000);
    expect(out).toEqual(
      new Map([
        ['a', null],
        ['b', null],
      ])
    );
    expect(signal?.aborted).toBe(true);
    warn.mockRestore();
  });

  it('defaults to a deadline of ten seconds', () => {
    expect(REBOOT_CONVERSATION_DEADLINE_MS).toBe(10_000);
  });
});

describe('probeRebootWorkspaces', () => {
  it('keeps only the workspaces the probe answered as directories', async () => {
    const persisted = {
      here: record('here', { workingDir: '/w/here' }),
      gone: record('gone', { workingDir: '/w/gone' }),
      stalled: record('stalled', { workingDir: '/w/stalled' }),
      file: record('file', { workingDir: '/w/file' }),
      twin: record('twin', { workingDir: '/w/here' }),
    };
    const kinds: Record<string, 'directory' | 'absent' | 'unknown' | 'file'> = {
      '/w/here': 'directory',
      '/w/gone': 'absent',
      '/w/stalled': 'unknown',
      '/w/file': 'file',
    };
    const probe = vi.fn(async (path: string) => kinds[path]);

    const present = await probeRebootWorkspaces(Object.keys(persisted), persisted, probe);

    expect([...present]).toEqual(['/w/here']);
    // One probe per distinct workspace, never one per session.
    expect(probe).toHaveBeenCalledTimes(4);
  });

  it('uses the bounded probe by default, against the real disk', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'reboot-restore-boot-'));
    const file = join(dir, 'f');
    writeFileSync(file, 'x');
    try {
      const persisted = {
        a: record('a', { workingDir: dir }),
        b: record('b', { workingDir: join(dir, 'missing') }),
        c: record('c', { workingDir: file }),
      };
      expect([...(await probeRebootWorkspaces(['a', 'b', 'c'], persisted))]).toEqual([dir]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
