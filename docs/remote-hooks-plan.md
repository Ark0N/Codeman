# Hook signals for remote SSH sessions: why it is built this way

How it works is in [remote-sessions.md](remote-sessions.md#hook-signals-from-the-remote-host).
This note keeps the choice and the reasons.

## Problem

A claude on a remote host cannot reach the loopback-bound API, so no hook fires: `wait --until stop`
never resolves, and tab alerts and the Approvals Inbox stay empty.

## Transport

| Option | Verdict |
| --- | --- |
| `-R` to the server's main port | No. Every process on the remote host would reach the whole API as a loopback client. |
| `-R <tcp-port>` to a hooks-only listener | No. The port can collide, and any user on the remote host can connect. |
| LAN listener, as for Docker cases | No. Opens a LAN port and needs a route back, which jump hosts do not give. |
| A separate `ssh -N -R` per host | No. Needs its own reconnect, keepalive and wake-on-LAN rules. |
| **A Unix socket forward on the pane's own ssh** | Chosen. No TCP port on either side, works through jump hosts and SOCKS, lives exactly as long as the connection. |

A new socket name per connect avoids depending on the server's `StreamLocalBindUnlink`, off by default.

## Trust

The remote host is not trusted with more than its own session.

- The instance `hook-secret` never leaves the server. A session's token is
  `HMAC-SHA256(hook-secret, "remote-hook:" + sessionId)`, valid for that session only, checked from a
  header before any body is read.
- The payload is rebuilt from an allowlist. `session_id`, `transcript_path` and `cwd` are dropped:
  the server reads its own disk by them. For the same reason a remote pane is never matched against
  the local `history.jsonl`.
- No failed-token counter: the token cannot be guessed, and a counter would let one host block the
  others. Events are rate-limited per session and every connection closes after its answer.

A hostile remote host can still forge signals for its own session.

## Capability

A session counts as hook-capable only after an authenticated ping, or a real event, arrives. Without
that an explicit `until=stop` or `until=blocked` is refused rather than left to time out. Gated by
`workspaceHooksEnabled`, on by default.
