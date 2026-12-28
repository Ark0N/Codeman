---
"aicodeman": patch
---

Switching back to a tab that has had no output since its last capture no longer flashes. The tab is repainted from that capture instead of the serialized xterm snapshot, which drops links and gets some styles wrong, and when the fresh capture matches it is not written a second time. Output that arrives while the capture is being fetched is still shown after it. A snapshot too large to keep in browser storage now also removes the older stored copy, so a later visit cannot paint that older screen first.
