---
"aicodeman": patch
---

When the CJK input field (or Send on Enter) is visible and focus lands on xterm's hidden textarea, the focus self-heal now forwards the swallowed keystroke or paste into the CJK field instead of dropping it, while keeping the CJK gate active so held Send-on-Enter drafts stay intact. Focus and mouse reports are ignored by the self-heal.
