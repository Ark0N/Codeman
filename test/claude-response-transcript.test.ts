/**
 * @fileoverview The incremental Claude transcript reader behind `last-response`
 * (src/web/claude-response-transcript.ts).
 *
 * Every read must answer what a parse of the whole file answers, whatever the file did between
 * reads: grew, grew by half a line, shrank, was replaced, or was rewritten in place. A read must
 * also parse only the bytes appended since the last one, and overlapping reads of one file must
 * share their passes.
 */

import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ClaudeResponseParser,
  ClaudeTranscriptReader,
  parseClaudeResponseTranscript,
} from '../src/web/claude-response-transcript.js';
import { KEEP_WARM_NUDGE } from '../src/prompt-cache-keepwarm.js';

const user = (text: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type: 'user', timestamp: '2026-11-27T10:00:00Z', message: { content: text }, ...extra });
const assistant = (text: string, ts = '2026-11-27T10:00:01Z') =>
  JSON.stringify({ type: 'assistant', timestamp: ts, message: { content: [{ type: 'text', text }] } });
const toolUse = () =>
  JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't', name: 'Bash', input: {} }] } });
const toolResult = () =>
  JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }] } });
const queued = (prompt: string) =>
  JSON.stringify({
    type: 'attachment',
    attachment: { type: 'queued_command', prompt, commandMode: 'prompt', origin: { kind: 'human' } },
  });

/** A conversation that exercises turns, queued prompts, replays, keep-warm turns and tool rows. */
const LINES = [
  user('first prompt'),
  user('first prompt'), // a replayed row, collapsed
  toolUse(),
  toolResult(),
  assistant('first answer'),
  assistant('first answer'), // a replayed snapshot, collapsed
  user('second prompt'),
  queued('queued while working'),
  assistant('second answer — with ünïcödé and 漢字 to cut mid-character'),
  JSON.stringify({ type: 'user', isSidechain: true, message: { content: 'sidechain' } }),
  user(KEEP_WARM_NUDGE),
  assistant('ok'),
  '{ not json',
  user('<system-reminder>synthetic</system-reminder>'),
  user('third prompt'),
  assistant('third answer'),
];

describe('ClaudeResponseParser', () => {
  it('answers the same whether fed at once or line by line, and its answers never change later', () => {
    const whole = parseClaudeResponseTranscript(LINES.join('\n') + '\n');
    const parser = new ClaudeResponseParser();
    const early = (() => {
      for (const line of LINES.slice(0, 5)) parser.feedLine(line);
      return parser.result();
    })();
    for (const line of LINES.slice(5)) parser.feedLine(line);
    expect(parser.result()).toEqual(whole);
    expect(early.messages).toHaveLength(2);
    expect(whole.text).toBe('third answer');
    expect(whole.messages.map((m) => m.text)).toEqual([
      'first prompt',
      'first answer',
      'second prompt',
      'queued while working',
      'second answer — with ünïcödé and 漢字 to cut mid-character',
      KEEP_WARM_NUDGE,
      'ok',
      'third prompt',
      'third answer',
    ]);
    expect(whole.messages.filter((m) => m.keepAlive).map((m) => m.text)).toEqual([KEEP_WARM_NUDGE, 'ok']);
  });

  it('leaves the original untouched when a clone parses more', () => {
    const parser = new ClaudeResponseParser();
    parser.feedLine(user('p'));
    const copy = parser.clone();
    copy.feedLine(assistant('a'));
    expect(parser.result().messages).toHaveLength(1);
    expect(copy.result().messages).toHaveLength(2);
  });
});

/** Rows with the `uuid` and `parentUuid` links Claude Code writes, for the branch tests. */
const row = (line: string, uuid: string, parentUuid: string | null) =>
  JSON.stringify({ ...JSON.parse(line), uuid, parentUuid });
