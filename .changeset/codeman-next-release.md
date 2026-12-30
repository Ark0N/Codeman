---
"aicodeman": minor
---

### Thanks
- @aakhter for all 23 pull requests in this release (#928 to #949, #952).

**Retitle a session from the tab strip.** With "Retitle session from conversation" switched on, the active tab of the default strip carries the ⋯ menu for a Claude session that can be retitled. Phones keep the tab as it was.

**An on/off setting for rename and new folder in the Files panel.** Settings > Header & Panels > Files panel switches the pencil and the + off for every device. Both stay on by default.

**Open desktop app links from the terminal and chat (#952).** Name the link schemes you use, such as `obsidian` or `vscode`, and links like `obsidian://...` become clickable. The list is empty by default.

**Click underlined links in Codex answers (#942).** With Codex file previews on, a click or tap on an underlined label opens the web link behind it after a confirmation.

**Jump to latest in Chat view (#947).** Scroll up to read earlier messages and a button takes you back to the newest one.

**Codeman doctor finds more (#948, #949).** It names agent CLIs that are installed but that the Codeman service cannot find, with the path and a fix, and it shows when a running tmux server is older than the installed tmux.

**One server per data folder (#937).** A second `codeman web` on the same data folder is refused, so it can no longer attach to a running server's live sessions. Behaviour change: to run two servers side by side, give each its own `CODEMAN_INSTANCE`. `npm install` no longer starts a server when a Codeman service is installed. Node 22.0 to 22.12 starts with a warning and without this guard.

**Fixes.**
- **A session that ran out no longer triggers password prompts (#938).** An open tab says that you are signed out and offers a reload, and background requests stop asking for a password.
- **A prompt sent right before a page reload is typed once (#931).** A reload that beat the server's answer could type it a second time.
- **The terminal no longer goes blank for a resize that never happened (#930).**
- **Stuck terminal connections recover (#929).** A connection that hangs behind a reverse proxy times out after 8 seconds and reconnects, and refused ones close properly.
- **Typing into the terminal while the CJK field is open is not lost (#932).** Keys and pastes land in the field, at the caret.
- **After a reboot you see which sessions could not be offered, and why (#946).** Conversations that are already open are no longer offered again.
- **Installing the service again keeps your own settings (#935).** Variables and directives you added stay, the old file is backed up and its path is printed. A binary plist is refused instead of being damaged. Behaviour change: `codeman service install` refuses while a Codeman server is running.
- **A server started inside a Codeman session keeps to its own sessions (#934).** Behaviour change: an unnamed server with its own `CODEMAN_DATA_DIR` started there is refused and asks for `CODEMAN_INSTANCE`.
- **A named instance leaves the shared agent skill alone (#933).** Set `CODEMAN_SHARED_CONFIG=1` to have it refresh that copy.
- **The Files panel protects folders in any letter case and through symlinks (#936).**
- **Files you upload or rename are no longer announced as the agent's (#943).**
- **Links in Markdown previews (#940).** `file.md:12` opens the file, and a folder link opens the folder.
- **Escape in a docked file preview goes back one step (#939).** Closing or reloading a page with unsaved edits asks first.
- **Word previews no longer wait 30 seconds for a printer (#928).** This happened on computers where no print service answers, such as WSL2.
- **Close buttons have one larger size (#944).** The Help and Keyboard Shortcuts dialogs keep theirs on screen.
- **Web tabs in the vertical rail have the ⋯ menu (#945).** The rail search has a larger clear button (#941).

**Fixes applied while landing.** The login prompt fix also covers the crash heartbeat, queued input and the remote host check. The Ralph and case routes stay off the data folder's lock file. `--base-url /` puts a server or service back at the root.

**Docs and tests.** The guides cover the new start rules, the signed-out state and the service install.
