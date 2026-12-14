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

import { probeRebootWorkspaces, resolveRebootConversationIds } from '../src/web/reboot-restore-boot.js';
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
