---
'aicodeman': patch
---

A Codeman server that runs as root with `IS_SANDBOX=1` in its environment (an LXC container, for instance) keeps the configured Startup Mode for local Claude sessions again: Claude Code accepts `--dangerously-skip-permissions` under root there, so the root downgrade of 1.52.1 only took the chosen bypass away. Root without `IS_SANDBOX=1` still starts Claude in normal mode.
