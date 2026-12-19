---
"aicodeman": patch
---

Rendered Markdown file previews now preserve host-absolute file links (such as `/mnt/c/...`, `/home/...`, `/Users/...`, `/tmp/...`, or paths under the session's workspace or followed worktree) instead of stripping their leading slash as GitHub root-relative paths. Clicking one now opens through workspace reads or the guarded external attachment flow, while GitHub-style root-relative links such as `/docs/guide.md` and relative images keep their existing behavior.
