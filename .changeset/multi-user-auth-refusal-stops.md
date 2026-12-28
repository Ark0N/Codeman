---
"aicodeman": patch
---

Ensure refused requests in multi-user authentication stop at the `onRequest` hook and never reach route handlers even when an async `onSend` hook is registered.
