/**
 * @fileoverview Reading an Antigravity (`agy`) session's native structured JSONL transcript off disk.
 *
 * Antigravity CLI writes its full, unwrapped, GitHub-Flavored Markdown conversation log to:
 *   `<appDataDir>/brain/<conversation_id>/.system_generated/logs/transcript_full.jsonl`
 * (with a compact sibling `transcript.jsonl`). Reading that file directly avoids scraping the
 * tmux pane, which wrapped CJK lines at narrow terminal widths, shattered Markdown tables,
 * and stripped OSC-8 `file:///` links.
 *
 * Session-to-conversation binding on Linux is exact via `/proc/<pid>/fd`: every live `agy`
 * process holds an open file descriptor to `<appDataDir>/presence/<conversation_id>.lock`
 * (and/or `<appDataDir>/conversations/<conversation_id>.db`), so multiple concurrent AGY
 * sessions in the same workspace never collide and `/new` or `/resume` are followed live.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { LRUMap } from './utils/lru-map.js';
import { selectLastAnsweredTurn } from './web/response-viewer-transcript.js';

const execFileAsync = promisify(execFile);

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PRESENCE_LOCK_RE = /^(.*?)\/presence\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.lock$/i;
const CONVERSATION_DB_RE =
  /^(.*?)\/conversations\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.db(?:-wal|-shm)?$/i;
const SAFE_MUX_NAME = /^[a-zA-Z0-9._-]+$/;

/** How many bytes before the offset a reader compares, to notice a file rewritten in place. */
const CHECK_BYTES = 64;

