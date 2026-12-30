/**
 * @fileoverview Scan `~/.codex/sessions/<yyyy>/<mm>/<dd>/rollout-*.jsonl` for Past
 * Sessions rows, the codex analog of what `scanOmpSessionsHistory()`
 * (omp-transcript.ts) does for omp and `scanProjectDir()` (session-routes.ts)
 * does for Claude's own `~/.claude/projects` transcripts.
 *
 * Without this a codex conversation is invisible to Codeman the moment its
 * session record goes away, even though codex itself never forgot it: the
 * unified list is built from `~/.claude/projects` plus omp's own store, and
 * codex writes to neither. A user who wanted to pick a codex thread back up had
 * to find its id by hand and pass `codexConfig.resumeSessionId` to the API.
 *
 * ## Why this reads windows rather than whole files
 *
 * An omp session file is the conversation only, so its scanner reads each file
 * whole. A codex rollout is not comparable: it carries every reasoning block and
 * every tool call, and its `session_meta` line alone embeds the full base
 * instructions. Measured on a real store of 519 rollouts, the median file is
 * 407 KiB, the 90th percentile 1.3 MiB and the largest 25 MiB, for 381 MiB in
 * total. So this reads a head window for the identity and the opening prompt,
 * and a tail window for the most recent one.
 *
 * The head budget is 128 KiB because `session_meta` runs to roughly 19 KiB and
 * the first real user message lands near 69 KiB behind it, both measured on
 * codex 0.152.1.
 *
 * Most rollouts in a real store are never shown (`codex exec` runs and the
 * threads codex spawns for itself), and the first scan after a restart has to
 * classify every one of them. So the Past Sessions scan reads a
 * {@link FIRST_HEAD_BYTES} window first and stops parsing at the
 * `session_meta` line that marks a rollout internal; only a rollout that window
 * does not settle is read on to the full head window. The scan keeps the next
 * head read in flight while it handles the current one
 * ({@link HEAD_READS_IN_FLIGHT}).
 *
 * ## Where the prompt text comes from
 *
 * Codex has emitted user input under three shapes, and this reads all of them,
 * preferring the ones that carry real input only:
 *
 *  - `event_msg` / `item_completed` with an `item.type` of `UserMessage`, which
 *    is what codex 0.152.1 writes.
 *  - `event_msg` / `user_message`, which older versions wrote.
 *  - `response_item` rows with `role: 'user'`, the last resort. These mix real
 *    input with injected context (AGENTS.md, environment context, compaction
 *    summaries), so they are read only when neither shape above appears, and
 *    the obvious injections are dropped.
 *
 * The shapes, the injected-context rule and the store location live in
 * `codex-rollout-format.ts`, shared with the offline reader `local-history.ts`.
 *
 * ## Reboot restore
 *
 * `resolveCodexPaneThreads()` reuses the same listing, parser and identity cache
 * (but reads the full head through `readHead()`, not the scan's
 * `readScanIdentity()`) to name the thread each dead codex pane was holding, exactly or
 * not at all, for `planRebootRestore()`.
 *
 * @module codex-transcript
 */

