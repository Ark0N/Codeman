---
'aicodeman': patch
---

Re-running `install.sh` no longer drops service settings it does not manage. Variables you added to the systemd unit or LaunchAgent yourself (such as `CODEMAN_USERNAME` or `CODEMAN_ALLOWED_HOSTS`) and extra `[Service]` lines such as `EnvironmentFile=` are carried over, and the previous file is kept as a private copy in `~/.codeman/service-backup/`.
