/**
 * @fileoverview Cross-platform (Linux + macOS) process-tree and open-FD inspection.
 *
 * Used by native transcript readers (Antigravity, Codex, DeepSeek Harness) to bind
 * a live local Codeman session pane to the exact conversation/rollout/lock file held
 * open by its CLI process tree without heuristics or cross-pane collisions.
 *
 * - Process tree traversal uses a single `ps -eo pid=,ppid=` snapshot fed through the
 *   codebase's bounded `collectDescendants()` walker (`src/proc-tree.ts`), never per-node
 *   `/proc` or `pgrep` fan-outs.
 * - Open-FD inspection reads `/proc/<pid>/fd/*` on Linux and batches a single
 *   `lsof -Fn -w -p <pids>` call on macOS (`darwin`).
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { resolveTmuxSocketName } from '../config/instance.js';
import { collectDescendants, isSignalablePid, PROC_WALK_MAX_DEPTH, PROC_WALK_MAX_NODES } from '../proc-tree.js';

const execFileAsync = promisify(execFile);

const SAFE_MUX_NAME = /^[a-zA-Z0-9._-]+$/;
const SAFE_TMUX_SOCKET = /^[a-zA-Z0-9._-]+$/;

export function supportsProcessFdInspection(platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'linux' || platform === 'darwin';
}

export async function queryMuxPanePids(muxName: string, socket?: string): Promise<number[]> {
  if (!muxName || !SAFE_MUX_NAME.test(muxName)) return [];
  // Avoid touching a live host tmux server during unit/route tests unless a caller
  // explicitly passes a socket name to probe.
  if (process.env.VITEST && !socket) return [];
  const resolvedSocket = socket ?? resolveTmuxSocketName();
  if (!resolvedSocket || !SAFE_TMUX_SOCKET.test(resolvedSocket)) return [];
  try {
    const { stdout } = await execFileAsync(
      'tmux',
      ['-L', resolvedSocket, 'list-panes', '-t', muxName, '-F', '#{pane_pid}'],
      {
        encoding: 'utf8',
        timeout: 1500,
      }
    );
    return stdout
      .split('\n')
      .map((line) => Number(line.trim()))
      .filter((n) => isSignalablePid(n));
  } catch {
    return [];
  }
}

/** Parse `ps -eo pid=,ppid=` output into a parent -> children map. */
export function parsePsParentMap(stdout: string): Map<number, number[]> {
  const byParent = new Map<number, number[]>();
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 2) continue;
    const pid = Number(parts[0]);
    const ppid = Number(parts[1]);
    if (!isSignalablePid(pid) || !Number.isInteger(ppid) || ppid < 0) continue;
    let kids = byParent.get(ppid);
    if (!kids) {
      kids = [];
      byParent.set(ppid, kids);
    }
    kids.push(pid);
  }
  return byParent;
}

/** Parse `lsof -Fn` output into a PID -> absolute file path targets map. */
export function parseLsofFdOutput(stdout: string): Map<number, string[]> {
  const byPid = new Map<number, string[]>();
  let currentPid: number | null = null;
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (!line) continue;
    const tag = line[0];
    const value = line.slice(1);
    if (tag === 'p') {
      const parsed = Number(value);
      currentPid = isSignalablePid(parsed) ? parsed : null;
      if (currentPid !== null && !byPid.has(currentPid)) {
        byPid.set(currentPid, []);
      }
    } else if (tag === 'n' && currentPid !== null && value.startsWith('/')) {
      const list = byPid.get(currentPid);
      if (list) list.push(value);
    }
  }
  return byPid;
}

/** Capture one `ps -eo pid=,ppid=` snapshot for bounded `collectDescendants()` walks. */
export async function snapshotProcessParents(): Promise<Map<number, number[]> | null> {
  try {
    const { stdout } = await execFileAsync('ps', ['-eo', 'pid=,ppid='], {
      encoding: 'utf8',
      timeout: 1500,
      maxBuffer: 4 * 1024 * 1024,
    });
    return parsePsParentMap(stdout);
  } catch {
    return null;
  }
}

export async function collectProcessTreePids(
  rootPid: number,
  maxDepth = PROC_WALK_MAX_DEPTH,
  platform: NodeJS.Platform = process.platform,
  byParentSnapshot?: ReadonlyMap<number, readonly number[]> | null
): Promise<number[]> {
  if (!isSignalablePid(rootPid)) return [];
  if (!supportsProcessFdInspection(platform)) return [];

  const byParent = byParentSnapshot !== undefined ? byParentSnapshot : await snapshotProcessParents();
  if (!byParent) return [rootPid];

  const descendants = collectDescendants(rootPid, byParent, {
    maxDepth,
    maxNodes: PROC_WALK_MAX_NODES,
    onTruncated: (root, cap, reason) =>
      console.warn(`[process-fds] descendant walk for ${root} hit the ${cap}-${reason} cap; truncating`),
  });
  return [rootPid, ...descendants];
}

async function readLinuxFdTargets(pid: number): Promise<string[]> {
  const fdDir = `/proc/${pid}/fd`;
  let names: string[];
  try {
    names = await fs.readdir(fdDir);
  } catch {
    return [];
  }
  const targets: string[] = [];
  for (const name of names) {
    try {
      targets.push(await fs.readlink(join(fdDir, name)));
    } catch {
      // FD may have closed
    }
  }
  return targets;
}

async function readDarwinFdTargetsBatch(pids: number[]): Promise<Map<number, string[]>> {
  const valid = pids.filter((p) => isSignalablePid(p));
  if (valid.length === 0) return new Map();
  let stdout = '';
  try {
    const res = await execFileAsync('lsof', ['-Fn', '-w', '-p', valid.join(',')], {
      encoding: 'utf8',
      timeout: 2500,
      maxBuffer: 8 * 1024 * 1024,
    });
    stdout = res.stdout;
  } catch (err) {
    // lsof returns exit code 1 when one of several PIDs has exited, while still printing valid FDs for the rest.
    const maybeStdout = (err as { stdout?: unknown })?.stdout;
    if (typeof maybeStdout === 'string' && maybeStdout.length > 0) {
      stdout = maybeStdout;
    } else {
      return new Map();
    }
  }
  return parseLsofFdOutput(stdout);
}

/** Read open file-path targets for a single PID (Linux `/proc/<pid>/fd` or macOS `lsof`). */
export async function readProcessFdTargets(
  pid: number,
  platform: NodeJS.Platform = process.platform
): Promise<string[]> {
  if (!isSignalablePid(pid)) return [];
  if (platform === 'linux') return readLinuxFdTargets(pid);
  if (platform === 'darwin') {
    const map = await readDarwinFdTargetsBatch([pid]);
    return map.get(pid) ?? [];
  }
  return [];
}

/** Batch-read open file-path targets for a list of PIDs (one `lsof` call on macOS). */
export async function readProcessTreeFdTargets(
  pids: number[],
  platform: NodeJS.Platform = process.platform
): Promise<Map<number, string[]>> {
  const valid = [...new Set(pids.filter((p) => isSignalablePid(p)))];
  if (valid.length === 0) return new Map();
  if (platform === 'darwin') {
    return readDarwinFdTargetsBatch(valid);
  }
  if (platform === 'linux') {
    const out = new Map<number, string[]>();
    for (const pid of valid) {
      const targets = await readLinuxFdTargets(pid);
      if (targets.length > 0) out.set(pid, targets);
    }
    return out;
  }
  return new Map();
}