import { open, readdir, realpath, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';

import {
  codexMessageFromLine,
  codexSessionsRoot,
  isCodexInjectedContext as isInjectedContext,
} from './codex-rollout-format.js';
import { probePathKind } from './utils/bounded-path-probe.js';
import { LRUMap } from './utils/lru-map.js';

/** Covers `session_meta` (~19 KiB) plus the first user message (~69 KiB behind it). */
const HEAD_BYTES = 131072;

/**
 * The scan's first read of a rollout it has not classified yet: enough for a
 * whole `session_meta` line, which is all it takes to leave a rollout out.
 * Measured on a real store of 3,623 rollouts (codex 0.130 to 0.177), that line
 * runs 18.9 to 23.4 KiB, so this leaves room for base instructions to grow by
 * a third. A rollout whose `session_meta` does not fit, or that the line does
 * not mark internal, is read on to {@link HEAD_BYTES}: a wrong size costs time,
 * never a row.
 */
const FIRST_HEAD_BYTES = 32768;

/** Enough to hold the last few turns' worth of lines without re-reading the file. */
const TAIL_BYTES = 65536;

/**
 * Newest rollouts to REPORT. Counted in emitted rows, not files scanned: the
 * store is mostly sub-agent threads this never returns, so capping files first
 * would spend the budget on rows nobody sees.
 */
const MAX_ROLLOUTS = 400;

/**
 * How many emitted rows also get a tail read for `lastPrompt`. The head read is
 * cached (see below) but the tail cannot be, because appending to a rollout is
 * exactly what changes it, so this is the one genuinely per-request cost and it
 * stays bounded. Counted in emitted rows for the same reason as above — against
 * file index a store of sub-agent threads spends the whole budget before the
 * first row that needed it.
 */
const MAX_TAIL_READS = 100;

/**
 * Head reads ONE Past Sessions scan keeps in flight: the one it is waiting on
 * and the next one. A head read is mostly open, read and close, each a trip
 * through libuv's threadpool (4 workers by default, shared with every other
 * `fs`, `dns.lookup` and `crypto` call), so overlapping two cut the first scan
 * of a real store by about a third. Two and not more: a `CODEX_HOME` on a mount
 * that stopped answering holds one worker per read in flight, and a wider
 * window gained little more (measured with 3 and 4). This is per scan, not per
 * server: every `/api/sessions/unified` request starts its own scan, so
 * overlapping scans add up.
 */
const HEAD_READS_IN_FLIGHT = 2;

/** Directory nesting under `sessions/` is year/month/day; stop well past that. */
const MAX_WALK_DEPTH = 5;

/** A rollout shorter than this cannot hold a complete `session_meta` line. */
const MIN_ROLLOUT_BYTES = 100;

export interface CodexHistorySession {
  /** The rollout's own thread id — the token `codex resume <id>` expects. */
  sessionId: string;
  /**
   * `session_meta.originator`, which codex stamps from
   * CODEX_INTERNAL_ORIGINATOR_OVERRIDE — `codeman_<sessionId>` for every pane
   * Codeman spawns. The only link between a FRESH codex pane and the rollout it
   * is writing, since such a pane knows no thread id of its own.
   */
  originator?: string;
  workingDir: string;
  sizeBytes: number;
  /** ISO timestamp, from the file's own mtime. */
  lastModified: string;
  firstPrompt?: string;
  lastPrompt?: string;
}

/** The half of a rollout that never changes once codex has written it. */
interface RolloutIdentity {
  threadId?: string;
  cwd?: string;
  /**
   * `session_meta.thread_source`, except that a `{ subagent: ... }` source reads
   * as `'subagent'`: guardian reviews stamp that object AND
   * `thread_source: 'guardian_review'`.
   */
  threadSource?: string;
  /** `session_meta.source` when it is a plain string: `'cli'`, `'vscode'`, `'exec'`. */
  sessionSource?: string;
  /** `codeman_<sessionId>` for a pane Codeman spawned; codex's own default otherwise. */
  originator?: string;
  firstPrompt?: string;
}

/**
 * A thread codex spawned for itself: a `thread_spawn` worker or a guardian review.
 * Guardian reviews normally carry the `{ subagent: ... }` source object as well, but
 * `thread_source: 'guardian_review'` alone is enough: such a thread inherits the
 * originator of the pane that asked for it, so letting it through would hand that
 * pane's conversation to the review.
 */
function isCodexSpawnedThread(identity: RolloutIdentity): boolean {
  return identity.threadSource === 'subagent' || identity.threadSource === 'guardian_review';
}

/**
 * A rollout nobody resumes: a thread codex spawned for itself (`thread_spawn`
 * workers, guardian reviews), or a non-interactive `codex exec` run. Exec runs
 * stamp `thread_source: 'user'` like a conversation, so they are told apart by
 * `source` / `originator`. A blocklist on purpose: `cli`, `vscode` and any host
 * codex adds later stay visible.
 *
 * `session_meta` is written once, so an exec run that someone later continues
 * with `codex resume <id>` (in the TUI, or in a Codeman pane through
 * `codexConfig.resumeSessionId`) still reads as exec and stays out of Past
 * Sessions. Accepted: it is rare, and the alternative is reading every rollout
 * past its head.
 */
function isInternalRollout(identity: RolloutIdentity): boolean {
  return isCodexSpawnedThread(identity) || identity.sessionSource === 'exec' || identity.originator === 'codex_exec';
}

/**
 * `session_meta` is written once and never rewritten — the same fact
 * `readCodexRolloutMetaCached()` in session-routes.ts relies on — so a path's
 * identity is cached, and a rescan costs a `stat` per file plus head reads for
 * rollouts this process has not seen before.
 *
 * ⚠️ The first user message is NOT written up front: codex writes it when the
 * user submits. Caching before then pins `firstPrompt: undefined` for the life
 * of the process, and every scan of the home screen, the command palette and the
 * search-index refresh can land in that window — so the row reads as having no
 * prompt until a restart. `shouldCacheIdentity()` is the guard.
 *
 * Bounded, unlike a plain Map: this process runs for days and every new
 * rollout adds an entry. Same reason and same size as `codexRolloutMetaCache`.
 * Rollouts that are never shown go to `internalRollouts` instead.
 */
const identityCache = new LRUMap<string, RolloutIdentity>({ maxSize: 4096 });

/**
 * Paths of rollouts `isInternalRollout()` leaves out, cached apart from
 * `identityCache` and on first sight: one is never shown, so a prompt written
 * later cannot change anything. Kept apart because a real store holds thousands
 * of `codex exec` runs; in `identityCache` they would evict the identities of the
 * rows that ARE shown and, past its bound, have every head re-read on every
 * scan. An entry is only a path, so this bound can be far larger.
 */
const internalRollouts = new LRUMap<string, true>({ maxSize: 65536 });

/**
 * Is this identity settled enough to keep?
 *
 * A known `firstPrompt` settles it. So does a head read that FILLED its window,
 * which means the prompt is genuinely not in the first `HEAD_BYTES` rather than
 * not written yet. A short file with no prompt is the ambiguous case — codex is
 * still to write one — so that one is re-read next scan.
 */
function shouldCacheIdentity(identity: RolloutIdentity, fileSize: number): boolean {
  if (!identity.threadId) return false;
  return identity.firstPrompt !== undefined || fileSize >= HEAD_BYTES;
}

/** Read at most `bytes` from the front of a file. Returns '' when unreadable. */
async function readHead(path: string, bytes: number): Promise<string> {
  const fh = await open(path, 'r').catch(() => null);
  if (!fh) return '';
  try {
    const buf = Buffer.alloc(bytes);
    const { bytesRead } = await fh.read(buf, 0, bytes, 0);
    return buf.subarray(0, bytesRead).toString('utf-8');
  } catch {
    return '';
  } finally {
    await fh.close().catch(() => {});
  }
}

/**
 * The identity the Past Sessions scan needs, in as few bytes as settle it.
 *
 * Reads {@link FIRST_HEAD_BYTES} first. When `session_meta` there already
 * marks the rollout internal, that is the answer: the scan leaves such a
 * rollout out on that verdict alone, and no later line can undo it (every
 * field is first-wins). Otherwise the read goes on to {@link HEAD_BYTES} from
 * where it stopped, and the whole window is parsed as `readHead()` +
 * `parseIdentity()` would.
 */
async function readScanIdentity(path: string): Promise<RolloutIdentity> {
  const fh = await open(path, 'r').catch(() => null);
  if (!fh) return parseIdentity('');
  try {
    const buf = Buffer.alloc(HEAD_BYTES);
    const first = await fh.read(buf, 0, FIRST_HEAD_BYTES, 0);
    let length = first.bytesRead;
    if (length === FIRST_HEAD_BYTES) {
      const identity = parseIdentity(buf.subarray(0, length).toString('utf-8'), { stopWhenInternal: true });
      if (identity.threadId && isInternalRollout(identity)) return identity;
      const rest = await fh.read(buf, length, HEAD_BYTES - length, length);
      length += rest.bytesRead;
    }
    return parseIdentity(buf.subarray(0, length).toString('utf-8'), { stopWhenInternal: true });
  } catch {
    return parseIdentity('');
  } finally {
    await fh.close().catch(() => {});
  }
}

/**
 * Read at most `bytes` from the end of a file, dropping the leading partial
 * line so every line handed back parses.
 */
async function readTail(path: string, size: number, bytes: number): Promise<string> {
  const fh = await open(path, 'r').catch(() => null);
  if (!fh) return '';
  try {
    const want = Math.min(bytes, size);
    const buf = Buffer.alloc(want);
    const { bytesRead } = await fh.read(buf, 0, want, size - want);
    const text = buf.subarray(0, bytesRead).toString('utf-8');
    if (want >= size) return text; // whole file, nothing was cut
    const nl = text.indexOf('\n');
    return nl === -1 ? '' : text.slice(nl + 1);
  } catch {
    return '';
  } finally {
    await fh.close().catch(() => {});
  }
}

/**
 * One line's user-prompt text, whichever of the three shapes it is. The shapes
 * and the injected-context rule are shared with the offline history reader
 * (`codex-rollout-format.ts`), so the two never disagree about what a prompt is.
 */
function userPromptFromLine(entry: unknown): { text: string; injectionProne: boolean } | null {
  const message = codexMessageFromLine(entry);
  if (!message || message.role !== 'user') return null;
  const text = message.text.trim();
  return text ? { text, injectionProne: message.injectionProne } : null;
}

/** Collapse to one line and cap, so a row carries a title rather than an essay. */
function asPreview(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > 200 ? `${flat.slice(0, 200)}…` : flat;
}

/**
 * Parse a head window into the facts about a rollout that never change.
 *
 * With `stopWhenInternal`, parsing ends at the `session_meta` line that marks
 * the rollout internal ({@link isInternalRollout}), and the identity comes back
 * without `firstPrompt`. Only the Past Sessions scan asks for that: it drops
 * such a rollout on the verdict alone. Every field is first-wins, so no later
 * line could have made it a row. Parsing the rest of the window was most of a
 * head's cost, since a real store is mostly rollouts that are left out.
 */
function parseIdentity(head: string, opts: { stopWhenInternal?: boolean } = {}): RolloutIdentity {
  const out: RolloutIdentity = {};
  let fallback: string | undefined;
  for (let start = 0; start < head.length; ) {
    const nl = head.indexOf('\n', start);
    const end = nl === -1 ? head.length : nl;
    const line = head.slice(start, end);
    start = end + 1;
    if (!line) continue;
    let entry: {
      type?: string;
      payload?: {
        id?: string;
        session_id?: string;
        cwd?: string;
        thread_source?: string;
        source?: unknown;
        originator?: string;
        type?: string;
        role?: string;
        content?: unknown;
        message?: unknown;
        item?: { type?: string; content?: unknown };
      };
    };
    try {
      entry = JSON.parse(line);
    } catch {
      continue; // truncated tail of the window, or a malformed line
    }
    const p = entry.payload;
    if (entry.type === 'session_meta' && p) {
      out.threadId ??= p.id || p.session_id;
      out.cwd ??= p.cwd;
      const source = p.source;
      const subagent =
        typeof source === 'object' && source !== null && Boolean((source as { subagent?: unknown }).subagent);
      out.threadSource ??= subagent ? 'subagent' : p.thread_source;
      if (typeof source === 'string') out.sessionSource ??= source;
      out.originator ??= p.originator;
      if (opts.stopWhenInternal && out.threadId && isInternalRollout(out)) return out;
    } else if (entry.type === 'turn_context' && p) {
      out.cwd ??= p.cwd;
    }
    if (out.firstPrompt) continue;
    const prompt = userPromptFromLine(entry);
    if (!prompt) continue;
    if (!prompt.injectionProne) {
      out.firstPrompt = asPreview(prompt.text);
    } else if (!fallback && !isInjectedContext(prompt.text)) {
      fallback = asPreview(prompt.text);
    }
  }
  out.firstPrompt ??= fallback;
  return out;
}

/** The most recent user prompt in a tail window, or undefined. */
function parseLastPrompt(tail: string): string | undefined {
  let best: string | undefined;
  let fallback: string | undefined;
  for (const line of tail.split('\n')) {
    if (!line) continue;
    try {
      const prompt = userPromptFromLine(JSON.parse(line));
      if (!prompt) continue;
      if (!prompt.injectionProne) best = asPreview(prompt.text);
      else if (!isInjectedContext(prompt.text)) fallback = asPreview(prompt.text);
    } catch {
      // Malformed line — keep scanning.
    }
  }
  return best ?? fallback;
}

/** Every rollout file under `sessions/`, newest first. */
async function listRollouts(root: string): Promise<Array<{ path: string; mtimeMs: number; size: number }>> {
  const files: Array<{ path: string; mtimeMs: number; size: number }> = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > MAX_WALK_DEPTH) return;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => null);
    if (!entries) return;
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
      const st = await stat(full).catch(() => null);
      if (!st || st.size < MIN_ROLLOUT_BYTES) continue;
      files.push({ path: full, mtimeMs: st.mtimeMs, size: st.size });
    }
  };
  await walk(root, 0);
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return files;
}

