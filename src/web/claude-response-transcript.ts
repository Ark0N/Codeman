/**
 * @fileoverview A Claude transcript read into the Response Viewer's messages, incrementally.
 *
 * `GET /api/sessions/:id/last-response` answers the Response Viewer, the Discord bridge and the
 * chat view from a Claude session's transcript, an append-only JSONL file that grows past 200 MB
 * on long sessions. The chat view asks again on every `transcript:update`, up to once per 750 ms
 * per session while a turn runs. A read that parsed the whole file each time held the event loop
 * for 375 ms on a 66 MB transcript and 1.5 s on a 219 MB one, which froze every terminal and SSE
 * stream on the server.
 *
 * {@link ClaudeTranscriptReader} keeps the parser's state and the byte offset it reached for each
 * transcript path, in a small LRU. A read parses only the bytes appended since the last one, in
 * chunks with an await between them, so even the first read of a large file never holds the event
 * loop for long. It starts again from byte 0 when the file shrank, was replaced by another file,
 * or no longer holds the bytes it ended on. Reads of one path that overlap share one pass.
 *
 * The parser consumes whole lines only. A last line without its newline is parsed on a copy of
 * the state for that one answer, and parsed for good once its newline arrives, so the answer
 * includes messages already written without a final newline. A row over 16 MiB is skipped.
 *
 * The file keeps every branch of the conversation, and the parser answers the branch the newest
 * prompt continues. See {@link ClaudeResponseParser} for how a rewind shows up in the file.
 *
 * @dependency prompt-cache-keepwarm.ts (KEEP_WARM_NUDGE), claude-slash-commands.ts (typed commands,
 *   skill listings), utils/lru-map.ts
 */

import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { KEEP_WARM_NUDGE } from '../prompt-cache-keepwarm.js';
import {
  noteSkillListing,
  shellCommandOutput,
  typedShellCommand,
  typedSlashCommand,
} from '../claude-slash-commands.js';
import type { SlashCommand } from '../types.js';
import { LRUMap } from '../utils/lru-map.js';

export interface ClaudeResponseMessage {
  kind: 'prompt' | 'response';
  label: 'Prompt' | 'Response';
  role: 'user' | 'assistant';
  text: string;
  timestamp?: string;
  turn: number;
  queued?: boolean;
  /**
   * Part of a keep-warm turn (prompt-cache-keepwarm.ts): Codeman sent the prompt, not the user,
   * and the reply is its "ok". The chat view leaves such turns out, as Read My Mind does.
   */
  keepAlive?: boolean;
  /** The output of a `!` command the user ran, as a fenced code block. Claude wrote none of it. */
  shellOutput?: boolean;
}

/** A file named in the transcript. Its path stays on the server. */
interface ClaudeSentFile {
  path: string;
  size?: number;
  width?: number;
  height?: number;
}

/** The result of one SendUserFile call, positioned alongside the text messages. */
export interface ClaudeSentFiles {
  after: number;
  turn: number;
  timestamp?: string;
  caption: string;
  files: ClaudeSentFile[];
}

// Rows can contain embedded uploads. A malformed or oversized row must not grow the read buffer forever.
const MAX_TRANSCRIPT_LINE_BYTES = 16 * 1024 * 1024;
const SENT_GROUP_LIMIT = 200;
const SENT_CALL_LIMIT = 256;
const SENT_FILES_PER_CALL_LIMIT = 20;
const SENT_PATH_LIMIT = 4096;
const SENT_CAPTION_LIMIT = 4096;

/**
 * The last assistant text of a transcript and every message, as the route answers them, and the
 * skills its `skill_listing` rows name, which the chat view's `/` menu offers.
 */
export interface ClaudeResponseTranscript {
  text: string;
  timestamp: string;
  messages: ClaudeResponseMessage[];
  skills: SlashCommand[];
  sentFiles?: ClaudeSentFiles[];
}

