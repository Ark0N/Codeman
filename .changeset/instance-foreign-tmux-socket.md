---
"aicodeman": patch
---

A `codeman web` server started inside a managed pane of another Codeman no longer silently inherits that server's `CODEMAN_TMUX_SOCKET`. Named instances ignore the inherited foreign socket and use their own, and unnamed servers with a separate `CODEMAN_DATA_DIR` exit with guidance to set `CODEMAN_INSTANCE`.