/**
 * Codex conversations on this host, newest first, for the unified session list.
 *
 * Sub-agent threads (guardian reviews included) and `codex exec` runs are left
 * out: they are not something a person picks back up, and on a real store they
 * outnumber the threads that are, enough to fill `MAX_ROLLOUTS` on their own.
 * Guardian reviews also carry the originator of the pane that asked for them,
 * so leaving them in would let `codexThreadBySessionId()` fold the pane onto
 * the review.
 */
export async function scanCodexSessionsHistory(): Promise<CodexHistorySession[]> {
  const files = await listRollouts(codexSessionsRoot());
  const out: CodexHistorySession[] = [];

  // Head reads started ahead of the loop, by index. A read the loop never gets
  // to (the row cap was reached first) or no longer needs (an overlapping scan
  // classified that rollout meanwhile) settles on its own: it never rejects.
  const ahead = new Map<number, Promise<RolloutIdentity>>();
  let nextAhead = 0;
  const needsHead = (path: string) => !internalRollouts.get(path) && !identityCache.get(path);

  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    if (out.length >= MAX_ROLLOUTS) break;

    for (const end = Math.min(files.length, i + HEAD_READS_IN_FLIGHT); nextAhead < end; nextAhead++) {
      const path = files[nextAhead].path;
      if (needsHead(path)) ahead.set(nextAhead, readScanIdentity(path));
    }
    const started = ahead.get(i);
    ahead.delete(i);

    if (internalRollouts.get(file.path)) continue;
    let identity = identityCache.get(file.path);
    if (!identity) {
      identity = await (started ?? readScanIdentity(file.path));
      if (identity.threadId && isInternalRollout(identity)) {
        internalRollouts.set(file.path, true);
        continue;
      }
      if (shouldCacheIdentity(identity, file.size)) identityCache.set(file.path, identity);
    }
    if (!identity.threadId) continue;
    // A row with no directory has nowhere to resume INTO, and emitting an empty
    // one makes a click post `workingDir: ''`. omp drops such a row; so does this.
    if (!identity.cwd) continue;

    const lastPrompt =
      out.length < MAX_TAIL_READS ? parseLastPrompt(await readTail(file.path, file.size, TAIL_BYTES)) : undefined;

    out.push({
      sessionId: identity.threadId,
      originator: identity.originator,
      workingDir: identity.cwd,
      sizeBytes: file.size,
      lastModified: new Date(file.mtimeMs).toISOString(),
      firstPrompt: identity.firstPrompt,
      lastPrompt: lastPrompt ?? identity.firstPrompt,
    });
  }

  return out;
}

