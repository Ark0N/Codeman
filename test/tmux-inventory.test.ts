import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EXEC_TIMEOUT_MS } from '../src/config/exec-timeout.js';
import { DEFAULT_TMUX_SOCKET } from '../src/config/instance.js';
import { formatTmuxInventory, readTmuxInventory } from '../src/utils/tmux-inventory.js';

vi.mock('node:child_process', () => ({ execFile: vi.fn() }));

let root: string;
let dir: string;
let client: string;
const listeners: Server[] = [];

function stubTmux(replies: Record<string, string | Error>, version: string | Error = 'tmux 3.8a\n') {
  vi.mocked(execFile).mockImplementation((_file, args, _options, callback) => {
    const answer = args?.[0] === '-V' ? version : replies[String(args?.[1]).split('/').at(-1)!];
    const done = callback as (error: Error | null, stdout: { stdout: string }) => void;
    done(answer instanceof Error ? answer : null, { stdout: typeof answer === 'string' ? answer : '' });
    return undefined as never;
  });
}

async function createSocket(name: string) {
  const listener = createServer();
  listeners.push(listener);
  await new Promise<void>((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(join(dir, name), resolve);
  });
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'tmux-inventory-')));
  dir = join(root, `tmux-${process.getuid!()}`);
  client = join(root, 'tmux');
  await mkdir(dir, { mode: 0o700 });
  await writeFile(client, '', { mode: 0o755 });
  vi.stubEnv('TMUX_TMPDIR', root);
  vi.stubEnv('CODEMAN_TMUX_SOCKET', 'fixture');
});