const turnDuration = (uuid: string, parentUuid: string) =>
  JSON.stringify({ type: 'system', subtype: 'turn_duration', uuid, parentUuid });

const sendFile = (id: string) =>
  JSON.stringify({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id, name: 'SendUserFile', input: {} }] },
  });
const sentFile = (id: string, attachments: unknown, caption: unknown = 'Two views') =>
  JSON.stringify({
    type: 'user',
    timestamp: '2026-11-27T10:00:02Z',
    message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'delivered' }] },
    toolUseResult: { caption, attachments },
  });
const PICTURE = { path: '/tmp/a.png', size: 10, isImage: true, image_width: 4, image_height: 3 };

describe('sent file transcript parsing', () => {
  const parse = (...lines: string[]) => parseClaudeResponseTranscript(lines.join('\n') + '\n');

  it('lists them beside the messages, at the place they were sent', () => {
    const parsed = parse(
      user('show me'),
      assistant('Here.'),
      sendFile('s1'),
      sentFile('s1', [PICTURE, { path: '/tmp/b.pdf', size: 'x' }]),
      assistant('Done.')
    );
    expect(parsed.messages.map((m) => m.text)).toEqual(['show me', 'Here.', 'Done.']);
    expect(parsed.sentFiles).toEqual([
      {
        after: 2,
        turn: 1,
        timestamp: '2026-11-27T10:00:02Z',
        caption: 'Two views',
        files: [
          { path: '/tmp/a.png', size: 10, width: 4, height: 3 },
          { path: '/tmp/b.pdf', size: undefined, width: undefined, height: undefined },
        ],
      },
    ]);
  });

  it('takes only a matching send result, once, and only absolute paths', () => {
    expect(parse(user('p'), toolUse(), sentFile('t', [PICTURE])).sentFiles).toBeUndefined();
    expect(parse(user('p'), sendFile('s'), sentFile('s', [{ path: 'a.png' }, null, {}])).sentFiles).toBeUndefined();
    expect(parse(user('p'), sendFile('s'), sentFile('s', 'nope')).sentFiles).toBeUndefined();
    const twice = parse(user('p'), sendFile('s'), sentFile('s', [PICTURE], 7), sentFile('s', [PICTURE]));
    expect(twice.sentFiles).toHaveLength(1);
    expect(twice.sentFiles?.[0].caption).toBe('');
  });

  it('drops those of a rewound branch', () => {
    const rewound = parse(
      row(user('first'), 'u1', null),
      row(assistant('one'), 'a1', 'u1'),
      turnDuration('d1', 'a1'),
      row(user('mistake'), 'u2', 'd1'),
      row(sendFile('s'), 't2', 'u2'),
      row(sentFile('s', [PICTURE]), 'r2', 't2'),
      row(user('instead'), 'u3', 'd1')
    );
    expect(rewound.messages.map((m) => m.text)).toEqual(['first', 'one', 'instead']);
    expect(rewound.sentFiles).toBeUndefined();
  });

  it('caps retained groups and files per call without restoring discarded groups on rewind', () => {
    const lines = [row(user('first'), 'u1', null)];
    for (let i = 0; i < 201; i++) {
      lines.push(
        sendFile(`s${i}`),
        sentFile(
          `s${i}`,
          Array.from({ length: 22 }, () => PICTURE),
          String(i)
        )
      );
    }
    const parsed = parse(...lines);
    expect(parsed.sentFiles).toHaveLength(200);
    expect(parsed.sentFiles?.[0].caption).toBe('1');
    expect(parsed.sentFiles?.[0].files).toHaveLength(20);
    expect(parse(...lines, row(user('replacement'), 'u2', null)).sentFiles).toBeUndefined();
  });

  it('keeps a clone apart from the original', () => {
    const parser = new ClaudeResponseParser();
    parser.feedLine(user('p'));
    parser.feedLine(sendFile('s'));
    const copy = parser.clone();
    copy.feedLine(sentFile('s', [PICTURE]));
    expect(parser.result().sentFiles).toBeUndefined();
    parser.feedLine(sentFile('s', [PICTURE]));
    expect(parser.result().sentFiles).toHaveLength(1);
    expect(copy.result().sentFiles).toHaveLength(1);
  });
});