interface ClaudeTranscriptEntry {
  type?: string;
  // Every conversation row names the row it follows; the first prompt of a conversation names
  // none (null). The file keeps a branch the user left with `/rewind`, and the next prompt names
  // a row from before it (ClaudeResponseParser).
  uuid?: string;
  parentUuid?: string | null;
  timestamp?: string;
  isMeta?: boolean;
  isSidechain?: boolean;
  isCompactSummary?: boolean;
  message?: { content?: unknown };
  // What a tool answered, in the tool's own shape (sentFilesOf).
  toolUseResult?: unknown;
  // A prompt typed while Claude is working is absorbed mid-turn and recorded
  // ONLY here — the CLI never re-emits it as a `user` row. Every field stays
  // optional and unvalidated: `queued_command` is not a documented CLI
  // contract, so a missing/renamed field must mean "skip", which is also what
  // the CLI's own non-human queue entries (commandMode 'task-notification',
  // no `origin` key) require. Shape observed on Claude Code 2.1.220-2.1.251.
  attachment?: {
    type?: string;
    prompt?: string;
    commandMode?: string;
    timestamp?: string;
    origin?: { kind?: string };
  };
}

function extractClaudeText(content: unknown, separator: string): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(
      (block): block is { type: string; text: string } =>
        !!block &&
        typeof block === 'object' &&
        (block as { type?: string }).type === 'text' &&
        typeof (block as { text?: string }).text === 'string'
    )
    .map((block) => block.text)
    .join(separator);
}

/** The ids of tool blocks in one transcript row. */
function toolIds(content: unknown, type: 'tool_use' | 'tool_result'): string[] {
  if (!Array.isArray(content)) return [];
  return (content as Array<Record<string, unknown> | null>).flatMap((block) => {
    if (block?.type !== type || (type === 'tool_use' && block.name !== 'SendUserFile')) return [];
    const id = type === 'tool_use' ? block.id : block.tool_use_id;
    return typeof id === 'string' && id.length <= 256 ? [id] : [];
  });
}

/** The files in a SendUserFile result. */
function sentFilesOf(result: unknown): Pick<ClaudeSentFiles, 'caption' | 'files'> | null {
  if (!result || typeof result !== 'object') return null;
  const { caption, attachments } = result as { caption?: unknown; attachments?: unknown };
  if (!Array.isArray(attachments)) return null;
  const count = (value: unknown, max = Number.MAX_SAFE_INTEGER) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= max ? value : undefined;
  const files: ClaudeSentFile[] = [];
  for (const item of attachments.slice(0, SENT_FILES_PER_CALL_LIMIT) as Array<Record<string, unknown> | null>) {
    if (typeof item?.path !== 'string' || item.path.length > SENT_PATH_LIMIT || !isAbsolute(item.path)) continue;
    files.push({
      path: item.path,
      size: count(item.size),
      width: count(item.image_width, 65535),
      height: count(item.image_height, 65535),
    });
  }
  return files.length
    ? { caption: typeof caption === 'string' ? caption.trim().slice(0, SENT_CAPTION_LIMIT) : '', files }
    : null;
}

function isClaudeSyntheticUserMessage(entry: ClaudeTranscriptEntry, text: string): boolean {
  if (entry.isMeta || entry.isCompactSummary) return true;
  return /^(?:<local-command|<command-name>|<task-notification>|<system-reminder>|<teammate-message\b|Another Claude session sent a message:|Base directory for this skill:)/i.test(
    text
  );
}

/**
 * The key a prompt with no parent keeps its state under: the first prompt of a conversation, and
 * the prompt that replaces it after a rewind to it.
 */
const ROOT_BRANCH_POINT = '\0root';

/** Whether a user row is a prompt the user sent with no text in it (an image alone), not a tool result. */
function isPromptWithoutText(entry: ClaudeTranscriptEntry): boolean {
  const content = entry.message?.content;
  if (entry.isMeta || !Array.isArray(content) || content.length === 0) return false;
  return !content.some((block) => (block as { type?: unknown } | null)?.type === 'tool_result');
}

/** The parser's state just before a prompt, kept to go back to when the user rewinds past it. */
interface BranchPoint {
  count: number;
  sentThrough: number;
  turn: number;
  keepAliveTurn: boolean;
  lastText: string;
  lastTimestamp: string;
  userFragments: string[];
  assistantFragments: string[];
}

