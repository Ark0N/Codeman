---
"aicodeman": patch
---

Named Codeman instances (`CODEMAN_INSTANCE=<name>`) no longer overwrite the shared global agent skill at `~/.claude/skills/codeman` on startup unless `CODEMAN_SHARED_CONFIG=1` is set.