/**
 * Which codex thread each Codeman-spawned pane is writing, keyed by Codeman
 * session id.
 *
 * Codeman spawns every codex pane with
 * CODEX_INTERNAL_ORIGINATOR_OVERRIDE=codeman_<sessionId>, and codex stamps that
 * into `session_meta.originator`. That is the ONLY link between a fresh codex
 * pane and the rollout it is writing: such a pane knows no thread id of its own,
 * so it cannot be folded into its own Past-Sessions row from its own side.
 *
 * Newest wins. `/new` typed inside the codex TUI leaves several rollouts sharing
 * one originator, and the pane is on the most recent — so this expects `rows`
 * newest-first, as `scanCodexSessionsHistory()` returns them.
 */
export function codexThreadBySessionId(rows: CodexHistorySession[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const row of rows) {
    const owner = /^codeman_(.+)$/.exec(row.originator ?? '')?.[1];
    if (owner && !out.has(owner)) out.set(owner, row.sessionId);
  }
  return out;
}

/** One dead codex pane whose conversation a reboot restore would resume. */
export interface CodexPaneThreadRequest {
  /** The Codeman session id: the pane stamped `codeman_<sessionId>` into every rollout it created. */
  sessionId: string;
  /** The session's workspace. The rollout's own `cwd` must name the same directory. */
  workingDir: string;
  /** When the session was created, in ms. A rollout the pane created cannot be older. */
  createdAt: number;
  /** The thread the pane was launched to resume (`codexConfig.resumeSessionId`), if any. */
  resumeId?: string;
  /**
   * The pane's last Enter (`SessionState.lastSubmitAt`), in ms; absent or 0 when it never
   * submitted. A thread switched with `/resume` inside the TUI is neither an owned
   * rollout nor the launch resume id, but the Enter that switched it, and every prompt
   * after it, is later than the last write to the rollout the pane LEFT. So a chosen
   * rollout written before this (by more than {@link SUBMIT_WRITE_TOLERANCE_MS}) is
   * not the pane's thread, and the answer is `null`.
   */
  lastSubmitAt?: number;
}