describe('ClaudeResponseParser on a rewound conversation', () => {
  /**
   * The shape of a real `/rewind` (Claude Code 2.1.337): the rewound prompt and everything after
   * it stay in the file, and the next prompt follows the row the rewound prompt followed.
   */
  const REWOUND = [
    row(user('first prompt'), 'u1', null),
    row(assistant('first answer'), 'a1', 'u1'),
    turnDuration('d1', 'a1'),
    row(user('typed by mistake'), 'u2', 'd1'),
    row(toolUse(), 't2', 'u2'),
    row(toolResult(), 'r2', 't2'),
    row(user('[Request interrupted by user]'), 'i2', 'r2'),
    row(user('second prompt'), 'u3', 'd1'),
    row(assistant('second answer', '2026-11-27T10:05:00Z'), 'a3', 'u3'),
  ];

  it('answers only the branch the newest prompt continues', () => {
    const result = parseClaudeResponseTranscript(REWOUND.join('\n'));
    expect(result.messages.map((m) => m.text)).toEqual([
      'first prompt',
      'first answer',
      'second prompt',
      'second answer',
    ]);
    expect(result.messages.map((m) => m.turn)).toEqual([1, 1, 2, 2]);
    expect(result.text).toBe('second answer');
  });

  it('keeps the left branch until the next prompt arrives, and its earlier answers unchanged', () => {
    const parser = new ClaudeResponseParser();
    for (const line of REWOUND.slice(0, 7)) parser.feedLine(line);
    const before = parser.result();
    expect(before.messages.map((m) => m.text)).toContain('typed by mistake');
    parser.feedLine(REWOUND[7]);
    expect(parser.result().messages.map((m) => m.text)).toEqual(['first prompt', 'first answer', 'second prompt']);
    expect(parser.result().text).toBe('first answer');
    expect(before.messages.map((m) => m.text)).toContain('typed by mistake');
  });

  it('answers the same fed line by line, through a clone, or at once', () => {
    // The reader parses an unfinished last line on a clone, then the same line again on the
    // parser once its newline arrives. Split right where the prompt that rewinds arrives.
    const whole = parseClaudeResponseTranscript(REWOUND.join('\n'));
    const parser = new ClaudeResponseParser();
    for (const line of REWOUND.slice(0, 7)) parser.feedLine(line);
    const copy = parser.clone();
    for (const line of REWOUND.slice(7)) copy.feedLine(line);
    expect(copy.result()).toEqual(whole);
    expect(parser.result().messages.map((m) => m.text)).toContain('typed by mistake');
    for (const line of REWOUND.slice(7)) parser.feedLine(line);
    expect(parser.result()).toEqual(whole);
  });

  it('keeps a prompt that Esc put back and the user sent again, once', () => {
    const lines = [
      row(user('first prompt'), 'u1', null),
      row(assistant('first answer'), 'a1', 'u1'),
      row(user('again'), 'u2', 'a1'),
      row(user('again'), 'u3', 'a1'),
      row(assistant('answer to again'), 'a3', 'u3'),
    ];
    expect(parseClaudeResponseTranscript(lines.join('\n')).messages.map((m) => m.text)).toEqual([
      'first prompt',
      'first answer',
      'again',
      'answer to again',
    ]);
  });

  it('follows a rewind to the first prompt, whose rows name no parent', () => {
    const lines = [
      row(user('first'), 'u1', null),
      row(assistant('first answer'), 'a1', 'u1'),
      row(user('second'), 'u2', 'a1'),
      row(assistant('second answer'), 'a2', 'u2'),
      row(user('first, redone'), 'u3', null),
      row(assistant('redone answer'), 'a3', 'u3'),
    ];
    const result = parseClaudeResponseTranscript(lines.join('\n'));
    expect(result.messages.map((m) => m.text)).toEqual(['first, redone', 'redone answer']);
    expect(result.messages.map((m) => m.turn)).toEqual([1, 1]);
  });

  it('keeps only the edited first prompt when Esc put the first one back', () => {
    const lines = [
      row(user('fix teh bug'), 'u1', null),
      row(user('fix the bug in foo.ts'), 'u2', null),
      row(assistant('done'), 'a2', 'u2'),
    ];
    expect(parseClaudeResponseTranscript(lines.join('\n')).messages.map((m) => m.text)).toEqual([
      'fix the bug in foo.ts',
      'done',
    ]);
  });

  it('follows a rewind whose new prompt is an image alone', () => {
    const image = JSON.stringify({
      type: 'user',
      message: { content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: '' } }] },
    });
    const lines = [
      row(user('first prompt'), 'u1', null),
      row(assistant('first answer'), 'a1', 'u1'),
      row(user('left behind'), 'u2', 'a1'),
      row(assistant('left answer'), 'a2', 'u2'),
      row(image, 'u3', 'a1'),
      row(assistant('about the image'), 'a3', 'u3'),
    ];
    expect(parseClaudeResponseTranscript(lines.join('\n')).messages.map((m) => m.text)).toEqual([
      'first prompt',
      'first answer',
      'about the image',
    ]);
  });

  it('still notices a rewind after a prompt row was replayed', () => {
    const lines = [
      row(user('first prompt'), 'u1', null),
      row(queued('queued while working'), 'q1', 'u1'),
      row(assistant('first answer'), 'a1', 'q1'),
      row(user('first prompt'), 'u1', null),
      row(user('instead of the queued one'), 'u2', 'u1'),
    ];
    expect(parseClaudeResponseTranscript(lines.join('\n')).messages.map((m) => m.text)).toEqual([
      'first prompt',
      'instead of the queued one',
    ]);
  });

  it('never drops anything for a prompt that follows the row just before it', () => {
    const lines = [
      row(user('first prompt'), 'u1', null),
      row(assistant('first answer'), 'a1', 'u1'),
      row(user('second prompt'), 'u2', 'a1'),
      row(assistant('second answer'), 'a2', 'u2'),
      row(user('third prompt'), 'u3', 'a2'),
    ];
    expect(parseClaudeResponseTranscript(lines.join('\n')).messages).toHaveLength(5);
  });

  it('never drops anything for a prompt row replayed with its own uuid', () => {
    const lines = [
      row(user('first prompt'), 'u1', 'root'),
      row(assistant('first answer'), 'a1', 'u1'),
      row(user('second prompt'), 'u2', 'a1'),
      row(assistant('second answer'), 'a2', 'u2'),
      row(user('first prompt'), 'u1', 'root'),
    ];
    // Only the first four are pinned: whether the replayed row shows again is left open.
    expect(
      parseClaudeResponseTranscript(lines.join('\n'))
        .messages.slice(0, 4)
        .map((m) => m.text)
    ).toEqual(['first prompt', 'first answer', 'second prompt', 'second answer']);
  });

  it('follows a rewind to a prompt that was queued while Claude worked', () => {
    const lines = [
      row(user('first prompt'), 'u1', null),
      row(toolUse(), 't1', 'u1'),
      row(queued('queued while working'), 'q1', 't1'),
      row(assistant('first answer'), 'a1', 'q1'),
      row(user('instead of the queued one'), 'u2', 't1'),
    ];
    expect(parseClaudeResponseTranscript(lines.join('\n')).messages.map((m) => m.text)).toEqual([
      'first prompt',
      'instead of the queued one',
    ]);
  });
});

