/**
 * @fileoverview Whether the Codeman server process itself runs as root (uid 0).
 *
 * A CLI the server starts LOCALLY is its child, so it runs under the same uid, and some
 * CLIs refuse part of their own command line there: Claude Code exits on
 * `--dangerously-skip-permissions` under root ("cannot be used with root/sudo privileges").
 * A server installed and started as root is common on a VPS and in an LXC container, and
 * there every such session showed a dead pane.
 *
 * One exception is honoured, never created: Claude Code accepts the bypass under root when
 * `IS_SANDBOX=1` is in its environment (its escape hatch for a root that is already
 * sandboxed). Codeman never sets that variable itself and never takes it from a request,
 * `envOverrides` or a config file; when an ADMIN put `IS_SANDBOX=1` (exactly `1`) in the
 * server's own environment, a local launch keeps the configured mode and passes the
 * variable on, and otherwise a local launch under root clears it
 * (`serverRootLaunch()` in tmux-manager.ts). ⚠️ Root in a privileged LXC container is root
 * on the host: the variable trades the agent's permission prompts for the admin's word
 * that the box is disposable.
 *
 * The answer is read at CALL time, never cached in a module-level const: every local launch
 * asks again, and a test stands in for the uid through `stubServerUidForTest()`.
 *
 * Test hermeticity: under vitest the real uid is never consulted (`false` unless a test
 * stubbed one), so the suite gives the same command lines when it is run as root, in a
 * container for instance.
 *
 * @module utils/server-uid
 */

/** A test's stand-in for the process uid: `null` = no stub, `undefined` = a platform with no uid. */
let stubbedUid: number | undefined | null = null;

/**
 * True when this process runs as uid 0. False on a platform with no uid (`process.getuid`
 * is absent on Windows).
 */
export function serverRunsAsRoot(): boolean {
  if (stubbedUid !== null) return stubbedUid === 0;
  if (process.env.VITEST) return false;
  return typeof process.getuid === 'function' && process.getuid() === 0;
}

/**
 * True when a CLI this server starts locally would be refused its root-unsafe flags: the
 * server runs as root and `IS_SANDBOX=1` is not in its environment. Claude Code accepts
 * `--dangerously-skip-permissions` under root when `IS_SANDBOX=1` is set (its documented
 * escape hatch for sandboxed root environments such as an LXC container), and the children
 * inherit it, so there the configured mode is kept. Codeman only READS the variable; it never sets it.
 */
export function serverRootRefusesBypass(): boolean {
  return serverRunsAsRoot() && !serverSandboxHonoured();
}

/**
 * True when the server runs as root AND an admin put exactly `IS_SANDBOX=1` in its
 * environment, so a local launch keeps the bypass mode and passes `IS_SANDBOX=1` on. Any
 * other value (`0`, `true`, `1; x`) reads as not set.
 */
export function serverSandboxHonoured(): boolean {
  return serverRunsAsRoot() && process.env.IS_SANDBOX === '1';
}

/** Test seam: answer as if the server ran under `uid`; `null` puts the hermetic default back. */
export function stubServerUidForTest(uid: number | undefined | null): void {
  stubbedUid = uid;
}
