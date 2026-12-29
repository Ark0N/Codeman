---
"aicodeman": patch
---

Office document previews no longer wait 30 seconds on a computer where no print service answers (seen on WSL2). LibreOffice looked for CUPS printers each time it opened a Word file; Codeman now sets `SAL_DISABLE_CUPS=1` unless already set. Set `SAL_DISABLE_CUPS` to an empty value to turn the lookup back on.
