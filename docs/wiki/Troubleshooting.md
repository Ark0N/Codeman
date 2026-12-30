# Troubleshooting

Symptom first. Find the line that matches what you are seeing.

Before anything else, check what version you are on and whether the problem is already
fixed:

```bash
codeman --version
codeman doctor
```

## Installing and starting

### `Failed to start claude: error: posix_spawnp failed` on macOS

node-pty ships its macOS `spawn-helper` without the executable bit, and macOS launches
every PTY through it. Codeman detects this and repairs it on the first failure, so updating
usually fixes it outright. To repair by hand on a clone install:

```bash
npm run fix:node-pty
```

It is a `chmod`, not a rebuild, so it does not need Xcode command line tools. The helper
lives in `prebuilds/darwin-<arch>/`, not `build/Release/`, which does not exist on macOS.
Linux never sees this.

### `tmux: command not found`

The installer asks before installing packages and remembers a declined answer. Install tmux
and start again. There is no tmux-free mode: sessions live in tmux.

### The port is already in use

```bash
codeman web --port 8080     # or set CODEMAN_PORT
```

If you believe nothing is on 3000, check for a Codeman you already started:

```bash
codeman web --status
```

### The terminal area is blank, and the console mentions a missing vendor file

Clone installs build the vendored xterm addon bundles in `postinstall`. If `npm install`
was interrupted or run with `--ignore-scripts`, those bundles are missing:

```bash
npm install
```

They are intentionally not committed to the repository.

### `Case path not found` when clicking Run

The case points at a directory that no longer exists, usually because it was deleted or
moved outside Codeman. Re-link the case, or create it again.

### The server starts but nothing is reachable

That is the default behaviour, not a failure. Codeman binds `127.0.0.1`. See
[Remote Access](Remote-Access).

### Word or PowerPoint files never show a preview

Previews of `.docx` and `.pptx` files are converted to PDF by LibreOffice, and LibreOffice
exits as if it succeeded even when it cannot convert anything. Run `codeman doctor`, or the
check in Settings > System > Diagnostics: both convert a small text document to PDF with
Writer, using the same LibreOffice binary previews use (`libreoffice`, then `soffice`, the
first one on the `PATH`). If no PDF comes out, the LibreOffice row is an error carrying
LibreOffice's own message (in the terminal it reads `not usable`, with the message on a
`problem:` line). A version number alone does not mean conversions work. `codeman doctor`
typed in a login shell searches that shell's `PATH`, which can differ from the one a systemd
or launchd service runs with, so the Diagnostics button is the authoritative check for the
binary previews actually use. Reinstall LibreOffice, or make sure the first `libreoffice` or
`soffice` on the server's `PATH` is a working one.

## Reaching the interface

### The dashboard will not load from another device

Check, in order: the bind (loopback by default), a firewall, and then
[Remote Access](Remote-Access) for a supported way to expose it.

### `403 host not allowed`

The Host header is not in the allowlist, which is the DNS-rebinding guard doing its job. Add
your domain:

```bash
CODEMAN_ALLOWED_HOSTS='codeman.example.com,.internal.example.com'
```

A leading dot matches subdomains.

### The page loads but the terminal never connects

The terminal is a WebSocket. Behind a reverse proxy, the upgrade must be forwarded. The
upgrade also runs the Host and Origin checks and closes with code `4003` when they fail.

### The UI looks stale after updating

The app shell is cached by a service worker, and static assets are served with a long cache
lifetime. `index.html` is not cached, and every asset reference is version-stamped, so a
normal reload picks up a new build.

Two exceptions worth knowing:

- **iOS Safari** can keep serving old JavaScript until the tab is fully closed, not just
  reloaded. Close the tab and reopen it.
- If you edit files in dev, changes to `index.html` need a server restart. Changes to `.js`
  and `.css` do not.

### A full-screen "cannot reach the server" overlay appears

The server is genuinely unreachable, or the connection dropped. Codeman waits about 2.5
seconds before showing it, so a quick restart does not flash it. Retry re-arms both the
event stream and the terminal socket.

## Sessions

### A session shows idle while it is clearly working

Update. Claude redraws its prompt roughly once a second throughout a turn, and older idle
detection treated that as the end of the turn, flipping working sessions to idle a couple of
seconds in. Current versions confirm against the actual screen before believing it.

### A session is stuck showing busy

For Grok Build the busy and idle status is unreliable: it exposes no hooks and declares no
working line, so after launch Codeman has only generic cues to go on (Claude's `❯` prompt
marker, a braille spinner glyph), which it may not draw. Codex, OpenCode, Gemini CLI, Pi,
OMP and Antigravity get the same screen check Claude does, so a session of theirs that has
genuinely gone quiet will settle. An Antigravity session waiting on a shell-command approval
("Run this command?") shows busy until you answer it: `agy` draws nothing Codeman reads as
"at rest" while that list is up. If a session never settles, interrupt it (`Ctrl+C` with
nothing selected).

