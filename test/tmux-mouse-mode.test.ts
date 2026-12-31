import { exec } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import type { MuxSession } from '../src/mux-interface.js';
import { buildPaneMouseTrackingCommand, parsePaneMouseTrackingFlag, TmuxManager } from '../src/tmux-manager.js';

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  exec: vi.fn((_command, _options, callback) => callback(null, { stdout: '1\n', stderr: '' })),
}));

const muxName = 'codeman-aaaabbbb';
const remote: MuxSession['remote'] = {
  hostId: 'remote',
  label: 'Remote',
  host: 'example.test',
  username: 'user',
  remotePath: '/work',
};
const docker: MuxSession['docker'] = {
  hostId: 'docker',
  label: 'Docker',
  engine: 'docker',
  image: 'workspace',
  containerName: 'workspace',
  hostWorkspacePath: '/tmp',
  containerWorkdir: '/work',
  network: 'bridge',
  mountCredentials: false,
  hooksEnabled: false,
  resumeOnStart: false,
};
const adopt: MuxSession['adopt'] = {
  location: 'local',
  socketPath: '/tmp/foreign-tmux.sock',
  targetSession: 'existing',
  viewSession: 'view',
};

const sessions = [
  { label: 'local Codex', mode: 'codex', mouseOn: true },
  { label: 'local Claude', mode: 'claude', mouseOn: false },
  { label: 'local OpenCode', mode: 'opencode', mouseOn: false },
  { label: 'local Antigravity', mode: 'antigravity', mouseOn: false },
  { label: 'remote Codex', mode: 'codex', remote, mouseOn: false },
  { label: 'Docker Codex', mode: 'codex', docker, mouseOn: false },
  { label: 'adopted Codex', mode: 'codex', adopt, mouseOn: false },
] as const;

const firstPane = { paneId: '%0', paneIndex: 0, panePid: 4242, width: 80, height: 24 };
const secondPane = { paneId: '%1', paneIndex: 1, panePid: 4243, width: 80, height: 24 };

function trackSession(options: Pick<MuxSession, 'mode' | 'remote' | 'docker' | 'adopt'>) {
  const manager = new TmuxManager();
  const { mode, remote, docker, adopt } = options;
  manager.registerSession({
    sessionId: 'aaaabbbb',
    muxName,
    pid: 4242,
    createdAt: Date.now(),
    workingDir: '/tmp',
    attached: true,
    mode,
    remote,
    docker,
    adopt,
  });
  const panes = vi.spyOn(manager, 'listPanes').mockResolvedValue([firstPane]);
  const enable = vi.spyOn(manager, 'enableMouseMode').mockResolvedValue(true);
  const disable = vi.spyOn(manager, 'disableMouseMode').mockResolvedValue(true);
  return { manager, panes, enable, disable };
}

describe('tmux mouse mode sync', () => {
  it.each(sessions)('sets mouse mode to $mouseOn for a single-pane $label session', async (options) => {
    const { manager, enable, disable } = trackSession(options);

    await manager.runMouseModeSyncTick();
    await manager.runMouseModeSyncTick();

    expect(options.mouseOn ? enable : disable).toHaveBeenCalledExactlyOnceWith(muxName);
    expect(options.mouseOn ? disable : enable).not.toHaveBeenCalled();
  });

  it.each(sessions)('sets mouse mode to $mouseOn after unsplitting $label', async (options) => {
    const { manager, panes, enable, disable } = trackSession(options);
    panes.mockResolvedValueOnce([firstPane, secondPane]);

    await manager.runMouseModeSyncTick();
    expect(enable).toHaveBeenCalledExactlyOnceWith(muxName);
    expect(disable).not.toHaveBeenCalled();

    await manager.runMouseModeSyncTick();
    expect(enable.mock.calls).toEqual(options.mouseOn ? [[muxName], [muxName]] : [[muxName]]);
    expect(disable.mock.calls).toEqual(options.mouseOn ? [] : [[muxName]]);
  });

  it('retries a failed mouse enable at the same pane count', async () => {
    const { manager, enable, disable } = trackSession({ mode: 'codex' });
    enable.mockResolvedValueOnce(false);

    await manager.runMouseModeSyncTick();
    expect(enable).toHaveBeenCalledExactlyOnceWith(muxName);

    await manager.runMouseModeSyncTick();
    await manager.runMouseModeSyncTick();
    expect(enable.mock.calls).toEqual([[muxName], [muxName]]);
    expect(disable).not.toHaveBeenCalled();
  });
});

describe('tmux pane mouse tracking probe', () => {
  it('queries the exact session and pane on the given tmux socket', () => {
    expect(buildPaneMouseTrackingCommand("tmux -L 'my-socket'", muxName)).toBe(
      "tmux -L 'my-socket' display-message -p -t '=codeman-aaaabbbb:0.0' '#{mouse_any_flag}'"
    );
  });

  it.each([
    [' 1\n', true],
    ['0\r\n', false],
    ['', null],
    ['unknown', null],
    ['1\n0', null],
  ] as const)('parses %j as %s', (stdout, expected) => {
    expect(parsePaneMouseTrackingFlag(stdout)).toBe(expected);
  });

  it('refuses invalid session names before executing the probe', async () => {
    // Exercise the name guard outside test mode while keeping subprocesses mocked.
    vi.resetModules();
    vi.stubEnv('VITEST', undefined);
    try {
      const { TmuxManager } = await import('../src/tmux-manager.js');
      const manager: TmuxManager = Object.create(TmuxManager.prototype);
      Object.defineProperty(manager, 'tmuxSocket', { value: 'probe-test' });
      vi.mocked(exec).mockClear();

      expect(await manager.getPaneMouseTracking('codeman-invalid name')).toBeNull();
      expect(exec).not.toHaveBeenCalled();

      expect(await manager.getPaneMouseTracking(muxName)).toBe(true);
      expect(exec).toHaveBeenCalledExactlyOnceWith(
        buildPaneMouseTrackingCommand("tmux -L 'probe-test'", muxName),
        expect.objectContaining({ encoding: 'utf-8', timeout: expect.any(Number) }),
        expect.any(Function)
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
