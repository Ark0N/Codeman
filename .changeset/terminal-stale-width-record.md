---
"aicodeman": patch
---

A newly opened terminal no longer goes blank when nothing about its size has changed. A new pane first reports 120 columns, and Codeman could keep that number after the terminal was back at its own width, so the next layout check took it for a resize and cleared the screen with no redraw to follow.