export interface AntigravitySessionLike {
  pid?: number | null;
  muxName?: string | null;
  resumeSessionId?: string | null;
  remote?: unknown;
  docker?: unknown;
  isAdopted?: boolean;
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

function defaultAntigravityDataDir(): string {
  if (process.env.ANTIGRAVITY_HOME && process.env.ANTIGRAVITY_HOME.trim()) {
    return process.env.ANTIGRAVITY_HOME.trim();
  }
  return join(homedir(), '.gemini', 'antigravity-cli');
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
  seenSteps = new Set<number>();
  turn = 0;

  clone(): AntigravityResponseParser {
    const copy = new AntigravityResponseParser();
    copy.lastText = this.lastText;
    copy.lastTimestamp = this.lastTimestamp;
    copy.messages = this.messages.slice();
    copy.seenSteps = new Set(this.seenSteps);
    copy.turn = this.turn;
    return copy;
  }

  result(): AntigravityParsedTranscript {
    return {
      text: this.lastText,
      timestamp: this.lastTimestamp,
      messages: this.messages.slice(),
    };
  }

  feedLines(text: string): void {
    for (const line of text.split('\n')) this.feedLine(line);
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
    if (stepIndex !== undefined) {
      if (this.seenSteps.has(stepIndex)) return;
      this.seenSteps.add(stepIndex);
    }

    const timestamp = typeof entry.created_at === 'string' ? entry.created_at : '';
    const id = stepIndex !== undefined ? `agy-step-${stepIndex}` : undefined;

    if (entry.type === 'USER_INPUT' && entry.source === 'USER_EXPLICIT') {
      const text = cleanAntigravityUserPrompt(entry.content);
      if (!text) return;
      if (this.messages.at(-1)?.role !== 'user') {
        this.turn += 1;
      }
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

    if (entry.type === 'PLANNER_RESPONSE' && entry.source === 'MODEL') {
      const text = typeof entry.content === 'string' ? entry.content.trim() : '';
      if (!text) return;
      this.lastText = text;
      this.lastTimestamp = timestamp;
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
        const data = carry.length > 0 ? Buffer.concat([carry, chunk.subarray(0, bytesRead)]) : chunk.subarray(0, bytesRead);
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

async function listChildPids(pid: number): Promise<number[]> {
  const children: number[] = [];
  try {
    const tasks = await fs.readdir(`/proc/${pid}/task`);
    for (const tid of tasks) {
      try {
        const raw = await fs.readFile(`/proc/${pid}/task/${tid}/children`, 'utf8');
        for (const token of raw.trim().split(/\s+/)) {
          const child = Number(token);
          if (Number.isInteger(child) && child > 1) children.push(child);
        }
      } catch {
        // Task may have exited
      }
    }
  } catch {
    // Process may have exited or /proc unavailable
  }
  return children;
}

async function collectProcessTreePids(rootPid: number, maxDepth = 4): Promise<number[]> {
  const visited = new Set<number>();
  const queue: Array<{ pid: number; depth: number }> = [];
  if (Number.isInteger(rootPid) && rootPid > 1) {
    visited.add(rootPid);
    queue.push({ pid: rootPid, depth: 0 });
  }
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current.depth >= maxDepth) continue;
    const kids = await listChildPids(current.pid);
    for (const kid of kids) {
      if (!visited.has(kid)) {
        visited.add(kid);
        queue.push({ pid: kid, depth: current.depth + 1 });
      }
    }
  }
  return [...visited];
}

async function inspectProcFdsForConversation(
  pid: number
): Promise<{ appDataDir: string; conversationId: string } | null> {
  const fdDir = `/proc/${pid}/fd`;
  let names: string[];
  try {
    names = await fs.readdir(fdDir);
  } catch {
    return null;
  }
  let dbFallback: { appDataDir: string; conversationId: string } | null = null;
  for (const name of names) {
    let target: string;
    try {
      target = await fs.readlink(join(fdDir, name));
    } catch {
      continue;
    }
    const lockMatch = PRESENCE_LOCK_RE.exec(target);
    if (lockMatch) {
      return { appDataDir: lockMatch[1], conversationId: lockMatch[2] };
    }
    if (!dbFallback) {
      const dbMatch = CONVERSATION_DB_RE.exec(target);
      if (dbMatch) {
        dbFallback = { appDataDir: dbMatch[1], conversationId: dbMatch[2] };
      }
    }
  }
  return dbFallback;
}

async function queryMuxPanePids(muxName: string): Promise<number[]> {
  if (!muxName || !SAFE_MUX_NAME.test(muxName)) return [];
  try {
    const { stdout } = await execFileAsync('tmux', ['-L', 'codeman', 'list-panes', '-t', muxName, '-F', '#{pane_pid}'], {
      encoding: 'utf8',
      timeout: 1500,
    });
    return stdout
      .split('\n')
      .map((line) => Number(line.trim()))
      .filter((n) => Number.isInteger(n) && n > 1);
  } catch {
    return [];
  }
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

/**
 * Locate the live Antigravity structured transcript for a local Codeman session.
 * Returns `{ conversationId, appDataDir, transcriptPath }` or `null` when unavailable.
 */
export async function findAntigravityTranscript(
  session: AntigravitySessionLike,
  options: { appDataDir?: string } = {}
): Promise<AntigravityTranscriptBinding | null> {
  if (!session || session.remote || session.docker || session.isAdopted) return null;

  const rootPids: number[] = [];
  if (typeof session.pid === 'number' && Number.isInteger(session.pid) && session.pid > 1) {
    rootPids.push(session.pid);
  }
  if (process.platform === 'linux') {
    const triedPids = new Set<number>();
    const scanRoots = async (roots: number[]) => {
      for (const root of roots) {
        const tree = await collectProcessTreePids(root, 4);
        for (const pid of tree) {
          if (triedPids.has(pid)) continue;
          triedPids.add(pid);
          const found = await inspectProcFdsForConversation(pid);
          if (found) return found;
        }
      }
      return null;
    };

    let binding = await scanRoots(rootPids);
    if (!binding && session.muxName) {
      const muxPids = (await queryMuxPanePids(session.muxName)).filter((p) => !triedPids.has(p));
      if (muxPids.length > 0) binding = await scanRoots(muxPids);
    }
    if (binding) {
      const transcriptPath = await resolveTranscriptFile(binding.appDataDir, binding.conversationId);
      return { ...binding, transcriptPath };
    }
  }

  const candidateId = typeof session.resumeSessionId === 'string' ? session.resumeSessionId.trim() : '';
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
  options: { appDataDir?: string } = {}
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
