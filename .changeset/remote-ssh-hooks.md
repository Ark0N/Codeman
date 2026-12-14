---
"aicodeman": minor
---

Remote SSH claude sessions now report their hook signals, so `codeman agent wait --until stop` (and `blocked`, tab alerts and the Approvals Inbox) work for them. The hooks travel back through an `ssh -R` socket forward on the session's own connection; nothing new listens on the network. The remote host needs `curl` 7.55+ and an sshd that allows forwarding (`AllowTcpForwarding` not `no`). A claude that was already running before the upgrade gets hooks the next time it is started. For a remote session whose hooks were never confirmed (no forwarding, attached session, `claude` command override, other CLI), an explicit `until=stop` or `until=blocked` now answers `400` at once instead of timing out; hooks you forward yourself count from the first event that arrives. Turning `workspaceHooksEnabled` off takes effect at the next launch or reconnect.
