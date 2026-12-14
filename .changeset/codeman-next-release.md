---
"aicodeman": patch
---

### Thanks
- @irisitymichaelgrundberg for the chat view's message box (#872), three review rounds turned around the same day, and for keeping the chat view on the branch a `/rewind` leaves you on (#879).
- @henriqueleite42 for Antigravity's limits in the plan usage chip (#870), a first contribution, two review rounds.
- @ofri-peretz for the Read My Mind fix (#877), a first contribution.

**The chat view gets a message box (#872, opt-in).** A Claude session shown in Chat can now be driven without the terminal: type below the conversation and press Enter (on a touch device, the Send button or Ctrl+Enter). A prompt sent while Claude works shows dimmed as Queued until Claude takes it. Stop sends Esc, Attach, drag and drop and a pasted screenshot upload files the way the terminal's Attach does, dictation goes into the box, and each session keeps its own unsent draft. Nothing is sent while a permission prompt or question waits in the pane, and the text stays in the box. The chat view stays off until you choose it (Settings > Header & Panels, or Alt+Shift+C).

**Antigravity limits in the plan usage chip (#870).** The header's plan usage chip gains up to two Antigravity rows, AG Gemini and AG Claude/GPT: the 5-hour and weekly limit of each of Antigravity's model groups, with the reset times in the tooltip. While the Antigravity app or its editor extension runs on the same machine, the server asks it on `127.0.0.1` every 5 minutes for the quota summary the app shows. Codeman's own request never leaves the machine and Codeman never reads your Google sign-in. With only the `agy` CLI there is no row. Turning off Plan Usage Limits in App Settings stops the read.

**Fixes.**
- **The chat view follows /rewind (#879).** After a rewind, or Esc and an edited resend, the chat view and the response viewer kept showing the branch Claude Code had left. They now show the branch Claude is on, from the next prompt on.
- **Read My Mind fails at once without tmux (#877).** A prediction on a machine where tmux cannot be started left an unhandled error behind and waited out its 90-second timeout. It now ends with the spawn error.
- **`CLAUDE_CODE_BUBBLEWRAP` is admin-only in multi-user mode.** The variable switches off Claude Code's own refusal to run in bypass mode as root, and per-session environment overrides let any session creator set it. In multi-user mode a user without the bypass grant can no longer set it, and a saved one is dropped when the session is restored after a reboot. Found in the security review of #897.

**Fixes applied while landing.** The chat view refuses a send while the session's agent has exited, re-measures its box when it shows again, and says "may not have been sent" when a send timed out (#872). In the classic header at the narrowest densities the Antigravity label column shrinks back to fit its two-letter form (#870).

**Docs and tests.** The wiki's Security and FAQ pages list the Antigravity quota read among the requests the server makes on its own, and the chat view plan notes that a rewind can shrink the conversation.
