---
"aicodeman": patch
---

Terminal OSC 8 hyperlinks whose target contains a literal space (SharePoint and OneDrive document links, for example) now open after the confirm instead of doing nothing. The target is parsed as a URL (http and https only, control characters refused) and the confirm shows the normalized address that opens. A tap on an OSC 8 link on a touch device opens that link ahead of the text-link provider, and a desktop click on one is no longer also sent to the CLI as a mouse click.
