---
"aicodeman": patch
---

On a WSL Windows drive (`/mnt/<letter>/`), a path that differs from the session workspace path only in letter case is now accepted as inside the workspace, where it used to be refused. Windows drives are case-insensitive, so `/mnt/c/users/me/app/shot.png` names a file inside a workspace recorded as `/mnt/c/Users/Me/app`. This matters with attachment workspace confinement on, for `codeman://attach` links (always confined to the workspace), and for the file routes (file-content, file-raw, editing, delete). The path is accepted only when the filesystem reports the differently cased prefix as the same directory as the workspace (equal inode and device numbers), and the re-spelled path is resolved again and must still lie inside the workspace; everything else is refused as before.
