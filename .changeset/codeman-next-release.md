---
'aicodeman': minor
---

### Thanks
- @aakhter for sixteen pull requests in one release: rename, new folder and upload in the Files panel (#895, #896), Read My Mind on Codex (#894), the retitle action (#920), the Markdown outline and preview tab (#916, #918), the installer keeping your service settings (#917), tab switches without a flash (#889), and fixes in terminal links, previews, the CLI, sign-in and the Codex scan (#901, #902, #903, #905, #906, #907, #919, #926), plus three follow-ups to the Codex reboot restore (#893).
- @irisitymichaelgrundberg for slash commands in the chat view (#900), the third part of the series.
- @JDProfresh for four fixes: custom CLIs in Settings (#924, #925), the MCP server's finished signal (#923) and the per-case Opus 1M default (#910).
- @Majow for ⌘V in the Mac app's server tabs (#922), measured down to the WebKit sources, a first contribution.
- @samarthputhraya for moving the AI checks off a retiring model (#915, from #913), a first contribution.

**Rename, new folder and upload in the Files panel (#895, #896).** For local sessions, a pencil on each row renames a file or folder in place, and a + makes a new folder. Nothing existing is ever replaced, and a folder a live session works in cannot be renamed. Upload is opt-in: switch on Upload in the Files panel in App Settings and an arrow on each folder saves the images and documents you pick there, under their own names. Scripts and video are refused. Behaviour change: the panel no longer deletes files in Codeman's own data folder or in Claude's config folder, and it does not rename or create anything there either.

**Slash commands in the chat view (#900, opt-in).** The chat view is off until you choose it, in Settings > Header & Panels or with Alt+Shift+C. Type / in the chat view's message box for a menu of Claude's commands, your skills and your command files. Commands and ! shell commands show in the conversation the way you typed them, with a shell command's output below it. The Response Viewer's full view and context=full reads show them the same way. A command that answers inside Claude's own interface, such as /model, switches to the terminal. /quit and /exit close the session without asking.

**An outline, a reading view and a preview tab for Markdown files (#916, #918).** A rendered Markdown preview has an Outline of its headings that follows as you scroll, a Reading view with shorter lines, and a word count with reading time. Open in new tab now shows the rendered document instead of its source (in a browser; the Mac app still opens the source).

**Read My Mind works on Codex sessions (#894, opt-in).** With Read My Mind on, prompts typed into a local Codex session feed the case's profile, and predictions read that session's last answer and tool calls. Prompts typed while the setting was off are never picked up. The prediction itself still runs on Claude.

**Retitle a session from its conversation (#920, experimental, opt-in).** With the setting on, Retitle session in a tab's menu writes a short title from the conversation of a local Claude session and applies it to the tab and to Claude's own /resume title. The menu is in the vertical rail, the expanded sidebar and on tiles, not in the default tab strip or on phones.

**Unchanged tabs switch without a flash (#889).** Going back to a tab that had no output since you left it repaints it from its last capture, with links and styles intact, instead of drawing it twice. Very large captures, and the first return to a tab that keeps terminal history, still draw twice.

**Fixes.**
- **AI checks move off a model that retires on 22 January (#915).** The idle and plan checks, and Read My Mind's fallback, used Claude Opus 4.5, which stops answering on 22 January 2027. They now use claude-opus-5-5, and a saved respawn configuration that still names the old model moves over by itself.
- **A case no longer pins the 1M Opus model by default (#910).** A case without saved options wrote `opus[1m]` into its `.claude/settings.local.json` on every Run, which overrode the default model you chose. Behaviour change: the option is off unless you tick it, and the next Run removes the line. A case where you changed Agent Teams under the old default also stored 1M as on, and keeps it until you untick the box.
- **Re-running the installer keeps your service settings (#917).** Variables and `[Service]` lines you added to the systemd unit or LaunchAgent, such as `CODEMAN_ALLOWED_HOSTS`, are carried over, and the previous file is kept in `~/.codeman/service-backup/`.
- **A path as a custom CLI's binary no longer breaks the dashboard (#924).** Settings refuses the path and says what to enter, and an entry already saved that way can be repaired there.
- **Saving a custom CLI keeps what the form does not show (#925).** Fields set by hand in `clis.json`, such as `altScreen` or `wheelForward`, survive a save in Settings. An entry whose launch line the form cannot show is refused with a message; edit it in `clis.json`.
- **codeman list no longer marks live sessions as stopped (#919).** `codeman list`, `codeman session list` and the offline `codeman status` rewrote `state.json` on every call. They only read it now.
- **⌘V in the Mac app's server tabs pastes files and pictures (#922).** The page sees the shortcut before the Edit menu does, so files and pictures upload and pasted text arrives as one paste.
- **Terminal links with spaces open (#905).** A link whose target contains a space, such as a SharePoint document, opens after the confirm. Taps on such links work on touch devices, and a desktop click on one is no longer sent to the CLI as well.
- **Links to host files open from a Markdown preview (#907).** A path such as `/mnt/c/...` or `/home/...` in a rendered document opens that file instead of being looked up inside the workspace.
- **Codex sidebar files linked in your own prompt open too (#906, opt-in).** Before, only files linked in Codex's answers were found.
- **MCP says finished only when it is (#923).** The `send_prompt` tool reported a finished turn when the session merely looked idle.
- **A timed-out document preview ends LibreOffice (#903).** The conversion's whole process group is ended, where `soffice.bin` used to keep running.
- **The first Past Sessions scan after a restart is faster (#901).** On a test store of 2,400 Codex conversations it dropped from 1.5 to 0.4 seconds.
- **Read My Mind no longer runs git in Docker workspaces.** A prediction read the branch and status with the host's git, and a container can plant a command in its workspace that git would run on the host. Predictions there go without the git details.
- **A rename shows as the plain title in /resume (#920).** Claude's session list now says `Fix login` where it said `w1-myapp: Fix login`.
- **Refused multi-user requests stop at the login check (#926).** A hardening: a request refused there can no longer reach a route handler, whatever hooks are added later.
- **Reboot restore for Codex is stricter and cannot hold up a start (#893).** A pane that moved to another conversation with `/resume` inside Codex is no longer offered with the one it left. A workspace on a network mount that stopped answering no longer blocks the start or the restore click, and the search for conversations ends after 10 seconds.

**Fixes applied while landing.** A folder that holds a git submodule can be renamed, and a dead network mount inside a folder or under an upload can no longer hang the server (#895, #896). A tapped terminal link asks once, even when the dialog stays open for a while (#905). Live output can no longer slip in behind a repainted tab (#889). A new preview tab asks before the folder grid replaces an unsaved edit (#918). A text or Markdown file over 512 KB with non-ASCII characters is marked as cut off (#916). A link to a folder of your repository that is named like a host root, such as `/data`, falls back to the repository (#907). Text Codex adds for a skill or a subagent no longer shows as your prompt in the Response Viewer, and long pastes no longer slow down a sidebar click (#906). Read My Mind works for Codex in a detached session window too (#894). The installer prints where it saved the previous service file (#917). Retitle is hidden on adopted tabs, never doubles the tab prefix, and leaves out slash commands, shell commands and their output (#920).

**Docs and tests.** The WSL drive path tests now fail when one of the checks is removed, and run on a case-insensitive temp folder (#902).
