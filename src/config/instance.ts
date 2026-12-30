/**
 * @fileoverview Per-instance isolation: data directory + tmux socket.
 *
 * Codeman keeps all runtime state under `~/.codeman` and runs its tmux sessions
 * on a dedicated socket (`tmux -L codeman`). Both are PROCESS-WIDE and SHARED by
 * every Codeman instance on the machine — so a second instance pointed at the
 * same socket will discover and attach to the first instance's live sessions,
 * and two instances sharing `~/.codeman/state.json` will clobber each other.
 *
 * To let a beta build coexist with a production one, this module derives both
 * the data dir and the tmux socket from a single "instance" name:
 *   - default (unset/empty) → `~/.codeman`      + `tmux -L codeman`        (prod layout)
 *   - `CODEMAN_INSTANCE=beta` → `~/.codeman-beta` + `tmux -L codeman-beta`
 *   - `CODEMAN_INSTANCE=foo`  → `~/.codeman-foo`  + `tmux -L codeman-foo`
 *
 * The DEFAULT is the production layout so this is safe to ship to master: an
 * existing install keeps reading `~/.codeman`. To run a beta ALONGSIDE prod,
 * launch it with `CODEMAN_INSTANCE=beta` (and a distinct port, see below) —
 * `scripts/run-beta.sh` does both. The port is unrelated to the instance and is
 * set separately via `--port` / `CODEMAN_PORT` (see `src/cli.ts`).
 *
 * Individual overrides still win: `CODEMAN_DATA_DIR` (absolute data dir) and
 * `CODEMAN_TMUX_SOCKET` (socket name, validated in tmux-manager), except a socket a
 * named instance merely inherited from another Codeman's pane.
 */

import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { mkdirSync } from 'node:fs';

/**
 * Instance name. Empty string (the default) = production layout (`~/.codeman`,
 * `-L codeman`), so this is safe on master and existing installs are untouched.
 * Set `CODEMAN_INSTANCE=beta` (e.g. via `scripts/run-beta.sh`) to run an
 * isolated beta alongside prod.
 */
export const CODEMAN_INSTANCE = process.env.CODEMAN_INSTANCE ?? '';

const INSTANCE_SUFFIX = CODEMAN_INSTANCE ? `-${CODEMAN_INSTANCE}` : '';

/** Default tmux socket for this instance. `CODEMAN_TMUX_SOCKET` still overrides. */
export const DEFAULT_TMUX_SOCKET = `codeman${INSTANCE_SUFFIX}`;

/** Characters tmux accepts in a `-L` socket name. */
export const SAFE_TMUX_SOCKET_PATTERN = /^[a-zA-Z0-9_.-]+$/;

/**
 * The tmux socket of the pane this process was started in. Read at load: `src/index.ts`
 * deletes TMUX in web mode, after its imports have run.
 */
const STARTED_IN_SOCKET = process.env.TMUX ? basename(process.env.TMUX.split(',')[0]) : undefined;

/**
 * The tmux sockets of the pane this process was started in, when that pane belongs to
 * ANOTHER Codeman; empty otherwise.
 *
 * A pane does not export `CODEMAN_TMUX_SOCKET`, but it inherits the variable when the
 * server that owns it had it set, and a server started there would then attach to that
 * server's live sessions. The owner is told by the data folder its hook secret lives in. A
 * socket is the pane's own when `TMUX` names it or when it is that data folder's default;
 * anything else was chosen explicitly.
 *
 * Known limit: an owner that runs with `CODEMAN_DATA_DIR` as well can pass that on too. A
 * named instance started in its pane then resolves to the owner's data folder and reads as
 * the owner; the environment alone cannot tell the two apart.
 */
function foreignPaneSockets(): string[] {
  const secretFile = process.env.CODEMAN_HOOK_SECRET_FILE;
  if (process.env.CODEMAN_MUX !== '1' || !secretFile) return [];
  const ownerDir = dirname(resolve(secretFile));
  if (ownerDir === resolve(getDataDir())) return [];
  const sockets = [basename(ownerDir).replace(/^\./, '')];
  if (STARTED_IN_SOCKET) sockets.push(STARTED_IN_SOCKET);
  return sockets;
}

/**
 * This instance's tmux socket: the `CODEMAN_TMUX_SOCKET` override when it is a
 * safe name, else the instance default. A named instance ignores an override it only
 * inherited from another Codeman's pane (`foreignPaneSockets()`). Every process that
 * runs `tmux -L` has to resolve it through here (the server via TmuxManager, the TUI
 * for its degraded-mode listing), or a beta instance ends up driving prod's sessions.
 */
export function resolveTmuxSocketName(): string {
  const raw = process.env.CODEMAN_TMUX_SOCKET;
  if (raw === undefined || !SAFE_TMUX_SOCKET_PATTERN.test(raw)) return DEFAULT_TMUX_SOCKET;
  if (CODEMAN_INSTANCE && foreignPaneSockets().includes(raw)) return DEFAULT_TMUX_SOCKET;
  return raw;
}

/**
 * Why a server must not start here, or null: it has its own data folder, but its socket
 * is the one of the Codeman whose pane it was started in.
 */
export function foreignSocketRefusal(): string | null {
  const socket = resolveTmuxSocketName();
  if (!foreignPaneSockets().includes(socket)) return null;
  return [
    `This shell belongs to another Codeman, and a server started here would use its tmux socket (${socket}).`,
    "  It would attach to that Codeman's live sessions. Give the new server a name and port of its own:",
    '    CODEMAN_INSTANCE=test codeman web --port 5001',
  ].join('\n');
}

/**
 * Whether this instance may refresh, on its own, config that every Codeman on the
 * machine shares. Asked by the automatic refresh of `~/.claude/skills/codeman` only
 * (`refreshUserAgentSkill()`), so a beta does not overwrite production's global skill
 * copy; what a user runs by hand (`codeman skill install`, MCP server sync) still writes.
 * `CODEMAN_SHARED_CONFIG=1` hands ownership to a named instance explicitly. An instance
 * kept apart by `CODEMAN_DATA_DIR` and `CODEMAN_TMUX_SOCKET` alone has no name and still
 * counts as the owner.
 */
export function ownsSharedConfig(): boolean {
  return !CODEMAN_INSTANCE || process.env.CODEMAN_SHARED_CONFIG === '1';
}

let _ensured = false;

/**
 * Absolute path to this instance's data directory (created on first use). All
 * persisted state (`state.json`, `mux-sessions.json`, settings, push keys,
 * lifecycle log, screenshots, certs, …) lives here.
 */
export function getDataDir(): string {
  const dir = process.env.CODEMAN_DATA_DIR || join(homedir(), `.codeman${INSTANCE_SUFFIX}`);
  if (!_ensured) {
    try {
      mkdirSync(dir, { recursive: true });
      _ensured = true;
    } catch {
      /* best-effort; individual writers also mkdir as needed */
    }
  }
  return dir;
}

/** Join one or more segments onto this instance's data directory. */
export function dataPath(...segments: string[]): string {
  return join(getDataDir(), ...segments);
}
