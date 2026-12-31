---
'aicodeman': patch
---

**Keep Keyboard Bar Visible.** A new per-device App Settings switch keeps the keyboard accessory bar on screen with no on-screen keyboard open, in its own row above the toolbar, so the terminal shortens instead of being covered. It is for tablets typed on with a hardware keyboard: the on-screen keyboard never opens there, so the bar (and its `Esc`) never appeared, and Android often takes the hardware keyboard's Esc as Back, so it never reaches the terminal and cannot interrupt the agent. It applies on screens 768px and wider; when the on-screen keyboard does open, the bar moves above it as before. Off by default.