describe('ClaudeResponseParser on typed commands', () => {
  const slash = (name: string, args = '') =>
    user(
      `<command-message>${name}</command-message><command-name>/${name}</command-name><command-args>${args}</command-args>`
    );
  const bash = (command: string) => user(`<bash-input>${command}</bash-input>`);
  const texts = (lines: string[]) => parseClaudeResponseTranscript(lines.join('\n')).messages.map((m) => m.text);

  it('draws the same slash command sent again with no reply between, by the uuid of its row', () => {
    const lines = [
      row(slash('model', 'opus'), 'c1', null),
      row(slash('model', 'sonnet'), 'c2', 'c1'),
      row(slash('model', 'opus'), 'c3', 'c2'),
    ];
    expect(texts(lines)).toEqual(['/model opus', '/model sonnet', '/model opus']);
  });

  it('draws a command row without a parent once, and again under a new uuid', () => {
    const once = [
      JSON.stringify({ ...JSON.parse(slash('model', 'opus')), uuid: 'c1' }),
      JSON.stringify({ ...JSON.parse(slash('model', 'opus')), uuid: 'c1' }),
    ];
    expect(texts(once)).toEqual(['/model opus']);
    const twice = [once[0], JSON.stringify({ ...JSON.parse(slash('model', 'opus')), uuid: 'c2' })];
    expect(texts(twice)).toEqual(['/model opus', '/model opus']);
  });

  it('draws a second identical ! command when the first run printed nothing', () => {
    const empty = user('<bash-stdout></bash-stdout><bash-stderr></bash-stderr>');
    expect(texts([bash('true'), empty, bash('true'), empty])).toEqual(['!true', '!true']);
  });

  it('draws the output of a ! command once when its row is recorded twice', () => {
    const out = user('<bash-stdout>a.txt</bash-stdout><bash-stderr></bash-stderr>');
    expect(texts([bash('ls'), out, out])).toEqual(['!ls', '```\na.txt\n```']);
  });

  it('draws a slash command queued while Claude worked once, though its own row follows', () => {
    const lines = [
      row(user('first prompt'), 'u1', null),
      row(toolUse(), 't1', 'u1'),
      row(queued('/compact'), 'q1', 't1'),
      row(slash('compact'), 'c1', 'q1'),
    ];
    expect(texts(lines)).toEqual(['first prompt', '/compact']);
  });

  it('follows a rewind that a typed slash command makes', () => {
    const lines = [
      row(user('first prompt'), 'u1', null),
      row(assistant('first answer'), 'a1', 'u1'),
      row(user('typed by mistake'), 'u2', 'a1'),
      row(assistant('wrong answer'), 'a2', 'u2'),
      row(slash('compact'), 'c1', 'a1'),
    ];
    expect(texts(lines)).toEqual(['first prompt', 'first answer', '/compact']);
  });

  it('follows a rewind that a typed ! command makes', () => {
    const lines = [
      row(user('first prompt'), 'u1', null),
      row(assistant('first answer'), 'a1', 'u1'),
      row(user('typed by mistake'), 'u2', 'a1'),
      row(assistant('wrong answer'), 'a2', 'u2'),
      row(bash('ls'), 'b1', 'a1'),
    ];
    expect(texts(lines)).toEqual(['first prompt', 'first answer', '!ls']);
  });
});

