---
'aicodeman': patch
---

A document preview whose LibreOffice conversion times out no longer leaves LibreOffice running. Previews now start LibreOffice through the same runner as the `codeman doctor` test conversion: in a process group of its own, and at the timeout the whole group gets SIGTERM, then SIGKILL two seconds later. Before, only the direct child was killed, which on a real install is the `soffice` launcher script, so the `soffice.bin` it forks kept running after the preview gave up. A conversion that times out, exits with an error or cannot be started never serves a PDF it may have left behind.