/**
 * Claude writes an append-only event log: tool results arrive as user rows,
 * thinking/tool_use rows carry no text, and a prompt typed while the agent is
 * working is only ever recorded as an `attachment/queued_command` row. But one
 * assistant row IS one whole model message: measured across ~/.claude/projects
 * (CLI 2.1.220-2.1.251) no assistant row carries more than one content block
 * and no message id carries more than one text block, so there is nothing to
 * reassemble. Emit one card per row and group them with `turn` instead of
 * concatenating a human turn's replies into a single card (#169), which fused
 * up to 74 distinct model messages into one card. Splitting is safe for
 * markdown: no adjacent pair of assistant text rows in the corpus continues a
 * table, a list, or an open code fence.
 *
 * The state is the parse so far, fed one line at a time, so a reader can stop at the end of the
 * file and go on from there when it grows.
 *
 * A rewind writes nothing to the file. `/rewind` and Esc on a prompt Claude has not answered yet
 * put Claude Code back at an earlier prompt, but the rows after it stay in the file. The next
 * prompt then names, as its `parentUuid`, the row that the earlier prompt followed, and Claude
 * Code shows the conversation along that chain only. So the parser keeps its state from just
 * before each prompt, under the row that prompt followed ({@link BranchPoint}). When a new prompt
 * follows such a row and it is not the row just before it, the parser goes back to that state:
 * the left branch disappears from the answer. Measured on Claude Code 2.1.337 across 457
 * transcripts: eight prompts started a new branch, and each was a rewind or a re-sent prompt with
 * a fresh timestamp. Until that next prompt arrives, the left branch is all the file holds, so it
 * stays in the answer.
 */
export class ClaudeResponseParser {
  private lastText = '';
  private lastTimestamp = '';
  private messages: ClaudeResponseMessage[] = [];
  private sentFiles: Array<{ sequence: number; group: ClaudeSentFiles }> = [];
  private sentSequence = 0;
  // Keep recent answered ids too, so a replay of both rows cannot add a second card.
  private sendCalls = new LRUMap<string, boolean>({ maxSize: SENT_CALL_LIMIT });
  // #169's replay guards, kept: they now SKIP a duplicated row instead of
  // concatenating it into the previous card.
  private currentUserFragments = new Set<string>();
  private currentAssistantFragments = new Set<string>();
  // Turn 0 is reserved for anything emitted before the first human prompt.
  private turn = 0;
  // Whether the current turn opened with Codeman's keep-warm nudge.
  private keepAliveTurn = false;
  // The `uuid` of the last conversation row, so a prompt that follows an earlier row is noticed.
  private lastRowUuid: string | null = null;
  // The state before each prompt, keyed by the row the prompt followed.
  private branchPoints = new Map<string, BranchPoint>();
  // The prompts' own uuids. A row seen twice is a replay, never a new branch.
  private promptUuids = new Set<string>();
  // The skills the `skill_listing` rows name so far, in listing order.
  private skills = new Map<string, SlashCommand>();

  /** A parser in the same state, for parsing a line that may not be finished yet. */
  clone(): ClaudeResponseParser {
    const copy = new ClaudeResponseParser();
    copy.lastText = this.lastText;
    copy.lastTimestamp = this.lastTimestamp;
    copy.messages = this.messages.slice();
    copy.sentFiles = this.sentFiles.slice();
    copy.sentSequence = this.sentSequence;
    for (const [id, answered] of this.sendCalls) copy.sendCalls.set(id, answered);
    copy.currentUserFragments = new Set(this.currentUserFragments);
    copy.currentAssistantFragments = new Set(this.currentAssistantFragments);
    copy.turn = this.turn;
    copy.keepAliveTurn = this.keepAliveTurn;
    copy.lastRowUuid = this.lastRowUuid;
    copy.branchPoints = new Map(this.branchPoints);
    copy.promptUuids = new Set(this.promptUuids);
    copy.skills = new Map(this.skills);
    return copy;
  }

