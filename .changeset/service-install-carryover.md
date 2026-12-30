---
"aicodeman": patch
---

Re-running `codeman service install` now backs up the existing systemd unit or LaunchAgent plist, preserves operator customizations (passwords, `CODEMAN_ALLOWED_HOSTS`, extra `[Service]` directives, and the plist's `EnvironmentVariables` entries), enforces `0600` mode, and refuses to overwrite a service while a Codeman server is running. The path of the backup is printed, a binary plist is refused before anything is written, and `--base-url /` puts a service back at the root.
