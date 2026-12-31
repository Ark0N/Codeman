/**
 * @fileoverview Reading an Antigravity (`agy`) session's native structured JSONL transcript off disk.
 *
 * Antigravity CLI writes its full, unwrapped, GitHub-Flavored Markdown conversation log to:
 *   `<appDataDir>/brain/<conversation_id>/.system_generated/logs/transcript_full.jsonl`
 * (with a compact sibling `transcript.jsonl`). Reading that file directly avoids scraping the
 * tmux pane, which wrapped CJK lines at narrow terminal widths, shattered Markdown tables,
 * and stripped OSC-8 `file:///` links.
 *
 * Session-to-conversation binding is exact via open file descriptors (Linux `/proc/<pid>/fd`,
 * macOS `lsof` over a bounded `collectDescendants()` process-tree snapshot): every live `agy`
 * process holds an open descriptor to `<appDataDir>/presence/<conversation_id>.lock` (and/or
 * `<appDataDir>/conversations/<conversation_id>.db`), so multiple concurrent AGY sessions in
 * the same workspace never collide and `/new` or `/resume` are followed live.
 */
import fs from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { LRUMap } from './utils/lru-map.js';
import {
  collectProcessTreePids,
  queryMuxPanePids,
  readProcessTreeFdTargets,
  snapshotProcessParents,
  supportsProcessFdInspection,
} from './utils/process-fds.js';
import { isSignalablePid } from './proc-tree.js';
import { selectLastAnsweredTurn } from './web/response-viewer-transcript.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PRESENCE_LOCK_RE = /^(.*?)\/presence\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.lock$/i;
const CONVERSATION_DB_RE =
  /^(.*?)\/conversations\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.db(?:-wal|-shm)?$/i;

/** How many bytes before the offset a reader compares, to notice a file rewritten in place. */
const CHECK_BYTES = 64;

export interface AntigravitySessionLike {
  id?: string | null;
  pid?: number | null;
  muxName?: string | null;
  launchResumeId?: string | null;
  antigravityConfig?: { resumeConversationId?: string | null } | null;
  resumeSessionId?: string | null;
  remote?: unknown;
  docker?: unknown;
  isAdopted?: boolean;
}

export interface FindAntigravityTranscriptOptions {
  appDataDir?: string;
  platform?: NodeJS.Platform;
  tmuxSocket?: string;
  muxPanePid?: number | null;
  queryPanePids?: (muxName: string) => Promise<number[]>;
  readFdTargets?: (pids: number[]) => Promise<Map<number, string[]>>;
}

export interface AntigravityTranscriptBinding {
  appDataDir: string;
  conversationId: string;
  transcriptPath: string | null;
}

export interface AntigravityTranscriptMessage {
  kind: 'prompt' | 'response';
  label: 'Prompt' | 'Response';
  role: 'user' | 'assistant';
  text: string;
  timestamp: string;
  turn: number;
  id?: string;
}

export interface AntigravityParsedTranscript {
  text: string;
  timestamp: string;
  messages: AntigravityTranscriptMessage[];
}

export interface AntigravityLastResponseResult {
  text: string;
  timestamp: string;
  hasContext: boolean;
  messages?: AntigravityTranscriptMessage[];
}

interface PendingTurnError {
  text: string;
  timestamp: string;
  id?: string;
}

