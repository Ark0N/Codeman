---
"aicodeman": patch
---

Surface actionable boot-time reboot-restore skip reasons (`workspace-missing`, `conversation-unknown`, `no-working-dir`, excluding `unsupported-mode`) in `GET /api/reboot-restore` and the post-reboot banner with optional session `name` (falling back to folder basename or short id) and `workingDir` only on `workspace-missing`. Keep the banner header row on one line and cap skipped list height with scrolling. Unify live conversation deduplication across `GET /api/reboot-restore` and `POST /api/reboot-restore/restore` using each live session's current `claudeSessionId` so superseded `/clear` chain ids do not drop reopened conversations.
