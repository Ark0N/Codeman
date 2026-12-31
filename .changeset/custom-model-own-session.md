---
'aicodeman': patch
---

Starting Claude on a custom model now only ever restarts the session it has just created. Before, if you switched to another session while the new one was still starting, or before a failed start reported its error, that other session was restarted onto the custom model instead.
