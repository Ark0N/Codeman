---
'aicodeman': patch
---

Prompt uploads accept `.html` and `.htm` as documents, in paste, drop and every Attach picker. AI tools write specifications, reports and plans as HTML as often as Markdown, and handing one to a session as context is the same job as attaching a `.md`. An HTML upload is judged like the rest of the text family (UTF-8 with no NUL byte) and saved to `.codeman-uploads/`. It is stored to be read, never rendered on Codeman's origin: `file-raw` serves it as `application/octet-stream` with `nosniff`, which a browser downloads, and the rendered-HTML view refuses a page in a hidden directory, both now pinned by tests. Scripts (`.sh`, `.py`, `.js`) are still refused.
