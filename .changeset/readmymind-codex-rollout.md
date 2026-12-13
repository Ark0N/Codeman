---
'aicodeman': minor
---

Read My Mind works on Codex sessions. A Codex session's typed prompts are captured into the case's intent profile from the rollout the session owns (stamped with the session, its resume id or its last submitted prompt; never another conversation in the same folder), when a turn ends and before a prediction, through a per-session byte cursor so a long turn's prompt is never missed. Predicting for a Codex session reads its last answer and recent tool calls from that rollout. The predictor itself is unchanged (`claude -p`), the setting is still `readMyMindEnabled` (default off), local sessions only (remote and Docker Codex sessions predict without rollout context), and Claude sessions behave exactly as before.
