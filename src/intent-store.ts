/**
 * @fileoverview Read My Mind intent store: per-case profiles of user intent.
 *
 * Feeds the Read My Mind predictor (`docs/readmymind-plan.md`). Each profile
 * pairs user/agent-stated `goals` with the user's recently captured prompts,
 * keyed by owner + realpath(workingDir) so the profile survives `/clear`,
 * respawns, and session churn, and so multi-user scoping is structural (two
 * owners of the same directory get distinct profiles).
 *
 * Capture rides the session transcript (`transcript:user_prompt`), not the
 * input paths: `POST /input` sees only programmatic prompts and the WS channel
 * delivers raw keystrokes, so neither yields clean submitted prompts. A Codex
 * session has no transcript watcher, so its prompts come from its rollout
 * (`recordRolloutPrompts`), timestamped by the rollout itself.
 *
 * Rollout capture reads back in time, so the file also keeps two pieces of
 * capture state the user never sets: `captureOnSince` (when `readMyMindEnabled`
 * last turned on; nothing older is taken, so capture is never retroactive) and
 * `rolloutMarks` (per session, the newest rollout prompt already taken; outside
 * the 50-prompt FIFO, so another session's prompts cannot push it out).
 *
 * Prompts can contain secrets, so the state file is written 0600 (same posture
 * as `users.json`) and the store is never fed into `/api/search`.
 *
 * Pure helpers (`deriveIntentKey`, `sanitizePromptText`, `isCapturablePrompt`,
 * `appendPrompt`) are exported for unit tests; the `IntentStore` class adds the
 * IO. Writes are atomic (tmp + rename) and synchronous: mutations arrive at
 * human prompting pace, so there is nothing to debounce and no timer to leak.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { dataPath } from './config/instance.js';
import { KEEP_WARM_NUDGE } from './prompt-cache-keepwarm.js';
import type { IntentProfile, IntentPromptEntry } from './types/index.js';

// ========== Limits ==========

/** Max stored profiles; lowest `updatedAt` is evicted first. */
export const MAX_INTENT_PROFILES = 200;

/** Max captured prompts per profile (FIFO). */
export const MAX_RECENT_PROMPTS = 50;

/** Max characters kept per captured prompt. */
export const MAX_PROMPT_CHARS = 500;

/** Max characters for the `goals` field. */
export const MAX_GOALS_CHARS = 8192;

/** Prompts shorter than this are menu digits / Esc artifacts, not intent. */
const MIN_PROMPT_CHARS = 3;

// ========== Pure helpers ==========

/** Stable per-case key: owner + resolved workingDir, hashed. */
export function deriveIntentKey(owner: string | undefined, workingDir: string): string {
  return createHash('sha256')
    .update(`${owner ?? ''}:${workingDir}`)
    .digest('hex')
    .slice(0, 16);
}

/**
 * Transcript user entries that are not typed intent: local slash-command echo,
 * hook/system wrappers, and interrupt markers.
 */
export function isCapturablePrompt(text: string): boolean {
  if (text.includes('<command-name>') || text.includes('<local-command-stdout>')) return false;
  if (text.startsWith('<system-reminder>')) return false;
  if (text.startsWith('Caveat: The messages below')) return false;
  if (text.startsWith('[Request interrupted')) return false;
  // Codeman's own prompt-cache keep-alive turn is not something the user meant. The exact
  // text, so a prompt of the user's that merely mentions it is still captured.
  if (text.trim() === KEEP_WARM_NUDGE) return false;
  return true;
}

/**
 * Collapse a transcript prompt to a bounded single line, or null when it is
 * too short to mean anything (menu digits, Esc artifacts).
 */
export function sanitizePromptText(raw: string): string | null {
  const text = raw
    .replace(/[\r\n]+/g, ' ')
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
    .trim();
  if (text.length < MIN_PROMPT_CHARS) return null;
  return text.length > MAX_PROMPT_CHARS ? text.slice(0, MAX_PROMPT_CHARS) : text;
}

/**
 * Fold one prompt into a profile: consecutive duplicates collapse (auto-resume
 * "continue" spam), FIFO cap applies. Returns a new profile object.
 */
export function appendPrompt(profile: IntentProfile, entry: IntentPromptEntry): IntentProfile {
  // Never backwards: a rollout prompt is captured when its turn ENDS, so its timestamp can
  // be older than a prompt another session recorded meanwhile, and `updatedAt` drives eviction.
  const updatedAt = Math.max(profile.updatedAt, entry.ts);
  const last = profile.recentPrompts[profile.recentPrompts.length - 1];
  if (last && last.text === entry.text) {
    return { ...profile, updatedAt };
  }
  const recentPrompts = [...profile.recentPrompts, entry].slice(-MAX_RECENT_PROMPTS);
  return { ...profile, recentPrompts, updatedAt };
}

// ========== Store ==========

/** Most per-session rollout marks kept; the oldest go first (a deleted session's mark is pruned anyway). */
export const MAX_ROLLOUT_MARKS = 1000;

