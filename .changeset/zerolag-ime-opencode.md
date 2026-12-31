---
'xterm-zerolag-input': patch
'aicodeman': patch
---

Add atomic prediction for committed IME text, including wide CJK glyphs. Use predictive write-through echo on OpenCode composer rows so keystrokes reach the composer immediately. Allow up to 64 outstanding predictions by default.
