---
"aicodeman": patch
---

With the per-device `codexFilePreviewsEnabled` setting on (default off), clicking or tapping an underlined label in a session with the `codex-rollout` transcript capability can now resolve a single unambiguous HTTP(S) link from assistant messages in the conversation and open it in the browser after confirmation. Soft-wrapped underlined labels are followed across wrap boundaries up to 240 cells, non-HTTP(S) and credentialed URLs are rejected at both resolution and open time, and sidebar file tabs stay file-only.