interface IntentStoreFile {
  version: 1;
  profiles: IntentProfile[];
  /** Epoch ms `readMyMindEnabled` last turned on; absent while it is off. */
  captureOnSince?: number;
  /** Per session id: the timestamp of the newest rollout prompt already taken. */
  rolloutMarks?: Record<string, number>;
}

export class IntentStore {
  private profiles: Map<string, IntentProfile> | null = null;
  private captureOnSince: number | null = null;
  private rolloutMarks = new Map<string, number>();

  private get filePath(): string {
    return dataPath('intents.json');
  }

  // ----- Public API -----

  /** Drop the in-memory copy so the next call re-reads intents.json (after a config restore replaced it). */
  reload(): void {
    this.profiles = null;
  }

  /**
   * Keep `captureOnSince` in step with the `readMyMindEnabled` setting. Called by
   * `PUT /api/settings` with the merged value and the value before it, and once at
   * boot (`wasEnabled === enabled`). Turning on stamps now; on with no stamp (an
   * install that had it on before the stamp existed, or a lost file) stamps now;
   * off clears it. Writes only when something changed.
   */
  noteCaptureSetting(enabled: boolean, wasEnabled: boolean = enabled, now: number = Date.now()): void {
    this.load();
    const next = enabled ? (wasEnabled && this.captureOnSince !== null ? this.captureOnSince : now) : null;
    if (next === this.captureOnSince) return;
    this.captureOnSince = next;
    this.persist();
  }

  /** When capture last turned on, or null while it is off (or never stamped). */
  getCaptureOnSince(): number | null {
    this.load();
    return this.captureOnSince;
  }

  /**
   * The oldest moment a rollout prompt may come from to be captured: capture is
   * on (the caller checked), so a missing stamp is stamped now rather than read
   * as "since forever".
   */
  captureFloor(now: number = Date.now()): number {
    this.load();
    if (this.captureOnSince === null) {
      this.captureOnSince = now;
      this.persist();
    }
    return this.captureOnSince;
  }

  /** Drop a session's rollout mark (the session was deleted). */
  forgetRolloutMark(sessionId: string): void {
    this.load();
    if (this.rolloutMarks.delete(sessionId)) this.persist();
  }

  /** Keep only the rollout marks of these sessions (boot, after a successful restore). */
  pruneRolloutMarks(keep: Iterable<string>): void {
    this.load();
    const keepSet = new Set(keep);
    let changed = false;
    for (const id of [...this.rolloutMarks.keys()]) {
      if (!keepSet.has(id)) {
        this.rolloutMarks.delete(id);
        changed = true;
      }
    }
    if (changed) this.persist();
  }

  /**
   * The profile for a session's case. Never persists on read: an absent
   * profile returns an empty transient one (`updatedAt: 0`).
   */
  getProfile(owner: string | undefined, workingDir: string): IntentProfile {
    const dir = this.resolveDir(workingDir);
    const key = deriveIntentKey(owner, dir);
    return this.load().get(key) ?? this.emptyProfile(key, dir);
  }

  /**
   * Capture one submitted prompt. Returns true when it was recorded (passed
   * the capturability filter and sanitization).
   */
  recordPrompt(
    owner: string | undefined,
    workingDir: string,
    sessionId: string,
    rawText: string,
    ts: number = Date.now()
  ): boolean {
    if (!isCapturablePrompt(rawText)) return false;
    const text = sanitizePromptText(rawText);
    if (text === null) return false;

    const dir = this.resolveDir(workingDir);
    const key = deriveIntentKey(owner, dir);
    const profiles = this.load();
    const profile = profiles.get(key) ?? this.emptyProfile(key, dir);
    profiles.set(key, appendPrompt(profile, { ts, sessionId, text }));
    this.evictOverflow(profiles);
    this.persist();
    return true;
  }

  /**
   * Capture prompts read from a session's own rollout. Only prompts newer than
   * both `floorTs` (the session's start, or capture turning on) and this
   * session's rollout mark (the newest prompt it already took) are taken, so
   * re-reading overlapping windows, or two readers at once, never records a
   * prompt twice. The mark is kept per session outside the profile's FIFO and
   * persisted. Returns how many were recorded.
   */
  recordRolloutPrompts(
    owner: string | undefined,
    workingDir: string,
    sessionId: string,
    prompts: ReadonlyArray<{ ts: number; text: string }>,
    floorTs: number
  ): number {
    if (prompts.length === 0) return 0;
    const dir = this.resolveDir(workingDir);
    const key = deriveIntentKey(owner, dir);
    const profiles = this.load();
    let profile = profiles.get(key) ?? this.emptyProfile(key, dir);
    const mark = this.rolloutMarks.get(sessionId);
    let high = Math.max(floorTs, mark ?? -Infinity);

    let recorded = 0;
    let newestSeen = mark;
    for (const prompt of [...prompts].sort((a, b) => a.ts - b.ts)) {
      if (!(prompt.ts > high)) continue;
      // Past the mark even when it is not kept (a keep-alive, an artifact): it is never looked at again.
      high = prompt.ts;
      newestSeen = prompt.ts;
      if (!isCapturablePrompt(prompt.text)) continue;
      const text = sanitizePromptText(prompt.text);
      if (text === null) continue;
      profile = appendPrompt(profile, { ts: prompt.ts, sessionId, text });
      recorded++;
    }
    if (newestSeen !== undefined && newestSeen !== mark) this.setRolloutMark(sessionId, newestSeen);
    if (recorded > 0) {
      profiles.set(key, profile);
      this.evictOverflow(profiles);
    }
    if (recorded > 0 || newestSeen !== mark) this.persist();
    return recorded;
  }