function defaultAntigravityDataDir(): string {
  if (process.env.ANTIGRAVITY_HOME && process.env.ANTIGRAVITY_HOME.trim()) {
    return process.env.ANTIGRAVITY_HOME.trim();
  }
  return join(homedir(), '.gemini', 'antigravity-cli');
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function parseToolCallArgs(toolCall: Record<string, unknown>): Record<string, unknown> | null {
  const raw = toolCall.args ?? toolCall.arguments;
  if (typeof raw === 'string') {
    try {
      return asRecord(JSON.parse(raw));
    } catch {
      return null;
    }
  }
  return asRecord(raw);
}

function formatLocalFileLink(filePath: string): string {
  const trimmed = filePath.trim();
  if (!trimmed) return '';
  const name = basename(trimmed.replace(/\\/g, '/')) || trimmed;
  if (trimmed.startsWith('/')) {
    const encoded = trimmed
      .split('/')
      .map((seg, i) => (i === 0 ? '' : encodeURIComponent(seg)))
      .join('/');
    return `[${name}](file://${encoded})`;
  }
  return `\`${trimmed}\``;
}

/**
 * Extract structured `ask_question` prompts and `UserFacing` artifact declarations from a
 * `PLANNER_RESPONSE` step's `tool_calls`. Antigravity renders both directly to the user and
 * instructs the model not to duplicate their contents in prose, so dropping `tool_calls`
 * hides key questions, options, and artifact links/summaries from the Response Viewer.
 */
function extractPlannerToolCallSupplements(toolCalls: unknown): { blocks: string[]; askQuestionCount: number } {
  if (!Array.isArray(toolCalls) || toolCalls.length === 0) {
    return { blocks: [], askQuestionCount: 0 };
  }
  const blocks: string[] = [];
  let askQuestionCount = 0;

  for (const rawCall of toolCalls) {
    const call = asRecord(rawCall);
    if (!call) continue;
    const name = typeof call.name === 'string' ? call.name : '';
    const args = parseToolCallArgs(call);
    if (!args) continue;

    if (name === 'ask_question') {
      const questions = Array.isArray(args.questions) ? args.questions : [];
      const formatted: string[] = [];
      for (const [idx, rawQ] of questions.entries()) {
        const q = asRecord(rawQ);
        if (!q) continue;
        const prompt = typeof q.question === 'string' ? q.question.trim() : '';
        const options = Array.isArray(q.options)
          ? q.options.filter((opt): opt is string => typeof opt === 'string' && opt.trim().length > 0)
          : [];
        if (!prompt && options.length === 0) continue;
        const prefix = questions.length > 1 ? `**Question ${idx + 1}:** ` : '**Question:** ';
        const lines: string[] = [];
        if (prompt) lines.push(`${prefix}${prompt}`);
        for (const [optIdx, opt] of options.entries()) {
          lines.push(`${optIdx + 1}. ${opt.trim()}`);
        }
        formatted.push(lines.join('\n'));
      }
      if (formatted.length > 0) {
        blocks.push(formatted.join('\n\n'));
        askQuestionCount += 1;
      }
      continue;
    }

    if (name === 'write_file' || name === 'edit_file') {
      const meta = asRecord(args.ArtifactMetadata);
      if (!meta || meta.UserFacing !== true) continue;
      const filePath = typeof args.Path === 'string' ? args.Path.trim() : '';
      const summary = typeof meta.Summary === 'string' ? meta.Summary.trim() : '';
      const requestFeedback = meta.RequestFeedback === true;
      if (!filePath && !summary) continue;
      const label = requestFeedback ? '**Artifact (Review Requested):**' : '**Artifact:**';
      const header = filePath ? `${label} ${formatLocalFileLink(filePath)}` : label;
      blocks.push(summary ? `${header}\n${summary}` : header);
    }
  }

  return { blocks, askQuestionCount };
}

/**
 * Extract the user's answer lines from a `GENERIC` tool-result step that closes an
 * `ask_question` call (format: `Created At: ...\nCompleted At: ...\nDuration: ...\nA1: ...`).
 */
function extractAskQuestionAnswer(raw: unknown): string {
  const content = typeof raw === 'string' ? raw : '';
  if (!content) return '';
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  let i = 0;
  while (i < lines.length) {
    const trimmed = lines[i].trim();
    if (!trimmed || /^(?:Created At|Completed At|Duration):\s*/i.test(trimmed)) {
      i += 1;
      continue;
    }
    break;
  }
  const body = lines.slice(i).join('\n').trim();
  if (!body) return '';
  if (!/^A\d+:\s*/m.test(body)) return '';
  return body;
}

/**
 * Strip Antigravity's wrapper tags from a `USER_INPUT` step so the Response Viewer shows
 * only what the user actually wrote.
 */
export function cleanAntigravityUserPrompt(raw: unknown): string {
  const content = typeof raw === 'string' ? raw : '';
  if (!content) return '';
  const requests: string[] = [];
  const reqRe = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/g;
  let match: RegExpExecArray | null;
  while ((match = reqRe.exec(content)) !== null) {
    const inner = match[1].trim();
    if (inner) requests.push(inner);
  }
  if (requests.length > 0) return requests.join('\n\n');
  return content
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '')
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/g, '')
    .trim();
}

