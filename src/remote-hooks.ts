/**
 * @fileoverview Hook signals for remote-SSH claude sessions (docs/remote-hooks-plan.md).
 *
 * The pane's own `ssh -t` reverse-forwards a Unix socket from the remote host to the
 * hooks-only listener on the hub (`web/remote-hooks-listener.ts`). Before the launch,
 * a prepare step writes three files under `~/.codeman-remote-hooks/<sessionId>/` on
 * the remote host: `settings.json` (passed to claude as `--settings`), `header` (the
 * per-session token) and `sock` (the socket of the current connection).
 *
 * ⚠️ The instance hook secret never leaves the hub: the remote gets an HMAC of it that
 * is good for one session and only on the hooks socket.
 * ⚠️ Everything secret travels on ssh's STDIN, never on a command line.
 * ⚠️ Every ssh line goes through `buildSshConnectionArgs()`.
 *
 * The builders are pure. The two IO functions (`prepareRemoteHooks`,
 * `pingRemoteHooks`) refuse to open ssh under vitest.
 */

import { exec } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { HOOK_TIMEOUT_SECONDS } from './config/auth-config.js';
import { dataPath } from './config/instance.js';
import { getHookSecret } from './config/hook-secret.js';
import { buildSshConnectionArgs, remoteSshTarget, shellescape, withRemoteTmuxPath } from './remote-hosts.js';
import { runWithRemoteSshLimit } from './remote-ssh-limiter.js';
import type { HookEventType } from './types.js';
import type { SessionRemote } from './types/session.js';

/** Folder on the remote host, under the remote user's home. */
export const REMOTE_HOOKS_DIR = '.codeman-remote-hooks';

/** Header carrying the per-session token from the remote host to the hub listener. */
export const REMOTE_HOOK_TOKEN_HEADER = 'X-Codeman-Remote-Hook-Token';
/** Which session the token is for, so the listener can check it before reading a body. */
export const REMOTE_HOOK_SESSION_HEADER = 'X-Codeman-Remote-Session';

/** `sockaddr_un.sun_path` is 104 bytes on macOS, 108 on Linux, NUL included. */
const MAX_UNIX_SOCKET_PATH_BYTES = 100;

/** Waiting for an ssh slot: past this the session launches without hooks. */
const PREPARE_SLOT_WAIT_MS = 15_000;
/** Bound on the whole prepare round trip (ssh's own ConnectTimeout is 10 s). */
const PREPARE_TIMEOUT_MS = 15_000;
const PING_TIMEOUT_MS = 15_000;

/** Ids that may be interpolated into the remote script and its paths. */
const SAFE_ID = /^[A-Za-z0-9-]{8,64}$/;

/** A per-session token: valid for this session only, stable across hub restarts. */
export function remoteHookToken(sessionId: string, secret: string): string {
  return createHmac('sha256', secret).update(`remote-hook:${sessionId}`).digest('hex');
}

/** True when a path can be one side of an `ssh -R <remote>:<local>` socket forward. */
export function isForwardableSocketPath(path: string): boolean {
  // ssh splits -R on ':' and expands '%' tokens and '${VAR}' inside socket paths.
  return path.startsWith('/') && !/[:%$]/.test(path) && Buffer.byteLength(path, 'utf-8') <= MAX_UNIX_SOCKET_PATH_BYTES;
}

/** Where the hub's hooks-only listener binds. */
export function remoteHooksLocalSocketPath(): string {
  return dataPath('remote-hooks.sock');
}

/** Set by the listener once it is bound; null means no session may be armed. */
let listeningSocketPath: string | null = null;

export function setRemoteHooksListening(path: string | null): void {
  listeningSocketPath = path;
}

export function getRemoteHooksListening(): string | null {
  return listeningSocketPath;
}

/**
 * The hooks block for a remote claude, the signal-carrying subset of
 * `generateHooksConfig()`. The background-wake and subagent-stop scripts are left
 * out, as are the team events.
 *
 * `$HOME` is expanded by the remote shell that runs the hook. `-o /dev/null` on every
 * event: UserPromptSubmit stdout is injected into the model's context. The token goes
 * in with `-H @file`, so it is not visible in the remote `ps`.
 */
