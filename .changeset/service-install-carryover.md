---
"aicodeman": patch
---

Re-running `codeman service install` now backs up the existing systemd unit or LaunchAgent plist, preserves operator customizations (passwords, `CODEMAN_ALLOWED_HOSTS`, extra `[Service]` directives, and custom plist entries), enforces `0600` mode, and refuses to overwrite a service while a Codeman server is running.