describe('ClaudeResponseParser skill listings', () => {
  it('keeps the skills of a clone apart from the original', () => {
    const listing = (names: string[], isInitial: boolean) =>
      JSON.stringify({
        type: 'attachment',
        attachment: {
          type: 'skill_listing',
          names,
          content: names.map((n) => `- ${n}: about ${n}`).join('\n'),
          isInitial,
        },
      });
    const parser = new ClaudeResponseParser();
    parser.feedLine(listing(['one'], true));
    const copy = parser.clone();
    copy.feedLine(listing(['two'], false));
    expect(parser.result().skills.map((c) => c.name)).toEqual(['one']);
    expect(copy.result().skills.map((c) => c.name)).toEqual(['one', 'two']);
  });
});

describe('ClaudeTranscriptReader', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'claude-transcript-reader-'));
    file = join(dir, 'conversation.jsonl');
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  const whole = () => parseClaudeResponseTranscript(LINES.join('\n') + '\n');

  it('skips an oversized row in progress and resumes parsing after its newline', async () => {
    const file = join(dir, 'large-line.jsonl');
    const reader = new ClaudeTranscriptReader();
    await fs.writeFile(file, `${user('prompt')}\n{"oversized":"${'x'.repeat(16 * 1024 * 1024)}`);
    expect((await reader.read(file)).messages.map((message) => message.text)).toEqual(['prompt']);
    await fs.appendFile(file, `"}\n${sendFile('s')}\n${sentFile('s', [PICTURE])}\n${assistant('Finished')}\n`);
    const result = await reader.read(file);
    expect(result.messages.map((message) => message.text)).toEqual(['prompt', 'Finished']);
    expect(result.sentFiles).toHaveLength(1);
  });

  it('answers a parse of the whole file after each append, at any byte boundary', async () => {
    const bytes = Buffer.from(LINES.join('\n') + '\n', 'utf8');
    // A tiny chunk size makes reads cut lines and multi-byte characters.
    const reader = new ClaudeTranscriptReader({ chunkBytes: 7 });
    writeFileSync(file, '');
    for (let cut = 0; cut < bytes.length; ) {
      const next = Math.min(bytes.length, cut + 1 + ((cut * 37) % 53));
      appendFileSync(file, bytes.subarray(cut, next));
      cut = next;
      const expected = parseClaudeResponseTranscript(bytes.subarray(0, cut).toString('utf8'));
      // A cut inside a multi-byte character leaves a line that is not JSON either way.
      expect(await reader.read(file)).toEqual(expected);
    }
    expect(await reader.read(file)).toEqual(whole());
  });

  it('parses only the bytes appended since the last read', async () => {
    writeFileSync(file, LINES.slice(0, 8).join('\n') + '\n');
    const reader = new ClaudeTranscriptReader();
    await reader.read(file);
    const expected = whole();
    const feed = vi.spyOn(ClaudeResponseParser.prototype, 'feedLine');
    appendFileSync(file, LINES.slice(8).join('\n') + '\n');
    expect(await reader.read(file)).toEqual(expected);
    // Only the appended lines; the empty string after the last newline is never fed.
    expect(feed.mock.calls.map(([line]) => line)).toEqual(LINES.slice(8));
    feed.mockClear();
    expect(await reader.read(file)).toEqual(expected);
    expect(feed).not.toHaveBeenCalled();
  });

  it('answers a last line that has no newline yet, and parses it once its newline arrives', async () => {
    writeFileSync(file, `${user('p')}\n${assistant('a')}`);
    const reader = new ClaudeTranscriptReader();
    expect((await reader.read(file)).text).toBe('a');
    appendFileSync(file, `\n${assistant('b')}\n`);
    expect(await reader.read(file)).toEqual(
      parseClaudeResponseTranscript(`${user('p')}\n${assistant('a')}\n${assistant('b')}\n`)
    );
  });

  it('starts again from byte 0 when the file shrank', async () => {
    writeFileSync(file, LINES.join('\n') + '\n');
    const reader = new ClaudeTranscriptReader();
    await reader.read(file);
    writeFileSync(file, `${user('new')}\n${assistant('fresh')}\n`);
    expect(await reader.read(file)).toEqual(parseClaudeResponseTranscript(`${user('new')}\n${assistant('fresh')}\n`));
  });

  it('starts again from byte 0 when another file replaced it', async () => {
    writeFileSync(file, `${user('p')}\n${assistant('a')}\n`);
    const reader = new ClaudeTranscriptReader();
    await reader.read(file);
    const replacement = join(dir, 'replacement.jsonl');
    writeFileSync(replacement, LINES.join('\n') + '\n');
    renameSync(replacement, file);
    expect(await reader.read(file)).toEqual(whole());
  });

  it('starts again from byte 0 when the file was rewritten in place to a larger size', async () => {
    writeFileSync(file, `${user('p')}\n${assistant('a')}\n`);
    const reader = new ClaudeTranscriptReader();
    await reader.read(file);
    const handle = await fs.open(file, 'r+');
    await handle.truncate(0);
    await handle.write(LINES.join('\n') + '\n', 0);
    await handle.close();
    expect(await reader.read(file)).toEqual(whole());
  });

  it('shares one pass between reads asked for while a read runs', async () => {
    writeFileSync(file, LINES.join('\n') + '\n');
    const reader = new ClaudeTranscriptReader();
    const open = vi.spyOn(fs, 'open');
    const results = await Promise.all([reader.read(file), reader.read(file), reader.read(file), reader.read(file)]);
    for (const result of results) expect(result).toEqual(whole());
    // The first read, then one pass for every read that waited on it.
    expect(open).toHaveBeenCalledTimes(2);
  });

  it('sees bytes appended while an earlier read ran', async () => {
    writeFileSync(file, `${user('p')}\n`);
    const reader = new ClaudeTranscriptReader();
    const first = reader.read(file);
    appendFileSync(file, `${assistant('late')}\n`);
    const second = reader.read(file);
    await first;
    expect((await second).text).toBe('late');
  });

  it('follows the skill listings, an unfinished last line included', async () => {
    const listing = (names: string[], isInitial: boolean) =>
      JSON.stringify({
        type: 'attachment',
        attachment: {
          type: 'skill_listing',
          names,
          content: names.map((n) => `- ${n}: about ${n}`).join('\n'),
          isInitial,
        },
      });
    writeFileSync(file, `${listing(['one'], true)}\n`);
    const reader = new ClaudeTranscriptReader();
    expect((await reader.read(file)).skills.map((c) => c.name)).toEqual(['one']);
    // An unfinished last line is parsed on a copy, and the next read parses it for good.
    appendFileSync(file, listing(['two'], false));
    expect((await reader.read(file)).skills.map((c) => c.name)).toEqual(['one', 'two']);
    appendFileSync(file, `\n${listing(['three'], true)}\n`);
    expect((await reader.read(file)).skills).toEqual([{ name: 'three', description: 'about three', kind: 'skill' }]);
  });

  it('rejects a FIFO at once, without waiting for a writer', async () => {
    try {
      execFileSync('mkfifo', [file], { stdio: 'ignore' });
    } catch {
      return; // no mkfifo on this machine
    }
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('the read blocked on a FIFO')), 2000);
    });
    try {
      await expect(Promise.race([new ClaudeTranscriptReader().read(file), timeout])).rejects.toThrow(/not a file/);
    } finally {
      clearTimeout(timer);
    }
  });

  it('rejects for a missing file, and reads it once it exists', async () => {
    const reader = new ClaudeTranscriptReader();
    await expect(reader.read(file)).rejects.toThrow();
    writeFileSync(file, `${assistant('there')}\n`);
    expect((await reader.read(file)).text).toBe('there');
  });

  it('awaits between chunks, so a large first read does not hold the event loop in one step', async () => {
    const big = Array.from({ length: 4000 }, (_, i) => `${user(`p${i}`)}\n${assistant(`a${i}`)}`).join('\n') + '\n';
    writeFileSync(file, big);
    const reader = new ClaudeTranscriptReader({ chunkBytes: 16 * 1024 });
    let ticks = 0;
    const timer = setInterval(() => ticks++, 0);
    const result = await reader.read(file);
    clearInterval(timer);
    expect(result).toEqual(parseClaudeResponseTranscript(big));
    expect(ticks).toBeGreaterThan(0);
  });
});
