---
"aicodeman": patch
---

Office document previews no longer wait 30 seconds on a computer where no print service answers (seen on WSL2). LibreOffice looked for CUPS printers each time it opened a Word file; Codeman now sets `CUPS_SERVER=/nonexistent/cups.sock` for the converter process so both LibreOffice and `lpstat` skip the lookup immediately.
