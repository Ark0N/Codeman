---
'aicodeman': minor
---

Reboot restore now offers Codex sessions as well as Claude ones. After a host reboot the banner lists a dead Codex pane when codex's own rollout store names the conversation that pane was holding exactly: the rollout the pane stamped with its own originator, or the thread it was launched to resume, whichever was written last. A pane with no exact answer (no rollout, two written in the same millisecond, one in another folder) is not offered and stays reachable from the Resume list. The rebuilt pane runs `codex resume <thread>` with the model, effort and other settings the session had, and any approval bypass in that config is re-checked against the owner's current grant in multi-user mode. The store read happens only when the reboot test has passed and a Codex pane died, and is bounded.