export function generateRemoteHooksConfig(sessionId: string): { hooks: Record<string, unknown[]> } {
  const dir = `"$HOME/${REMOTE_HOOKS_DIR}/${sessionId}`;
  const command = (event: HookEventType) =>
    `HOOK_DATA=$(cat 2>/dev/null || echo '{}'); ` +
    `printf '{"event":"${event}","sessionId":"${sessionId}","data":%s}' "$HOOK_DATA" | ` +
    `curl -s -o /dev/null --max-time 5 --unix-socket "$(cat ${dir}/sock")" -X POST http://localhost/api/hook-event ` +
    `-H 'Content-Type: application/json' -H @${dir}/header" --data-binary @- 2>/dev/null || true`;
  const hook = (event: HookEventType) => ({
    hooks: [{ type: 'command', command: command(event), timeout: HOOK_TIMEOUT_SECONDS }],
  });
  const notification = (event: HookEventType) => ({ matcher: event, ...hook(event) });

  return {
    hooks: {
      Notification: [
        notification('idle_prompt'),
        notification('permission_prompt'),
        notification('elicitation_dialog'),
        notification('elicitation_complete'),
        notification('elicitation_response'),
      ],
      Stop: [hook('stop')],
      UserPromptSubmit: [hook('prompt_submitted')],
    },
  };
}

/**
 * The script the prepare step pipes into `/bin/sh -s` on the remote host. Its last
 * line of output is `codeman-hooks:<verdict>`:
 *
 * - `ok <absolute home>`: files written.
 * - `unhooked`: the remote tmux session is already running a claude that was started
 *   without our `--settings`, so nothing would ever post. `new-session -A` ignores the
 *   command on reattach, which is why the running pane is asked.
 * - `no-curl`, `bad-home`: the host cannot run the hooks.
 */
export function buildRemoteHooksPrepareScript(options: {
  sessionId: string;
  token: string;
  nonce: string;
  tmuxSocket: string;
  tmuxSessionName: string;
}): string {
  const { sessionId, token, nonce, tmuxSocket, tmuxSessionName } = options;
  if (!SAFE_ID.test(sessionId)) throw new Error('unsafe session id for remote hooks');
  const short = sessionId.slice(0, 8);
  const tmux = `tmux -L ${tmuxSocket}`;
  const settings = JSON.stringify(generateRemoteHooksConfig(sessionId), null, 2);
  return [
    'set -eu',
    'umask 077',
    withRemoteTmuxPath(':'),
    // A ':' would split the -R argument; a quote or newline would break the files below.
    `case "$HOME" in /*) ;; *) echo codeman-hooks:bad-home; exit 0 ;; esac`,
    `case "$HOME" in *:*) echo codeman-hooks:bad-home; exit 0 ;; esac`,
    'command -v curl >/dev/null 2>&1 || { echo codeman-hooks:no-curl; exit 0; }',
    `base="$HOME/${REMOTE_HOOKS_DIR}"`,
    `dir="$base/${sessionId}"`,
    `if ${tmux} has-session -t '=${tmuxSessionName}' 2>/dev/null; then`,
    `  case "$(${tmux} list-panes -t '=${tmuxSessionName}:' -F '#{pane_start_command}' 2>/dev/null)" in`,
    `    *${REMOTE_HOOKS_DIR}/${sessionId}/settings.json*) ;;`,
    '    *) echo codeman-hooks:unhooked; exit 0 ;;',
    '  esac',
    'fi',
    'mkdir -p "$dir" "$base/s"',
    'chmod 700 "$base" "$dir" "$base/s"',
    // A fresh socket name per connect: sshd does not unlink a stale one by default.
    `rm -f "$base/s/${short}-"*.sock`,
    `printf '%s' "$base/s/${short}-${nonce}.sock" > "$dir/sock"`,
    `cat > "$dir/header" <<'CODEMAN_EOF'`,
    `${REMOTE_HOOK_SESSION_HEADER}: ${sessionId}`,
    `${REMOTE_HOOK_TOKEN_HEADER}: ${token}`,
    'CODEMAN_EOF',
    `cat > "$dir/settings.json" <<'CODEMAN_EOF'`,
    settings,
    'CODEMAN_EOF',
    'echo "codeman-hooks:ok $HOME"',
    '',
  ].join('\n');
}

export type RemoteHooksVerdict = { ok: true; home: string } | { ok: false; reason: string };

/** Read the verdict line. A login banner or rc noise before it is ignored. */
export function parseRemoteHooksVerdict(stdout: string): RemoteHooksVerdict {
  const line = stdout
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('codeman-hooks:'))
    .pop();
  if (!line) return { ok: false, reason: 'no answer from the remote host' };
  const rest = line.slice('codeman-hooks:'.length);
  if (rest.startsWith('ok /')) return { ok: true, home: rest.slice(3) };
  if (rest === 'unhooked') return { ok: false, reason: 'the running remote agent was started without hooks' };
  if (rest === 'no-curl') return { ok: false, reason: 'curl is not installed on the remote host' };
  if (rest === 'bad-home') return { ok: false, reason: 'the remote home folder cannot hold a forwarded socket' };
  // Text from the remote host, on its way to the log: no control characters.
  return { ok: false, reason: `unexpected answer: ${rest.slice(0, 80).replace(/[^\x20-\x7e]/g, '?')}` };
}