  /** The parse so far. The messages array is a copy, so a later line never changes an answer. */
  result(): ClaudeResponseTranscript {
    return {
      text: this.lastText,
      timestamp: this.lastTimestamp,
      messages: this.messages.slice(),
      skills: [...this.skills.values()],
      ...(this.sentFiles.length && { sentFiles: this.sentFiles.map(({ group }) => group) }),
    };
  }

  /** Feed text holding whole lines separated by `\n`. */
  feedLines(text: string): void {
    for (const line of text.split('\n')) this.feedLine(line);
  }

  private pushUserMessage(text: string, timestamp: string | undefined, queued: boolean): void {
    // A run of consecutive human inputs (a mid-turn queued burst) is ONE turn,
    // so the viewer renders it under one badge instead of one badge per line.
    // The keep-warm nudge never joins an earlier user run: the turn before it
    // may have ended without assistant text (an interrupt before Claude wrote
    // anything, or a turn of tool calls only), and its reply belongs to the
    // keep-alive turn, not to the user's prompt.
    const isNudge = text === KEEP_WARM_NUDGE;
    const filesAfterLastMessage = this.sentFiles.at(-1)?.group.after === this.messages.length;
    if (isNudge || filesAfterLastMessage || this.messages.at(-1)?.role !== 'user') {
      this.turn += 1;
      this.keepAliveTurn = isNudge;
    } else if (!isNudge) {
      // A prompt the user queued during the keep-warm turn makes the turn theirs.
      this.keepAliveTurn = false;
    }
    const message: ClaudeResponseMessage = {
      kind: 'prompt',
      label: 'Prompt',
      role: 'user',
      text,
      timestamp,
      turn: this.turn,
    };
    if (queued) message.queued = true;
    if (isNudge) message.keepAlive = true;
    this.messages.push(message);
    this.currentUserFragments.add(text);
    this.currentAssistantFragments.clear();
  }

  /**
   * Called for a prompt the user sent, before the parser draws it. When the prompt follows a row
   * that an earlier prompt followed too, and that row is not the one just before it, the user
   * rewound: the state goes back to where it was before that earlier prompt. Otherwise the
   * state before this prompt is kept under the row it follows.
   */
  private followBranch(entry: ClaudeTranscriptEntry): void {
    const parent =
      entry.parentUuid === null
        ? ROOT_BRANCH_POINT
        : typeof entry.parentUuid === 'string' && entry.parentUuid
          ? entry.parentUuid
          : null;
    const uuid = typeof entry.uuid === 'string' && entry.uuid ? entry.uuid : null;
    if (!parent || !uuid || this.promptUuids.has(uuid)) return;
    this.promptUuids.add(uuid);
    const point = this.branchPoints.get(parent);
    if (!point) {
      this.branchPoints.set(parent, {
        count: this.messages.length,
        sentThrough: this.sentSequence,
        turn: this.turn,
        keepAliveTurn: this.keepAliveTurn,
        lastText: this.lastText,
        lastTimestamp: this.lastTimestamp,
        userFragments: [...this.currentUserFragments],
        assistantFragments: [...this.currentAssistantFragments],
      });
      return;
    }
    if (parent === this.lastRowUuid) return;
    // `result()` and `clone()` copy the array, so no earlier answer sees it shrink.
    this.messages.length = point.count;
    this.sentFiles = this.sentFiles.filter(({ sequence }) => sequence <= point.sentThrough);
    for (const [id, answered] of this.sendCalls) {
      if (!answered) this.sendCalls.delete(id);
    }
    this.turn = point.turn;
    this.keepAliveTurn = point.keepAliveTurn;
    this.lastText = point.lastText;
    this.lastTimestamp = point.lastTimestamp;
    this.currentUserFragments = new Set(point.userFragments);
    this.currentAssistantFragments = new Set(point.assistantFragments);
    // Points inside the left branch name rows no prompt can follow any more.
    for (const [key, later] of this.branchPoints) {
      if (later.count > point.count || later.sentThrough > point.sentThrough) this.branchPoints.delete(key);
    }
  }

