# The Dashboard

What the interface is telling you, and which parts of it are hidden until you turn them on.

Most of Codeman's UI is **opt-in**. A stock install shows a deliberately small header, and a
feature you read about here may simply not be on screen yet. Where that is the case, this
page says so and names the setting.

![Codeman dashboard](https://raw.githubusercontent.com/Ark0N/Codeman/master/docs/images/codeman-tour-20261010.png)

## Layout

| Region             | What lives there                                                                       |
| ------------------ | -------------------------------------------------------------------------------------- |
| **Header, left**   | The "C" logo (goes home) and the session list, unless you moved it to the sidebar.       |
| **Header, right**  | Status chips and panel buttons, most of them off by default.                            |
| **Center**         | The terminal for the active session, or the home screen when nothing is selected.        |
| **Bottom toolbar** | Run, Stop, Run Shell, the case picker, and the instance counter.                         |
| **Overlays**       | Panels and modals: Respawn, Cron, Subagents, File Viewer, Settings.                      |

## Session list layout

The session list lives in the header as a horizontal strip by default. With a lot of
sessions open that strip stops being scannable, so **App Settings → Appearance → Tabs →
Session List Layout** can move it into a vertical sidebar on the left instead, and
**Tab Orientation** can turn the strip itself into a vertical rail.

| Layout               | Behaviour                                                                       |
| -------------------- | --------------------------------------------------------------------------------- |
| **Header tab strip** | The default. One list in tab order unless you pick another [Tab layout](#tab-layouts); it scrolls sideways on a phone. |
| **Left sidebar**     | A vertical list with a filter box and a live session count. `Alt+B` collapses it to a narrow rail that keeps the status dots and task badges visible. On a phone it is an off-canvas drawer rather than a docked rail. A detailed variant adds the home screen's per-session line (`created 3d ago · working 12m`) and a status pill. |
| **Vertical rail**    | The strip turned vertical beside the terminal, resizable, with detailed rows by default. **Vertical Rail Order** sorts it by activity (blocked on you first, then longest running, then most recently quiet), the same order as the home screens; pick *Manual* to get your own order and drag-reordering back. **Tab groups:** pick *Move to new group* from a row's ⋯ menu (or Shift+F10 on it) to make the first one; a group header's menu (right-click, Shift+F10 or its ⋯ glyph) renames it (also F2), reorders or deletes it, rows move between groups from their own menu or by dragging with a mouse or pen, and a collapsed group stays collapsed on that device. **Search sessions** at the top of the rail narrows it to the tabs whose name matches (a web tab by its title), across every group, collapsed ones included, without changing the groups or the order; a tab with an alert stays visible even when its name does not match; Escape or × clears it, and it is never saved. **Focus:** *Add to Focus* in the ⋯ menu of a session or web tab (or right-click a web tab) pins a shortcut to that tab in a **Focus** section at the top of the rail, with or without groups; the tab itself stays where it is. Click a shortcut to switch to its tab, right-click it (or press the menu key) for *Remove from Focus*. Focus follows you across devices; whether it is collapsed is kept per device. Desktop and tablet only. |

It is the same list either way, just re-hosted: tab order, drag-to-reorder, the `Alt+1`
to `Alt+9` numbers and every status colour below behave identically in both. The setting is
per device, so a sidebar on your desktop does not force one onto your phone.

### Project badges

Enable **Project Badges** in **App Settings > Appearance > Tabs** to show a colored
case monogram in the vertical rail and in the Quick Switcher (Ctrl/Cmd/Alt+K).
A session such as `w12-api-gateway: Review routing` displays as `w12 Review routing`.
The full name remains available for search and editing. A group whose sessions share a
case shows its badge in the group header. A narrower rail gives the name more room by
reducing spacing and hiding secondary details.

In **Cases > Manage**, select a badge to set a 1-3 character code or a palette color.
Clearing both restores the automatic badge. In multi-user mode, admins can see and edit
the shared overrides. Other users see automatic badges when the setting is enabled.

## Tab layouts

**App Settings → Appearance → Tabs → Tab Layout** picks how the tabs are arranged. Per device.

| Layout                 | What it does                                                                         |
| ---------------------- | ------------------------------------------------------------------------------------ |
| **By state**           | Groups the tabs by what each session needs from you (below).                         |
| **By case**            | One box per case, labelled with the case and its tab count. Inside a box, `w75-api-gateway` reads just `w75`. A case with one tab gets a box with a colour swatch. |
| **Ledger**             | The same list on an aligned column grid: equal cells, monospace names, a coloured bar on the left of each cell instead of the dot (yellow waiting, red needs you); a working session keeps its spinning ring. Desktop header only. |
| **Classic** (default)  | The single list in tab order, as before.                                             |

**By state** groups the tabs like this, most urgent on top:

| Group         | Who is in it                                                                        |
| ------------- | ----------------------------------------------------------------------------------- |
| **Needs you** | Red: a question or permission prompt is blocking the agent. A failed session too.   |
| **Waiting**   | Yellow: the agent finished its turn and is waiting for your next prompt.            |
| **Working**   | A turn is running.                                                                  |
| **Idle**      | Everything quiet, including ended sessions, agents that exited inside their pane, and web tabs. |

In the header each group is a row with its name and count on the left (Idle, the quiet
default, carries no label); a group with more tabs than fit on one line continues on the
next line. **State Order → Needs you at the
bottom** turns the rows the other way up, so the needs-you row sits right above the
terminal. Empty groups are not shown. These are the same states the phone overview and the
desktop home rail use, and tabs move between groups on their own as their state changes.

Both groupings also apply to the vertical rail and the left sidebar, as labelled sections.
Inside a group or a box tabs keep your tab order (on a rail sorted *By activity*, the
activity order), and the `Alt+1` to `Alt+9` numbers never change. Dragging reorders tabs
within a group or box. On a phone the strip stays a single scrolling row in group order,
without labels or boxes. If you have named tab groups in the vertical rail, those take
precedence there.

## Session tabs

One tab per session, in your order, and that order syncs across your devices.

An agent tab shows its CLI's logo before the name, and a shell tab an `SH` badge. **CLI Logos
on Tabs** (App Settings → Appearance → Tabs) hides the logos on that device; the tile and split
headers and the Run menus keep theirs.

**New Session Button on Tabs** (same place, per device, off by default) adds a **+** beside
the tab's gear. It lists the CLIs that tab's case can start, each with its logo and name (a
Docker case lists what its container has), and a pick starts one session in that tab's case,
or the worktree it runs in, and in its named group. The Run button keeps its own mode and case.
Wherever a tab has a row menu (the vertical rail, the sidebar, the active tab of the strip while
**Retitle session from conversation** is on, `Shift+F10` on a grouped row),
the same list is its **New session here…** entry. From a tab outside any named group, the new
session lands in the case's default group if the case has one, as a Run from the toolbar does.

**Status is carried by the dot and the tab's own styling:**

| Look                          | Meaning                                                                 |
| ----------------------------- | ----------------------------------------------------------------------- |
| Green dot                     | Alive, not currently working.                                            |
| Pulsing green dot with a ring | Working on a turn.                                                       |
| Yellow tab, blinking          | The agent is waiting for input from you.                                 |
| Red tab, blinking             | A question or permission prompt is blocking the session.                 |
| No dot                        | The session is not running.                                              |
| Muted grey dot plus an `exited (137)` badge | The agent inside the pane has exited, with that exit code (or `exited (signal 9)`). A bare `exited` means tmux saw the pane die but did not report how, which is not the same as a clean `exited (0)`. Detailed sidebar and rail rows read `exited` in their pill. |

![Tab alerts](https://raw.githubusercontent.com/Ark0N/Codeman/master/docs/images/tab-alerts-20260815.png)

The alert states are steady colour with a pulse layered on top, not a blink between the
alert colour and nothing, so a tab that needs you looks like it needs you at every point in
the cycle. They survive a page reload: the state is re-seeded from the server on load, so
reloading while a permission prompt is blocking does not lose the red tab.

**Navigation:**

| Action                          | Keys                                                    |
| ------------------------------- | ------------------------------------------------------- |
| Jump to tab N                   | `Alt+1` to `Alt+9` (the number on the tab)              |
| Next / previous                 | `Ctrl+Tab`, `Alt+[`, `Alt+]`                            |
| Move the active tab             | `Ctrl+Shift+{`, `Ctrl+Shift+}`                          |
| Close                           | The tab's close control (no key by default)            |
| Find any session, open or past  | `Ctrl+K` (also `Cmd+K` and `Alt+K`)                     |

Tabs can also be dragged to reorder.

### Automatic session names

Off by default. Turn on **Auto-name Sessions** (App Settings → Appearance → Tabs; synced
across devices) and a tab that still carries its generated name, such as `w3-myapp`, takes a
title from the first real prompt you submit, keeping the prefix: `w3-myapp: fix the login
redirect`. The strip shows the title and keeps the prefix in the tooltip, and the next
session in that case still counts up to `w4-myapp`. It happens once per session, only for
prompts you type or send through the input API (never a Ralph, respawn, cron or approval
answer), and never for shells. Slash commands such as `/clear` do not become titles; the
next prompt gets its turn. A name you set yourself, before or after, is never touched. The
title is derived locally from the prompt's first sentence; no text leaves the machine.

On phones the strip scrolls horizontally instead of wrapping, and the active tab is always
scrolled into view. It is not reordered to the front, so the `Alt+N` numbering stays stable.

### Lineage lines

When one session spawns another (an agent starting a worker through the API), Codeman draws
lines from the parent to each child, in the parent's colour, routed through the gaps between
tab rows so they never cover a tab or the terminal. Every family is always shown; selecting
a tab draws its own family thicker and brighter. A dashed branch means that child is
working. It is how a fan-out of eight workers stays readable.

While any tab has spawned another, the strip keeps a little extra room between rows for the
lines, so switching tabs never changes the header height.

Desktop only, and on by default. Turn it off in **App Settings → Appearance**. Lines are
skipped for tabs scrolled out of the strip.

## Header controls

The right side of the header. Almost all of these are off until you enable them in
**App Settings → Header & Panels**.

| Control                | Default            | What it does                                                                    |
| ---------------------- | ------------------ | ------------------------------------------------------------------------------- |
| Connection dot         | Always on          | SSE connection health. Green is connected.                                       |
| Font size `-` / `+`    | Always on          | `Ctrl +` / `Ctrl -` do the same.                                                 |
| CPU / MEM              | On                 | Server resource use. Drawn as a compact pill by default; see Header Stats Style below. |
| File Viewer            | On, off on phones  | Toggles the file browser panel.                                                  |
| Settings gear          | Always on          | App Settings.                                                                    |
| Plan usage chip        | On, desktop only   | Live subscription usage: Claude (needs its telemetry exporter, which the same setting installs), Codex limits, the Copilot monthly quota and Antigravity's per-group limits. |
| Session Manager        | Off                | The full session list, live and historical.                                      |
| Approvals bell         | Off                | Cross-session queue of prompts waiting on a human. Appears only when the count is above zero. Never shown on phones. |
| Read My Mind 🧠        | Off                | Predicts your next prompt for this case. Claude and Codex sessions.              |
| Attachments            | Off                | Registered external files.                                                       |
| Away Digest            | Off                | What happened while you were gone.                                               |
| Last Response          | Off                | Readable view of the agent's last answer, useful on phones.                      |
| Ultracode / Workflow   | Off                | Live workflow-run agents.                                                        |
| Notifications          | Off                | Notification history and settings.                                               |
| Lifecycle Log          | Off                | Session start, exit, and kill audit trail.                                       |
| Cron ⏰                | Off                | Scheduled jobs.                                                                   |
| Multi-monitor          | Off, macOS         | Opens a window spanning every display.                                            |
| Split                  | Off, desktop only  | View a second session beside the active one, with a draggable divider.           |
| Tiles                  | On, desktop only   | Up to six live sessions side by side. See [Tile Grid](Tile-Grid).                |
| Tunnel indicator       | When a tunnel runs | Cloudflare tunnel status.                                                        |
| Admin panel            | Multi-user only    | User administration.                                                              |

### Header Stats Style

The connection readout, CPU, MEM and the plan usage windows can be drawn three ways
(**App Settings → Header & Panels → Header Stats Style**, per device, desktop only):

| Style          | Look                                                                                   |
| -------------- | -------------------------------------------------------------------------------------- |
| **Tiles**      | One small tile each (`WS live`, `CPU 22%`, `MEM 14.4G`, `5H 28%`, `7D 35%`): label over value, a thin bar underneath, no icons. |
| **Compact**    | The default. Two slim pills, `WS · CPU · MEM` and the plan windows, with a small ring beside every value. Hands the tabs back the most room. |
| **As before**  | The bars and the `5H · 7D` chip, exactly as they were.                                 |

Hiding System Stats or Plan Usage still hides them in every style.

The line between the session tabs and the toolbar is a handle: drag it right to narrow the toolbar
(it wraps onto a second line and the usage readings shed their labels, then their provider names,
then, in the Compact style, their percentages), left to widen it. The GPU, VRAM and clock readings
keep their labels, since their values look like CPU's and MEM's; at the narrowest Compact step a
clock, which has no ring, is hidden. Arrow keys resize it, and
double-click or Home resets it. It stops at the widest reading, the width is kept per device, and it
is not shown on phones, in the sidebar layout, in the vertical rail or in a solo window.

New header controls never appear on phones. Phone layout is deliberately minimal and is
covered in [Mobile Guide](Mobile-Guide).

## Bottom bar

**Git status** sits at the right of the bottom bar and shows the active session's uncommitted
and unpushed work. It is off by default and per device: turn it on in **App Settings → Header &
Panels → Bottom bar**. Click it for the Git window. See
[Working With Files](Working-With-Files#git-changes).

## Connection state

The dot in the header is the quick read. Two louder surfaces exist because a cached page
with no server behind it used to look identical to a page with no sessions:

- **A full-screen overlay** when the page has never loaded server state. There is nothing
  behind it worth preserving.
- **A banner** when the connection drops after state had loaded, so your scrollback stays
  readable.

Both wait about 2.5 seconds before appearing, so a deploy that restarts the server does not
flash a warning at you every time. If the browser reports itself offline, the grace period
is skipped.

**The transport readout.** With a session open, the header shows how its terminal is
connected: `WS` (WebSocket, the normal case), `WS…` (connecting or reconnecting) or `HTTP`
(the WebSocket is unavailable and input goes over HTTP). If typed or pasted input is backing
up faster than it is acknowledged, the readout grows a suffix such as `WS · 1.2KB queued`.
That suffix appears only after the backlog has stayed up for about a second, so a paste or a
fast burst that clears at once does not make the pill widen and shrink. (It is part of the
text line, so you see it in the Compact and As before header styles; Tiles hides that line and
shows `WS live`, and phones hide it too.)

There is also a watchdog for the case where the connection stops delivering without
erroring. If the server's heartbeat stops arriving, Codeman reconnects on its own rather
than sitting on a green dot showing frozen data.

## The terminal

A real terminal: xterm.js in the browser, a real PTY on the server, tmux in between. Full
TUIs render correctly.

Worth knowing:

- **Scrollback.** Agent/TUI sessions pull their entire tmux scrollback on first open.
  A fullscreen Claude tab keeps its history inside Claude, so switching back to it
  reloads only the current screen, which keeps tab switches fast.
  Shell sessions open from a bounded recent tail so a large transcript cannot stall tab
  switching. Scrolling to the top of a Shell pane pulls the most recent 1 MiB of its tmux
  history; press **Load full history** to pull the rest explicitly. That truncation notice only
  appears once you scroll to the top, leaves when you scroll back down, and stays away
  for that tab once you close it. Sessions whose CLI keeps its own history (fullscreen
  Claude) never show it, since there is nothing more to load. The same bar can also offer
  **Reload history** while scrolled up in an agent session after new output (toggle:
  Settings → Terminal & Input → History Reload Button). When a reload finds nothing more
  than the browser already shows, such as fullscreen Claude whose pane keeps no tmux
  history, the action is withdrawn until the next full capture. Automatic output
  recovery stays within the bounded browser buffer.
- **Wheel and touch scrolling** are forwarded into Claude's own transcript when a recent
  Claude runs fullscreen (`CLAUDE_CODE_NO_FLICKER=1`, or `"tui": "fullscreen"` in
  `~/.claude/settings.json`), so the wheel scrolls the conversation rather than the terminal.
  Codex with mouse tracking on gets the wheel forwarded like fullscreen Claude; otherwise
  it pages its transcript or scrolls locally. Claude's default inline view keeps its history
  in the terminal and scrolls locally. `Shift+Wheel` is
  always local scrollback. OpenCode's wheel and swipes page its own conversation
  (PageUp/PageDown), as do untracked fullscreen Codex versions that leave the terminal
  no history of its own (an older Codex that draws inline keeps
  its history in the terminal and scrolls locally). The first small movement of a
  gesture pages at once, then one page per half screen of travel; one finger on the
  screen is one gesture however slowly it moves. In a grid tile or the split view's
  second pane the wheel pages too. Other CLIs scroll locally.
- **Selection copy.** `Ctrl+C` copies when text is selected and interrupts when it is not.
  `Ctrl+Shift+C` always copies.
- **Selecting where the CLI owns the mouse.** `Shift+drag` starts a selection even in a pane
  whose mouse events are forwarded to the CLI, and right-click copies the selection (with
  nothing selected the native menu is left alone). **Auto Copy Selection** in App Settings
  copies the moment you release.
- **Zero-lag input.** On touch devices, keystrokes paint locally before the round trip. See
  [Input And Voice](Input-And-Voice).
- **Renderer.** WebGL by default, with a watchdog that falls back to DOM rendering if the
  GPU stalls. `?nowebgl` forces DOM rendering for one page load.

## The home screen

With no session selected you get the welcome screen: run buttons for the CLIs Codeman
found, a QR code when a password is set, cross-session search, and **Resume Conversation**,
which lists past sessions including Claude conversations started outside Codeman entirely.

Two extras depending on the device:

- **Desktop, tablets and unfolded foldables**: your open tabs are listed on the welcome
  screen in overview order (blocked on you first, then longest running, then most recently
  quiet), with created and state-duration stamps. In a window 1180px or wider they form a
  rail docked to the left edge; narrower, the list sits beside the welcome content, and
  below 860px above it. It stays away while the session list is a vertical tab rail or a
  docked sidebar, which already show the same tabs.
- **Phones**: tapping the "C" logo gives a session overview instead: NEEDS YOU first, then
  current sessions, then past ones. On by default.

### Opened outside Codeman

A tmux session you started by hand (`tmux new -s work`, then `claude`, or just a shell) shows
up on the home screen under **Opened outside Codeman**, on the desktop and in the phone
overview. **Open** wraps it in a tab, and **Go to tab** on a row means it already has one.

| Where it runs        | How it is found                                                              |
| -------------------- | ---------------------------------------------------------------------------- |
| **This machine**     | Automatically, every few seconds while the home screen is up.               |
| **A container**      | The `⟳` button in the block's header scans the containers behind your Docker cases. |
| **Over SSH**         | The same button scans your saved remote hosts.                               |

The container and SSH scan costs one connection per target, so it runs when you press the
button, and **Rescan** runs it again.

- **Closing the tab only detaches.** The session keeps running, and the close dialog offers no
  kill. Opening one types nothing into it.
- **Codeman did not start it,** so it will not drive it: respawn, Ralph, auto-clear,
  auto-compact, auto-resume, custom model endpoints, prompt uploads and the image watcher are
  refused, the git panel shows nothing, and Edit history says it is not available.
- **The tab opens on the session's first window,** and the row describes that same window.
- **It joins like a second tmux client.** While the tab is open it can resize a session
  someone else is viewing, the way any second client does, and that reverses when it closes.
- **A short line in the block says why a session is missing.** One whose name holds unusual
  characters is skipped, and so is one named so that tmux reads the name as something else (it
  starts with `=`, `@` or `%`, or is a bare `~`). Rename it with `tmux rename-session`. A tmux
  server that stopped answering costs only its own sessions. One case gets no line: a session
  named `codeman-*` or `claudeman-*`, or on a Codeman socket, counts as Codeman's own.

Only sockets in tmux's own folder are scanned, so `tmux -L <name>` is found and
`tmux -S /custom/path` is not. In multi-user mode the block is for admins, since it shows
everyone's processes.

## Panels

| Panel            | Opened from                       | Covered in                                                       |
| ---------------- | --------------------------------- | ---------------------------------------------------------------- |
| Respawn          | Session Options                    | [Keeping Agents Running](Keeping-Agents-Running)                  |
| Ralph            | Session Options                    | [Autonomous Loops](Autonomous-Loops)                              |
| Orchestrator     | Toolbar                            | [Autonomous Loops](Autonomous-Loops)                              |
| Cron             | Bottom toolbar ⏰ (opt-in)         | [Cron Jobs](Cron-Jobs)                                            |
| Subagents        | Automatic while agents run         | [Watching Agents Work](Watching-Agents-Work)                      |
| Ultracode        | Header (opt-in)                    | [Watching Agents Work](Watching-Agents-Work)                      |
| File Viewer      | Header                             | [Working With Files](Working-With-Files)                          |
| Attachments      | Header (opt-in)                    | [Working With Files](Working-With-Files)                          |
| Approvals        | Header bell (opt-in)               | [Notifications And Approvals](Notifications-And-Approvals)         |
| App Settings     | Header gear                        | [Settings Reference](Settings-Reference)                          |

Session-specific configuration lives in **Session Options**, reachable from the tab. App
Settings is global; Session Options is per session.

## Search and the session palette

`Ctrl+K` opens the session palette: every session, live or historical, filtered as you
type. Picking a past one resumes its conversation.

The search box on the home screen is wider in scope. It federates over session metadata,
run-summary events, and attachment history, filtered by type, case, status, and date. It
does substring matching over data already in memory, with no regex and no filesystem reads,
so it is fast and cannot be turned into a traversal.

## Appearance

**App Settings → Appearance** carries the theme skins, including light ones. The choice is
applied before the first paint, so there is no flash of the wrong theme on load. Terminal
font family and weight are per device too: a normal and a bold weight, each from 100 to
900, and the bundled JetBrains Mono renders every step.

The same section has the entrance animations for tabs, terminals, agent windows, and
lineage lines. All of them default to the legacy no-animation behaviour, so an untouched
install animates nothing.

## Read next

- [Keyboard Shortcuts](Keyboard-Shortcuts) - the full list, and how to rebind.
- [Settings Reference](Settings-Reference) - every setting, and why some follow you across devices and others do not.
- [Mobile Guide](Mobile-Guide) - what changes on a phone.
- [Watching Agents Work](Watching-Agents-Work) - subagent windows and workflow runs.
