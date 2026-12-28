/**
 * @fileoverview The slash commands the chat view offers when the user types `/` in its message
 * box, for a session whose CLI writes a Claude-format transcript.
 *
 * Three sources feed the list, and the first one that names a command wins:
 *
 * 1. The transcript. Claude Code writes a `skill_listing` attachment row that lists every skill
 *    and prompt command it offers (plugin skills included), with the description it shows. The
 *    first row has `isInitial: true`; a later one without it adds the skills that appeared
 *    since. {@link noteSkillListing} replays them, one row at a time.
 * 2. Skill and command files on disk: `<dir>/skills/<name>/SKILL.md` and `<dir>/commands/**.md`
 *    under the Claude config folder and the session's `.claude` folder. A session that has not
 *    taken its first prompt has no transcript yet, so these cover it. {@link parseSkillFile}
 *    reads one file's frontmatter.
 * 3. {@link CLAUDE_BUILTIN_COMMANDS}, the built-in commands the CLI handles itself. The
 *    transcript never lists them.
 *
 * Pure: no IO, so the test exercises the shipped code. Every name and description is text from
 * a file somebody else wrote: {@link cleanText} strips control characters and caps the length,
 * and the browser sets both with `textContent` only.
 */

import type { SlashCommand, SlashCommandTerminal } from './types.js';
import { oneLineText, stripAnsi } from './utils/index.js';

/** Longest description sent, in UTF-16 code units, before the ellipsis. */
export const SLASH_DESCRIPTION_MAX_CHARS = 200;
/** Most commands one answer carries, whatever the sources hold. */
export const SLASH_COMMANDS_MAX = 400;

/**
 * A name Claude Code accepts after `/`: letters, digits, `-`, `_`, `.` and `:` separators. A skill
 * from a subfolder's `.claude` carries that folder in front (`apps/web:deploy`).
 */