export class AntigravityResponseParser {
  lastText = '';
  lastTimestamp = '';
  messages: AntigravityTranscriptMessage[] = [];
  /**
   * Per-`step_index` dedupe fingerprints (`<type>|<source>|<text>`).
   *
   * `transcript_full.jsonl` is append-only, so a rewind, interrupted retry, or branch
   * reuses earlier `step_index` numbers with new user/model messages. Deduplicating by
   * `step_index` alone silently dropped entire turns and multi-kilobyte answers; keying
   * on the entry's fingerprint skips only identical replays while preserving every new
   * message emitted after a step-index rewind.
   */
  seenStepFingerprints = new Map<number, Set<string>>();
  stepMessageCounts = new Map<number, number>();
  pendingAskQuestionReplies = 0;
  pendingTurnError: PendingTurnError | null = null;
  turn = 0;

  clone(): AntigravityResponseParser {
    const copy = new AntigravityResponseParser();
    copy.lastText = this.lastText;
    copy.lastTimestamp = this.lastTimestamp;
    copy.messages = this.messages.slice();
    for (const [step, set] of this.seenStepFingerprints) {
      copy.seenStepFingerprints.set(step, new Set(set));
    }
    copy.stepMessageCounts = new Map(this.stepMessageCounts);
    copy.pendingAskQuestionReplies = this.pendingAskQuestionReplies;
    copy.pendingTurnError = this.pendingTurnError ? { ...this.pendingTurnError } : null;
    copy.turn = this.turn;
    return copy;
  }

  result(): AntigravityParsedTranscript {
    const messages = this.messages.slice();
    let text = this.lastText;
    let timestamp = this.lastTimestamp;
    if (this.pendingTurnError) {
      const errMsg: AntigravityTranscriptMessage = {
        kind: 'response',
        label: 'Response',
        role: 'assistant',
        text: this.pendingTurnError.text,
        timestamp: this.pendingTurnError.timestamp,
        turn: this.turn,
      };
      if (this.pendingTurnError.id) errMsg.id = this.pendingTurnError.id;
      messages.push(errMsg);
      text = this.pendingTurnError.text;
      timestamp = this.pendingTurnError.timestamp;
    }
    return { text, timestamp, messages };
  }

  feedLines(text: string): void {
    for (const line of text.split('\n')) this.feedLine(line);
  }

  private recordStepFingerprint(stepIndex: number | undefined, fingerprint: string): boolean {
    if (stepIndex === undefined) return true;
    let seen = this.seenStepFingerprints.get(stepIndex);
    if (!seen) {
      seen = new Set<string>();
      this.seenStepFingerprints.set(stepIndex, seen);
    }
    if (seen.has(fingerprint)) return false;
    seen.add(fingerprint);
    return true;
  }

  private nextStepId(stepIndex: number | undefined): string | undefined {
    if (stepIndex === undefined) return undefined;
    const count = this.stepMessageCounts.get(stepIndex) ?? 0;
    this.stepMessageCounts.set(stepIndex, count + 1);
    return count === 0 ? `agy-step-${stepIndex}` : `agy-step-${stepIndex}-r${count}`;
  }

  private flushPendingTurnError(): void {
    if (!this.pendingTurnError) return;
    const err = this.pendingTurnError;
    this.pendingTurnError = null;
    this.lastText = err.text;
    this.lastTimestamp = err.timestamp;
    const msg: AntigravityTranscriptMessage = {
      kind: 'response',
      label: 'Response',
      role: 'assistant',
      text: err.text,
      timestamp: err.timestamp,
      turn: this.turn,
    };
    if (err.id) msg.id = err.id;
    this.messages.push(msg);
  }

