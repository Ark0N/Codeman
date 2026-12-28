---
'aicodeman': patch
---

The per-case **1M Opus Context** option is off by default, as the Quick Start guide already said. A case with no saved options used to read it as on, so every Claude session started with Run wrote `"model": "opus[1m]"` into the case's `.claude/settings.local.json`, which overrode App Settings' Default (CLI setting) and any model set in the user's or the project's Claude settings. The next Claude session started with Run in such a case removes that line, unless App Settings chooses a model. Options saved for a case keep their value.