  /** Consume matching results once, including rows with more than one result block. */
  private takeSentFiles(entry: ClaudeTranscriptEntry): void {
    if (entry.isMeta || !entry.toolUseResult) return;
    let matched = false;
    for (const id of toolIds(entry.message?.content, 'tool_result')) {
      if (this.sendCalls.peek(id) !== false) continue;
      this.sendCalls.set(id, true);
      matched = true;
    }
    const sent = matched && !this.keepAliveTurn ? sentFilesOf(entry.toolUseResult) : null;
    if (!sent) return;
    const timestamp =
      typeof entry.timestamp === 'string' && Number.isFinite(Date.parse(entry.timestamp)) ? entry.timestamp : undefined;
    this.sentFiles.push({
      sequence: ++this.sentSequence,
      group: { after: this.messages.length, turn: this.turn, timestamp, ...sent },
    });
    if (this.sentFiles.length > SENT_GROUP_LIMIT) this.sentFiles.shift();
    this.currentUserFragments.clear();
  }

  /** Whether the last message is a queued copy of `text`, which this row confirms. */
  private isQueuedCopy(text: string): boolean {
    const last = this.messages.at(-1);
    return last?.queued === true && last.text === text;
  }

  feedLine(line: string): void {
    if (!line) return;
    let entry: ClaudeTranscriptEntry;
    try {
      entry = JSON.parse(line) as ClaudeTranscriptEntry;
    } catch {
      return;
    }
    // A prompt row seen again is a replay: it says nothing about where the conversation is now.
    const uuid = !entry.isSidechain && typeof entry.uuid === 'string' && entry.uuid ? entry.uuid : null;
    const replay = uuid !== null && this.promptUuids.has(uuid);
    this.feedEntry(entry);
    if (uuid && !replay) this.lastRowUuid = uuid;
  }