### The agent asks about bypass permissions every time

That prompt comes from Claude Code, not Codeman. Codeman's default is to start with
permission prompts skipped, which is what the security model is built around. If you would
rather it prompted, change **App Settings → Agents & CLIs → Claude → Startup Mode**.

### Claude asks for permission although Startup Mode skips the prompts (Codeman runs as root)

When the Codeman server itself runs as root (common on a VPS and in an LXC container),
Claude sessions start without the permission bypass and ask before they act. Claude Code
refuses `--dangerously-skip-permissions` under root and exits, which on older versions left
every Claude tab with a dead pane (`--dangerously-skip-permissions cannot be used with
root/sudo privileges for security reasons`). Codeman now leaves the flag out there and writes
one line to the server log for each such launch; the other startup modes are passed through
unchanged. Run Codeman as a normal user to get the default back.

If the machine is a disposable sandbox you are content to give the agent root on, you can
instead put `IS_SANDBOX=1` in the server's own environment, and Claude Code then accepts the
flag under root, so Codeman keeps your Startup Mode for new and restarted sessions. With
systemd, add it in a drop-in rather than editing the unit: run `systemctl --user edit
codeman-web` (or `systemctl edit codeman-web` for a system unit), add `[Service]` and
`Environment=IS_SANDBOX=1`, then restart the service. The server log says once at start that
it is honouring the variable. Codeman reads it only from the server's environment (a
per-session environment override cannot set it) and only the exact value `1` counts. Think
twice in an LXC container: root in a privileged container is root on the host, and the
variable trades every permission prompt for your word that the box is expendable.

A session in a Docker case or on a remote host runs under the account on that side, so none of
this applies to it.

### My settings were reset, or a CLI I enabled is gone

Something rewrote a file in `~/.codeman/` (a hand edit, a restart that loaded a bad file, a
test run pointed at the real data directory). If [Config Backups](Config-Backups) was on,
which is the default, you have copies:

1. Open **Settings → System → Config backups** and pick the newest backup from before the
   change. The list shows when each was made and what it holds.
2. **Restore** it, reload the page, and restart Codeman if the response's `restartRequired`
   list is not empty.

A reset `settings.json` also drops the backup folder setting. If you use a custom folder, enter
it again and save before looking for the list; until then the list shows the default folder.
After a reinstall of the data directory the old backups are unlisted because the instance has a
new id; see [Config Backups](Config-Backups) for how to make them visible again.

A backup is never dated earlier than the newest one, so if the clock was once set to a far
future date, every later backup keeps that date. Delete the future-dated backup folder to
return to normal dating.

Without the UI: the backups are plain folders in `~/.codeman/backups/config/`
(`cfg-YYYYMMDD-HHMMSS`); copy the file you need back over the one in `~/.codeman/`.

Not covered: `state.json` (cron jobs and respawn presets live there). A backup only exists
from the moment the feature first ran, so a reset that happened before that cannot be undone.

### Sessions vanished after a reboot

Expected. tmux does not survive a reboot, so the sessions are gone. Conversations are not:
Claude transcripts persist, so the welcome screen's **Resume Conversation** list can pick
them back up.

### A session restarts, then refuses to restart again

That is the PTY-exit circuit breaker. Repeated rapid PTY exits trip it, and it blocks
automatic restarts so a broken configuration does not spin forever. Reset it explicitly from
the session's controls. Reattaching does not clear it, deliberately.

### Typed prompts are silently ignored after restoring a tab

Update. A browser whose input sequence counter fell behind the server's (a restored tab,
cleared site data) used to have every prompt deduplicated away. Since 1.29.0 the duplicate
acknowledgement carries the watermark and the client re-sends.

### Sessions I did not create appeared, or my session resized itself

Two Codeman servers are running against the same data directory and tmux socket. The second
one discovers and attaches the first one's sessions. Give each instance its own scope:

```bash
CODEMAN_INSTANCE=beta CODEMAN_PORT=5000 codeman web
```

Codeman refuses to start a second server on one data directory for exactly this reason, however
it is started and on whatever port. If you see this anyway, the two servers have different data
directories but one tmux socket, or the lock could not be taken (the next section).

### `Codeman is already running on ...`

Another server holds this data directory; the message names its process id and address. Stop
that one, or give the new one its own scope with `CODEMAN_INSTANCE` as above. A server that is
still shutting down is waited for, up to 12 seconds.

### `could not check for another server ...`

The server started, but without the lock that keeps a second one off its data directory:

- `server-lock.sqlite is damaged`: stop Codeman, delete the file the message names, and start it
  again.
