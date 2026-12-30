---
"aicodeman": patch
---

Suppress `WWW-Authenticate: Basic realm="Codeman"` on 401 responses for browser background requests (`Sec-Fetch-Mode` present and not `navigate`, non-empty `X-Requested-With`, or `Accept` containing `text/event-stream`), while preserving the Basic challenge for top-level navigations and clients that send none of these headers, such as curl, in both single-user and multi-user modes.

On SSE failure, the frontend now runs one in-flight `GET /api/status` probe with `X-Requested-With: fetch`; on `401`, it stops reconnect retries and switches the connection-loss banner/overlay to a signed-out state with a "Reload to sign in" action.

For plain HTTP LAN origins where browsers omit `Sec-Fetch-Mode`, `_api()` and top-level polling/boot fetches (`/api/status`, `/api/system/stats`, boot `/api/settings`) queued-input retries, the remote-host poll and the crash-diagnostics heartbeat now send `X-Requested-With: fetch`. Remaining direct raw `fetch()` calls outside `_api()` still do not include it.
