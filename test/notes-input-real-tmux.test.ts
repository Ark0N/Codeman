/**
 * @fileoverview What a pane receives when Codeman delivers selected notebook text.
 *
 * Runs against a REAL tmux server on a throwaway socket of its own, never Codeman's. The pane asks
 * for modifyOtherKeys and the server has extended keys on, as with Claude Code on Codeman's socket:
 * there tmux drops the line breaks of a text typed with `send-keys -l`.
 *
 * Port: N/A (no server)
 */
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { TmuxManager } from '../src/tmux-manager.js';

const SOCKET = `codeman-notes-test-${process.pid}`;
const INNER = `${SOCKET}-inner`;
const PANE = 'codeman-12345678';
const TEXT = '-first\n\tsecond \u{1F389}\n\nlast;';

const hasTmux = (() => {
  try {
    execFileSync('tmux', ['-V']);
    return true;
  } catch {
    return false;
  }
})();

/** Writes what it reads to a file, after asking for bracketed paste and modifyOtherKeys. */
const RECORDER = `
const { appendFileSync } = require('node:fs');
process.stdin.setRawMode(true);
process.stdin.on('data', (data) => appendFileSync(process.argv[2], data));
process.stdout.write('\\x1b[?2004h\\x1b[>4;2m');
appendFileSync(process.argv[2], 'ready');
`;

describe.skipIf(!hasTmux)('a text delivered through a real tmux', () => {
  let dir: string;
  let manager: TmuxManager;
  const tmux = (socket: string, ...args: string[]) => {
    const { TMUX: _outer, ...env } = process.env;
    return execFileSync('tmux', ['-L', socket, '-f', '/dev/null', ...args], { encoding: 'utf8', env });
  };
  const received = (file: string) => readFileSync(join(dir, file), 'utf8');

  async function openPane(socket: string, session: string, file: string) {
    const recorder = `'${process.execPath}' '${join(dir, 'recorder.cjs')}' '${join(dir, file)}'`;
    tmux(socket, 'new-session', '-d', '-s', session, '-x', '100', '-y', '30', recorder);
    tmux(socket, 'set-option', '-s', 'extended-keys', 'on');
    await vi.waitFor(() => expect(received(file)).toBe('ready'), 5000);
    // tmux reads the pane's requests after the program has written them.
    await new Promise((resolve) => setTimeout(resolve, 200));
    writeFileSync(join(dir, file), '');
  }

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'codeman-notes-tmux-'));
    writeFileSync(join(dir, 'recorder.cjs'), RECORDER);
    manager = new TmuxManager({
      notesDelayMs: 50,
      // Everything as the manager builds it, except the socket.
      notesExecutor: async (file, args) => {
        expect(args[0]).toBe('-L');
        await promisify(execFile)(file, ['-L', SOCKET, ...args.slice(2)]);
      },
    });
    manager.registerSession({
      sessionId: 's1',
      muxName: PANE,
      pid: 1,
      createdAt: 0,
      workingDir: '/tmp',
      mode: 'claude',
      attached: false,
    });
  });

  afterAll(() => {
    for (const socket of [SOCKET, INNER]) {
      try {
        tmux(socket, 'kill-server');
      } catch {
        // It never started.
      }
      rmSync(join(process.env.TMUX_TMPDIR || '/tmp', `tmux-${process.getuid?.()}`, socket), { force: true });
    }
    manager.destroy();
    rmSync(dir, { recursive: true, force: true });
  });

  it('arrives as one paste with its line breaks, then Enter, and leaves no buffer', async () => {
    await openPane(SOCKET, PANE, 'direct');
    expect(await manager.sendNotesInput('s1', TEXT)).toBe(true);
    // As from a real terminal: tmux sends a line break inside a paste as CR.
    const expected = `\x1b[200~${TEXT.replaceAll('\n', '\r')}\x1b[201~\r`;
    await vi.waitFor(() => expect(received('direct')).toBe(expected), 5000);
    expect(tmux(SOCKET, 'list-buffers')).toBe('');
    tmux(SOCKET, 'kill-session', '-t', PANE);
  });

  it('arrives the same through a pane that shows another tmux, as remote and Docker sessions do', async () => {
    await openPane(INNER, 'inner', 'nested');
    const attach = `env -u TMUX tmux -L ${INNER} attach-session -t inner`;
    tmux(SOCKET, 'new-session', '-d', '-s', PANE, '-x', '100', '-y', '30', attach);
    await vi.waitFor(() => expect(tmux(INNER, 'list-clients')).not.toBe(''), 5000);
    await new Promise((resolve) => setTimeout(resolve, 300));
    writeFileSync(join(dir, 'nested'), '');
    expect(await manager.sendNotesInput('s1', TEXT)).toBe(true);
    const expected = `\x1b[200~${TEXT.replaceAll('\n', '\r')}\x1b[201~\r`;
    await vi.waitFor(() => expect(received('nested')).toBe(expected), 5000);
  });
});
