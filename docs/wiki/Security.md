# Security

The honest version first: **Codeman's dashboard is a remote code execution surface, by
design.** It starts agents with permission prompts skipped by default, so anyone who can
reach it can run arbitrary code as your user, on your machine. Every protection in Codeman
exists to control who that is.

That is not a flaw to be fixed. It is what "run my coding agent for me" means. The job is to
make sure the set of people who can reach it is exactly the set you intended.

## The default is safe

A bare `codeman web` binds `127.0.0.1`. Only processes on that machine can reach it, which
is why shipping with no password by default is defensible. Everything risky starts when you
expose it.

## Hardening checklist

In order of how much they matter:

1. **Do not expose it without `CODEMAN_PASSWORD`.** Binding a non-loopback host without one
   starts, but warns loudly. A tunnel refuses outright unless you acknowledge the exposure
   in the UI, which asks every time, or set `CODEMAN_ALLOW_UNAUTHENTICATED_TUNNEL`. The
   installer's `CODEMAN_ALLOW_UNAUTHENTICATED_NETWORK` covers the LAN bind only.
2. **Prefer Tailscale over a public tunnel.** Keeping the loopback bind and putting a
   private network in front of it removes the public attack surface entirely, and gives you
   real HTTPS. See [Remote Access](Remote-Access).
3. **Use a long password.** It is the only thing between a public URL and your shell.
4. **Consider the permission mode.** **App Settings → Agents & CLIs → Claude → Startup
   Mode** can switch new sessions from skip-prompts to Anthropic's classifier-guarded `auto`
   mode, to normal prompting, or to an explicit allowed-tools list.
5. **Use Docker cases for untrusted work.** If you are pointing an autonomous loop at a repo
   you did not write, [Docker Cases](Docker-Cases) gives it its own filesystem and network
   for the cost of one checkbox.
6. **Keep it updated.** Browser-driven attack paths were closed in 0.9.x and hardening is
   ongoing.

## What protects what

These run on **every** request, including on a default no-password loopback install:

| Layer                        | What it stops                                                                                  |
| ---------------------------- | ----------------------------------------------------------------------------------------------- |
| **Host-header allowlist**    | DNS rebinding. A domain rebound to `127.0.0.1` is rejected before any handler runs. Add your own domains with `CODEMAN_ALLOWED_HOSTS`. |
| **Cross-site Origin guard**  | CSRF on state-changing requests. A *missing* Origin is allowed so curl, the CLI, and hooks keep working; a foreign or opaque one is rejected. |
| **Raw `text/plain` bodies**  | The CORS simple-request CSRF vector, where a cross-site form could smuggle JSON into a write route with no preflight. |
| **WebSocket origin check**   | Cross-site WebSocket hijacking. The terminal upgrade closes with code `4003` on failure.        |
| **Output escaping**          | Stored XSS from agent-derived strings: tool names, command arguments, subagent descriptions.     |
| **Security headers**         | A strict content security policy, `nosniff`, frame options, and HSTS over HTTPS. CORS is reflected only for loopback origins. |

When authentication is enabled:

| Layer               | Behaviour                                                                                       |
| ------------------- | ------------------------------------------------------------------------------------------------ |
| **HTTP Basic**      | `CODEMAN_USERNAME` (default `admin`) and `CODEMAN_PASSWORD`.                                      |
| **Session cookie**  | A 256-bit opaque token validated server side, so it cannot be forged offline. 24 hours, extended on activity, with a device-context audit trail. |
| **Rate limiting**   | Ten failed attempts per IP produce a `429` with a 15 minute decay. A correct password or valid cookie recovers immediately even under attack, which matters because all tunnel traffic shares one loopback address. In multi-user mode the per-IP cap is 50, and each account allows ten failed guesses from any one IP. Both are checked before the password, so past either a correct password from that IP also waits for the decay (the account still logs in from another IP, and a valid cookie keeps working). From the tenth failed guess on, an account's wrong guesses get a `429` from every IP, which never refuses a correct password. A request with no credentials at all (such as an open tab after a restart) is never counted and always gets a `401`: top-level navigations and clients that send none of the headers below, such as curl, keep the `WWW-Authenticate: Basic realm="Codeman"` login prompt, while browser background requests (non-`navigate` `Sec-Fetch-Mode`, non-empty `X-Requested-With`, or `Accept` containing `text/event-stream`) get a plain `401` so an expired cookie does not spawn repeated dialogs. Browser API requests send `X-Requested-With: fetch`, including on plain HTTP LAN origins. |
| **QR auth**         | Single-use 60-second tokens with their own separate rate limiter, so a mistyped password cannot lock out QR login. |
| **Hook endpoints**  | The hook and telemetry endpoints skip Basic auth because they are called from localhost by the CLI, but when auth is on, that bypass additionally requires a per-instance hook secret. |