- `No such built-in module: node:sqlite`: Node.js 22.0 to 22.12 does not offer it. Update to
  22.13 or newer.
- `does not support file locks`: the data directory is on a filesystem without them, such as some
  network mounts. Codeman runs, but make sure yourself that only one server uses the directory.

### `Context size has been exceeded` from a local llama.cpp model

Sessions pointed at a llama.cpp or llama-swap endpoint (see [Custom Model
Endpoints](Custom-Model-Endpoints)) fail with `500 Context size has been exceeded`, usually
when Claude Code runs subagents, or an agent fails with `Prompt is too long` while the main
session carries on. The server runs several parallel slots that share one pool of context,
and every Claude Code request carries about 40K tokens of its own system prompt and tools, so
a few concurrent requests use the pool up. Start the model with a single slot by adding
`--parallel 1` to its launch command, or give it a context large enough that each slot holds
40K tokens. Check the current count with `GET /props` on the server (on llama-swap,
`GET /props?model=<id>` for a loaded model): `total_slots` is the number of slots. `n_ctx` is the
shared context only when the slot count is automatic; with an explicit `--parallel N` it is the
size of each slot.

## The terminal

### I cannot scroll back through history

Scrollback behaviour depends on the CLI, and Codeman adjusts what it strips per mode.
Things to try:

- `Shift+Wheel` always scrolls the local buffer, whatever else is going on.
- On Claude sessions running fullscreen (recent CLI with mouse tracking on), the wheel is
  forwarded into Claude's own transcript, so it scrolls the conversation rather than the
  terminal buffer. That is intended. Claude's default inline view scrolls locally; turn
  fullscreen on with `CLAUDE_CODE_NO_FLICKER=1` or `"tui": "fullscreen"` in
  `~/.claude/settings.json`.
- Scrolling to the very top pulls the full tmux scrollback again on demand.

### The wheel does nothing in a Codex session

Codex with mouse tracking on gets the wheel forwarded like fullscreen Claude; otherwise
it pages its transcript or scrolls locally, while `Shift+Wheel` always uses local scrollback.

### The wheel does nothing in a pi session

Fullscreen pi, the default since pi 1.0.0, scrolls its own transcript, so the wheel is
forwarded to it while it has mouse tracking on. If the wheel does nothing, turn off
**Wheel Scrolls Local History**: that setting keeps the wheel on a local buffer pi leaves
empty, and pi has no paging fallback. `PageUp` and `PageDown` on a keyboard still reach pi.

Codeman strips pi's mouse enables, so a drag selects text in the browser rather than using
pi's own selection or scrollbar drag. With `tuiMode: regular` pi is inline and the wheel
scrolls local history.

### Selected text is invisible on a light skin

Update. Every skin named its selection colour under a key xterm renamed in v5, so the four
light skins painted white at 30% over near-white. Fixed in 1.29.0.

### `Ctrl+Z` suspended my agent

Update. Since 1.28.0 `Ctrl+Z` is swallowed in agent sessions, so a running CLI cannot be
stopped by job control. Shell sessions keep it.

### `Ctrl+C` copies when I wanted to interrupt

With a selection, `Ctrl+C` copies. With no selection, it interrupts. Clear the selection
first, or use the **Stop** button. `Ctrl+Shift+C` always copies and never interrupts.

### I typed a prompt but nothing was sent

On touch devices, keystrokes are painted locally and flushed when you press Enter, so text
on screen has not necessarily reached the agent yet. Press Enter, or the phone toolbar's
**Enter** button.

If you are sending input over the API instead, your payload must end with `\r` or no Enter
is ever sent. The request still succeeds and the text sits unsubmitted in the composer. See
[Driving Codeman From An Agent](Driving-Codeman-From-An-Agent).

### Persian, Arabic or Hebrew looks wrong in the terminal

