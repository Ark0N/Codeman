/**
 * @fileoverview The disk and store reads the boot pass makes before it plans a reboot restore.
 *
 * `planRebootRestore()` (src/reboot-restore.ts) is pure; the two reads it needs are
 * made here, so they can be tested without a server:
 *
 *  - which conversation each dead codex pane was holding, read from codex's own
 *    rollout store (`resolveRebootConversationIds()`);
 *  - which workspaces are still on disk (`probeRebootWorkspaces()`).
 *
 * Both run during boot, before the server listens, and both touch user-chosen
 * paths, so neither may wait on a mount that stopped answering (#516): the store
 * walk probes the paths it compares bounded, and the workspace check goes through
 * `probePathKind()` rather than `existsSync()`.
 *
 * @dependency reboot-restore, codex-transcript, utils/bounded-path-probe, config/cli-registry
 */

import { legacyResumeIdFor } from '../reboot-restore.js';
import { resolveCodexPaneThreads, type CodexPaneThreadRequest } from '../codex-transcript.js';
import { probePathKind, type PathProbeKind } from '../utils/bounded-path-probe.js';
import { getCli } from '../config/cli-registry/registry.js';
import type { SessionState } from '../types.js';

/**
 * The conversation each dead pane was holding, for the CLIs whose store the
 * server can read (`codex-rollout`), keyed by session id. Local panes only:
 * the plan refuses remote, Docker and adopted sessions before it reads this.
 * A failed read answers `null` for every pane, so none of them is offered.
 *
 * @param resolve The store reader; a parameter only so a test can make it fail.
 */
export async function resolveRebootConversationIds(
  dead: readonly string[],
  persisted: Readonly<Record<string, SessionState>>,
  resolve: typeof resolveCodexPaneThreads = resolveCodexPaneThreads
): Promise<Map<string, string | null>> {
  const requests: CodexPaneThreadRequest[] = [];
  for (const sessionId of dead) {
    const state = persisted[sessionId];
    if (!state?.workingDir || state.remote || state.docker || state.adopt) continue;
    if (getCli(state.mode ?? 'claude')?.capabilities.transcript !== 'codex-rollout') continue;
    requests.push({
      sessionId,
      workingDir: state.workingDir,
      createdAt: state.createdAt,
      resumeId: legacyResumeIdFor(state),
    });
  }
  if (requests.length === 0) return new Map();
  try {
    return await resolve(requests);
  } catch (err) {
    console.error('[Server] Reading the codex store for reboot restore failed:', err);
    return new Map(requests.map((r) => [r.sessionId, null]));
  }
}

/**
 * The working directories of the dead sessions that are still directories on
 * disk, probed bounded and in parallel. A workspace the probe could not answer
 * for (a dead mount) is left out, the same as a missing one: the session is not
 * offered rather than the boot waiting on it.
 *
 * @param probe The bounded prober; a parameter only so a test can make it stall.
 */
export async function probeRebootWorkspaces(
  dead: readonly string[],
  persisted: Readonly<Record<string, SessionState>>,
  probe: (path: string) => Promise<PathProbeKind> = (path) => probePathKind(path)
): Promise<Set<string>> {
  const dirs = new Set<string>();
  for (const sessionId of dead) {
    const workingDir = persisted[sessionId]?.workingDir;
    if (workingDir) dirs.add(workingDir);
  }
  const present = new Set<string>();
  await Promise.all(
    [...dirs].map(async (dir) => {
      if ((await probe(dir)) === 'directory') present.add(dir);
    })
  );
  return present;
}