  /** Replace the goals text (bounded). Returns the updated profile. */
  setGoals(owner: string | undefined, workingDir: string, goals: string): IntentProfile {
    const dir = this.resolveDir(workingDir);
    const key = deriveIntentKey(owner, dir);
    const profiles = this.load();
    const profile = profiles.get(key) ?? this.emptyProfile(key, dir);
    const updated: IntentProfile = { ...profile, goals: goals.slice(0, MAX_GOALS_CHARS), updatedAt: Date.now() };
    profiles.set(key, updated);
    this.evictOverflow(profiles);
    this.persist();
    return updated;
  }

  /** Forget everything for a case. Returns true when a profile existed. */
  deleteProfile(owner: string | undefined, workingDir: string): boolean {
    const dir = this.resolveDir(workingDir);
    const key = deriveIntentKey(owner, dir);
    const profiles = this.load();
    const existed = profiles.delete(key);
    if (existed) this.persist();
    return existed;
  }

  // ----- Internals -----

  private setRolloutMark(sessionId: string, ts: number): void {
    this.rolloutMarks.delete(sessionId);
    this.rolloutMarks.set(sessionId, ts);
    while (this.rolloutMarks.size > MAX_ROLLOUT_MARKS) {
      let oldestId: string | null = null;
      let oldestTs = Infinity;
      for (const [id, markTs] of this.rolloutMarks) {
        if (markTs < oldestTs) {
          oldestTs = markTs;
          oldestId = id;
        }
      }
      if (oldestId === null) return;
      this.rolloutMarks.delete(oldestId);
    }
  }

  private emptyProfile(key: string, workingDir: string): IntentProfile {
    return { key, workingDir, updatedAt: 0, goals: '', recentPrompts: [] };
  }

  private resolveDir(workingDir: string): string {
    try {
      return realpathSync(workingDir);
    } catch {
      return workingDir;
    }
  }

  private load(): Map<string, IntentProfile> {
    if (this.profiles) return this.profiles;
    this.profiles = new Map();
    this.captureOnSince = null;
    this.rolloutMarks = new Map();
    try {
      if (existsSync(this.filePath)) {
        const parsed = JSON.parse(readFileSync(this.filePath, 'utf-8')) as IntentStoreFile;
        if (parsed && Array.isArray(parsed.profiles)) {
          for (const profile of parsed.profiles) {
            if (profile && typeof profile.key === 'string') this.profiles.set(profile.key, profile);
          }
        }
        if (parsed && Number.isFinite(parsed.captureOnSince)) this.captureOnSince = parsed.captureOnSince as number;
        if (parsed?.rolloutMarks && typeof parsed.rolloutMarks === 'object') {
          for (const [id, ts] of Object.entries(parsed.rolloutMarks)) {
            if (Number.isFinite(ts)) this.rolloutMarks.set(id, ts);
          }
        }
      }
    } catch (err) {
      console.warn(`[IntentStore] Failed to load ${this.filePath}, starting empty:`, err);
    }
    return this.profiles;
  }

  private evictOverflow(profiles: Map<string, IntentProfile>): void {
    while (profiles.size > MAX_INTENT_PROFILES) {
      let oldestKey: string | null = null;
      let oldestAt = Infinity;
      for (const [key, profile] of profiles) {
        if (profile.updatedAt < oldestAt) {
          oldestAt = profile.updatedAt;
          oldestKey = key;
        }
      }
      if (oldestKey === null) return;
      profiles.delete(oldestKey);
    }
  }

  private persist(): void {
    if (!this.profiles) return;
    const file: IntentStoreFile = {
      version: 1,
      profiles: [...this.profiles.values()],
      ...(this.captureOnSince !== null && { captureOnSince: this.captureOnSince }),
      ...(this.rolloutMarks.size > 0 && { rolloutMarks: Object.fromEntries(this.rolloutMarks) }),
    };
    const tmpPath = `${this.filePath}.tmp`;
    try {
      // dataPath()'s own mkdir is once-per-process; per-file test HOMEs need this.
      mkdirSync(dirname(this.filePath), { recursive: true });
      // 0600: captured prompts can contain secrets (same posture as users.json).
      writeFileSync(tmpPath, JSON.stringify(file, null, 2), { mode: 0o600 });
      renameSync(tmpPath, this.filePath);
    } catch (err) {
      console.warn(`[IntentStore] Failed to persist ${this.filePath}:`, err);
    }
  }
}

/** Module-level singleton, same pattern as `approvalInbox` (web/approval-inbox.ts). */
export const intentStore = new IntentStore();
