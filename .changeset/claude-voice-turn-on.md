---
"aicodeman": patch
---

**Turn on Claude voice where you pick it.** Picking Claude as the speech engine while the server's switch for it is off now shows a Turn on button right below, instead of saving a microphone that only answers "Claude voice is off". Turning it on now also takes effect at once: the server answered from a settings copy up to two seconds old, so the microphone could stay "off" right after the save. A mic press also asks the server again before it refuses, so a switch turned on from another device, or a login that was refreshed since, works on the first press.
