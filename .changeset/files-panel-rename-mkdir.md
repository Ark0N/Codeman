---
"aicodeman": minor
---

Files panel: rename a file or folder, and make a new folder, for local sessions. A pencil on each row renames in place, a + on each folder row and a button in the panel header make a folder. Backed by `POST /api/sessions/:id/files/rename` and `POST /api/sessions/:id/files/mkdir`, which share the delete route's checks (ownership, workspace confinement, sensitive files, `.git`, symbolic links refused, remote and adopted sessions refused), never replace an existing entry, create no parent folders, and are limited to 30 requests a minute per session.
