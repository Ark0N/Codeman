---
"aicodeman": patch
---

Suppress `WWW-Authenticate: Basic realm="Codeman"` on 401 responses for browser background requests (`Sec-Fetch-Mode` present and not `navigate`, non-empty `X-Requested-With`, or `Accept` containing `text/event-stream`), while preserving the Basic challenge for top-level navigations and non-browser clients in both single-user and multi-user modes.
