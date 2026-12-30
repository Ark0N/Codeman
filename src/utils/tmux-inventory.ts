/**
 * @fileoverview Read-only tmux diagnostics shared by the doctor CLI and Settings.
 * The installed client can be newer than a server that is still running.
 */
import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { open, readdir, readlink, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { EXEC_TIMEOUT_MS } from '../config/exec-timeout.js';
import { resolveTmuxSocketName, SAFE_TMUX_SOCKET_PATTERN } from '../config/instance.js';

const exec = promisify(execFile);
const SERVER_FORMAT = '#{version}|#{pid}|#{start_time}';
// Probe the destination first and bound the number of other concurrent clients.
const MAX_ADDITIONAL_SOCKETS = 64;

interface BinaryDetails {
  path: string;
  buildDate?: string;
  modifiedAt?: string;
}

interface ClientDetails extends BinaryDetails {
  version?: string;
}

interface ServerDetails {
  socket: string;
  status: 'running' | 'not running' | 'unavailable';
  version?: string;
  pid?: number;
  startedAt?: string;
  binary?: BinaryDetails;
  paneCount?: number;
  versionMismatch?: true;
}

export interface TmuxInventory {
  client: ClientDetails;
  destinationSocket: string;
  destinationClient: ClientDetails;
  servers: ServerDetails[];
}

/** Managed builds can supply a timestamp next to the executable. */
async function readBuildDate(path: string): Promise<string | undefined> {
  try {
    const file = await open(`${path}.build.json`, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size >= 1024) return undefined;
      const buffer = Buffer.alloc(1024);
      const { bytesRead } = await file.read(buffer);
      if (bytesRead === buffer.length) return undefined;
      const { builtAt } = JSON.parse(buffer.subarray(0, bytesRead).toString()) as { builtAt?: unknown };
      if (typeof builtAt === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(builtAt) && Number.isFinite(Date.parse(builtAt))) {
        return new Date(builtAt).toISOString();
      }
    } finally {
      await file.close();
    }
  } catch {
    // Build metadata is optional.
  }
  return undefined;
}

async function readBinary(path: string): Promise<BinaryDetails> {
  const resolved = await realpath(path).catch(() => path);
  const file = await stat(resolved).catch(() => undefined);
  return {
    path: resolved,
    ...(file?.isFile() ? { modifiedAt: file.mtime.toISOString(), buildDate: await readBuildDate(resolved) } : {}),
  };
}

async function readServerBinary(pid: number): Promise<BinaryDetails | undefined> {
  if (process.platform !== 'linux') return undefined;
  const procPath = `/proc/${pid}/exe`;
  const path = await readlink(procPath).catch(() => undefined);
  if (!path || !isAbsolute(path)) return undefined;
  // Attribute on-disk metadata only if the server is running that same inode.
  const [running, current] = await Promise.all([
    stat(procPath).catch(() => undefined),
    stat(path).catch(() => undefined),
  ]);
  if (running && current && running.dev === current.dev && running.ino === current.ino) return readBinary(path);
  return { path };
}

function runTmux(path: string, args: string[]) {
  return exec(path, args, {
    timeout: EXEC_TIMEOUT_MS,
    killSignal: 'SIGKILL',
    maxBuffer: 64 * 1024,
    env: { ...process.env, LC_ALL: 'C' },
  });
}

async function readClient(path: string): Promise<ClientDetails> {
  const [binary, version] = await Promise.all([
    readBinary(path),
    runTmux(path, ['-V']).then(
      ({ stdout }) => {
        const version = stdout.trim();
        return /^tmux +[^\r\n]+$/.test(version) ? version : undefined;
      },
      () => undefined
    ),
  ]);
  return { ...binary, version };
}