  feedLine(line: string): void {
    if (!line) return;
    let entry: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      entry = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    const stepIndex = typeof entry.step_index === 'number' ? entry.step_index : undefined;
    const timestamp = typeof entry.created_at === 'string' ? entry.created_at : '';
    const type = typeof entry.type === 'string' ? entry.type : '';
    const source = typeof entry.source === 'string' ? entry.source : '';

    if (type === 'USER_INPUT' && source === 'USER_EXPLICIT') {
      const text = cleanAntigravityUserPrompt(entry.content);
      if (!text) return;
      if (!this.recordStepFingerprint(stepIndex, `${type}|${source}|${text}`)) return;
      this.pendingAskQuestionReplies = 0;
      this.flushPendingTurnError();
      if (this.messages.at(-1)?.role !== 'user') {
        this.turn += 1;
      }
      const id = this.nextStepId(stepIndex);
      const msg: AntigravityTranscriptMessage = {
        kind: 'prompt',
        label: 'Prompt',
        role: 'user',
        text,
        timestamp,
        turn: this.turn,
      };
      if (id) msg.id = id;
      this.messages.push(msg);
      return;
    }

    if (type === 'GENERIC' && this.pendingAskQuestionReplies > 0) {
      const answer = extractAskQuestionAnswer(entry.content);
      if (answer) {
        if (!this.recordStepFingerprint(stepIndex, `ASK_ANSWER|${answer}`)) return;
        this.pendingAskQuestionReplies -= 1;
        this.flushPendingTurnError();
        if (this.messages.at(-1)?.role !== 'user') {
          this.turn += 1;
        }
        const id = this.nextStepId(stepIndex);
        const msg: AntigravityTranscriptMessage = {
          kind: 'prompt',
          label: 'Prompt',
          role: 'user',
          text: answer,
          timestamp,
          turn: this.turn,
        };
        if (id) msg.id = id;
        this.messages.push(msg);
      }
      return;
    }

    if (type === 'ERROR_MESSAGE' || (type === 'PLANNER_RESPONSE' && entry.status === 'ERROR')) {
      const errText = typeof entry.error === 'string' ? entry.error.trim() : '';
      if (errText) {
        const formatted = `Turn error: ${errText}`;
        if (!this.recordStepFingerprint(stepIndex, `ERROR|${formatted}`)) return;
        this.pendingTurnError = {
          text: formatted,
          timestamp,
          id: this.nextStepId(stepIndex),
        };
        return;
      }
    }

    if (type === 'PLANNER_RESPONSE' && source === 'MODEL') {
      const prose = typeof entry.content === 'string' ? entry.content.trim() : '';
      const { blocks: toolSupplements, askQuestionCount } = extractPlannerToolCallSupplements(entry.tool_calls);
      const parts = prose ? [prose, ...toolSupplements] : toolSupplements;
      const text = parts.join('\n\n').trim();
      if (!text) return;
      if (!this.recordStepFingerprint(stepIndex, `${type}|${source}|${text}`)) return;
      this.pendingTurnError = null;
      this.pendingAskQuestionReplies = askQuestionCount;
      this.lastText = text;
      this.lastTimestamp = timestamp;
      const id = this.nextStepId(stepIndex);
      const msg: AntigravityTranscriptMessage = {
        kind: 'response',
        label: 'Response',
        role: 'assistant',
        text,
        timestamp,
        turn: this.turn,
      };
      if (id) msg.id = id;
      this.messages.push(msg);
    }
  }
}

export function parseAntigravityTranscriptJsonl(content: string): AntigravityParsedTranscript {
  const parser = new AntigravityResponseParser();
  parser.feedLines(String(content || ''));
  return parser.result();
}

interface ReaderCacheEntry {
  parser: AntigravityResponseParser | null;
  dev: number;
  ino: number;
  offset: number;
  check: Buffer;
  running: Promise<AntigravityParsedTranscript> | null;
  queued: Promise<AntigravityParsedTranscript> | null;
}

export class AntigravityTranscriptReader {
  private readonly cache: LRUMap<string, ReaderCacheEntry>;
  private readonly chunkBytes: number;

  constructor(options: { maxEntries?: number; chunkBytes?: number } = {}) {
    this.cache = new LRUMap<string, ReaderCacheEntry>({ maxSize: options.maxEntries ?? 24 });
    this.chunkBytes = options.chunkBytes ?? 1024 * 1024;
  }

  read(path: string): Promise<AntigravityParsedTranscript> {
    let entry = this.cache.get(path);
    if (!entry) {
      entry = { parser: null, dev: 0, ino: 0, offset: 0, check: Buffer.alloc(0), running: null, queued: null };
      this.cache.set(path, entry);
    }
    const cached = entry;
    if (cached.queued) return cached.queued;
    if (cached.running) {
      cached.queued = cached.running
        .catch(() => undefined)
        .then(() => {
          cached.queued = null;
          return this.start(path, cached);
        });
      return cached.queued;
    }
    return this.start(path, cached);
  }

  private start(path: string, entry: ReaderCacheEntry): Promise<AntigravityParsedTranscript> {
    entry.running = this.update(path, entry).finally(() => {
      entry.running = null;
    });
    return entry.running;
  }

