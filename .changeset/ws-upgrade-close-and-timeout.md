---
"aicodeman": patch
---

Rejected WebSocket upgrades now send `Connection: close` and destroy their detached TCP socket so reverse proxies do not pool dead connections, and both the primary terminal and tile WebSocket clients time out stalled `CONNECTING` handshakes after 8 seconds and reconnect.
