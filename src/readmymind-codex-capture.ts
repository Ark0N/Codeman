/**
 * @fileoverview Read My Mind intent capture for Codex sessions: the user's
 * typed prompts, read from the session's own rollout into its case's intent
 * profile (docs/readmymind-plan.md).
 *
 * A Claude session's prompts reach the profile through its transcript watcher
 * (`transcript:user_prompt`). Codex has no watcher and no prompt hook, but it
 * logs every typed prompt in its rollout with a timestamp, so that is the
 * source here. Never the input paths: `POST /input` sees only programmatic
 * prompts and the terminal WebSocket only raw keystrokes.
 *
 * ## Why a cursor and not a tail read
 *
 * A prompt sits at the START of its turn, and a turn's tool output can run to
 * megabytes. Measured on a store of 1,791 recent rollouts (codex 0.175), the
 * bytes from a prompt to the end of its turn were 30 KiB at the median, 420 KiB
 * at p90 and 6.2 MiB at the largest, so a fixed tail read taken when the turn
 * ends would miss about one prompt in eight. This keeps a byte cursor per
 * session instead and reads forward from it, so each capture reads only what
 * was appended since the last one.
 *
 * Bounds: a capture reads at most `CODEX_PROMPT_SCAN_MAX_BYTES` (8 MiB, above
 * the largest turn measured). When more than that was appended, or there is no
 * cursor yet (first capture, a server restart, a new rollout after `/new`), it
 * reads the last 8 MiB. Only lines that can carry a user message are parsed.
 *
 * ## What is taken
 *
 * A prompt is taken only when it is newer than all three of: the session's
 * start (a resumed rollout's history is not its own), the moment Read My Mind
 * was last switched on (`IntentStore.captureFloor`; a window read back from the
 * end must not pick up what was typed while it was off), and the session's
 * rollout mark (the newest prompt it already took, kept per session outside the
 * profile's 50-prompt FIFO and persisted). The mark is what keeps overlapping
 * reads, a reader without a cursor after a restart, or two readers at once from
 * recording a prompt twice (`IntentStore.recordRolloutPrompts`).
 *
 * ## The turn-end guards
 *
 * `CodexTurnEndCapture` decides whether a turn end captures at all: the CLI must
 * keep a Codex rollout, the session must be local (a remote or Docker session's
 * rollout is not on this disk, and an adopted one has none of ours), the setting
 * must be on BEFORE anything walks `~/.codex/sessions`, and one capture per
 * session runs at a time.
 */

import { open, stat } from 'node:fs/promises';
import { getCli } from './config/cli-registry/registry.js';
import { intentStore } from './intent-store.js';
import { parseCodexRolloutSignals, type RolloutPrompt } from './readmymind-collectors.js';

/** Most bytes one capture reads from a rollout. */
export const CODEX_PROMPT_SCAN_MAX_BYTES = 8 * 1024 * 1024;

/** A line that can hold a user message under any of codex's three shapes; everything else skips the parse. */
function mayCarryUserPrompt(line: string): boolean {
  return line.includes('"user_message"') || line.includes('"UserMessage"') || line.includes('"user"');
}

interface Cursor {
  path: string;
  /** Byte offset just past the last complete line read. */
  offset: number;
}

/** Per-session forward reader over a rollout; the cursor is in memory only. */
export class CodexRolloutPromptReader {
  private readonly cursors = new Map<string, Cursor>();

  constructor(private readonly maxBytes: number = CODEX_PROMPT_SCAN_MAX_BYTES) {}