const COMMAND_NAME = /^(?!.{201})(?:[A-Za-z0-9][A-Za-z0-9._-]*\/)*[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;

/** What follows a name in a listing row: an optional second name in parentheses, then `:` or the line's end. */
const LISTING_NAME_END = /^(?: \([^()\n]*\))?(?::|\n|$)/;

/**
 * The built-in commands worth offering from a message box, with the CLI's own descriptions
 * (read from Claude Code 2.1.331), and when each one's answer is in the terminal
 * ({@link SlashCommand.opensTerminal}). The third entry was measured on 2.1.347 by sending each
 * command bare and with arguments: `always` opened its dialog, or printed, whatever followed the
 * name; `bare` took the arguments without a dialog. `/recap` is left out: Claude Code records its
 * text in a row the transcript reader skips, so the chat view could not show it.
 */
const OFFERED_BUILTINS: ReadonlyArray<[name: string, description: string, opensTerminal?: SlashCommandTerminal]> = [
  ['add-dir', 'Add a working directory', 'always'],
  ['advisor', 'Let Claude consult a stronger model at key moments', 'bare'],
  ['btw', 'Ask a side question without interrupting Claude', 'always'],
  ['clear', 'Start a new session with empty context; the old one stays in /resume'],
  ['compact', 'Free up context by summarizing the conversation so far'],
  ['config', 'Open settings', 'bare'],
  ['context', 'Show what fills the context', 'always'],
  ['effort', "Set the model's effort level", 'bare'],
  ['export', 'Export this session to a file or clipboard', 'bare'],
  ['goal', 'Set a goal Claude checks before stopping', 'bare'],
  ['help', 'Show help and available commands', 'always'],
  ['hooks', 'View hook configurations for tool events', 'always'],
  ['mcp', 'Manage MCP servers', 'always'],
  ['memory', 'Edit CLAUDE.md files and memory settings', 'always'],
  ['model', 'Set the AI model for Claude Code', 'bare'],
  ['output-style', 'List output styles or switch to one', 'bare'],
  ['permissions', 'Manage allow and deny tool permission rules', 'always'],
  ['plan', 'Turn on plan mode or view the plan', 'bare'],
  ['plugin', 'Manage Claude Code plugins', 'always'],
  ['reload-skills', 'Pick up skills added or changed on disk during this session'],
  ['rename', 'Rename the current conversation'],
  ['resume', 'Resume an earlier conversation', 'bare'],
  ['rewind', 'Restore earlier code, conversation, or both', 'always'],
  ['skills', 'List available skills', 'always'],
  ['status', 'Show version, account, model, MCP servers, and setup warnings', 'always'],
  ['tasks', "View and manage this session's background work", 'always'],
  ['usage', 'Show session cost, plan usage, and activity stats', 'always'],
];

/**
 * Built-ins the menu does not offer, and aliases of offered ones, whose answer is in the terminal
 * all the same (measured like {@link OFFERED_BUILTINS}). They are sent like any other command, so
 * the chat view has to know them.
 */
const HIDDEN_BUILTINS: Readonly<Record<SlashCommandTerminal, readonly string[]>> = {
  always: [
    'access',
    'allowed-tools',
    'android',
    'artifacts',
    'bashes',
    'bug',
    'changelog',
    'checkpoint',
    'chrome',
    'cost',
    'diff',
    'feedback',
    'ide',
    'ios',
    'login',
    'mobile',
    'passes',
    'powerup',
    'rate-limit-options',
    'release-notes',
    'remote-env',
    'scroll-speed',
    'skill-doctor',
    'stats',
    'theme',
    'undo',
    'workflows',
  ],
  bare: ['autocompact', 'continue', 'fast', 'sandbox', 'settings'],
};

const hiddenBuiltins = (opensTerminal: SlashCommandTerminal): SlashCommand[] =>
  HIDDEN_BUILTINS[opensTerminal].map((name) => ({
    name,
    description: '',
    kind: 'builtin',
    opensTerminal,
    hidden: true,
  }));

/** Every built-in the route answers with, the ones the menu leaves out (`hidden`) included. */
export const CLAUDE_BUILTIN_COMMANDS: readonly SlashCommand[] = [
  ...OFFERED_BUILTINS.map(
    ([name, description, opensTerminal]): SlashCommand => ({
      name,
      description,
      kind: 'builtin',
      ...(opensTerminal && { opensTerminal }),
    })
  ),
  ...hiddenBuiltins('always'),
  ...hiddenBuiltins('bare'),
];

/** One line of text, control characters removed, capped at {@link SLASH_DESCRIPTION_MAX_CHARS}. */
export function cleanText(value: string): string {
  return oneLineText(String(value ?? ''), SLASH_DESCRIPTION_MAX_CHARS);
}

export function isCommandName(name: string): boolean {
  return COMMAND_NAME.test(name);
}

/**
 * The descriptions in one listing's `content`, which reads `- <name>: <description>` per skill,
 * in the order of `names`. Some rows show a second name, `- ship-local (ship): …` (measured on
 * 2.1.347). A description runs until the next listed name's line, so `names` must hold every
 * listed name, the ones the menu leaves out included.
 */
function listingDescriptions(content: string, names: string[]): Map<string, string> {
  const out = new Map<string, string>();
  const starts: Array<{ name: string; at: number; body: number }> = [];
  let from = 0;
  for (const name of names) {
    const marker = `- ${name}`;
    let at = content.indexOf(marker, from);
    let end: string | undefined;
    // The marker must open a line and end where a name ends, or `- foo` matches `- foobar`.
    while (at !== -1) {
      const lineStart = at === 0 || content[at - 1] === '\n';
      const after = at + marker.length;
      end = lineStart ? LISTING_NAME_END.exec(content.slice(after, after + 200))?.[0] : undefined;
      if (end !== undefined) break;
      at = content.indexOf(marker, at + 1);
    }
    if (at === -1 || end === undefined) continue;
    const body = at + marker.length + end.length;
    starts.push({ name, at, body });
    from = body;
  }
  starts.forEach((start, i) => {
    const end = i + 1 < starts.length ? starts[i + 1].at : content.length;
    out.set(start.name, cleanText(content.slice(start.body, end)));
  });
  return out;
}

/**
 * Apply one transcript row's `attachment` to `skills`, the list so far, when it is a
 * `skill_listing`. An `isInitial` row starts the list again; any other row adds to it. A Map keeps
 * the listing order, so `[...skills.values()]` is the list. The server reads a transcript through
 * the transcript reader (web/claude-response-transcript.ts), which calls this for each
 * `skill_listing` row.
 */
export function noteSkillListing(skills: Map<string, SlashCommand>, attachment: unknown): void {
  const listing = attachment as { type?: unknown; names?: unknown; content?: unknown; isInitial?: unknown } | null;
  if (!listing || typeof listing !== 'object' || listing.type !== 'skill_listing' || !Array.isArray(listing.names)) {
    return;
  }
  const names = listing.names.filter((n): n is string => typeof n === 'string' && n !== '');
  const descriptions = listingDescriptions(typeof listing.content === 'string' ? listing.content : '', names);
  if (listing.isInitial === true) skills.clear();
  for (const name of names) {
    if (isCommandName(name)) skills.set(name, { name, description: descriptions.get(name) ?? '', kind: 'skill' });
  }
}

/** The YAML frontmatter's top-level scalar values, folded and block values joined to one line. */
function frontmatter(text: string): Map<string, string> {
  const out = new Map<string, string>();
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!match) return out;
  const lines = match[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(lines[i]);
    if (!kv) continue;
    let value = kv[2].trim();
    if (value === '' || /^[>|][+-]?$/.test(value)) {
      const block: string[] = [];
      while (i + 1 < lines.length && (/^\s+\S/.test(lines[i + 1]) || lines[i + 1].trim() === '')) {
        block.push(lines[++i].trim());
      }
      value = block.join(' ');
    } else if (/^(["']).*\1$/.test(value)) {
      value = value.slice(1, -1);
    }
    out.set(kv[1], value);
  }
  return out;
}

/** A skill's command name: its frontmatter `name` when that is a valid name, else its folder name. */
function skillCommandName(ownName: string | undefined, folderName: string): string {
  return ownName && isCommandName(ownName) ? ownName : folderName;
}

/**
 * The command name of a skill file marked `user-invocable: false`, or null for any other file.
 * Claude Code refuses such a skill when a user types it, even when the transcript lists it, so the
 * caller uses this to drop the listing. The name follows the rule {@link parseSkillFile} applies.
 */
export function refusedSkillName(text: string, folderName: string): string | null {
  const meta = frontmatter(text);
  if (meta.get('user-invocable') !== 'false') return null;
  const name = skillCommandName(meta.get('name'), folderName);
  return isCommandName(name) ? name : null;
}

/**
 * One skill or command file read as a slash command, or null when it is not one a user can
 * type: a bad name, or a skill marked `user-invocable: false`. `name` is the skill's folder
 * name or the command's path below `commands/` with `:` for each folder.
 */
export function parseSkillFile(text: string, name: string, kind: 'skill' | 'command'): SlashCommand | null {
  const meta = frontmatter(text);
  if (meta.get('user-invocable') === 'false') return null;
  const finalName = skillCommandName(kind === 'skill' ? meta.get('name') : undefined, name);
  if (!isCommandName(finalName)) return null;
  let description = meta.get('description') ?? '';
  if (!description) {
    const body = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
    description = body.split(/\r?\n/).find((line) => line.trim() !== '' && !line.startsWith('#')) ?? '';
  }
  return { name: finalName, description: cleanText(description), kind };
}

/**
 * One list from the sources in priority order: the first source to name a command wins. At most
 * {@link SLASH_COMMANDS_MAX} commands come back, sorted by name. Every built-in stays, since the
 * chat view needs its `opensTerminal`, and the other commands fill the places left in source order.
 */
export function mergeSlashCommands(...sources: SlashCommand[][]): SlashCommand[] {
  const byName = new Map<string, SlashCommand>();
  for (const source of sources) {
    for (const command of source) {
      if (!byName.has(command.name)) byName.set(command.name, command);
    }
  }
  const all = [...byName.values()];
  const builtins = all.filter((command) => command.kind === 'builtin');
  const others = all
    .filter((command) => command.kind !== 'builtin')
    .slice(0, Math.max(0, SLASH_COMMANDS_MAX - builtins.length));
  return [...builtins, ...others].sort((a, b) => a.name.localeCompare(b.name));
}

const COMMAND_NAME_TAG = /<command-name>\s*\/?([^<\s]+)\s*<\/command-name>/;
const COMMAND_ARGS_TAG = /<command-args>([\s\S]*?)<\/command-args>/;

/**
 * The slash command a transcript user row records, as the user typed it (`/name args`), or null
 * when the row is not one. Claude Code writes a typed command as tags, in either order:
 * `<command-message>name</command-message><command-name>/name</command-name>` and, for a
 * built-in, `<command-args>…</command-args>` too (measured on 2.1.331). A skill's body follows
 * in a separate `isMeta` row, which the reader leaves out.
 */
export function typedSlashCommand(text: string): string | null {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith('<command-name>') && !trimmed.startsWith('<command-message>')) return null;
  const name = COMMAND_NAME_TAG.exec(trimmed)?.[1];
  if (!name || !isCommandName(name)) return null;
  const args = (COMMAND_ARGS_TAG.exec(trimmed)?.[1] ?? '').trim();
  return args ? `/${name} ${args}` : `/${name}`;
}

const BASH_INPUT = /^<bash-input>([\s\S]*)<\/bash-input>$/;
const BASH_STDOUT = /<bash-stdout>([\s\S]*?)<\/bash-stdout>/;
const BASH_STDERR = /<bash-stderr>([\s\S]*?)<\/bash-stderr>/;

const BASH_ENTITIES: Readonly<Record<string, string>> = { '&amp;': '&', '&lt;': '<', '&gt;': '>' };

/**
 * A `!` command's output as it was printed. Claude Code escapes `&`, `<` and `>`, and nothing
 * else, when it records the output (measured on 2.1.347). One pass undoes it, so a printed
 * `&lt;`, recorded as `&amp;lt;`, stays `&lt;`.
 */
function unescapeBashOutput(text: string): string {
  return text.replace(/&(?:amp|lt|gt);/g, (entity) => BASH_ENTITIES[entity]);
}

/**
 * The shell command a transcript user row records, as the user typed it (`!git status`), or null
 * when the row is not one. Claude Code records a `!` command as `<bash-input>git status</bash-input>`,
 * without the `!` (measured on 2.1.331).
 */
export function typedShellCommand(text: string): string | null {
  const command = BASH_INPUT.exec(text.trim())?.[1]?.trim();
  return command ? `!${command}` : null;
}

/**
 * The output of a `!` command as one fenced code block, or null when the row is not one. '' stands
 * for an empty record, one with no text in either stream. Claude Code records the placeholder
 * `(Bash completed with no output)` for a command that printed nothing, and that placeholder is
 * output like any other. Claude Code records it in the user row after the command, as
 * `<bash-stdout>…</bash-stdout><bash-stderr>…</bash-stderr>`. Standard output comes first, then
 * standard error, both with their entities undone ({@link unescapeBashOutput}). The command itself
 * is recorded unescaped. The fence is longer than any run of backticks in the output, so the output
 * cannot close it.
 */
export function shellCommandOutput(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('<bash-stdout>') && !trimmed.startsWith('<bash-stderr>')) return null;
  const parts = [BASH_STDOUT.exec(trimmed)?.[1], BASH_STDERR.exec(trimmed)?.[1]]
    .map((part) => unescapeBashOutput(stripAnsi(part ?? '')).trimEnd())
    .filter((part) => part.trim());
  if (parts.length === 0) return '';
  const body = parts.join('\n');
  const longestRun = Math.max(0, ...(body.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(Math.max(3, longestRun + 1));
  return `${fence}\n${body}\n${fence}`;
}
