/**
 * @fileoverview Bounded terminal context for model-written session titles.
 *
 * Mask likely credentials before selecting or clipping excerpt lines. The mask
 * recognizes common credential formats and shell commands that print secrets.
 */

import { stripAnsi } from './utils/regex-patterns.js';

const HEAD_LINES = 40;
const HEAD_CHARS = 3_000;
const TOTAL_CHARS = 12_000;
const LINE_CHARS = 300;
/** Raw text looked at per block, so a huge scrollback costs a bounded amount of work. */
const RAW_HEAD_CHARS = 50_000;
const RAW_TAIL_CHARS = 200_000;
const MASK = '[hidden]';

const SECRET_NAME =
  '(?:password|passwd|passphrase|secret|token|api[ _-]?key|access[ _-]?key|private[ _-]?key|credentials?|auth[ _-]?key|session[ _-]?id' +
  '|(?<![a-z])(?:pass|pwd)(?![a-z]))';
/** What gives a secret away: a header, `NAME=`, `"name":`, `name [hint]:`, `--password `. */
const NAMED_SECRET = new RegExp(
  `(?:\\b(?:(?:proxy-)?authorization|(?:set-)?cookie)["']?[ \\t]{0,3}[:=]` +
    `|${SECRET_NAME}[\\w-]{0,40}["']?(?:[ \\t]?\\[[^\\]\\n]{0,40}\\])?[ \\t]{0,3}[:=]` +
    `|(?<![\\w-])(?!--?password-stdin\\b)--?[\\w-]{0,40}${SECRET_NAME}[\\w-]{0,20}(?=[ \\t]{1,3}[^\\s-]))[ \\t]{0,3}`,
  'gi'
);
/** Shell-style key names such as `DB_KEY=`, while leaving ordinary references to a key alone. */
const KEY_ASSIGNMENT = /\b[A-Z][A-Z0-9_]{0,63}_KEY[ \t]{0,3}=[ \t]{0,3}/g;
const PASSWORD_OPTION =
  /\b(?:mysql\w{0,12}|mariadb[\w-]{0,12}|sshpass)(?=[ \t])[^\n]{0,200}?[ \t][\\"']{0,3}-p[\\"']{0,3}(?:[ \t]{1,3}(?=[^\s-])|(?=\S))/gi;
const DOCKER_PASSWORD =
  /\bdocker[ \t]{1,3}login(?=[ \t])[^\n]{0,200}?[ \t]["']?(?:-p["']?(?:[ \t]{1,3}(?=\S)|(?=[^\s-]))|--password["']?(?:=[ \t]{0,3}|[ \t]{1,3}(?=\S)))/gi;
