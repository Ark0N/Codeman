---
"aicodeman": patch
---

`codeman web` now acquires an OS-held SQLite write lock (`server-lock.sqlite`) in the data directory before loading the server, preventing a second server from attaching to a running instance's live tmux sessions and overwriting its state. File routes and internal watchers refuse `server-lock.sqlite` so opening it inside the server cannot drop the POSIX lock. Node 22.0 to 22.12 starts with a warning and without this guard, because `node:sqlite` needs a flag there.
