---
"aicodeman": patch
---

Past Sessions: the first scan of the Codex rollout store after a restart is faster. Since codex exec runs and the threads codex spawns for itself are left out, that scan classifies every rollout once; it now reads a 32 KiB window first and stops at the session_meta line that marks a rollout internal, reads on to the full 128 KiB head only when that did not settle it, and overlaps the next head read with the current one. The rows are unchanged.
