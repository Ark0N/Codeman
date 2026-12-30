---
"aicodeman": patch
---

Give popup, dialog, panel, floating window, and toast close buttons one uniform filled target (36px on desktop, 44px on coarse pointers, and 30px / 38px for compact title bars and one-line messages). Keep the Help modal within `85vh` with a scrollable body on viewports 600px and wider so its header and close button stay on screen while staying full-screen on phones, and constrain log viewer, image popup, and lifecycle log windows to the viewport width on phones so their close buttons stay reachable.