async function readServer(path: string, socket: string, socketPath: string): Promise<ServerDetails> {
  try {
    // -S avoids the directory creation done by -L. Neither command starts a server by itself,
    // so -N is not needed, and clients older than tmux 3.2 reject that flag.
    // One connection preserves the association between the server and its panes.
    const { stdout } = await runTmux(path, [
      '-S',
      socketPath,
      'display-message',
      '-p',
      SERVER_FORMAT,
      ';',
      'list-panes',
      '-a',
      '-F',
      '#{pane_id}',
    ]).catch((error: { stdout?: string; stderr?: string; killed?: boolean }) => {
      // A server kept alive without sessions (`exit-empty off`) answers the first command,
      // then list-panes fails for want of a target. That is a running server with no panes.
      if (!error.killed && error.stdout && /^no current target\s*$/.test(error.stderr ?? '')) {
        return { stdout: error.stdout };
      }
      throw error;
    });
    const [line, ...panes] = stdout.trimEnd().split(/\r?\n/);
    const fields = line.split('|');
    const [version, rawPid, rawStarted] = fields;
    const pid = Number(rawPid);
    if (
      fields.length !== 3 ||
      /[\r\n]/.test(line) ||
      !version.trim() ||
      !/^\d+$/.test(rawPid) ||
      !Number.isSafeInteger(pid) ||
      pid <= 0 ||
      panes.some((pane) => !/^%\d+$/.test(pane))
    ) {
      return { socket, status: 'unavailable' };
    }
    const started = new Date(Number(rawStarted) * 1000);
    const binary = await readServerBinary(pid);
    return {
      socket,
      status: 'running',
      version: version.trim(),
      pid,
      paneCount: new Set(panes).size,
      ...(Number(rawStarted) > 0 && Number.isFinite(started.getTime()) ? { startedAt: started.toISOString() } : {}),
      ...(binary ? { binary } : {}),
    };
  } catch (error) {
    const { stderr = '', killed } = error as { stderr?: string; killed?: boolean };
    const missing =
      !killed && /^(?:no server running on |error connecting to .*\(No such file or directory\))/.test(stderr);
    return { socket, status: missing ? 'not running' : 'unavailable' };
  }
}

async function readServers(path: string, destination: string): Promise<ServerDetails[]> {
  const uid = process.getuid?.();
  if (uid === undefined || !SAFE_TMUX_SOCKET_PATTERN.test(destination) || destination === '.' || destination === '..') {
    return [{ socket: destination, status: 'unavailable' }];
  }
  try {
    const dir = join(await realpath(process.env.TMUX_TMPDIR || '/tmp'), `tmux-${uid}`);
    const info = await stat(dir);
    // Match tmux's own checks for its named socket directory: ours, and closed to others.
    // Group access is allowed there (TMUX_SOCK_PERM), so refusing it would hide a live server.
    if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o007) !== 0) {
      return [{ socket: destination, status: 'unavailable' }];
    }
    const others = (await readdir(dir, { withFileTypes: true }))
      .filter((entry) => entry.isSocket() && entry.name !== destination && SAFE_TMUX_SOCKET_PATTERN.test(entry.name))
      .map((entry) => entry.name)
      .sort()
      .slice(0, MAX_ADDITIONAL_SOCKETS);
    const servers = await Promise.all(
      [destination, ...others].map((socket) => readServer(path, socket, join(dir, socket)))
    );
    return servers.filter((server) => server.socket === destination || server.status !== 'not running');
  } catch (error) {
    return [
      {
        socket: destination,
        status: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'not running' : 'unavailable',
      },
    ];
  }
}

export async function readTmuxInventory(path: string): Promise<TmuxInventory> {
  const destinationSocket = resolveTmuxSocketName();
  const [client, servers] = await Promise.all([readClient(path), readServers(path, destinationSocket)]);
  const installedVersion = client.version?.replace(/^tmux +/, '');
  return {
    client,
    destinationSocket,
    // This instance uses the PATH client for new sessions, including when idle.
    destinationClient: client,
    servers: servers.map((server) =>
      installedVersion && server.version && server.version.replace(/^tmux +/, '') !== installedVersion
        ? { ...server, versionMismatch: true }
        : server
    ),
  };
}

export function formatTmuxInventory(inventory: TmuxInventory): string[] {
  const binaryDetails = (binary: BinaryDetails) => [
    `    Executable: ${binary.path}`,
    `    Build date: ${binary.buildDate ?? 'unavailable'}`,
    ...(binary.modifiedAt ? [`    File modified: ${binary.modifiedAt}`] : []),
  ];
  const { destinationClient, destinationSocket } = inventory;
  return [
    'tmux runtime',
    `  New sessions: ${destinationSocket} - ${destinationClient.version ?? 'version unavailable'}`,
    ...binaryDetails(destinationClient),
    ...inventory.servers.flatMap((server) => [
      `  Socket ${server.socket}: ${server.version ? `tmux ${server.version}` : server.status}`,
      ...(server.paneCount !== undefined ? [`    Panes: ${server.paneCount}`] : []),
      ...(server.versionMismatch
        ? [`    Version mismatch: running server differs from the installed client (${inventory.client.version}).`]
        : []),
      ...(server.pid ? [`    Server PID: ${server.pid}`] : []),
      ...(server.startedAt ? [`    Server started: ${server.startedAt}`] : []),
      ...(server.binary ? binaryDetails(server.binary) : []),
    ]),
  ];
}