Browser session token digests are stored in the instance's private
`auth-sessions.json` (mode `0600`). Changing the single-user credentials
invalidates saved sign-ins. In multi-user mode, a password change affects that
account's sessions. Check or revoke sign-ins in App Settings or in the Tunnel panel.
A non-admin can manage their own browser sessions. An admin can manage all of them.
The host operator can also run the experimental `codeman auth list` and
`codeman auth revoke` commands. Revocation requires an ID, `--user <name>`,
or `--all` and closes the affected terminal and event streams.
A browser signed in with the HTTP Basic password dialog signs back in automatically until you close the browser or change the password.
[Security architecture](https://github.com/Ark0N/Codeman/blob/master/docs/security-architecture.md#session-cookies).

## File access

Three separate file surfaces, each confined differently, because a single shared rule would
be wrong for at least one of them:

| Surface              | Rules                                                                                      |
| -------------------- | -------------------------------------------------------------------------------------------- |
| **File Viewer**      | Real path resolution before boundary checks, so symlinks cannot escape. Sensitive trees blocked. Edit mode adds an extension allowlist, a size cap, `.git` denial, and optimistic concurrency. It never creates files. |
| **Attachments**      | An id-based registry, so browser requests never carry absolute paths. The magic-link scanner is prompt-injectable by nature and is therefore force-confined to the session's workspace. Extension allowlist, not a blocklist. |
| **Path picker**      | Its own root allowlist rather than the workspace confinement. In multi-user mode a non-admin gets only their own user space, because per-user spaces live inside the home directory. |
| **Remote cases**     | Reads go over the session's own ssh connection and are resolved and contained on the remote host, with a bounded number of ssh children. Nothing is copied to the Codeman host, apart from the diffs the Edit history panel reads from a remote Claude session's transcripts while it is open, kept in a private bounded store (0600) that is deleted with the session's record. Writes, Office previews and thumbnails are refused. |

Downloads block sensitive paths outright (`.env`, credentials files, `~/.ssh`, AWS
credentials), and SVG and HTML are served as downloads with `nosniff` so they cannot execute
in the page.

## Supply chain and isolation

- Security-sensitive transitive dependencies are pinned to patched versions, and lockfile
  integrity is checked on every push and pull request: every entry must resolve to the public
  registry with a hash.
- Public assets are scanned for NUL bytes and syntax-checked in CI.
- `CODEMAN_INSTANCE` scopes the tmux socket and the data directory together, so two
  instances never attach each other's live sessions.

## What Codeman does not protect against

Stated plainly, because a security page that only lists strengths is not useful:

- **Multi-user mode is not a sandbox.** It separates workspaces. Every session still runs as
  the same OS account, so a determined user's agent can reach another user's files. For real
  isolation, pair users with Docker cases or run separate instances under separate OS
  accounts.
- **An agent you gave shell access can do anything you can.** Permission modes narrow this;
  they do not remove it.
- **A tunnel makes your machine reachable from the internet.** The password is the whole
  boundary. Treat it accordingly.
- **Codeman cannot detect your own loopback reverse proxy**, which is why the hook-endpoint
  bypass requires a secret unconditionally when auth is on.
- **The agent CLIs have their own trust models.** Pi's project trust executes repo-local
  TypeScript, for instance. See [Agent CLIs](Agent-CLIs).
- **Allow network access takes Codex's sandbox out of the picture.** The setting (App
  Settings, Codex, off by default) lets commands in Codex's sandbox call Codeman's API,
  which can start a session outside the sandbox with no approval prompt. A password does
  not stop this, because a session inherits the server's password. It applies to every new
  local Codex session, so a prompt-injected command in any of them can run anything you
  can. Leave it off unless you trust what those sessions run.

## Privacy

No telemetry, no analytics, no phone-home. Your agent CLI's traffic is its own, on your
account. Beyond the traffic between your browser and your server, the server itself makes a few
requests for features you use: the Codex usage poll, web push, and webhooks if you set one up.

The GitHub Copilot quota read behind the plan usage chip's **Copilot** row is **on by default
while Copilot CLI is installed and signed in** (an absent plan-usage setting reads as on, even
for a phone-only user whose chip is hidden). Every 10 minutes the server asks `api.github.com`,
and nothing else, for your premium-request quota, with Copilot's own sign-in token. The token is
never logged and redirects are refused. Turn off **Plan Usage Limits** in App Settings to stop it.

The Antigravity quota read behind the chip's **AG** rows is on by default too, whenever the
Antigravity app or its editor extension runs on this machine: every 5 minutes the server asks that
running hub on `127.0.0.1` for the quota summary the app shows. Codeman's own request never leaves
this machine (how the hub gets its numbers is up to Antigravity), and the same switch stops it.

Two features send data outward, both off by default and both stated where they appear: voice
dictation through your Claude login, and the Read My Mind prediction call.

[Config Backups](Config-Backups) copies some credential-bearing files (`.env`, `users.json`,
`custom-model-hosts.json`, `push-keys.json`, `webhook.json`) into a backup folder. The default folder is inside
the data directory, and every backup is mode `0700`/`0600`, so nothing new is exposed. Only a
folder you choose yourself can move them somewhere less private; admin only in multi-user mode.

## Reporting a vulnerability

**Never in a public issue.**
[SECURITY.md](https://github.com/Ark0N/Codeman/blob/master/.github/SECURITY.md) has the
private disclosure process and the current list of known limitations.

## Read next

- [Remote Access](Remote-Access) - the safe ways to expose it.
- [Multi-User Mode](Multi-User-Mode) - what it does and does not separate.
- [Docker Cases](Docker-Cases) - real isolation for untrusted work.
- [`docs/security-architecture.md`](https://github.com/Ark0N/Codeman/blob/master/docs/security-architecture.md) - the complete model.
