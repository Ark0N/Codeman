---
"aicodeman": minor
---

Files panel: upload files into a workspace folder for local sessions. An arrow on each folder row and in the panel header picks files and saves them under their own names. Backed by `POST /api/sessions/:id/files/upload`, which takes the prompt upload's file types (images and documents, never scripts), size cap, byte check and CSRF check, and the Files panel's rename checks (ownership, workspace confinement, sensitive files, `.git`, remote and adopted sessions refused); it never replaces an existing file or writes through a link.