  private async update(path: string, entry: ReaderCacheEntry): Promise<AntigravityParsedTranscript> {
    const handle = await fs.open(path, 'r');
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) throw new Error(`not a file: ${path}`);
      let reset = !entry.parser || stat.dev !== entry.dev || stat.ino !== entry.ino || stat.size < entry.offset;
      if (!reset && entry.check.length > 0) {
        const now = Buffer.alloc(entry.check.length);
        const { bytesRead } = await handle.read(now, 0, now.length, entry.offset - now.length);
        reset = bytesRead !== now.length || !now.equals(entry.check);
      }
      if (reset || !entry.parser) {
        entry.parser = new AntigravityResponseParser();
        entry.dev = stat.dev;
        entry.ino = stat.ino;
        entry.offset = 0;
        entry.check = Buffer.alloc(0);
      }
      const parser = entry.parser;
      let position = entry.offset;
      let carry: Buffer = Buffer.alloc(0);
      while (position < stat.size) {
        const chunk = Buffer.allocUnsafe(Math.min(this.chunkBytes, stat.size - position));
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
        if (bytesRead === 0) break;
        position += bytesRead;
        const data =
          carry.length > 0 ? Buffer.concat([carry, chunk.subarray(0, bytesRead)]) : chunk.subarray(0, bytesRead);
        const newline = data.lastIndexOf(0x0a);
        if (newline === -1) {
          carry = Buffer.from(data);
          continue;
        }
        parser.feedLines(data.toString('utf8', 0, newline));
        entry.offset = position - (data.length - newline - 1);
        entry.check = Buffer.from(data.subarray(Math.max(0, newline + 1 - CHECK_BYTES), newline + 1));
        carry = Buffer.from(data.subarray(newline + 1));
      }
      if (carry.length > 0) {
        const preview = parser.clone();
        preview.feedLine(carry.toString('utf8'));
        return preview.result();
      }
      return parser.result();
    } finally {
      await handle.close();
    }
  }
}

const sharedReader = new AntigravityTranscriptReader();

interface RankedConversationMatch {
  rank: number;
  appDataDir: string;
  conversationId: string;
}

/**
 * Pick the active Antigravity conversation from a PID's open FD targets.
 * Priority: live presence lock (0) > live conversation DB (1) > deleted lock (2) > deleted DB (3).
 * Ranking live paths above `(deleted)` ensures `/new` or `/resume` switches are never shadowed
 * by an unlinked lock handle that the process has not yet closed.
 */
export function matchConversationFromFdTargets(targets: string[]): RankedConversationMatch | null {
  let best: RankedConversationMatch | null = null;
  for (const rawTarget of targets) {
    const isDeleted = rawTarget.endsWith(' (deleted)');
    const target = isDeleted ? rawTarget.slice(0, -' (deleted)'.length) : rawTarget;
    const lockMatch = PRESENCE_LOCK_RE.exec(target);
    if (lockMatch) {
      const rank = isDeleted ? 2 : 0;
      if (!best || rank < best.rank) {
        best = { rank, appDataDir: lockMatch[1], conversationId: lockMatch[2] };
        if (rank === 0) return best;
      }
      continue;
    }
    const dbMatch = CONVERSATION_DB_RE.exec(target);
    if (dbMatch) {
      const rank = isDeleted ? 3 : 1;
      if (!best || rank < best.rank) {
        best = { rank, appDataDir: dbMatch[1], conversationId: dbMatch[2] };
      }
    }
  }
  return best;
}

async function resolveTranscriptFile(appDataDir: string, conversationId: string): Promise<string | null> {
  if (!appDataDir || !conversationId || !UUID_PATTERN.test(conversationId)) return null;
  const logsDir = join(appDataDir, 'brain', conversationId, '.system_generated', 'logs');
  for (const filename of ['transcript_full.jsonl', 'transcript.jsonl']) {
    const candidate = join(logsDir, filename);
    try {
      const stat = await fs.stat(candidate);
      if (stat.isFile()) return candidate;
    } catch {
      // Try next filename
    }
  }
  return null;
}

function resolveLaunchResumeId(session: AntigravitySessionLike): string {
  const raw = session.launchResumeId ?? session.antigravityConfig?.resumeConversationId ?? session.resumeSessionId;
  return typeof raw === 'string' ? raw.trim() : '';
}