  /**
   * Prompts appended to `rolloutPath` since this session's last read, or null
   * when the file cannot be read. A partial last line (codex mid-append) is
   * left for the next read.
   */
  async readNewPrompts(sessionId: string, rolloutPath: string): Promise<RolloutPrompt[] | null> {
    let handle;
    try {
      const { size } = await stat(rolloutPath);
      const cursor = this.cursors.get(sessionId);
      // A cursor holds only for the same file, and only while it has not shrunk (a rewrite).
      let offset = cursor && cursor.path === rolloutPath && cursor.offset <= size ? cursor.offset : -1;
      // Without a cursor, or with more appended than one capture reads, take the last window.
      let midLine = false;
      if (offset < 0 || size - offset > this.maxBytes) {
        offset = Math.max(0, size - this.maxBytes);
        midLine = offset > 0;
      }
      const length = size - offset;
      if (length <= 0) {
        this.cursors.set(sessionId, { path: rolloutPath, offset });
        return [];
      }

      handle = await open(rolloutPath, 'r');
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, offset);
      const end = buffer.subarray(0, bytesRead).lastIndexOf(0x0a) + 1;
      if (end === 0) {
        // No complete line yet: keep the cursor where it was.
        if (!midLine) this.cursors.set(sessionId, { path: rolloutPath, offset });
        return [];
      }
      const lines = buffer.subarray(0, end).toString('utf-8').split('\n');
      if (midLine) lines.shift();
      this.cursors.set(sessionId, { path: rolloutPath, offset: offset + end });
      return parseCodexRolloutSignals(lines.filter(mayCarryUserPrompt)).prompts;
    } catch {
      return null;
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  /** Drop a session's cursor (session removed). */
  forget(sessionId: string): void {
    this.cursors.delete(sessionId);
  }
}

/** Process-wide reader, shared by the turn-end capture and the predict route. */
export const codexRolloutPromptReader = new CodexRolloutPromptReader();

/** The session fields capture needs. */
export interface CodexCaptureSession {
  id: string;
  owner?: string;
  workingDir: string;
  /** Prompts older than the session are never its own: a resumed rollout's history stays out. */
  createdAt: number;
}

/** The oldest a prompt may be to be captured now: the session's start, or capture turning on, whichever is later. */
export function codexCaptureFloor(session: Pick<CodexCaptureSession, 'createdAt'>): number {
  return Math.max(session.createdAt, intentStore.captureFloor());
}

/**
 * Fold the prompts appended to a session's rollout into its case's intent
 * profile. The caller has already checked the setting and resolved the
 * session's own rollout. Returns how many prompts were recorded.
 */
export async function captureCodexRolloutPrompts(
  session: CodexCaptureSession,
  rolloutPath: string,
  reader: CodexRolloutPromptReader = codexRolloutPromptReader
): Promise<number> {
  const prompts = await reader.readNewPrompts(session.id, rolloutPath);
  if (!prompts || prompts.length === 0) return 0;
  return intentStore.recordRolloutPrompts(
    session.owner,
    session.workingDir,
    session.id,
    prompts,
    codexCaptureFloor(session)
  );
}

// ========== Turn-end capture ==========

/** The session fields the turn-end decision reads. */
export interface CodexTurnEndSession extends CodexCaptureSession {
  mode?: string;
  remote?: unknown;
  docker?: unknown;
  isAdopted?: boolean;
}

/** Why a turn end does not capture, or null when it may (the setting is checked separately, after this). */
export function codexTurnEndSkipReason(
  session: CodexTurnEndSession | undefined
): 'no-session' | 'not-codex-rollout' | 'remote' | 'docker' | 'adopted' | null {
  if (!session) return 'no-session';
  if (getCli(session.mode ?? '')?.capabilities.transcript !== 'codex-rollout') return 'not-codex-rollout';
  if (session.remote) return 'remote';
  if (session.docker) return 'docker';
  if (session.isAdopted) return 'adopted';
  return null;
}

export interface CodexTurnEndCaptureDeps {
  /** The synced `readMyMindEnabled` setting. */
  readEnabled(): Promise<boolean>;
  /** The rollout the session owns, created or resumed since `sinceMs`; absent until the routes register. */
  rolloutPathFor?(session: CodexTurnEndSession, sinceMs: number): Promise<string | null>;
  /** False once the session is gone or closing. Asked after the lookup; absent means always live. */
  isLive?(session: CodexTurnEndSession): boolean;
  /** Defaults to `captureCodexRolloutPrompts`. */
  capture?(session: CodexTurnEndSession, rolloutPath: string): Promise<number>;
}

/** What one turn end did, for tests and logs. */
export type CodexTurnEndOutcome =
  | ReturnType<typeof codexTurnEndSkipReason>
  | 'in-flight'
  | 'no-lookup'
  | 'disabled'
  | 'no-rollout'
  | 'captured'
  | 'failed';

/**
 * The turn-end capture for sessions whose CLI keeps a Codex rollout (the
 * server runs it when a session goes idle): the guards, then the lookup, then
 * the capture. Codex has no transcript watcher and no prompt hook, so this is
 * its counterpart of the Claude transcript capture.
 */
export class CodexTurnEndCapture {
  /** Sessions whose capture is running, so an idle that flaps cannot stack reads. */
  private readonly inFlight = new Set<string>();

  constructor(private readonly deps: CodexTurnEndCaptureDeps) {}

  async run(session: CodexTurnEndSession | undefined): Promise<CodexTurnEndOutcome> {
    const skip = codexTurnEndSkipReason(session);
    if (skip || !session) return skip;
    const lookup = this.deps.rolloutPathFor;
    if (!lookup) return 'no-lookup';
    if (this.inFlight.has(session.id)) return 'in-flight';
    this.inFlight.add(session.id);
    try {
      // The setting first: with Read My Mind off nothing walks ~/.codex/sessions.
      if (!(await this.deps.readEnabled())) return 'disabled';
      // An owned rollout was created after the session started (a resumed one is found by its id), so the
      // lookup stops there. Never the capture floor: a rollout created before Read My Mind was switched on
      // is still this session's, and the lookup skips date folders older than what it is given.
      const rolloutPath = await lookup(session, session.createdAt);
      if (!rolloutPath) return 'no-rollout';
      // Deleted during the lookup: capturing now would set the cursor and mark its cleanup just dropped.
      if (this.deps.isLive && !this.deps.isLive(session)) return 'no-session';
      await (this.deps.capture ?? captureCodexRolloutPrompts)(session, rolloutPath);
      return 'captured';
    } catch {
      // The session id only: an error here can carry the rollout's path.
      console.warn(`[IntentStore] Codex capture failed for session ${session.id}`);
      return 'failed';
    } finally {
      this.inFlight.delete(session.id);
    }
  }
}
