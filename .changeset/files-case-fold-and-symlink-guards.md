---
"aicodeman": patch
---

Case-fold the protected data-dir and Claude config-dir checks in `refuseOccupiedFileTarget()`, compare case-rename locks and starting sessions case-insensitively, and resolve real paths (bounded) for live sessions in the folder-in-use check so symlinked or differently-cased paths cannot bypass Files panel write guards.