The terminal is xterm.js, which does not support right-to-left text yet
([xtermjs/xterm.js#701](https://github.com/xtermjs/xterm.js/issues/701)). It puts each
character in its own cell from left to right, so a sentence comes out reversed, and the
default WebGL renderer also draws the letters unjoined. Codeman cannot fix that without
replacing the terminal.

Read the answer in **Last Response** instead, where it lays out right to left, or open a
Markdown file in the [File Viewer](Working-With-Files). On desktop, turning off **WebGL
Renderer** in **App Settings → Terminal & Input** and reloading joins the letters, so each
word reads correctly, but the words of a sentence still run left to right. Phones already
use that renderer.

## Mobile

### The keyboard covers the terminal, or scroll position jumps

Update first; several rounds of fixes have gone into keyboard resize and scroll restoration.

### I cannot reach the rightmost tabs

The strip scrolls horizontally on phones and the active tab is scrolled into view
automatically. Swipe the strip itself. If a background render snaps you back, update.

### The space key does nothing on Android

A long-standing Android keyboard bug, fixed some time ago. Update.

### The keyboard will not close

Tap outside the terminal, or tap twice on inert terminal content. Tapping a control does not
dismiss it, by design.

## Agents and CLIs

### A CLI is installed but Codeman does not offer it

Codeman resolves binaries from the environment the **server** runs in.

```bash
codeman doctor
```

If doctor finds a CLI that the service cannot resolve, such as one installed under a
non-default Node version, it prints a `problem:` line with the installed path and an `install:`
line. When doctor cannot determine the service environment, it reports what it can find
from its own environment.

If it runs as a service, launchd gives the job a minimal PATH. `codeman service install`
bakes your PATH into the unit; a hand-written plist does not. Restart the server after
installing a new CLI.

### Hooks stopped working after switching to HTTPS

Hook callbacks have to accept the self-signed certificate. Recent versions self-heal
existing cases; if yours predates that, recreate the case so its hooks are rewritten.

### The model or effort I chose is not being used

Both are **soft defaults**, on purpose. The model is written into the case's
`.claude/settings.local.json` and effort is passed on the command line at start, so `/model`
and `/effort` inside the session override them at any time. Effort is deliberately never
passed as an environment variable, because that hard-locks it.

### Tab alerts and approvals never fire in one of my repos

That case is missing its hooks block. Recreating the case rewrites it.

## Docker and remote

### Docker sessions do not detect idle

On a loopback-only bind, a container cannot reach `127.0.0.1` on the host, so in-container
hooks have nothing to call. Set `CODEMAN_DOCKER_BRIDGE_HOOKS=1` to open a hooks-only
listener on the docker bridge gateway. Without it, idle detection falls back to output
watching.

### A rebuilt agent image still has old CLI versions

Always rebuild with `--no-cache`:

```bash
node scripts/build-agent-image.mjs --no-cache
```

A plain rebuild reuses the cached `npm install -g` layer and keeps the CLIs frozen at their
original versions while reporting success.

### Every file in a remote case says "File not found"

Update. Before 1.29.0 the file routes resolved every path on the Codeman host, so in a
remote case every click failed while the file plainly existed on the other machine. Reads
now go over ssh; see [Working With Files](Working-With-Files). Editing and Office previews
stay unavailable remotely and say so with a 400.

### Compose: the server crash-loops with `EACCES` on first start

Start the stack with `bash docker/Start-Codeman.sh` rather than a plain `docker compose up`,
and update: since 1.29.0 the entrypoint corrects a root-owned bind mount before dropping
privileges. See [Running As A Service](Running-As-A-Service).

### Compose: `CODEMAN_PASSWORD is still the example value "changeme"`

`Start-Codeman.sh` and `Update-Codeman.sh` refuse that password before they build or stop
anything, because the container publishes its port on every interface and holds the Docker
socket, so whoever signs in controls Docker on the host. Set a real password in `docker/.env`
and run the script again.

### Compose: `Codeman did not come up`, or no answer after 180 seconds

`Start-Codeman.sh` waits for the server after `up -d`. `did not come up` means the container
exited, restarted or went unhealthy, and the script prints its last log lines. `has not
answered after 180 seconds` means it is still running but silent, so on a slow host it may
just need longer: follow it with `docker compose logs -f codeman` from `docker/`. Either way
the script exits 1, and `--no-wait` skips the wait for scripts that check on their own.

### A remote SSH session dropped and did not come back

A bounded-backoff watcher reattaches dropped sessions, and it is on by default. Intentional
kills are never revived, and neither is a clean exit inside the pane (Ctrl-D, `exit`): only
a transport drop is reconnected. Check the host is reachable and that the remote tmux server
is still running.

## Gathering diagnostics

```bash
codeman doctor                                # dependency check
curl -s localhost:3000/api/status | jq        # full app state
tmux -L codeman list-sessions                 # what tmux thinks is alive
journalctl --user -u codeman-web -f           # service logs (Linux)
tail -f ~/.codeman/web.log                    # detached mode logs
```

On an HTTPS install, add `-k` to the curl commands and use the `https://` URL.

## Filing a good bug report

Open an [issue](https://github.com/Ark0N/Codeman/issues) with:

- OS and version.
- Install method: installer (with or without git), npm, or git clone.
- `codeman --version`.
- Browser and version, if the problem is in the UI.
- Which CLI the session was running, and its version.
- What you did, what happened, what you expected.

Reports usually get a response within a day, and every release credits its reporters by
name.

Questions and setup help fit better in
[Discussions](https://github.com/Ark0N/Codeman/discussions). Security problems never go in a
public issue; see
[SECURITY.md](https://github.com/Ark0N/Codeman/blob/master/.github/SECURITY.md).