afterEach(async () => {
  await Promise.all(listeners.splice(0).map((listener) => new Promise((resolve) => listener.close(resolve))));
  await rm(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

describe.skipIf(!process.getuid)('tmux runtime inventory', () => {
  it('queries named sockets without starting a server and reports unique panes and version differences', async () => {
    await createSocket('other');
    await createSocket('stale');
    await writeFile(join(dir, 'ignored-file'), '');
    stubTmux({
      fixture: '3.8|2000000000|1767323045\n%1\n%3\n%1\n',
      other: '3.8a|2000000001|unknown\r\n',
      stale: Object.assign(new Error('exit 1'), { stderr: 'no server running on /tmp/stale\n' }),
    });

    const inventory = await readTmuxInventory(client);
    expect(inventory.servers).toEqual([
      {
        socket: 'fixture',
        status: 'running',
        version: '3.8',
        pid: 2_000_000_000,
        startedAt: '2026-01-02T03:04:05.000Z',
        paneCount: 2,
        versionMismatch: true,
      },
      { socket: 'other', status: 'running', version: '3.8a', pid: 2_000_000_001, paneCount: 0 },
    ]);
    expect(execFile).toHaveBeenCalledTimes(4);
    expect(execFile).toHaveBeenCalledWith(
      client,
      [
        '-S',
        join(dir, 'fixture'),
        'display-message',
        '-p',
        '#{version}|#{pid}|#{start_time}',
        ';',
        'list-panes',
        '-a',
        '-F',
        '#{pane_id}',
      ],
      expect.objectContaining({ timeout: EXEC_TIMEOUT_MS, killSignal: 'SIGKILL' }),
      expect.any(Function)
    );
    const output = formatTmuxInventory(inventory).join('\n');
    expect(output).toContain('Socket fixture: tmux 3.8');
    expect(output).toContain('Panes: 2');
    expect(output).toContain('Version mismatch: running server differs from the installed client (tmux 3.8a).');
    expect(output.match(/Version mismatch/g)).toHaveLength(1);
  });

  it('shows the resolved destination build when its socket directory does not exist', async () => {
    await rm(dir, { recursive: true });
    const executable = join(root, 'installed-tmux');
    await writeFile(executable, '', { mode: 0o755 });
    await writeFile(`${executable}.build.json`, '{"builtAt":"2026-01-02T03:04:05Z"}');
    await rm(client);
    await symlink(executable, client);
    stubTmux({});

    const inventory = await readTmuxInventory(client);
    expect(inventory).toMatchObject({
      destinationSocket: 'fixture',
      destinationClient: { path: executable, version: 'tmux 3.8a', buildDate: '2026-01-02T03:04:05.000Z' },
      servers: [{ socket: 'fixture', status: 'not running' }],
    });
    expect(execFile).toHaveBeenCalledTimes(1);
    const output = formatTmuxInventory(inventory).join('\n');
    expect(output).toContain('New sessions: fixture - tmux 3.8a');
    expect(output).toContain(`Executable: ${executable}`);
    expect(output).toContain('Build date: 2026-01-02T03:04:05.000Z');
    expect(output).toContain('Socket fixture: not running');
  });

  it('keeps an unresponsive socket distinct from an idle one and keeps partial results', async () => {
    await createSocket('other');
    vi.stubEnv('CODEMAN_TMUX_SOCKET', '/unsafe');
    stubTmux(
      {
        [DEFAULT_TMUX_SOCKET]: Object.assign(new Error('timed out'), { killed: true }),
        other: 'custom-dev|2000000000|unknown\n%1\n',
      },
      'tmux next-3.8a\n'
    );
    const inventory = await readTmuxInventory(client);
    expect(inventory.destinationSocket).toBe(DEFAULT_TMUX_SOCKET);
    expect(inventory.servers).toEqual([
      { socket: DEFAULT_TMUX_SOCKET, status: 'unavailable' },
      {
        socket: 'other',
        status: 'running',
        version: 'custom-dev',
        pid: 2_000_000_000,
        paneCount: 1,
        versionMismatch: true,
      },
    ]);
  });

  it('reads a server kept alive without sessions as running with no panes', async () => {
    // Measured with tmux 3.4 and `exit-empty off`: the version line, then exit 1.
    const empty = { stdout: '3.8a|2000000000|0\n', stderr: 'no current target\n', code: 1 };
    stubTmux({ fixture: Object.assign(new Error('exit 1'), empty) });
    expect((await readTmuxInventory(client)).servers).toEqual([
      { socket: 'fixture', status: 'running', version: '3.8a', pid: 2_000_000_000, paneCount: 0 },
    ]);
    // The same output from a client that was killed, or that failed some other way, proves nothing.
    for (const over of [{ killed: true }, { stderr: 'lost server\n' }]) {
      stubTmux({ fixture: Object.assign(new Error('exit 1'), empty, over) });
      expect((await readTmuxInventory(client)).servers).toEqual([{ socket: 'fixture', status: 'unavailable' }]);
    }
  });

  it('accepts the socket directory modes tmux accepts: closed to others, whatever the group has', async () => {
    stubTmux({ fixture: '3.8a|2000000000|0\n%1\n' });
    const statusAt = async (mode: number) => {
      await chmod(dir, mode);
      return (await readTmuxInventory(client)).servers[0].status;
    };
    expect(await statusAt(0o770)).toBe('running');
    expect(await statusAt(0o701)).toBe('unavailable');
  });

  it('withholds a mismatch verdict when the installed version is unavailable', async () => {
    stubTmux({ fixture: '3.8a|2000000000|0\n' }, new Error('could not run -V'));
    const inventory = await readTmuxInventory(client);
    expect(inventory.destinationClient.version).toBeUndefined();
    expect(inventory.servers[0].versionMismatch).toBeUndefined();
  });

  it.each([
    '3.8a|0|0',
    '3.8a|2.1|0',
    '3.8a|2000000000',
    '3.8a|2000000000|0|extra',
    '3.8a|2000000000|0\n3.8a|2000000001|0',
    '3.8a\\t2000000000\\t0',
  ])('rejects a malformed server record (%j)', async (record) => {
    stubTmux({ fixture: record });
    expect((await readTmuxInventory(client)).servers).toEqual([{ socket: 'fixture', status: 'unavailable' }]);
  });
});
