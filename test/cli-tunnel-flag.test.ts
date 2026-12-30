/**
 * @fileoverview Issue #706 tunnel flag plumbing through the real command parser into daemon, foreground and service launches. Launch boundaries are mocked, so the CLI's valid nonzero port never binds a socket or creates a service unit.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const launches = vi.hoisted(() => ({
  startDaemon: vi.fn(),
  startWebServer: vi.fn(),
  installService: vi.fn(),
  acquireServerLock: vi.fn(),
  stop: vi.fn(),
}));

vi.mock('../src/daemon-control.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/daemon-control.js')>()),
  startDaemon: launches.startDaemon,
}));
vi.mock('../src/service-installer.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/service-installer.js')>()),
  installService: launches.installService,
}));
vi.mock('../src/server-lock.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/server-lock.js')>()),
  acquireServerLock: launches.acquireServerLock,
}));
vi.mock('../src/web/server.js', () => ({ startWebServer: launches.startWebServer }));

const SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const;
let originalListeners: Map<NodeJS.Signals, ReturnType<typeof process.listeners>>;
let exitSpy: ReturnType<typeof vi.spyOn<typeof process, 'exit'>>;

beforeEach(() => {
  // Commander retains parsed option values; use a fresh real program for each invocation.
  vi.resetModules();
  vi.clearAllMocks();
  originalListeners = new Map(SIGNALS.map((signal) => [signal, process.listeners(signal)]));
  exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
    throw new Error(`Unexpected process.exit(${code})`);
  });
  launches.startDaemon.mockResolvedValue({ ok: true, url: 'http://127.0.0.1:8080', pid: 123, logPath: 'web.log' });
  launches.acquireServerLock.mockResolvedValue({ ok: true });
  launches.stop.mockResolvedValue(undefined);
  launches.startWebServer.mockResolvedValue({ stop: launches.stop });
  launches.installService.mockResolvedValue({ ok: true, message: 'Installed', unitPath: 'codeman-web.service' });
});

afterEach(() => {
  for (const signal of SIGNALS) {
    for (const listener of process.listeners(signal)) {
      if (!originalListeners.get(signal)!.includes(listener)) process.removeListener(signal, listener);
    }
  }
  vi.restoreAllMocks();
});

const expectedOptions = (allowUnauthenticatedTunnel: boolean) => ({
  host: '127.0.0.1',
  port: 8080,
  https: false,
  basePath: '',
  basePathExplicit: true,
  titleHostname: undefined,
  allowUnauthenticatedNetwork: false,
  allowUnauthenticatedTunnel,
  multiuser: false,
});

async function parse(args: string[], enabled: boolean) {
  const { program } = await import('../src/cli.js');
  await program.parseAsync([
    'node',
    'codeman',
    ...args,
    '--port',
    '8080',
    '--host',
    '127.0.0.1',
    '--base-url',
    '/',
    ...(enabled ? ['--allow-unauthenticated-tunnel'] : []),
  ]);
  expect(exitSpy).not.toHaveBeenCalled();
}

describe('tunnel flag CLI plumbing', () => {
  it.each([true, false])('web -d passes allowUnauthenticatedTunnel=%s to startDaemon', async (enabled) => {
    await parse(['web', '-d'], enabled);
    expect(launches.startDaemon.mock.calls).toEqual([[expectedOptions(enabled)]]);
    expect(launches.startWebServer.mock.calls).toEqual([]);
    expect(launches.installService.mock.calls).toEqual([]);
  });

  it.each([true, false])('foreground web passes allowUnauthenticatedTunnel=%s as argument eight', async (enabled) => {
    await parse(['web'], enabled);
    expect(launches.startWebServer.mock.calls).toEqual([
      [8080, false, false, '127.0.0.1', undefined, false, '', enabled],
    ]);
    expect(launches.startDaemon.mock.calls).toEqual([]);
    expect(launches.installService.mock.calls).toEqual([]);
    expect(launches.stop.mock.calls).toEqual([]);
  });

  it.each([true, false])('service install passes allowUnauthenticatedTunnel=%s to installService', async (enabled) => {
    await parse(['service', 'install'], enabled);
    expect(launches.installService.mock.calls).toEqual([[expectedOptions(enabled)]]);
    expect(launches.startDaemon.mock.calls).toEqual([]);
    expect(launches.startWebServer.mock.calls).toEqual([]);
  });

  it('web --base-url / wins over CODEMAN_BASE_URL, which the server would fall back to', async () => {
    vi.stubEnv('CODEMAN_BASE_URL', '/old');
    try {
      await parse(['web'], false);
      expect(process.env.CODEMAN_BASE_URL).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // The pane's own socket is only known here: the -d child no longer has TMUX to tell it by.
  it('web -d hands its child the resolved socket, not the one inherited from a foreign pane', async () => {
    vi.stubEnv('CODEMAN_INSTANCE', 'beta');
    vi.stubEnv('CODEMAN_MUX', '1');
    vi.stubEnv('CODEMAN_HOOK_SECRET_FILE', '/somewhere/.codeman/hook-secret');
    vi.stubEnv('CODEMAN_TMUX_SOCKET', 'codeman-renamed');
    vi.stubEnv('TMUX', '/tmp/tmux-1000/codeman-renamed,1,0');
    vi.resetModules(); // the instance name and TMUX are captured on first import
    let childSocket: string | undefined;
    launches.startDaemon.mockImplementation(async () => {
      childSocket = process.env.CODEMAN_TMUX_SOCKET;
      return { ok: true, url: 'http://127.0.0.1:8080', pid: 123, logPath: 'web.log' };
    });
    try {
      await parse(['web', '-d'], false);
      expect(childSocket).toBe('codeman-beta');
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it.each([true, false])('service install prints the backup and what was kept (ok: %s)', async (ok) => {
    launches.installService.mockResolvedValue({
      ok,
      message: 'message',
      unitPath: 'unit',
      keptSettings: ['CODEMAN_ALLOWED_HOSTS'],
      backupPath: '/data/service-backup/copy',
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const run = parse(['service', 'install'], false);
    if (ok) await run;
    else await expect(run).rejects.toThrow('Unexpected process.exit(1)');
    const printed = log.mock.calls.flat().join('\n');
    expect(printed).toContain('/data/service-backup/copy');
    expect(printed).toContain('CODEMAN_ALLOWED_HOSTS');
  });

  it('foreground web never loads the server when another one holds the data folder', async () => {
    launches.acquireServerLock.mockResolvedValue({ ok: false, holder: { pid: 42, url: 'http://127.0.0.1:3000' } });
    const loaded = vi.fn();
    vi.doMock('../src/web/server.js', () => {
      loaded();
      return { startWebServer: launches.startWebServer };
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(parse(['web'], false)).rejects.toThrow('Unexpected process.exit(1)');
    expect(launches.acquireServerLock.mock.calls[0][0]).toBe('http://127.0.0.1:8080');
    expect(loaded).not.toHaveBeenCalled();
    expect(launches.startWebServer).not.toHaveBeenCalled();
    expect(errors.mock.calls.flat().join('\n')).toContain('pid 42');
  });
});
