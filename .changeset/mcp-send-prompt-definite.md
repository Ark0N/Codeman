---
'aicodeman': patch
---

The MCP `send_prompt` tool says a worker "finished its turn" only when the Stop hook resolved the wait. A wait that the guessed `idle` signal resolved first is now reported as not definite, also for Claude and DeepSeek sessions.