  private feedEntry(entry: ClaudeTranscriptEntry): void {
    // The `/` menu's skills come from every `skill_listing` row (claude-slash-commands.ts).
    if (entry.type === 'attachment' && entry.attachment?.type === 'skill_listing') {
      noteSkillListing(this.skills, entry.attachment);
      return;
    }

    // Sidechains belong to agents/forks, not the main conversation. Meta user
    // rows include repeated image dimensions and other UI-generated context.
    if (entry.isSidechain) return;

    // A prompt typed while Claude is working is absorbed mid-turn and lives
    // ONLY in an attachment row, so it was lost outright. `origin.kind` and
    // `commandMode` separate the human's queue entries from the CLI's own:
    // measured over 57 real transcripts on 2026-09-01, 322 queued_command rows
    // split 163 `prompt`/`human` and 159 `task-notification`, and not one of
    // those 159 carries an `origin` key. The 163 human rows become 162 user
    // cards here — one is a verbatim repeat inside a still-unanswered user run
    // and is collapsed by the dedup guard below — out of 353 user cards total.
    if (entry.type === 'attachment') {
      const queued = entry.attachment;
      if (!queued || queued.type !== 'queued_command') return;
      if (queued.origin?.kind !== 'human' || queued.commandMode !== 'prompt') return;
      const text = typeof queued.prompt === 'string' ? queued.prompt.trim() : '';
      if (!text || isClaudeSyntheticUserMessage(entry, text)) return;
      this.followBranch(entry);
      if (this.currentUserFragments.has(text)) return;
      this.pushUserMessage(text, queued.timestamp || entry.timestamp, true);
      return;
    }

    if (entry.type === 'user') {
      this.takeSentFiles(entry);
      const text = extractClaudeText(entry.message?.content, '\n').trim();
      // A slash command the user typed is drawn as typed (`/dual-review`), not as its tags.
      // `/clear` is left out, with a name after it too: it opens the new, empty conversation it
      // belongs to. Claude Code records its aliases `/new` and `/reset` as `/clear`.
      // A `!` command is drawn as typed too (`!git status`), and its output as a code block.
      const typed = !entry.isMeta && text ? (typedSlashCommand(text) ?? typedShellCommand(text)) : null;
      const output = !entry.isMeta && text ? shellCommandOutput(text) : null;
      if (output !== null) {
        if (!output) {
          // An empty record still ends the run, so the same command run again is a second run.
          this.currentUserFragments.clear();
          return;
        }
        if (this.currentAssistantFragments.has(output)) return;
        this.messages.push({
          kind: 'response',
          label: 'Response',
          role: 'assistant',
          text: output,
          timestamp: entry.timestamp,
          turn: this.turn,
          shellOutput: true,
        });
        this.currentAssistantFragments.add(output);
        // The same command run again after its output is a second run, not a replay.
        this.currentUserFragments.clear();
        return;
      }
      if (typed !== null) {
        if (/^\/clear(?:\s|$)/.test(typed)) return;
        // The row's own uuid tells a replay from the same command sent again with no reply between.
        const uuid = typeof entry.uuid === 'string' && entry.uuid ? entry.uuid : null;
        const replayed = uuid !== null && this.promptUuids.has(uuid);
        this.followBranch(entry);
        if (uuid) this.promptUuids.add(uuid);
        if (replayed) return;
        if (uuid === null ? this.currentUserFragments.has(typed) : this.isQueuedCopy(typed)) return;
        this.pushUserMessage(typed, entry.timestamp, false);
        return;
      }
      // A tool_result block has no text block and naturally drops out here. A prompt with no text
      // (an image alone) is not drawn, but it can still be the one that follows a rewind.
      if (!text) {
        if (isPromptWithoutText(entry)) this.followBranch(entry);
        return;
      }
      if (isClaudeSyntheticUserMessage(entry, text)) return;
      this.followBranch(entry);
      // Claude replays the initial user row while restoring a transcript, and
      // a CLI that also wrote an absorbed prompt as a user row would double it.
      // Both collapse here. The same prompt sent again AFTER a reply is a
      // legitimate second turn, because that reply cleared the set.
      if (this.currentUserFragments.has(text)) return;
      this.pushUserMessage(text, entry.timestamp, false);
      return;
    }

    if (entry.type !== 'assistant') return;
    for (const id of toolIds(entry.message?.content, 'tool_use')) {
      if (!this.sendCalls.has(id)) this.sendCalls.set(id, false);
    }
    const text = extractClaudeText(entry.message?.content, '\n\n').trim();
    if (!text) return;
    this.lastText = text;
    this.lastTimestamp = entry.timestamp || '';

    // Replayed snapshots repeat an identical text block inside one turn.
    if (this.currentAssistantFragments.has(text)) return;
    const response: ClaudeResponseMessage = {
      kind: 'response',
      label: 'Response',
      role: 'assistant',
      text,
      timestamp: entry.timestamp,
      turn: this.turn,
    };
    if (this.keepAliveTurn) response.keepAlive = true;
    this.messages.push(response);
    this.currentAssistantFragments.add(text);
    this.currentUserFragments.clear();
  }
}

/** Parse a whole transcript at once. */
export function parseClaudeResponseTranscript(content: string): ClaudeResponseTranscript {
  const parser = new ClaudeResponseParser();
  parser.feedLines(content);
  return parser.result();
}

/** How many bytes before the offset a reader compares, to notice a file rewritten in place. */
const CHECK_BYTES = 64;

interface CachedTranscript {
  parser: ClaudeResponseParser | null;
  dev: number;
  ino: number;
  /** Byte after the last completed row or the discarded part of an oversized row. */
  offset: number;
  skippingLongLine: boolean;
  /** The bytes that ended at `offset` when the parser reached it. */
  check: Buffer;
  running: Promise<ClaudeResponseTranscript> | null;
  queued: Promise<ClaudeResponseTranscript> | null;
}

export interface ClaudeTranscriptReaderOptions {
  /** How many transcripts keep their parse. */
  maxEntries?: number;
  /** How many bytes one read call takes, and so how much one synchronous parse step covers. */
  chunkBytes?: number;
}

