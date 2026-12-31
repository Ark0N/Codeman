import { exec, execSync } from 'node:child_process';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MuxSession, PaneMouseState } from '../src/mux-interface.js';
import { buildPaneMouseStateCommand, parsePaneMouseState, TmuxManager } from '../src/tmux-manager.js';

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  exec: vi.fn((_command, _options, callback) => callback(null, { stdout: '1 1\n', stderr: '' })),
  execSync: vi.fn((command: string) => (command.includes('#{pane_pid}') ? '4242\n' : '')),
  execFile: vi.fn(),
}));

vi.mock('../src/utils/cli-resolver.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/utils/cli-resolver.js')>()),
  resolveCliBinDir: () => '/mock/bin',
}));

const sessionId = 'aaaabbbb';
const muxName = 'codeman-aaaabbbb';
const mouseOnCommand = `set-option -t "${muxName}" mouse on`;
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

function mockMouseMode(manager: TmuxManager) {
  const panes = vi.spyOn(manager, 'listPanes').mockResolvedValue([firstPane]);
  const enable = vi.spyOn(manager, 'enableMouseMode').mockResolvedValue(true);
  const disable = vi.spyOn(manager, 'disableMouseMode').mockResolvedValue(true);
  const probe = vi.spyOn(manager, 'getPaneMouseState').mockResolvedValue({ tmuxMouse: true, paneTracking: true });
  const updates = vi.fn();
  manager.on('paneMouseStateUpdated', updates);
  return { manager, panes, enable, disable, probe, updates };
}

function trackSession(options: Pick<MuxSession, 'mode' | 'remote' | 'docker' | 'adopt'>) {
  const manager = new TmuxManager();
  manager.registerSession({
    sessionId,
    muxName,
    pid: 4242,
    createdAt: Date.now(),
    workingDir: '/tmp',
    attached: true,
    ...options,
  });
  return mockMouseMode(manager);
}

async function createManagerWithMockedTmux(): Promise<TmuxManager> {
  vi.resetModules();
  vi.stubEnv('VITEST', undefined);
  try {
    const { TmuxManager } = await import('../src/tmux-manager.js');
    return new TmuxManager();
  } finally {
    vi.unstubAllEnvs();
  }
}

const mouseStateUpdate = (tmuxMouse: boolean, paneTracking: boolean) => ({ sessionId, tmuxMouse, paneTracking });

describe('local tmux mouse mode on launch', () => {
  let manager: TmuxManager;

  beforeEach(async () => {
    manager = await createManagerWithMockedTmux();
  });

  it.each(sessions)('sets mouse on synchronously before respawn-pane only when eligible ($label)', async (options) => {
    await manager.createSession({ sessionId, workingDir: '/tmp', ...options });

    const syncCommands = vi.mocked(execSync).mock.calls.map(([command]) => command);
    const respawn = syncCommands.findIndex((command) => command.includes(' respawn-pane '));
    const mouseOn = syncCommands.findIndex((command) => command.endsWith(mouseOnCommand));
    expect(respawn).toBeGreaterThanOrEqual(0);
    if (options.mouseOn) {
      expect(mouseOn).toBeGreaterThanOrEqual(0);
      expect(mouseOn).toBeLessThan(respawn);
    } else {
      expect(mouseOn).toBe(-1);
    }
    expect(vi.mocked(exec).mock.calls.some(([command]) => command.endsWith(mouseOnCommand))).toBe(false);
  });

  it('sets mouse on synchronously before respawning a local Codex pane', async () => {
    await manager.createSession({ sessionId, workingDir: '/tmp', mode: 'codex' });
    vi.mocked(execSync).mockClear();
    vi.mocked(exec).mockClear();

    expect(await manager.respawnPane({ sessionId, workingDir: '/tmp', mode: 'codex' })).toBe(4242);

    const sync = vi.mocked(execSync);
    const asyncExec = vi.mocked(exec);
    const mouseOn = sync.mock.calls.findIndex(([command]) => command.endsWith(mouseOnCommand));
    const respawn = asyncExec.mock.calls.findIndex(([command]) => command.includes(' respawn-pane '));
    expect(mouseOn).toBeGreaterThanOrEqual(0);
    expect(respawn).toBeGreaterThanOrEqual(0);
    expect(sync.mock.invocationCallOrder[mouseOn]).toBeLessThan(asyncExec.mock.invocationCallOrder[respawn]);
  });

  it('keeps a fresh untracked local Codex pane on during grace and disables mouse when grace expires', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(100_000);
    try {
      await manager.createSession({ sessionId, workingDir: '/tmp', mode: 'codex' });
      const { enable, disable, probe, updates } = mockMouseMode(manager);
      probe.mockResolvedValue({ tmuxMouse: true, paneTracking: false });

      now.mockReturnValue(109_999);
      await manager.runMouseModeSyncTick();
      expect(disable).not.toHaveBeenCalled();
      expect(updates).toHaveBeenLastCalledWith(mouseStateUpdate(true, false));

      now.mockReturnValue(110_000);
      await manager.runMouseModeSyncTick();
      expect(disable).toHaveBeenCalledExactlyOnceWith(muxName);
      expect(enable).not.toHaveBeenCalled();
      expect(updates).toHaveBeenLastCalledWith(mouseStateUpdate(false, false));
    } finally {
      now.mockRestore();
    }
  });
});

