---
"aicodeman": patch
---

Keep `_lastResizeDims.cols` in sync when the server confirms the terminal's own width after a stale earlier report and refit, preventing the next layout tick from falsely detecting a size change and clearing the screen.