/** Reads Claude transcripts, parsing each file's new bytes only. See the file overview. */
export class ClaudeTranscriptReader {
  private readonly cache: LRUMap<string, CachedTranscript>;
  private readonly chunkBytes: number;

  constructor(options: ClaudeTranscriptReaderOptions = {}) {
    this.cache = new LRUMap({ maxSize: options.maxEntries ?? 16 });
    this.chunkBytes = Math.min(options.chunkBytes ?? 1024 * 1024, MAX_TRANSCRIPT_LINE_BYTES);
  }

  /**
   * The transcript at `path`, parsed to its current end. Rejects when the file cannot be read.
   *
   * A read asked for while another runs waits for it and then parses what was appended meanwhile,
   * so it never answers from before its own request. Every read asked for during that wait
   * shares the one pass that follows.
   */
  read(path: string): Promise<ClaudeResponseTranscript> {
    let entry = this.cache.get(path);
    if (!entry) {
      entry = {
        parser: null,
        dev: 0,
        ino: 0,
        offset: 0,
        skippingLongLine: false,
        check: Buffer.alloc(0),
        running: null,
        queued: null,
      };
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

  private start(path: string, entry: CachedTranscript): Promise<ClaudeResponseTranscript> {
    entry.running = this.update(path, entry).finally(() => {
      entry.running = null;
    });
    return entry.running;
  }

  private async update(path: string, entry: CachedTranscript): Promise<ClaudeResponseTranscript> {
    // A pane reports this path. A FIFO opened non-blocking fails the regular-file check below at
    // once and never holds a threadpool worker.
    const handle = await fs.open(path, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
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
        entry.parser = new ClaudeResponseParser();
        entry.dev = stat.dev;
        entry.ino = stat.ino;
        entry.offset = 0;
        entry.skippingLongLine = false;
        entry.check = Buffer.alloc(0);
      }
      const parser = entry.parser;

      // Read to the size the stat saw; bytes written after it wait for the next read.
      let position = entry.offset;
      let carry = Buffer.alloc(0);
      while (position < stat.size) {
        const chunk = Buffer.allocUnsafe(Math.min(this.chunkBytes, stat.size - position));
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
        if (bytesRead === 0) break;
        position += bytesRead;
        let bytes = chunk.subarray(0, bytesRead);
        const firstNewline = bytes.indexOf(0x0a);
        const firstLineBytes = firstNewline === -1 ? bytes.length : firstNewline;
        if (entry.skippingLongLine || carry.length + firstLineBytes > MAX_TRANSCRIPT_LINE_BYTES) {
          // Advance the checkpoint through discarded bytes, even when the oversized row is open.
          // Another poll can resume skipping without rereading the same prefix.
          carry = Buffer.alloc(0);
          const skip = firstNewline === -1 ? bytes.length : firstNewline + 1;
          entry.skippingLongLine = firstNewline === -1;
          entry.offset = position - bytes.length + skip;
          entry.check = Buffer.from(bytes.subarray(Math.max(0, skip - CHECK_BYTES), skip));
          bytes = bytes.subarray(skip);
          if (bytes.length === 0) continue;
        }
        const data = carry.length > 0 ? Buffer.concat([carry, bytes]) : bytes;
        // A newline byte never occurs inside a multi-byte UTF-8 character, so cutting there is safe.
        const newline = data.lastIndexOf(0x0a);
        if (newline === -1) {
          carry = data;
          continue;
        }
        parser.feedLines(data.toString('utf8', 0, newline));
        entry.offset = position - (data.length - newline - 1);
        entry.check = Buffer.from(data.subarray(Math.max(0, newline + 1 - CHECK_BYTES), newline + 1));
        carry = Buffer.from(data.subarray(newline + 1));
      }

      if (carry.length === 0) return parser.result();
      const unfinished = parser.clone();
      unfinished.feedLine(carry.toString('utf8'));
      return unfinished.result();
    } catch (err) {
      // A parse left part-way is not trusted: the next read starts from byte 0.
      entry.parser = null;
      throw err;
    } finally {
      await handle.close().catch(() => {});
    }
  }
}