describe('tmux mouse mode sync', () => {
  it('keeps a tracking local Codex pane on before, during, and after a split', async () => {
    const { manager, panes, enable, disable, updates } = trackSession({ mode: 'codex' });

    await manager.runMouseModeSyncTick();
    expect(enable).not.toHaveBeenCalled();
    expect(updates).toHaveBeenLastCalledWith(mouseStateUpdate(true, true));

    panes.mockResolvedValueOnce([firstPane, secondPane]);
    await manager.runMouseModeSyncTick();
    await manager.runMouseModeSyncTick();

    expect(enable).toHaveBeenCalledExactlyOnceWith(muxName);
    expect(disable).not.toHaveBeenCalled();
    expect(updates.mock.calls).toEqual([
      [mouseStateUpdate(true, true)],
      [mouseStateUpdate(true, true)],
      [mouseStateUpdate(true, true)],
    ]);
  });

  it('does not enable mouse for a pre-existing untracked local Codex pane', async () => {
    const { manager, enable, disable, probe, updates } = trackSession({ mode: 'codex' });
    probe.mockResolvedValue({ tmuxMouse: false, paneTracking: false });

    await manager.runMouseModeSyncTick();

    expect(enable).not.toHaveBeenCalled();
    expect(disable).not.toHaveBeenCalled();
    expect(updates).not.toHaveBeenCalled();
  });

  it.each(sessions.filter(({ mouseOn }) => !mouseOn))('uses the split-pane rule for $label', async (options) => {
    const { manager, panes, enable, disable, probe, updates } = trackSession(options);

    await manager.runMouseModeSyncTick();
    await manager.runMouseModeSyncTick();
    expect(disable).toHaveBeenCalledExactlyOnceWith(muxName);
    expect(enable).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();

    panes.mockResolvedValueOnce([firstPane, secondPane]);
    probe.mockResolvedValueOnce({ tmuxMouse: true, paneTracking: false });
    await manager.runMouseModeSyncTick();
    expect(enable).toHaveBeenCalledExactlyOnceWith(muxName);
    expect(updates).toHaveBeenLastCalledWith(mouseStateUpdate(true, false));

    probe.mockResolvedValueOnce(null);
    await manager.runMouseModeSyncTick();
    expect(disable.mock.calls).toEqual([[muxName], [muxName]]);
    expect(updates).toHaveBeenLastCalledWith(mouseStateUpdate(false, false));
  });

  it('leaves mouse mode alone when the local Codex probe fails', async () => {
    const { manager, enable, disable, probe, updates } = trackSession({ mode: 'codex' });
    probe.mockResolvedValue(null);

    await manager.runMouseModeSyncTick();

    expect(enable).not.toHaveBeenCalled();
    expect(disable).not.toHaveBeenCalled();
    expect(updates).not.toHaveBeenCalled();
  });

  it('retries a failed mouse enable at the same pane count', async () => {
    const { manager, enable, disable, probe, updates } = trackSession({ mode: 'codex' });
    probe
      .mockResolvedValueOnce({ tmuxMouse: false, paneTracking: true })
      .mockResolvedValueOnce({ tmuxMouse: false, paneTracking: true });
    enable.mockResolvedValueOnce(false);

    await manager.runMouseModeSyncTick();
    expect(enable).toHaveBeenCalledExactlyOnceWith(muxName);
    expect(updates).not.toHaveBeenCalled();

    await manager.runMouseModeSyncTick();
    expect(updates).toHaveBeenCalledExactlyOnceWith(mouseStateUpdate(true, true));

    await manager.runMouseModeSyncTick();
    expect(enable.mock.calls).toEqual([[muxName], [muxName]]);
    expect(disable).not.toHaveBeenCalled();
  });
});

describe('tmux pane mouse state probe', () => {
  it('queries the exact session and pane on the given tmux socket', () => {
    expect(buildPaneMouseStateCommand("tmux -L 'my-socket'", muxName)).toBe(
      "tmux -L 'my-socket' display-message -p -t '=codeman-aaaabbbb:0.0' '#{mouse} #{mouse_any_flag}'"
    );
  });

  it.each<[string, PaneMouseState | null]>([
    [' 1 1\n', { tmuxMouse: true, paneTracking: true }],
    ['on 0', { tmuxMouse: true, paneTracking: false }],
    ['0 1', { tmuxMouse: false, paneTracking: true }],
    ['off 0', { tmuxMouse: false, paneTracking: false }],
    ['', null],
    ['1', null],
    ['2 1', null],
    ['1 2', null],
    ['1 1 1', null],
  ])('parses %j as %j', (stdout, expected) => {
    expect(parsePaneMouseState(stdout)).toEqual(expected);
  });

  it('refuses invalid session names before executing the probe', async () => {
    const manager = await createManagerWithMockedTmux();

    expect(await manager.getPaneMouseState('codeman-invalid name')).toBeNull();
    expect(exec).not.toHaveBeenCalled();

    expect(await manager.getPaneMouseState(muxName)).toEqual({ tmuxMouse: true, paneTracking: true });
    expect(exec).toHaveBeenCalledExactlyOnceWith(
      buildPaneMouseStateCommand(`tmux -L '${manager.muxSocket}'`, muxName),
      expect.objectContaining({ encoding: 'utf-8', timeout: expect.any(Number) }),
      expect.any(Function)
    );
  });
});