/**
 * Read budgets for {@link resolveCodexPaneThreads}. Prefix reads are the cheap
 * negative test (a few KiB per rollout); head reads are the full `HEAD_BYTES`
 * window the identity is parsed from. A request still undecided when either runs
 * out resolves to `null`, never to a guess.
 */
export interface CodexPaneThreadBudget {
  maxPrefixReads: number;
  maxHeadReads: number;
}

/**
 * Sized on a synthetic store of 36,000 rollouts (ten times a real one) with real-sized
 * `session_meta` lines: a pane whose rollout was written shortly before the reboot is
 * found within a few hundred prefix reads, and a pane the store holds nothing for stops
 * at 5,000, about 3 s with a cold page cache, most of it listing the store.
 */
export const DEFAULT_CODEX_PANE_THREAD_BUDGET: Readonly<CodexPaneThreadBudget> = {
  maxPrefixReads: 5_000,
  maxHeadReads: 512,
};

/**
 * Enough to hold `session_meta`'s keys up to and including `originator`, which
 * real rollouts put 200 to 650 bytes in (codex 0.120 to 0.175); the base
 * instructions follow it. A rollout whose prefix does not show the key falls
 * through to a full head read rather than being judged on this window.
 */
const PREFIX_BYTES = 4096;

/** A rollout created by a pane cannot predate the pane by more than clock skew. */
const PANE_CLOCK_SKEW_MS = 60_000;

