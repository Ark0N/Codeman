---
"aicodeman": patch
---

File previews and the other file routes no longer refuse a path on a WSL Windows drive (`/mnt/<letter>/`) that differs from the session workspace path only in letter case. Windows drives are case-insensitive, so `/mnt/c/users/me/app/shot.png` names a file inside a workspace recorded as `/mnt/c/Users/Me/app`. The path is accepted only when the filesystem reports the differently cased prefix as the same directory as the workspace (equal inode and device numbers); everything else is refused as before.
