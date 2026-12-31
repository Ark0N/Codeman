import { afterEach, expect, it, vi } from 'vitest';
import { TmuxManager } from '../src/tmux-manager.js';
import { Session } from '../src/session.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
const managers: TmuxManager[] = [];
/** The verb of each tmux command, `-L <socket>` left out. */
const verbs = (commands: string[][]) => commands.map((args) => args[2]);
/** The texts that were put in a buffer to be pasted. */
const pasted = (commands: string[][]) => commands.filter((args) => args[2] === 'set-buffer').map((args) => args.at(-1));
afterEach(() => managers.splice(0).forEach((manager) => manager.destroy()));
function adapter(execute: (file: string, args: string[]) => Promise<void>) {
  const manager = new TmuxManager({ notesExecutor: execute, notesDelayMs: 0 });
  managers.push(manager);
  manager.registerSession({
    sessionId: 'notes-id',
    muxName: 'codeman-12345678',
    pid: 123,
    createdAt: Date.now(),
    workingDir: '/tmp',
    mode: 'claude',
    attached: false,
  });
  return manager;
}
it('preserves line breaks, quotes, spaces and literal shell substitutions inside a bracketed paste, then separate Enter', async () => {
  const commands: string[][] = [];
  const manager = adapter(async (file, args) => {
    expect(file).toBe('tmux');
    commands.push(args);
  });
  const text = "first\r\nsecond\n\nquotes ' $(touch sentinel) `literal`  ";
  expect(await manager.sendNotesInput('notes-id', text)).toBe(true);
  const tmux = ['-L', manager.muxSocket];
  const buffer = commands[0]![4]!;
  expect(buffer).toMatch(/^codeman-submit-\d+-\d+$/);
  expect(commands).toEqual([
    [...tmux, 'set-buffer', '-b', buffer, '--', text.replace('\r\n', '\n')],
    [...tmux, 'paste-buffer', '-p', '-d', '-b', buffer, '-t', '=codeman-12345678:'],
    [...tmux, 'send-keys', '-t', '=codeman-12345678:', 'Enter'],
  ]);
});
it.each([
  ['a leading dash', '-t other --help', '-t other --help'],
  ['a final semicolon, which tmux reads as a command separator', 'x;', 'x\\;'],
  ['a single character', 'y', 'y'],
  ['a tab, an emoji and line breaks', 'a\n\tb \u{1F389}\r\nc\rd', 'a\n\tb \u{1F389}\nc\nd'],
])('hands %s to tmux as text', async (_name, text, argument) => {
  const commands: string[][] = [];
  const manager = adapter(async (_file, args) => void commands.push(args));
  expect(await manager.sendNotesInput('notes-id', text)).toBe(true);
  expect(commands[0]!.slice(-2)).toEqual(['--', argument]);
});
it('presses only Enter when nothing printable is left of the text', async () => {
  const commands: string[][] = [];
  const manager = adapter(async (_file, args) => void commands.push(args));
  expect(await manager.sendNotesInput('notes-id', '\u0007')).toBe(true);
  expect(commands.map((args) => args.at(-1))).toEqual(['Enter']);
});
it('checks again right before the paste, and leaves no buffer behind when it is refused', async () => {
  let eligible = true;
  const commands: string[][] = [];
  const manager = adapter(async (_file, args) => {
    commands.push(args);
    eligible = false;
  });
  expect(await manager.sendNotesInput('notes-id', 'notes', () => eligible)).toBe(false);
  expect(verbs(commands)).toEqual(['set-buffer', 'delete-buffer']);
  expect(commands[1]!.at(-1)).toBe(commands[0]![4]);
});
it('does not repeat text or Enter after an ambiguous adapter failure', async () => {
  const execute = vi.fn(async (_command: string) => {
    if (execute.mock.calls.length === 3) throw Error('lost ACK');
  });
  const manager = adapter(execute);
  expect(await manager.sendNotesInput('notes-id', 'notes')).toBe(false);
  expect(execute).toHaveBeenCalledTimes(3);
});
it('Session preserves literal input through mux and retains ordinary fromUser prompt and activity tracking', async () => {
  const session = new Session({ id: 'notes-id', workingDir: '/tmp', mode: 'claude' });
  const access = session as any;
  access._mux = { sendNotesInput: vi.fn(async () => true) };
  access._muxSession = { muxName: 'codeman-12345678' };
  const activity = vi.fn();
  session.on('promptSubmitted', activity);
  expect(await access.writeNotesInput('line one\nline two')).toBe(true);
  expect(access._mux.sendNotesInput).toHaveBeenCalledWith('notes-id', 'line one\nline two', expect.any(Function));
  expect(activity).toHaveBeenCalledWith('line one line two');
  expect(session.lastSubmitAt).toBeGreaterThan(0);
});