/** What the launch needs: the two ends of the forward and the settings file. */
export interface RemoteHooksLaunch {
  remoteSocket: string;
  localSocket: string;
  settingsPath: string;
}

/**
 * `exec ssh host '/bin/sh -s'`, with the script to follow on stdin. `exec` so a timeout
 * reaches ssh itself and not only the local shell (as in remote-files.ts).
 */
export function buildRemoteShellStdinCommand(remote: SessionRemote): string {
  const [ssh, ...connectionArgs] = buildSshConnectionArgs(remote);
  return ['exec', ssh, ...connectionArgs, remoteSshTarget(remote), shellescape('/bin/sh -s')].join(' ');
}

function runRemoteScript(remote: SessionRemote, script: string, timeoutMs: number): Promise<string> {
  // Under vitest no real ssh connection may be opened (as in remote-files.ts).
  if (process.env.VITEST) return Promise.reject(new Error('remote ssh is disabled under test'));
  return new Promise((resolve, reject) => {
    const child = exec(buildRemoteShellStdinCommand(remote), { timeout: timeoutMs }, (err, stdout) =>
      err ? reject(err) : resolve(stdout)
    );
    // ssh that dies before reading stdin raises EPIPE here; the callback has the real error.
    child.stdin?.on('error', () => {});
    child.stdin?.end(script);
  });
}

/**
 * Write the hook files on the remote host and return what the launch needs, or the
 * reason this launch goes without hooks. Never throws: a session is never lost to
 * its hooks.
 */
export async function prepareRemoteHooks(options: {
  remote: SessionRemote;
  sessionId: string;
  tmuxSocket: string;
  tmuxSessionName: string;
}): Promise<{ launch: RemoteHooksLaunch } | { reason: string }> {
  const { remote, sessionId, tmuxSocket, tmuxSessionName } = options;
  const localSocket = getRemoteHooksListening();
  if (!localSocket) return { reason: 'the hooks listener is not running' };
  try {
    const nonce = randomBytes(4).toString('hex');
    const script = buildRemoteHooksPrepareScript({
      sessionId,
      token: remoteHookToken(sessionId, getHookSecret()),
      nonce,
      tmuxSocket,
      tmuxSessionName,
    });
    const stdout = await runWithRemoteSshLimit(() => runRemoteScript(remote, script, PREPARE_TIMEOUT_MS), {
      maxWaitMs: PREPARE_SLOT_WAIT_MS,
    });
    const verdict = parseRemoteHooksVerdict(stdout);
    if (!verdict.ok) return { reason: verdict.reason };
    const base = `${verdict.home.replace(/\/+$/, '')}/${REMOTE_HOOKS_DIR}`;
    const remoteSocket = `${base}/s/${sessionId.slice(0, 8)}-${nonce}.sock`;
    if (!isForwardableSocketPath(remoteSocket)) return { reason: 'the remote socket path is too long' };
    return { launch: { remoteSocket, localSocket, settingsPath: `${base}/${sessionId}/settings.json` } };
  } catch (err) {
    return { reason: err instanceof Error ? err.message.split('\n')[0] : String(err) };
  }
}

/**
 * One `curl .../ping` from the remote host through the forward, with the same header
 * file the hooks send: it fails for a refused forward and for a curl too old to read
 * `-H @file` (before 7.55) alike.
 */
export function buildRemoteHooksPingScript(sessionId: string): string {
  if (!SAFE_ID.test(sessionId)) throw new Error('unsafe session id for remote hooks');
  const dir = `"$HOME/${REMOTE_HOOKS_DIR}/${sessionId}`;
  return [
    withRemoteTmuxPath(':'),
    `curl -s --max-time 5 --unix-socket "$(cat ${dir}/sock")" -H @${dir}/header" http://localhost/ping`,
    '',
  ].join('\n');
}

/** True when the remote host reaches the hub listener through this session's forward. */
export async function pingRemoteHooks(remote: SessionRemote, sessionId: string): Promise<boolean> {
  try {
    const stdout = await runWithRemoteSshLimit(
      () => runRemoteScript(remote, buildRemoteHooksPingScript(sessionId), PING_TIMEOUT_MS),
      { maxWaitMs: PREPARE_SLOT_WAIT_MS }
    );
    return stdout.includes('codeman-hooks-pong');
  } catch {
    return false;
  }
}

/** Shell that removes a session's files on the remote host (run with the kill). */
export function buildRemoteHooksCleanupCommand(sessionId: string): string | null {
  if (!SAFE_ID.test(sessionId)) return null;
  return (
    `rm -rf "$HOME/${REMOTE_HOOKS_DIR}/${sessionId}"; ` +
    `rm -f "$HOME/${REMOTE_HOOKS_DIR}/s/${sessionId.slice(0, 8)}-"*.sock`
  );
}