/**
 * Locate the live Antigravity structured transcript for a local Codeman session.
 * Returns `{ conversationId, appDataDir, transcriptPath }` or `null` when unavailable.
 */
export async function findAntigravityTranscript(
  session: AntigravitySessionLike,
  options: FindAntigravityTranscriptOptions = {}
): Promise<AntigravityTranscriptBinding | null> {
  if (!session || session.remote || session.docker || session.isAdopted) return null;

  const platform = options.platform ?? process.platform;
  if (supportsProcessFdInspection(platform)) {
    const triedPids = new Set<number>();
    let cachedParents: Map<number, number[]> | null | undefined;
    const getParents = async () => {
      if (cachedParents === undefined) {
        cachedParents = await snapshotProcessParents();
      }
      return cachedParents;
    };
    const scanRoots = async (roots: number[]) => {
      const batch: number[] = [];
      const parents = await getParents();
      for (const root of roots) {
        const tree = await collectProcessTreePids(root, undefined, platform, parents);
        for (const pid of tree) {
          if (triedPids.has(pid)) continue;
          triedPids.add(pid);
          batch.push(pid);
        }
      }
      if (batch.length === 0) return null;
      const fdMap = options.readFdTargets
        ? await options.readFdTargets(batch)
        : await readProcessTreeFdTargets(batch, platform);
      let best: RankedConversationMatch | null = null;
      for (const pid of batch) {
        const targets = fdMap.get(pid);
        if (!targets || targets.length === 0) continue;
        const found = matchConversationFromFdTargets(targets);
        if (!found) continue;
        if (!best || found.rank < best.rank) {
          best = found;
          if (best.rank === 0) return best;
        }
      }
      return best;
    };

    // Prefer the mux pane PID directly when the caller provides it (no tmux spawn), then
    // query the configured tmux socket, and finally fall back to `session.pid` for direct PTYs.
    let binding: RankedConversationMatch | null = null;
    if (isSignalablePid(options.muxPanePid)) {
      binding = await scanRoots([options.muxPanePid]);
    }
    if (!binding && session.muxName) {
      const muxPids = options.queryPanePids
        ? await options.queryPanePids(session.muxName)
        : await queryMuxPanePids(session.muxName, options.tmuxSocket);
      if (muxPids.length > 0) binding = await scanRoots(muxPids);
    }
    if (!binding && isSignalablePid(session.pid)) {
      binding = await scanRoots([session.pid]);
    }
    if (binding) {
      const transcriptPath = await resolveTranscriptFile(binding.appDataDir, binding.conversationId);
      return { appDataDir: binding.appDataDir, conversationId: binding.conversationId, transcriptPath };
    }
  }

  const candidateId = resolveLaunchResumeId(session);
  if (candidateId && UUID_PATTERN.test(candidateId)) {
    const appDataDir = options.appDataDir ?? defaultAntigravityDataDir();
    const transcriptPath = await resolveTranscriptFile(appDataDir, candidateId);
    if (transcriptPath) {
      return { appDataDir, conversationId: candidateId, transcriptPath };
    }
  }

  return null;
}

/**
 * Read the last response (and optional turn/full messages) for an Antigravity session.
 * Returns `null` when no native AGY transcript binding exists so callers can fall back to pane capture.
 */
export async function readAntigravityLastResponse(
  session: AntigravitySessionLike,
  context?: string,
  options: FindAntigravityTranscriptOptions = {}
): Promise<AntigravityLastResponseResult | null> {
  const binding = await findAntigravityTranscript(session, options);
  if (!binding) return null;
  if (!binding.transcriptPath) {
    return {
      text: '',
      timestamp: '',
      hasContext: false,
      messages: context === 'full' || context === 'turn' ? [] : undefined,
    };
  }
  let parsed: AntigravityParsedTranscript;
  try {
    parsed = await sharedReader.read(binding.transcriptPath);
  } catch {
    return null;
  }
  const messages =
    context === 'full'
      ? parsed.messages
      : context === 'turn'
        ? (selectLastAnsweredTurn(parsed.messages) as AntigravityTranscriptMessage[])
        : undefined;
  return {
    text: parsed.text,
    timestamp: parsed.timestamp,
    hasContext: parsed.text.length > 0 || parsed.messages.length > 0,
    messages,
  };
}