/**
 * How much later than the chosen rollout's last write the pane's last Enter may be
 * and still be the thread it was on. Codex writes the submitted message to the
 * rollout as the turn starts, so a prompt sent to this thread leaves an mtime AFTER
 * the stamp; the slack only covers an Enter that wrote nothing at once (a menu key,
 * an approval answer) and filesystem timestamp granularity.
 */
export const SUBMIT_WRITE_TOLERANCE_MS = 5_000;

const CODEX_THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Same directory: the exact spelling, or two spellings that resolve to one real path.
 *
 * Both paths are user-chosen (the session's workspace, and whatever `cwd` the rollout
 * recorded), and this runs during boot, before the server listens, so neither is touched
 * with an unbounded call: each is probed bounded first (#516), and anything but a
 * directory that answered (absent, a file, a mount that stopped answering) is not a
 * match, so the pane is not offered rather than the boot waiting on a dead mount.
 */
async function sameDirectory(a: string, b: string): Promise<boolean> {
  const [ka, kb] = await Promise.all([probePathKind(a), probePathKind(b)]);
  if (ka !== 'directory' || kb !== 'directory') return false;
  if (a === b) return true;
  const [ra, rb] = await Promise.all([realpath(a).catch(() => null), realpath(b).catch(() => null)]);
  return ra !== null && ra === rb;
}

/**
 * Which codex thread each dead pane was holding, for reboot restore. One walk of
 * the store answers every request.
 *
 * The answer is EXACT or it is `null`. Two kinds of evidence count, and nothing
 * else does (never the newest rollout in a directory, never cwd alone):
 *
 *  - a rollout whose `session_meta.originator` is this pane's `codeman_<id>`
 *    (codex stamps CODEX_INTERNAL_ORIGINATOR_OVERRIDE there), not older than the
 *    session, and not a sub-agent thread codex spawned for itself;
 *  - the rollout of the thread the pane was launched to resume, found by its
 *    file name, because a resumed rollout keeps its original `session_meta`.
 *
 * When both exist, or `/new` inside the TUI left several owned rollouts, the
 * pane was on the one written last, which is the rule `codexThreadBySessionId()`
 * applies. Two candidates written in the same millisecond, a candidate whose
 * `cwd` is another directory, a candidate last written before the pane's last
 * Enter (the pane moved to another thread with `/resume` inside the TUI, which
 * leaves no originator stamp; see {@link CodexPaneThreadRequest.lastSubmitAt}),
 * or a budget that ran out before the store was read far enough back all answer
 * `null`, and the session is not offered. An aborted `options.signal` answers
 * `null` for every pane and stops the walk at its next read.
 *
 * Bounded: the walk stops at the oldest session's creation time (minus clock
 * skew), owned rollouts are recognised from a {@link PREFIX_BYTES} prefix, and
 * only a prefix that names a pending pane, or does not show the key at all,
 * costs a full head read.
 */
async function resolveCodexPaneRollouts(
  requests: readonly CodexPaneThreadRequest[],
  budget: CodexPaneThreadBudget = DEFAULT_CODEX_PANE_THREAD_BUDGET,
  options: { signal?: AbortSignal; sessionsRoot?: string } = {}
) {
  type Rollout = { path: string; size: number; threadId: string };
  const allNull = () => new Map<string, Rollout | null>(requests.map((r) => [r.sessionId, null]));
  const out = allNull();
  if (requests.length === 0) return out;
  // A caller that gave up (the boot deadline) has answered null already; stop reading.
  const aborted = () => options.signal?.aborted === true;

  const files = await listRollouts(options.sessionsRoot ?? codexSessionsRoot());
  if (aborted()) return allNull();
  let prefixReads = 0;
  let headReads = 0;

  // Read once per call even when the shared cache declines it (a rollout with no
  // prompt yet), so verifying a candidate never costs a second head read.
  const readThisCall = new Map<string, RolloutIdentity>();
  const identityOf = async (file: { path: string; size: number }): Promise<RolloutIdentity | null> => {
    const known = readThisCall.get(file.path) ?? identityCache.get(file.path);
    if (known) return known;
    if (headReads >= budget.maxHeadReads) return null;
    headReads++;
    const identity = parseIdentity(await readHead(file.path, HEAD_BYTES));
    if (shouldCacheIdentity(identity, file.size)) identityCache.set(file.path, identity);
    readThisCall.set(file.path, identity);
    return identity;
  };

  interface Pending {
    req: CodexPaneThreadRequest;
    floor: number;
    needle: string;
    originator: string;
    /** The newest owned rollout seen so far. */
    best?: { path: string; size: number; mtimeMs: number; threadId: string };
    /** A second owned rollout with the same mtime as `best`. */
    tie: boolean;
    /** Owned rollouts older than `best` cannot change the answer. */
    settled: boolean;
  }
  const pending: Pending[] = requests.map((req) => ({
    req,
    floor: req.createdAt - PANE_CLOCK_SKEW_MS,
    needle: `"originator":"codeman_${req.sessionId}"`,
    originator: `codeman_${req.sessionId}`,
    tie: false,
    settled: false,
  }));

  // Owned rollouts, newest first. `exhaustedAt` is the mtime of the rollout a
  // budget ran out on: a request that rollout could still have changed answers null.
  let exhaustedAt: number | undefined;
  for (const file of files) {
    const open = pending.filter((p) => !p.settled && file.mtimeMs >= p.floor);
    for (const p of open) {
      if (p.best && file.mtimeMs < p.best.mtimeMs) p.settled = true;
    }
    const live = open.filter((p) => !p.settled);
    if (live.length === 0) {
      if (pending.every((p) => p.settled || file.mtimeMs < p.floor)) break;
      continue;
    }
    if (aborted()) return allNull();
    if (prefixReads >= budget.maxPrefixReads) {
      exhaustedAt = file.mtimeMs;
      break;
    }
    prefixReads++;
    const prefix = await readHead(file.path, PREFIX_BYTES);
    const firstLine = prefix.split('\n', 1)[0];
    const showsOriginator = firstLine.includes('"type":"session_meta"') && firstLine.includes('"originator":"');
    if (showsOriginator && !live.some((p) => firstLine.includes(p.needle))) continue;

    const identity = await identityOf(file);
    if (!identity) {
      exhaustedAt = file.mtimeMs;
      break;
    }
    if (isCodexSpawnedThread(identity) || !identity.threadId) continue;
    const owner = live.find((p) => p.originator === identity.originator);
    if (!owner) continue;
    if (!owner.best) {
      owner.best = { path: file.path, size: file.size, mtimeMs: file.mtimeMs, threadId: identity.threadId };
    } else if (identity.threadId !== owner.best.threadId) {
      owner.tie = true; // same mtime as `best`, or it would have settled above
    }
  }

  for (const p of pending) {
    if (exhaustedAt !== undefined && !p.settled && exhaustedAt >= p.floor) continue;
    if (p.tie) continue;

    const candidates: Array<{ path: string; size: number; mtimeMs: number; threadId: string }> = [];
    if (p.best) candidates.push(p.best);
    const resumeId = p.req.resumeId;
    if (resumeId && CODEX_THREAD_ID.test(resumeId)) {
      const named = files.filter((f) => basename(f.path).endsWith(`-${resumeId}.jsonl`));
      if (named.length > 1) continue; // two files claim one thread id
      if (named.length === 1 && named[0].path !== p.best?.path) {
        candidates.push({ ...named[0], threadId: resumeId });
      }
    }
    if (candidates.length === 0) continue;
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const chosen = candidates[0];
    if (candidates.length > 1 && candidates[1].mtimeMs === chosen.mtimeMs) continue;

    // A pane that switched threads with `/resume` inside the TUI submitted after the
    // last write to the thread it left: that thread is not the one it was on.
    const submitAt = p.req.lastSubmitAt ?? 0;
    if (submitAt > chosen.mtimeMs + SUBMIT_WRITE_TOLERANCE_MS) continue;

    if (aborted()) return allNull();
    // Verified from the rollout itself, whichever way it was found.
    const identity = await identityOf(chosen);
    if (!identity || identity.threadId !== chosen.threadId || isCodexSpawnedThread(identity)) continue;
    if (!CODEX_THREAD_ID.test(chosen.threadId)) continue;
    if (!identity.cwd || !(await sameDirectory(identity.cwd, p.req.workingDir))) continue;
    out.set(p.req.sessionId, chosen);
  }

  return aborted() ? allNull() : out;
}

export async function resolveCodexPaneThreads(
  requests: readonly CodexPaneThreadRequest[],
  budget?: CodexPaneThreadBudget,
  options?: { signal?: AbortSignal }
): Promise<Map<string, string | null>> {
  const rollouts = await resolveCodexPaneRollouts(requests, budget, options);
  return new Map(Array.from(rollouts, ([sessionId, rollout]) => [sessionId, rollout?.threadId ?? null]));
}

/** A bounded conversation sample from the same ownership-checked rollout used for reboot restore. */
export async function readCodexPaneConversation(
  request: CodexPaneThreadRequest,
  codexHome?: string
): Promise<Array<{ role: 'user' | 'assistant'; text: string }>> {
  const sessionsRoot = codexHome ? join(codexHome, 'sessions') : undefined;
  const rollout = (await resolveCodexPaneRollouts([request], undefined, { sessionsRoot })).get(request.sessionId);
  if (!rollout) return [];
  const whole = rollout.size <= HEAD_BYTES + TAIL_BYTES;
  const head = await readHead(rollout.path, whole ? rollout.size : HEAD_BYTES);
  const windows = whole
    ? [head]
    : [head.slice(0, head.lastIndexOf('\n') + 1), await readTail(rollout.path, rollout.size, TAIL_BYTES)];
  return windows.flatMap((window) => {
    const messages = window.split('\n').flatMap((line) => {
      try {
        const message = codexMessageFromLine(JSON.parse(line));
        if (message && !isInjectedContext(message.text)) return [message];
      } catch {
        // A partial or malformed rollout row.
      }
      return [];
    });
    // Codex mirrors messages into several row types. Prefer the event or item
    // representation for matching response rows, keeping legacy-only turns.
    const mirrors = new Set(messages.filter((m) => m.shape !== 'response').map((m) => `${m.role}:${m.text.trim()}`));
    return messages
      .filter((m) => m.shape !== 'response' || !mirrors.has(`${m.role}:${m.text.trim()}`))
      .map(({ role, text }) => ({ role, text }));
  });
}

/** Test seam: drop the per-path identity cache. */
export function __clearCodexIdentityCache(): void {
  identityCache.clear();
  internalRollouts.clear();
}