it('stops before Enter if eligibility is revoked while the literal paste is in flight', async () => {
  let eligible = true;
  const commands: string[][] = [];
  const manager = adapter(async (file, args) => {
    expect(file).toBe('tmux');
    commands.push(args);
    if (args.includes('paste-buffer')) eligible = false;
  });
  expect(await manager.sendNotesInput('notes-id', 'notes', () => eligible)).toBe(false);
  expect(verbs(commands)).toEqual(['set-buffer', 'paste-buffer']);
});
it('does not mark a notes submission acknowledged when no transport or a failed mux exists', async () => {
  const session = new Session({ id: 'failed-notes-id', workingDir: '/tmp', mode: 'claude' });
  const access = session as any;
  expect(await access.writeNotesInput('notes')).toBe(false);
  access._mux = { sendNotesInput: vi.fn(async () => false) };
  access._muxSession = { muxName: 'codeman-12345678' };
  expect(await access.writeNotesInput('notes')).toBe(false);
  expect(session.lastSubmitAt).toBe(0);
});

it('delivers the accepted quote boundary through a real harmless process without shell argument expansion', async () => {
  const root = await mkdtemp(join(tmpdir(), 'notes-argv-'));
  const capturedPath = join(root, 'args.json');
  const calls: string[][] = [];
  const texts = ["'".repeat(65535), '\u{1F600}'.repeat(16383) + 'abc', "quotes ' $(literal) `literal`\r\nnext\n\n  "];
  const execute = async (file: string, args: string[]) => {
    expect(file).toBe('tmux');
    await promisify(execFile)(process.execPath, [
      '-e',
      "require('node:fs').writeFileSync(process.argv[1], JSON.stringify(process.argv.slice(2)))",
      '--',
      capturedPath,
      ...args,
    ]);
    calls.push(JSON.parse(await readFile(capturedPath, 'utf8')));
  };
  const manager = adapter(execute);
  try {
    for (const text of texts) {
      calls.length = 0;
      expect(await manager.sendNotesInput('notes-id', text)).toBe(true);
      expect(verbs(calls)).toEqual(['set-buffer', 'paste-buffer', 'send-keys']);
      expect(pasted(calls)).toEqual([text.replaceAll('\r\n', '\n')]);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('rejects a concurrent direct tmux notes send before its paste and releases after the first delivery', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const commands: string[][] = [];
  const manager = adapter(async (_file, args) => {
    commands.push(args);
    if (commands.length === 1) await gate;
  });
  const first = manager.sendNotesInput('notes-id', 'first');
  const overlap = manager.sendNotesInput('notes-id', 'overlap').catch((error) => error);
  try {
    expect(await overlap).toMatchObject({ name: 'SessionNotesInputBusyError' });
    expect(commands).toHaveLength(1);
  } finally {
    release();
    await first;
  }
  expect(verbs(commands)).toEqual(['set-buffer', 'paste-buffer', 'send-keys']);
  expect(pasted(commands)).toEqual(['first']);
  expect(await manager.sendNotesInput('notes-id', 'later')).toBe(true);
});

it('rejects concurrent PTY notes before paste and releases its boundary after acknowledgment', async () => {
  vi.useFakeTimers();
  const session = new Session({ id: 'pty-notes', workingDir: '/tmp', mode: 'claude' });
  const writes: string[] = [];
  (session as any).ptyProcess = { write: (text: string) => writes.push(text) };
  try {
    const first = session.writeNotesInput('first');
    const overlap = session.writeNotesInput('overlap').catch((error) => error);
    await vi.advanceTimersByTimeAsync(50);
    expect(await overlap).toMatchObject({ name: 'SessionNotesInputBusyError' });
    expect(await first).toBe(true);
    expect(writes).toEqual(['\x1b[200~first\x1b[201~', '\r']);
    const later = session.writeNotesInput('later');
    await vi.advanceTimersByTimeAsync(50);
    expect(await later).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

it('reports an overlapping Session delivery as definitely unsent rather than an ambiguous acknowledgment', async () => {
  const { deliverNotesInput } = await import('../src/web/notes-input.js');
  const session = new Session({ id: 'live', owner: 'alice', workingDir: '/tmp', mode: 'claude' });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const access = session as any;
  access._pid = 123;
  let calls = 0;
  access._mux = {
    sendNotesInput: async () => {
      if (++calls === 1) await gate;
      return true;
    },
  };
  access._muxSession = { muxName: 'codeman-12345678' };
  const first = session.writeNotesInput('first');
  try {
    const result = await deliverNotesInput(
      new Map([['live', session]]),
      { isPaneDead: async () => false },
      null,
      'live',
      'alice',
      'overlap'
    );
    expect(result).toMatchObject({ delivery: 'failed' });
    expect(result.message).toContain('Nothing was sent');
    expect(calls).toBe(1);
  } finally {
    release();
    await first;
  }
});

it('releases direct tmux notes boundaries after buffer, paste or Enter failures without retrying the original text', async () => {
  for (const failAt of [1, 2, 3]) {
    const commands: string[][] = [];
    const manager = adapter(async (_file, args) => {
      commands.push(args);
      if (commands.length === failAt) throw Error('lost ACK');
    });
    expect(await manager.sendNotesInput('notes-id', 'failed')).toBe(false);
    expect(await manager.sendNotesInput('notes-id', 'later')).toBe(true);
    // A buffer that may still be there is deleted: it holds the text.
    const failed = ['set-buffer', 'paste-buffer', 'send-keys'].slice(0, failAt);
    expect(verbs(commands)).toEqual([
      ...failed,
      ...(failAt < 3 ? ['delete-buffer'] : []),
      'set-buffer',
      'paste-buffer',
      'send-keys',
    ]);
    expect(pasted(commands)).toEqual(['failed', 'later']);
  }
});

it('keeps a replacement tmux identity from bypassing an in-flight boundary and releases after the stale send stops', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const commands: string[][] = [];
  const manager = adapter(async (_file, args) => {
    commands.push(args);
    if (commands.length === 1) await gate;
  });
  const first = manager.sendNotesInput('notes-id', 'old');
  manager.registerSession({
    sessionId: 'notes-id',
    muxName: 'codeman-87654321',
    pid: 234,
    createdAt: Date.now(),
    workingDir: '/tmp',
    mode: 'claude',
    attached: false,
  });
  try {
    await expect(manager.sendNotesInput('notes-id', 'replacement overlap')).rejects.toMatchObject({
      name: 'SessionNotesInputBusyError',
    });
    expect(commands).toHaveLength(1);
  } finally {
    release();
    expect(await first).toBe(false);
  }
  expect(await manager.sendNotesInput('notes-id', 'replacement later')).toBe(true);
  // The old text was never pasted: the session was replaced while its buffer was being filled.
  expect(verbs(commands)).toEqual(['set-buffer', 'delete-buffer', 'set-buffer', 'paste-buffer', 'send-keys']);
  expect(pasted(commands)).toEqual(['old', 'replacement later']);
  expect(commands[3]!.at(-1)).toBe('=codeman-87654321:');
  expect(commands[4]).toContain('=codeman-87654321:');
});

it('releases PTY notes boundaries after failed writes and revoked eligibility or replaced transport', async () => {
  vi.useFakeTimers();
  try {
    for (const failAt of [1, 2]) {
      const session = new Session({ id: 'pty-failure-' + failAt, workingDir: '/tmp', mode: 'claude' });
      const writes: string[] = [];
      (session as any).ptyProcess = {
        write: (text: string) => {
          writes.push(text);
          if (writes.length === failAt) throw Error('write failed');
        },
      };
      const failed = session.writeNotesInput('failed').catch((error) => error);
      await vi.advanceTimersByTimeAsync(50);
      expect(await failed).toMatchObject({ message: 'write failed' });
      const later = session.writeNotesInput('later');
      await vi.advanceTimersByTimeAsync(50);
      expect(await later).toBe(true);
      expect(writes.filter((text) => text === '\x1b[200~failed\x1b[201~')).toHaveLength(1);
    }
    for (const change of ['owner', 'transport']) {
      const session = new Session({ id: 'pty-change-' + change, owner: 'alice', workingDir: '/tmp', mode: 'claude' });
      const oldWrites: string[] = [],
        newWrites: string[] = [];
      (session as any).ptyProcess = { write: (text: string) => oldWrites.push(text) };
      const first = session.writeNotesInput('old', () => session.owner === 'alice');
      if (change === 'owner') session.owner = 'bob';
      else (session as any).ptyProcess = { write: (text: string) => newWrites.push(text) };
      await vi.advanceTimersByTimeAsync(50);
      expect(await first).toBe(false);
      expect(oldWrites).toEqual(['\x1b[200~old\x1b[201~']);
      session.owner = 'alice';
      const later = session.writeNotesInput('later', () => session.owner === 'alice');
      await vi.advanceTimersByTimeAsync(50);
      expect(await later).toBe(true);
      expect(change === 'owner' ? oldWrites.slice(-2) : newWrites).toEqual(['\x1b[200~later\x1b[201~', '\r']);
    }
  } finally {
    vi.useRealTimers();
  }
});

const HOSTILE = 'go\u001b[201~\u0003\r\n\tnext \u{1F389}';
const CLEAN = 'go[201~\r\n\tnext \u{1F389}';

it('the adapter removes control characters before tmux wraps the text in paste markers', async () => {
  const commands: string[][] = [];
  const manager = adapter(async (_file, args) => void commands.push(args));
  expect(await manager.sendNotesInput('notes-id', HOSTILE)).toBe(true);
  expect(pasted(commands)).toEqual([CLEAN.replace('\r\n', '\n')]);
});

it.each(['mux', 'direct PTY'])('Session removes control characters on the %s path', async (path) => {
  const session = new Session({ id: 'notes-id', workingDir: '/tmp', mode: 'claude' });
  const access = session as any;
  const written: string[] = [];
  if (path === 'mux') {
    access._mux = { sendNotesInput: vi.fn(async (_id: string, text: string) => (written.push(text), true)) };
    access._muxSession = { muxName: 'codeman-12345678' };
  } else {
    access.ptyProcess = { write: (data: string) => written.push(data) };
  }
  expect(await access.writeNotesInput(HOSTILE)).toBe(true);
  expect(written[0]).toBe(path === 'mux' ? CLEAN : `\u001b[200~${CLEAN}\u001b[201~`);
});

it('refuses to paste or submit a notebook while guarded input holds the session', async () => {
  const session = new Session({ id: 'guarded-notes', workingDir: '/tmp', mode: 'claude' });
  const write = vi.fn();
  Object.assign(session, { _guardedSubmitInFlight: true, ptyProcess: { write } });
  expect(session.guardedInputHeld).toBe(true);
  expect(session.acceptsNotesInput).toBe(false);
  expect(await session.writeNotesInput('held notes')).toBe(false);
  expect(write).not.toHaveBeenCalled();
  expect(session.lastSubmitAt).toBe(0);
});
