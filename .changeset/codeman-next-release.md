---
"aicodeman": patch
---

### Thanks

- @irisitymichaelgrundberg for the first part of the chat view (#859) and for the markdown table fix (#866), each with careful measurements in two browsers.
- @zomby1 for single sign-on through a reverse proxy (#854, proposed in #846), run behind Caddy and oauth2-proxy for days before it landed.
- @aakhter for Codex file previews (#850), three review rounds.
- @ludovicfourrage for HTML uploads (#869, from #868).
- @eltociear for the Japanese README (#860), a first contribution.

**Claude sessions start when Codeman runs as root (#863).** On a VPS or in a Proxmox LXC container the server often runs as root, and Claude Code refuses `--dangerously-skip-permissions` there, so every local Claude tab was a dead pane. A server running as root now starts Claude without the bypass (Claude asks for permission instead) and says so in the server log. Shell sessions, Docker cases and remote sessions are unchanged.

**Multi-user mode can sign people in through a reverse proxy (#854, experimental).** With `CODEMAN_TRUSTED_PROXY_SECRET_FILE` set, an authenticating proxy on the same host (oauth2-proxy behind Caddy or nginx, Authelia, Apache mod_auth_openidc) signs people in with Entra ID, Google Workspace, Keycloak and others. Codeman accepts the proxy's `X-Codeman-User` only from a loopback connection that also presents the secret, and only for an existing, enabled account. The headers are removed from every request before anything else sees them. Off by default. The wiki's Multi-User Mode page has a Caddy and oauth2-proxy walkthrough.

**A chat view for Claude sessions (#859, first part, opt-in).** A local or Docker Claude session can show its conversation as rendered text instead of the terminal. Alt+Shift+C switches a session between Chat and Terminal, and each session remembers its choice on the device. Answers fill in while the turn runs, long prompts fold, and a notice with a button to the terminal appears while Claude waits on a permission prompt or a question. You still type in the terminal for now; the message box follows in a later release. Nothing changes until you choose it: Settings > Header & Panels has "Open Claude sessions in Chat view" and "Show the Chat / Terminal switch" (a switch at the top right of the session), both off by default. Phones, remote and adopted sessions, tiles and the split's second pane keep the terminal.

**Codex sessions can open the files they link in Codeman's preview (#850, opt-in).** With the new per-device Codex files setting on (Settings > Header & Panels, off by default), clicking a file name Codex underlined in its answer, or a file tab in Codex's own sidebar, opens that file in the file preview when the conversation names exactly one such file; anything else still goes to Codex. The setting also adds a Response files button listing the files of the last answer, and a Dock button that places the preview beside the terminal on a wide screen. With it off, every click goes to Codex as before.

**Prompt uploads take `.html` and `.htm` (#869, from #868).** AI tools write specs and reports as HTML as often as Markdown, and attaching one is now the same as attaching a `.md`: paste, drop and every Attach picker take it, it is checked like the rest of the text family, and it is saved to `.codeman-uploads/`. It is stored to be read, never rendered on Codeman's own origin. Scripts (`.sh`, `.py`, `.js`) are still refused.

**Fixes.**

- **Markdown table columns no longer shrink to one letter per line (#866).** In the response viewer and the file preview, a narrow column next to a long one wrapped its text a letter at a time. Cells now wrap between words, while inline code, links and paths in a cell still break where needed.
- **The installer gets past sudo in a headless run (#863).** With a working passwordless sudo and no terminal (`su - user -c`, cron, a CI runner, cloud-init), the installer stopped at "Failed to obtain sudo privileges". It now checks that `/dev/tty` can be opened before reading from it.
- **Mac app: a server tab can be dragged into the last place.** Dragging a tab as far right as it goes left it one place short of the end.

**Fixes applied while landing.** The proxy secret is also removed from Node's raw header list, not only from the parsed headers (#854). With a preview open, switching Codex files on or off now shows or hides its Dock button at once, and the click on an underlined file name is behind that setting too (#850). The Chat / Terminal switch is off by default (#859).

**Docs.** A Japanese README (#860), linked from the English and Chinese ones; an npm release moves every translated README aside so npmjs.com keeps showing the English one.
