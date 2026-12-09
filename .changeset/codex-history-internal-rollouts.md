---
'aicodeman': patch
---

Past Sessions no longer lists Codex rollouts nobody resumes. Guardian review threads (which stamp `thread_source: 'guardian_review'` next to a `{ subagent: ... }` source) slipped past the sub-agent filter, and because they carry the originator of the Codeman pane that asked for the review, a newer review could also take over that pane's row. Non-interactive `codex exec` runs (`source: 'exec'` or `originator: 'codex_exec'`) are left out too: on a real store they outnumber interactive threads enough to fill the 400-row cap and hide every conversation behind them. Interactive hosts (`cli`, `vscode`, Codeman panes) are unchanged.
