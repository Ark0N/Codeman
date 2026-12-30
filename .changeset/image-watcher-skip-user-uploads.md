---
"aicodeman": patch
---

Skip image watcher announcements for files uploaded or renamed through the Files panel. `src/user-file-notes.ts` tracks those files in memory by device and inode (60s TTL, capped at 1000 entries) along with size and modification time once written, so agent-created files, symlinks to user uploads, and uploaded files the agent rewrites before the watcher has reported them (about 700 ms), or deletes and creates again, are still announced. As before, a later in-place rewrite of any file is not announced. Failed upload writes forget their in-progress note before unlinking so a reused inode is not suppressed.
