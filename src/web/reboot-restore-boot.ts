/**
 * @fileoverview The disk and store reads the boot pass makes before it plans a reboot restore.
 *
 * `planRebootRestore()` (src/reboot-restore.ts) is pure; the two reads it needs are
 * made here, so they can be tested without a server:
 *
 *  - which workspaces are still on disk (`probeRebootWorkspaces()`);
 *  - which conversation each dead codex pane was holding, read from codex's own
 *    rollout store (`resolveRebootConversationIds()`), only for panes whose
 *    record and workspace the plan would still accept, and within a deadline.
 *
 * Both run during boot, before the server listens, and both touch user-chosen
 * paths, so neither may wait on a mount that stopped answering (#516): the
 * workspace check goes through `probePathKind()` rather than `existsSync()`, and
 * the store walk probes the paths it compares bounded and is raced against
 * {@link REBOOT_CONVERSATION_DEADLINE_MS}.
 *
 * @dependency reboot-restore, codex-transcript, utils/bounded-path-probe, config/cli-registry
 */

import { legacyResumeIdFor, recordRejection } from '../reboot-restore.js';
import { resolveCodexPaneThreads, type CodexPaneThreadRequest } from '../codex-transcript.js';
import { probePathKind, type PathProbeKind } from '../utils/bounded-path-probe.js';
import { getCli } from '../config/cli-registry/registry.js';
import type { SessionState } from '../types.js';

/**
 * How long the boot pass waits for the codex store walk. The walk has read
 * budgets but they count reads, not time, and it runs before the server listens:
 * a `CODEX_HOME` on a mount that stopped answering would otherwise keep Codeman
 * from starting. Past this, every pane is answered `null` (not offered) and the
 * walk is told to stop at its next read.
 */
export const REBOOT_CONVERSATION_DEADLINE_MS = 10_000;

/**
 * The conversation each dead pane was holding, for the CLIs whose store the
 * server can read (`codex-rollout`), keyed by session id.
 *
 * Only panes the plan could still offer are asked about: the record must pass
 * `recordRejection()` (so a stopped, crash-looping, remote, Docker or adopted
 * record never costs a read; a stopped one with an old `createdAt` could spend
 * the whole read budget) and, when `workspaceOk` is given, its workspace must be
 * there. A failed read, or one that outlasts `deadlineMs`, answers `null` for
 * every pane asked about, so none of them is offered.
 *
 * @param resolve The store reader; a parameter only so a test can make it fail or hang.
 */
export async function resolveRebootConversationIds(
  dead: readonly string[],
  persisted: Readonly<Record<string, SessionState>>,
  resolve: typeof resolveCodexPaneThreads = resolveCodexPaneThreads,
  options: { workspaceOk?: (workingDir: string) => boolean; deadlineMs?: number } = {}
): Promise<Map<string, string | null>> {
  const requests: CodexPaneThreadRequest[] = [];
  for (const sessionId of dead) {
    const state = persisted[sessionId];
    if (!state?.workingDir || recordRejection(state)) continue;
    if (getCli(state.mode ?? 'claude')?.capabilities.transcript !== 'codex-rollout') continue;
    if (options.workspaceOk && !options.workspaceOk(state.workingDir)) continue;
    requests.push({
      sessionId,
      workingDir: state.workingDir,
      createdAt: state.createdAt,
      resumeId: legacyResumeIdFor(state),
      lastSubmitAt: state.lastSubmitAt,
    });
  }
  if (requests.length === 0) return new Map();
  const allNull = () => new Map<string, string | null>(requests.map((r) => [r.sessionId, null]));

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<'deadline'>((done) => {
    timer = setTimeout(() => done('deadline'), options.deadlineMs ?? REBOOT_CONVERSATION_DEADLINE_MS);
    timer.unref?.();
  });
  try {
    const answer = await Promise.race([resolve(requests, undefined, { signal: controller.signal }), deadline]);
    if (answer === 'deadline') {
      controller.abort();
      console.warn(
        `[Server] Reading the codex store for reboot restore took over ${options.deadlineMs ?? REBOOT_CONVERSATION_DEADLINE_MS} ms; ` +
          'not offering those sessions'
      );
      return allNull();
    }
    return answer;
  } catch (err) {
    console.error('[Server] Reading the codex store for reboot restore failed:', err);
    return allNull();
  } finally {
    clearTimeout(timer);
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