const REDIS_PASSWORD = /\bredis-cli(?=[ \t])[^\n]{0,200}?[ \t]["']?-a["']?[ \t]{1,3}(?=\S)/gi;
const VAULT_TOKEN =
  /(?:^|[$#%>❯\u203a➜|;&])[ \t]{0,8}(?:sudo[ \t]{1,3})?vault[ \t]{1,3}login[ \t]{1,3}(?:(?:-no-print|-no-store|-method=token)[ \t]{1,3}){0,3}(?=[^\s<-])/gim;
const BASIC_AUTH =
  /(?:^|[ \t])(?:-u[ \t]{0,3}|--user(?:[ \t]{1,3}|=))(?:["'][^\s:"']{1,128}:(?=[^"'\r\n])|[^\s:"']{1,128}:(?=\S))/gm;
/** Retain possible wraps down to the narrow widths used by split panes. */
const MIN_WRAP_CHARS = 30;
const MAX_WRAPPED_ROWS = 8;
/** Recognizable shell and agent prompts, shared by clipping and credential masking. */
const PROMPT_ROW = new RegExp(
  '^[ \\t]{0,8}(?:\\([\\w.-]{1,40}\\)[ \\t]{1,3})?(?:\\d{1,2}:\\d{2}(?::\\d{2})?[ \\t]{1,3})?' +
    '(?:\\[[\\w.-]{1,64}@[\\w.-]{1,64}[ \\t][^\\]\\r\\n]{1,120}\\]|' +
    '[\\w.-]{1,64}@[\\w.-]{1,64}[^\\r\\n$#%>❯\u203a➜]{0,130}|' +
    '(?:bash|zsh|ksh|sh)-\\d{1,3}(?:\\.\\d{1,3}){0,3}|(?:~|\\.{0,2}/)[^\\r\\n$#%>❯\u203a➜]{0,160})?' +
    '(?:[>\\u276f\\u203a](?=!)|[$#%>\\u276f\\u203a\\u279c](?=[ \\t\\r]|$))'
);

const AGENT_PROMPT = /^[>\u276f\u203a]$/;
const AGENT_BANG = /^[>\u276f\u203a][ \t]*!/;
const CODEX_RUN = /^[ \t]*(?:\u2022[ \t]+)?You ran[ \t]+/;
const CODEX_BULLET = /^[ \t]*\u2022(?:[ \t]|$)/;
const KEY_MARKER = /-----(BEGIN|END) [A-Z ]{0,40}PRIVATE KEY-----/;
const KEY_BODY = /^[A-Za-z0-9+/=]{1,120}$/;

/** The secret is the last group when there is one, else the whole match. */
const SECRET_SHAPES: readonly RegExp[] = [
  /\bbearer\s{1,3}([\w.~+/=-]{8,4096})/dgi,
  /:\/\/[^\s/:@]{0,256}:([^\s/@]{1,512})@/dg,
  /\b(?:sk|pk|rk)[-_][\w-]{16,512}/dg,
  /\b(?:gh[pousr]_|github_pat_|glpat-|xox[abeoprs]-|ATATT|ATCTT|npm_|hf_|AIza)[\w=.-]{16,1024}/dg,
  /\b(?:AKIA|ASIA)[A-Z0-9]{12,32}\b/dg,
  // `password x`, `the password is x`, `setPassword("x")`: only a value with letters and digits, since
  // these words are also plain prose.
  /(?:password|passwd|passphrase|secret|token|api[ _-]?key)\w{0,20}(?:\s{1,3}(?:is|was|to))?[\s("'`]{1,4}((?=[^\s"'`)]{0,64}\d)(?=[^\s"'`)]{0,64}[A-Za-z])[^\s"'`)]{6,512})/dgi,
  /\bhooks\.slack\.com\/[a-z]{1,20}\/([\w/-]{8,256})/dg,
  /\bwhsec_[\w+/=-]{8,256}/dg,
  /\beyJ[\w-]{8,4096}\.[\w-]{8,8192}(?:\.[\w-]{0,4096})?/dg,
];

/** A long unbroken run of letters and digits is a key or a hash; a long branch name has separators. */
const LONG_TOKEN = /[A-Za-z0-9+=]{32,4096}/g;
/** base64 and base64url also hold `/`, `_` and `-`, as paths and branch names do: see `looksRandom`. */
const BASE64_TOKEN = /[A-Za-z0-9+/_=-]{36,4096}/g;

/** Random text mixes cases and digits within a word; a path or a branch name is made of plain words. */
function looksRandom(run: string): boolean {
  if (!/[a-z]/.test(run) || !/[A-Z]/.test(run) || !/\d/.test(run)) return false;
  let switches = 0;
  const kind = (c: string) => (/[a-z]/.test(c) ? 1 : /[A-Z]/.test(c) ? 2 : /\d/.test(c) ? 3 : 0);
  for (let i = 1; i < run.length; i += 1) if (kind(run[i]) !== kind(run[i - 1])) switches += 1;
  return switches / run.length > 0.45;
}

/**
 * Recover at a recognizable prompt after a capture cut. Earlier rows may
 * belong to a secret-printing command whose prompt is outside this window.
 */
export function dropUnanchoredRows(text: string): string {
  let start = 0;
  for (const row of text.split('\n')) {
    if (PROMPT_ROW.test(stripAnsi(row))) return text.slice(start);
    start += row.length + 1;
  }
  return '';
}

/** Commands whose output is a secret with nothing beside it to say so. */
const SECRET_PRINTER =
  '(?:(?:go)?pass\\s{1,3}(?:show\\s|[\\w-]{1,40}/)|op\\s{1,3}(?:read|item\\s{1,3}get)|bw\\s{1,3}get|gh\\s{1,3}auth\\s{1,3}token|pwgen|apg|' +
  'openssl\\s{1,3}rand|vault\\s{1,3}(?:read|kv\\s{1,3}get)|secret-tool\\s{1,3}lookup|' +
  '(?:cat|bat|less|more|head|tail|echo|printf|printenv|base64)\\s[^\\n]{0,200}?' +
  '(?:passw|passphrase|secret|token|credential|api_?key|\\.env\\b|pgpass|netrc|\\bid_(?:rsa|ed25519|ecdsa)\\b(?!\\.pub)))';
/** Subcommands that say it themselves, wherever they are in the command. */
const SECRET_SUBCOMMAND =
  'get-login-password|get-secret-value|get-session-token|find-(?:generic|internet)-password|print-access-token|' +
  'get\\s{1,3}secrets?\\b|secrets\\s{1,3}versions\\s{1,3}access|base64\\s{1,3}(?:-d|-D|--decode)';
/** At a shell prompt, anywhere: behind ssh, sudo, `docker exec`, a path, a quote. */
const SHELL_SECRET_COMMAND = new RegExp(`${SECRET_SUBCOMMAND}|(?<![\\w-])${SECRET_PRINTER}`, 'i');
/** `❯` and `>` are also where people write prose to an agent: only where a command can start. */
const AGENT_SECRET_COMMAND = new RegExp(
  `${SECRET_SUBCOMMAND}|(?:[>❯\u203a]\\s{1,3}|[|;&("'\`]\\s{0,3}|\\s--\\s{1,3}|\\b\\w{1,40}=\\S{0,200}\\s{1,3}|\\bsudo\\s{1,3})` +
    // Behind another command, which may have options of its own.
    `(?:(?:sudo|ssh|docker|podman|kubectl|env|time|xargs|nohup|watch)(?:\\s[^\\n]{0,200}?)?\\s)?` +
    `(?:[\\w.~-]{0,40}/[\\w./-]{0,100})?${SECRET_PRINTER}`,
  'i'
);
/** A row that is one password-like word: three kinds of character, and not a path, file or version. */
function isLonePassword(row: string): boolean {
  if (!/^[^\s/\\]{8,128}$/.test(row) || /\.[A-Za-z]\w{0,7}$|[:,;()[\]{}<>]|^[\w-]{1,64}@\d/.test(row)) return false;
  // A branch or version name mixes kinds between its parts, a password within one.
  const kinds = [/[a-z]/, /[A-Z]/, /\d/, /[!@#$%^&*+?~]/];
  return row.split(/[-_]/).some((part) => part.length >= 6 && kinds.filter((kind) => kind.test(part)).length >= 3);
}

/** One row's text without its borders and margins, as offsets into the whole text. */
interface Row {
  start: number;
  end: number;
  prompt: string | undefined;
  codexRun: boolean;
  codexBullet: boolean;
  /** The next row may be the rest of this one, wrapped at any width, at a space or inside a word. */
  wraps: boolean;
}

function splitRows(text: string): Row[] {
  const rows: Row[] = [];
  let at = 0;
  for (const raw of text.split('\n')) {
    const lead = /^[\s\u2500-\u259f]*/.exec(raw)![0].length;
    let end = raw.length;
    while (end > lead && /[\s\u2500-\u259f]/.test(raw[end - 1])) end -= 1;
    rows.push({
      start: at + lead,
      end: at + end,
      prompt: PROMPT_ROW.exec(raw.slice(lead, end))?.[0],
      codexRun: CODEX_RUN.test(raw),
      codexBullet: CODEX_BULLET.test(raw),
      wraps: false,
    });
    at += raw.length + 1;
  }
  for (let i = 0; i + 1 < rows.length; i += 1) {
    const next = rows[i + 1];
    const firstWord = /^\S*/.exec(text.slice(next.start, next.end))![0].length;
    const length = rows[i].end - rows[i].start;
    rows[i].wraps =
      length > 0 &&
      firstWord > 0 &&
      length + 1 + firstWord > MIN_WRAP_CHARS &&
      !next.prompt &&
      !next.codexRun &&
      !next.codexBullet;
  }
  return rows;
}

/**
 * Replace likely credentials with a marker. Best effort.
 *
 * A terminal, or the program in it, may have wrapped a secret or its name over two rows, at a width
 * nobody reports. So the patterns run on the text with every possible wrap undone, once with nothing
 * and once with a space in its place, and what they find is hidden in the rows as they were.
 */
export function maskSecrets(text: string): string {
  const rows = splitRows(text);
  const hidden = new Uint8Array(text.length);

  const hideNamed = (from: number, first: number): void => {
    // Where a value ends is a guess, and a wrong guess leaks: the rest of the row goes, and the rows
    // it may have wrapped into. A title does not miss the words this costs.
    hidden.fill(1, from, rows[first].end);
    for (let r = first; r < first + MAX_WRAPPED_ROWS && rows[r].wraps; r += 1) {
      hidden.fill(1, rows[r + 1].start, rows[r + 1].end);
    }
  };
  /** A match that runs to the end of its row may have lost its last part to the next one. */
  const hideRest = (last: number): void => {
    for (let r = last; r < last + MAX_WRAPPED_ROWS && rows[r].wraps; r += 1) {
      const next = rows[r + 1];
      const word = /^\S*/.exec(text.slice(next.start, next.end))![0].length;
      hidden.fill(1, next.start, next.start + word);
      if (next.start + word < next.end) return;
    }
  };

  /** The prompt a secret was printed under: rows stay hidden until it is back. */
  let printing: string | undefined;
  let keyStart: number | undefined;
  for (let r = 0; r < rows.length; r += 1) {
    const row = text.slice(rows[r].start, rows[r].end);
    const marker = KEY_MARKER.exec(row);
    if (marker?.[1] === 'BEGIN') keyStart ??= r;
    if (marker?.[1] === 'END') {
      // The start may have scrolled away. Mask any adjacent PEM body rows above the footer.
      let start = keyStart ?? r;
      if (keyStart === undefined) {
        while (start > 0 && KEY_BODY.test(text.slice(rows[start - 1].start, rows[start - 1].end))) start -= 1;
      }
      hidden.fill(1, rows[start].start, rows[r].end);
      keyStart = undefined;
    }
    // Digits aside (a clock, an exit code), the prompt after a command that only prints is the same one.
    const prompt = rows[r].prompt?.replace(/\d+/g, '0');
    const agentPrompt = AGENT_PROMPT.test(prompt ?? '');
    const codexBoundary = rows[r].codexBullet && (printing === 'codex-run' || AGENT_PROMPT.test(printing ?? ''));
    if (codexBoundary || (printing === 'codex-run' && agentPrompt)) printing = undefined;
    const codexRun = printing === undefined && rows[r].codexRun;
    if (codexRun || (prompt !== undefined && (printing === undefined || prompt === printing))) {
      const parts = [row];
      for (let n = r; n < r + MAX_WRAPPED_ROWS && rows[n].wraps; n += 1) {
        parts.push(text.slice(rows[n + 1].start, rows[n + 1].end));
      }
      const command = agentPrompt && !AGENT_BANG.test(row) ? AGENT_SECRET_COMMAND : SHELL_SECRET_COMMAND;
      const prints = command.test(parts.join('')) || command.test(parts.join(' '));
      // A bare `#` also starts a comment in what was printed, so it never proves the prompt is back.
      printing = prints ? (codexRun ? 'codex-run' : prompt === '#' ? 'never' : prompt) : undefined;
    } else if (printing !== undefined || isLonePassword(row)) hidden.fill(1, rows[r].start, rows[r].end);
  }

  if (keyStart !== undefined) hidden.fill(1, rows[keyStart].start);

  for (const joint of ['\n', '', ' ']) {
    let view = '';
    const starts: number[] = [];
    for (const row of rows) {
      starts.push(view.length);
      view += text.slice(row.start, row.end) + (row.wraps ? joint : '\n');
    }
    /** The row that holds a position of the view. */
    const rowAt = (position: number): number => {
      let low = 0;
      let high = starts.length - 1;
      while (low < high) {
        const middle = (low + high + 1) >> 1;
        if (starts[middle] <= position) low = middle;
        else high = middle - 1;
      }
      return low;
    };
    const hide = (from: number, to: number): void => {
      const last = rowAt(to - 1);
      for (let r = rowAt(from); r <= last; r += 1) {
        const { start, end } = rows[r];
        hidden.fill(1, Math.min(end, start + Math.max(0, from - starts[r])), Math.min(end, start + to - starts[r]));
      }
      if (to - starts[last] >= rows[last].end - rows[last].start) hideRest(last);
    };

    for (const pattern of [
      NAMED_SECRET,
      KEY_ASSIGNMENT,
      PASSWORD_OPTION,
      DOCKER_PASSWORD,
      REDIS_PASSWORD,
      VAULT_TOKEN,
      BASIC_AUTH,
    ]) {
      pattern.lastIndex = 0;
      for (let m = pattern.exec(view); m; m = pattern.exec(view)) {
        const end = m.index + m[0].length;
        if (end >= view.length) break;
        const r = rowAt(end);
        const { start, end: rowEnd } = rows[r];
        if (r !== rowAt(m.index) && rows[r].prompt) {
          // Keep scanning from the new prompt so we also check the command on that row.
          pattern.lastIndex = Math.max(m.index + 1, starts[r]);
          continue;
        }
        const valueStart = start + end - starts[r];
        hideNamed(valueStart, r);
        if (pattern === NAMED_SECRET && m[0].trimEnd().endsWith(':') && valueStart === rowEnd && r + 1 < rows.length) {
          const next = rows[r + 1];
          if (!next.prompt) hideNamed(next.start, r + 1);
        }
        pattern.lastIndex = Math.max(end, starts[r] + rowEnd - start);
      }
    }
    for (const pattern of SECRET_SHAPES) {
      for (const m of view.matchAll(pattern)) {
        const [from, to] = m.indices!.at(-1)!;
        // A whitespace separator can reach the next line, where a new prompt is not a secret value.
        const first = rowAt(from);
        if (rows[first].prompt && first !== rowAt(m.index)) continue;
        hide(from, to);
      }
    }
    for (const m of view.matchAll(LONG_TOKEN)) {
      if (/\d/.test(m[0]) && /[A-Za-z]/.test(m[0])) hide(m.index, m.index + m[0].length);
    }
    for (const m of view.matchAll(BASE64_TOKEN)) if (looksRandom(m[0])) hide(m.index, m.index + m[0].length);
  }

  let out = '';
  for (let i = 0; i < text.length; ) {
    let end = i + 1;
    while (end < text.length && hidden[end] === hidden[i]) end += 1;
    out += hidden[i] ? MASK : text.slice(i, end);
    i = end;
  }
  return out;
}

/** `user@host:~/dir$`, `~ %`, `❯`: a prompt with nothing typed after it. */
function isEmptyPrompt(line: string): boolean {
  return PROMPT_ROW.exec(line)?.[0] === line;
}

function cleanLines(raw: string): string[] {
  if (raw.length <= RAW_HEAD_CHARS + RAW_TAIL_CHARS) return cleanChunk(raw);
  // Whole rows only on both sides of the cut: half a row could be half a secret.
  const head = raw.slice(0, RAW_HEAD_CHARS);
  const tail = raw.slice(-RAW_TAIL_CHARS);
  const headEnd = head.lastIndexOf('\n');
  const tailStart = tail.indexOf('\n');
  return [
    ...(headEnd < 0 ? [] : cleanChunk(head.slice(0, headEnd))),
    ...(tailStart < 0 ? [] : cleanChunk(dropUnanchoredRows(tail.slice(tailStart + 1)))),
  ];
}

function cleanChunk(raw: string): string[] {
  const lines: string[] = [];
  let previous = '';
  for (const row of maskSecrets(stripAnsi(raw).replace(/\r\n?/g, '\n')).split('\n')) {
    const line = row
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f\u007f-\u009f\u2500-\u259f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    // A row without a letter or digit (a rule, a spinner) says nothing.
    if (!/[\p{L}\p{N}]/u.test(line) || isEmptyPrompt(line) || line === previous) continue;
    previous = line;
    lines.push(line.length > LINE_CHARS ? `${line.slice(0, LINE_CHARS - 1)}\u2026` : line);
  }
  return lines;
}

/**
 * The rows to title from, oldest first; empty when the terminal shows no work. `blocks` are texts in
 * time order, such as the shell screen behind a full-screen
 * agent followed by that agent's screen.
 */
export function terminalExcerpt(blocks: readonly (string | null | undefined)[]): string[] {
  const lines = blocks.flatMap((block) => (block ? cleanLines(block) : []));
  const head: string[] = [];
  let used = 0;
  while (head.length < HEAD_LINES && head.length < lines.length && used + lines[head.length].length <= HEAD_CHARS) {
    used += lines[head.length].length;
    head.push(lines[head.length]);
  }
  const tail: string[] = [];
  for (let i = lines.length - 1; i >= head.length && used + lines[i].length <= TOTAL_CHARS; i -= 1) {
    used += lines[i].length;
    tail.push(lines[i]);
  }
  return [...head, ...tail.reverse()];
}
