/**
 * @fileoverview What `codeman service install` keeps from a unit or LaunchAgent
 * that already exists.
 *
 * The command writes its file from scratch, so anything added by hand
 * (CODEMAN_PASSWORD, CODEMAN_ALLOWED_HOSTS, an EnvironmentFile=) would be lost on
 * a re-run. `install.sh` solves the same problem in bash
 * (`read_systemd_extra_environment` and friends): keep the parsing rules here in
 * step with it.
 *
 * Values are carried as WRITTEN (systemd escapes and `%` specifiers, XML
 * entities), never decoded and re-encoded, so a round trip cannot change them.
 * The readers are pure; `backupServiceFile` is the only IO.
 *
 * @module service-settings-carryover
 */

import { mkdirSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

/** Settings carried over from the previous service file. */
export interface KeptServiceSettings {
  /** Lines to insert into the new file: `[Service]` lines, or plist dict entries. */
  lines: string[];
  /** Setting names in the same order, safe to print (never values). */
  names: string[];
  /** Whether a non-empty CODEMAN_PASSWORD is among them. */
  hasPassword: boolean;
}

/** `[Service]` directives buildSystemdUnit() writes itself. A new one there must be added here. */
const WRITTEN_DIRECTIVES = new Set([
  'Type',
  'WorkingDirectory',
  'ExecStart',
  'Restart',
  'RestartSec',
  'KillMode',
  'Environment',
  'StandardOutput',
  'StandardError',
  'SyslogIdentifier',
  'LimitNOFILE',
]);

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Newest backups kept per service file. Same value as SERVICE_BACKUP_MAX in install.sh. */
export const SERVICE_BACKUP_MAX = 10;

/** Join backslash-continued lines, skipping comments inside a continuation, as systemd does. */
function joinSystemdLines(text: string): string[] {
  const joined: string[] = [];
  let pending: string | null = null;
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (/^\s*[#;]/.test(line)) continue;
    const current: string = pending === null ? line : `${pending} ${line}`;
    let slashes = 0;
    while (slashes < current.length && current[current.length - 1 - slashes] === '\\') slashes++;
    if (slashes % 2 === 1) {
      pending = current.slice(0, -1);
    } else {
      joined.push(current);
      pending = null;
    }
  }
  if (pending !== null) joined.push(pending);
  return joined;
}

/**
 * Split an Environment= value into words. Quotes are removed wherever they sit in
 * a word, backslash pairs are kept as written, and a word whose quote never closes
 * is dropped.
 */
function splitSystemdWords(value: string): string[] {
  const words: string[] = [];
  let word = '';
  let inWord = false;
  let quote = '';
  for (let i = 0; i < value.length; i++) {
    const c = value[i];
    if (c === '\\' && i + 1 < value.length) {
      word += c + value[++i];
      inWord = true;
    } else if (quote) {
      if (c === quote) quote = '';
      else word += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      inWord = true;
    } else if (/\s/.test(c)) {
      if (inWord) words.push(word);
      word = '';
      inWord = false;
    } else {
      word += c;
      inWord = true;
    }
  }
  if (inWord && !quote) words.push(word);
  return words;
}

/** Double-quote a raw word: backslash pairs stay, a bare `"` or trailing `\` is escaped. */
function quoteRawSystemdWord(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c === '\\') out += i + 1 < raw.length ? c + raw[++i] : '\\\\';
    else out += c === '"' ? '\\"' : c;
  }
  return `"${out}"`;
}

/** `decided` holds the variables the new unit settles itself; those are not kept. */
export function readKeptSystemdSettings(text: string, decided: ReadonlySet<string>): KeptServiceSettings {
  const env = new Map<string, string>();
  const directives: { name: string; line: string }[] = [];
  let inService = false;
  for (const joined of joinSystemdLines(text)) {
    const line = joined.trim();
    if (line.startsWith('[')) {
      inService = line === '[Service]';
      continue;
    }
    const directive = /^([A-Za-z][A-Za-z0-9_-]*)\s*=(.*)$/.exec(line);
    if (!inService || !directive) continue;
    const [, name, rawValue] = directive;
    if (name !== 'Environment') {
      if (!WRITTEN_DIRECTIVES.has(name)) directives.push({ name, line });
      continue;
    }
    const value = rawValue.trim();
    if (!value) env.clear();
    for (const word of splitSystemdWords(value)) {
      const eq = word.indexOf('=');
      const key = word.slice(0, Math.max(eq, 0));
      if (ENV_NAME.test(key) && !decided.has(key)) env.set(key, word.slice(eq + 1));
    }
  }
  return {
    lines: [
      ...[...env].map(([key, value]) => `Environment=${quoteRawSystemdWord(`${key}=${value}`)}`),
      ...directives.map((d) => d.line),
    ],
    names: [...env.keys(), ...directives.map((d) => d.name)],
    hasPassword: !!env.get('CODEMAN_PASSWORD'),
  };
}

function stripXmlComments(text: string): string {
  return text
    .split('<!--')
    .map((part, i) => {
      if (i === 0) return part;
      const end = part.indexOf('-->');
      return end < 0 ? '' : part.slice(end + 3);
    })
    .join('');
}

/** The EnvironmentVariables entries of an XML plist that the new one does not settle itself. */
export function readKeptLaunchdSettings(text: string, decided: ReadonlySet<string>): KeptServiceSettings {
  const env = new Map<string, string>();
  const xml = stripXmlComments(text);
  const start = xml.indexOf('<key>EnvironmentVariables</key>');
  const open = start < 0 ? -1 : xml.indexOf('<dict>', start);
  const close = open < 0 ? -1 : xml.indexOf('</dict>', open);
  if (close >= 0) {
    const entry = /<key>([^<]*)<\/key>\s*(?:<string>([^<]*)<\/string>|<string\s*\/>)/g;
    for (const [, key, value = ''] of xml.slice(open, close).matchAll(entry)) {
      if (ENV_NAME.test(key) && !decided.has(key)) env.set(key, value);
    }
  }
  return {
    lines: [...env].map(([key, value]) => `    <key>${key}</key>\n    <string>${value}</string>`),
    names: [...env.keys()],
    hasPassword: !!env.get('CODEMAN_PASSWORD'),
  };
}

/**
 * Keep a private timestamped copy of a service file before it is rewritten (it can
 * hold the dashboard password), and prune to the newest SERVICE_BACKUP_MAX for that
 * file. Same folder and names as install.sh's backup_service_file. `contents` is the
 * file's own bytes, never re-encoded text. Returns the copy's path; throws when it
 * cannot be made; a failed prune is ignored.
 */
export function backupServiceFile(unitPath: string, contents: Buffer, backupDir: string, now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp =
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
    `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const prefix = `${basename(unitPath)}.`;
  mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  let copy: string;
  for (let n = 0; ; n++) {
    copy = join(backupDir, prefix + stamp + (n ? `.${pad(n)}` : ''));
    try {
      writeFileSync(copy, contents, { mode: 0o600, flag: 'wx' });
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST' || n >= 99) throw err;
    }
  }
  try {
    const copies = readdirSync(backupDir).filter(
      (name) => name.startsWith(prefix) && /^\d{8}-/.test(name.slice(prefix.length))
    );
    for (const old of copies.sort().slice(0, -SERVICE_BACKUP_MAX)) unlinkSync(join(backupDir, old));
  } catch {
    /* an extra old copy is harmless */
  }
  return copy;
}
