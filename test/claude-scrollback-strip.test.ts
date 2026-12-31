import * as pty from 'node-pty';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Session, isAltScreenStripMode, isMuxAltScreenOnlyStripMode, isMuxMouseStripMode } from '../src/session.js';
import { STOCK_CLIS } from '../src/config/cli-registry/stock.js';
import { stripReplayBuffer } from '../src/web/routes/session-routes.js';
import type { MuxSession, PaneMouseState, TerminalMultiplexer } from '../src/mux-interface.js';

vi.mock('node-pty', () => ({ spawn: vi.fn() }));

type SessionInternals = {
  _cliMouseModes: Set<number>;
  _muxMouseAuthoritative: boolean;
  _muxMouseRefreshTimer: NodeJS.Timeout | null;
  _handleTerminalOutput(data: string): void;
  _muxMouseTracking: boolean | undefined;
  _cliMouseModeObserved: boolean;
};

function handleOutput(session: Session, data: string): void {
  (session as unknown as SessionInternals)._handleTerminalOutput(data);
}

function trackingOf(session: Session): boolean | undefined {
  return session.toState().cliMouseTracking;
}

describe('isAltScreenStripMode', () => {
  it('strips for the controlled TUIs (codex + claude), not shell/opencode', () => {
    expect(isAltScreenStripMode('codex')).toBe(true);
    expect(isAltScreenStripMode('claude')).toBe(true);
    expect(isAltScreenStripMode('shell')).toBe(false);
    expect(isAltScreenStripMode('opencode')).toBe(false);
  });
});

describe('Claude terminal scrollback strip', () => {
  it('strips alt-screen toggles, scrollback-erase, and mouse-tracking', () => {
    const session = new Session({ workingDir: '/tmp', mode: 'claude' });
    const emitted: string[] = [];
    session.on('terminal', (data) => emitted.push(data));

    handleOutput(session, '\x1b[?1049h\x1b[55;1Hdialog\x1b[3J\x1b[?1006h\x1b[?1049l');

    expect(emitted[0]).toBe('\x1b[55;1Hdialog');
    expect(session.terminalBuffer).toBe('\x1b[55;1Hdialog');
  });

  it('keeps the visible-screen erase (2J / [J) — only scrollback-erase (3J) is dropped', () => {
    const session = new Session({ workingDir: '/tmp', mode: 'claude' });

    handleOutput(session, '\x1b[?1049h\x1b[2Jvisible\x1b[3Jscrollback\x1b[?1049l');

    expect(session.terminalBuffer).toBe('\x1b[2Jvisiblescrollback');
  });

  it('preserves an ordinary erase-display redraw (no scrollback sequences)', () => {
    const session = new Session({ workingDir: '/tmp', mode: 'claude' });

    handleOutput(session, '\x1b[H\x1b[Jclaude redraw');

    expect(session.terminalBuffer).toBe('\x1b[H\x1b[Jclaude redraw');
  });

  it('strips sequences split across PTY chunk boundaries (carry reassembly)', () => {
    const session = new Session({ workingDir: '/tmp', mode: 'claude' });
    const emitted: string[] = [];
    session.on('terminal', (data) => emitted.push(data));

    handleOutput(session, 'before\x1b[?104');
    handleOutput(session, '9h\x1b[2Jafter\x1b[3');
    handleOutput(session, 'Jtail');

    expect(session.terminalBuffer).toBe('before\x1b[2Jaftertail');
    expect(emitted).toEqual(['before', '\x1b[2Jafter', 'tail']);
  });

  it('emits nothing for a chunk that is only a partial CSI, then completes it', () => {
    const session = new Session({ workingDir: '/tmp', mode: 'claude' });
    const emitted: string[] = [];
    session.on('terminal', (data) => emitted.push(data));

    handleOutput(session, '\x1b[?100'); // pure partial — held, nothing emitted
    handleOutput(session, '6h done'); // completes ?1006h (stripped); rest passes

    expect(emitted).toEqual([' done']);
    expect(session.terminalBuffer).toBe(' done');
  });

  it('does not touch ordinary Claude conversation output', () => {
    const session = new Session({ workingDir: '/tmp', mode: 'claude' });

    const text = 'Here is line one\r\nHere is line two\r\n\x1b[2mdim status\x1b[0m';
    handleOutput(session, text);

    expect(session.terminalBuffer).toBe(text);
  });
});

describe('Shell terminal output on a DIRECT PTY is NOT stripped (vim/less/htop need the alt screen)', () => {
  it('leaves alt-screen toggles, scrollback-erase, and mouse-tracking intact for shell', () => {
    const session = new Session({ workingDir: '/tmp', mode: 'shell' });

    const vimLike = '\x1b[?1049h\x1b[?1002h\x1b[2J~ editing\x1b[3J\x1b[?1002l\x1b[?1049l';
    handleOutput(session, vimLike);

    expect(session.terminalBuffer).toBe(vimLike);
  });
});

describe('isMuxAltScreenOnlyStripMode', () => {
  it('covers exactly the modes the full strip does not, and only under tmux', () => {
    for (const mode of ['shell', 'antigravity'] as const) {
      expect(isMuxAltScreenOnlyStripMode(mode, true)).toBe(true);
      // Direct-PTY fallback: the program's own alt screen really does reach xterm.
      expect(isMuxAltScreenOnlyStripMode(mode, false)).toBe(false);
    }
    // The full strip and the mouse strip already own their modes; never double-gate.
    for (const mode of ['claude', 'codex', 'gemini', 'opencode', 'copilot', 'pi'] as const) {
      expect(isMuxAltScreenOnlyStripMode(mode, true)).toBe(false);
    }
  });
});

/**
 * opencode's TUI is a mouse-capable full-screen app: it enables tracking DECSETs,
 * tmux `mouse off` passes them straight through to the tmux CLIENT, and xterm then
 * reports DRAGS to the TUI instead of selecting locally. That killed "mark text,
 * copy on select" intermittently — and the obvious fallback, Ctrl+C, is opencode's
 * `app_exit`, so the failure also ended sessions.
 *
 * It needs the alt-screen strip AND the mouse strip, but NOT `3J`: opencode is a
 * TUI, not a `clear` consumer, so keeping 3J is the conservative middle ground
 * between the full strip and the narrow one.
 */
describe('opencode: alt-screen + mouse DECSETs stripped, 3J kept', () => {
  it('is a mouse-strip mode under tmux, and only there', () => {
    expect(isMuxMouseStripMode('opencode', true)).toBe(true);
    // Direct-PTY fallback: the pane's own alt screen really does reach xterm.
    expect(isMuxMouseStripMode('opencode', false)).toBe(false);
    for (const mode of ['claude', 'codex', 'gemini', 'shell', 'antigravity'] as const) {
      expect(isMuxMouseStripMode(mode, true)).toBe(false);
    }
  });

  it('drops mouse tracking so xterm keeps local text selection', () => {
    const session = new Session({ workingDir: '/tmp', mode: 'opencode', useMux: true });
    const emitted: string[] = [];
    session.on('terminal', (data) => emitted.push(data));

    handleOutput(session, '\x1b[?1003h\x1b[?1006hTUI\x1b[?1006l\x1b[?1003l');

    expect(emitted[0]).toBe('TUI');
    expect(session.terminalBuffer).toBe('TUI');
  });

  it('still drops tmux’s attach-time smcup', () => {
    const session = new Session({ workingDir: '/tmp', mode: 'opencode', useMux: true });

    handleOutput(session, '\x1b[?1049h\x1b[22;0;0t\x1b[H\x1b[2Jprompt');

    expect(session.terminalBuffer).toBe('\x1b[22;0;0t\x1b[H\x1b[2Jprompt');
  });

  it('KEEPS 3J, unlike the full strip', () => {
    const session = new Session({ workingDir: '/tmp', mode: 'opencode', useMux: true });

    handleOutput(session, '\x1b[3Jtext');

    expect(session.terminalBuffer).toBe('\x1b[3Jtext');
  });

  it('publishes cliMouseTracking so the browser can hand-encode clicks', () => {
    // xterm can never see the DECSETs once they are stripped, so the click path
    // (_sendSyntheticSgrTap) is the only way a click still reaches opencode.
    const session = new Session({ workingDir: '/tmp', mode: 'opencode', useMux: true });

    handleOutput(session, '\x1b[?1003h\x1b[?1006h');

    expect(session.toState().cliMouseTracking).toBe(true);
  });

  it('reassembles a mouse DECSET split across PTY chunks', () => {
    const session = new Session({ workingDir: '/tmp', mode: 'opencode', useMux: true });

    handleOutput(session, 'before\x1b[?100');
    handleOutput(session, '3h after');

    expect(session.terminalBuffer).toBe('before after');
    expect(session.toState().cliMouseTracking).toBe(true);
  });

  it('leaves a direct-PTY opencode pane untouched', () => {
    const session = new Session({ workingDir: '/tmp', mode: 'opencode', useMux: false });
    const out = '\x1b[?1049h\x1b[?1003h';

    handleOutput(session, out);

    expect(session.terminalBuffer).toBe(out);
  });
});

describe('tmux-backed shell: strip tmux’s own client smcup, keep everything else (#205)', () => {
  it('drops alt-screen toggles so xterm keeps a scrollback buffer', () => {
    const session = new Session({ workingDir: '/tmp', mode: 'shell', useMux: true });

    // What a real `tmux attach` emits as its first bytes.
    handleOutput(session, '\x1b[?1049h\x1b[22;0;0t\x1b[?1h\x1b=\x1b[H\x1b[2Jprompt$ ');

    expect(session.terminalBuffer).toBe('\x1b[22;0;0t\x1b[?1h\x1b=\x1b[H\x1b[2Jprompt$ ');
    expect(session.terminalBuffer).not.toContain('\x1b[?1049h');
  });

  it('KEEPS 3J and mouse-tracking, unlike the full strip', () => {
    const session = new Session({ workingDir: '/tmp', mode: 'shell', useMux: true });

    // `clear` legitimately wipes scrollback; htop/vim mouse modes are passed
    // through by tmux even with `mouse off` and must keep working.
    handleOutput(session, '\x1b[3J\x1b[?1002h\x1b[?1006hhtop\x1b[?1006l\x1b[?1002l');

    expect(session.terminalBuffer).toBe('\x1b[3J\x1b[?1002h\x1b[?1006hhtop\x1b[?1006l\x1b[?1002l');
  });

  it('never publishes cliMouseTracking for a mode whose DECSETs it keeps', () => {
    // The browser's `_shouldReportMouseToCli()` reads only this flag, with no mode
    // list: a flag set for a non-stripping mode would make it hand-encode a second
    // report on top of xterm's own. Only the mouse-strip branch may set it.
    for (const mode of ['shell', 'antigravity'] as const) {
      const session = new Session({ workingDir: '/tmp', mode, useMux: true });
      handleOutput(session, '\x1b[?1002h\x1b[?1006hmouse app');
      expect(session.toState().cliMouseTracking, mode).toBeFalsy();
    }
  });

  it('reassembles alt-screen sequences split across PTY chunk boundaries', () => {
    const session = new Session({ workingDir: '/tmp', mode: 'shell', useMux: true });
    const emitted: string[] = [];
    session.on('terminal', (data) => emitted.push(data));

    handleOutput(session, 'before\x1b[?104');
    handleOutput(session, '9h after');

    expect(session.terminalBuffer).toBe('before after');
    expect(emitted).toEqual(['before', ' after']);
  });

  it('applies to antigravity too (opencode has its own strip — see below)', () => {
    const session = new Session({ workingDir: '/tmp', mode: 'antigravity', useMux: true });
    handleOutput(session, '\x1b[?1049hTUI\x1b[3J');
    expect(session.terminalBuffer).toBe('TUI\x1b[3J');
  });
});

/**
 * Whatever the strip removes, the server has to remember, because after it runs
 * nothing downstream can ever see it. The browser hand-encodes click reports for
 * these modes (`_sendSyntheticSgrTap`), and with no state to consult it did that
 * on EVERY click, delivering mouse reports to a CLI that never asked for them.
 */
describe('stripped mouse-tracking state', () => {
  it('starts off, and stays off for output that never enables tracking', () => {
    const session = new Session({ workingDir: '/tmp', mode: 'claude' });
    expect(trackingOf(session)).toBeUndefined();

    handleOutput(session, 'plain output\x1b[?1049h\x1b[3J');

    expect(trackingOf(session)).toBeUndefined();
  });

  it('follows the CLI enabling and disabling a tracking mode', () => {
    const session = new Session({ workingDir: '/tmp', mode: 'claude' });
    const changes: boolean[] = [];
    session.on('mouseTrackingChanged', (active: boolean) => changes.push(active));

    handleOutput(session, '\x1b[?1002hdialog');
    expect(trackingOf(session)).toBe(true);

    handleOutput(session, '\x1b[?1002ldismissed');
    expect(trackingOf(session)).toBeUndefined();
    expect(changes).toEqual([true, false]);
  });

  it('ignores encoding and alt-scroll modes, which do not ask about clicks', () => {
    // 1005/1006 pick an ENCODING and 1007 is alt-scroll. Counting them would put
    // the stray reports straight back: a CLI can select SGR encoding without ever
    // asking to be told where the user clicked.
    const session = new Session({ workingDir: '/tmp', mode: 'claude' });

    handleOutput(session, '\x1b[?1006h\x1b[?1005h\x1b[?1007h');

    expect(trackingOf(session)).toBeUndefined();
  });

  it('stays on until the LAST tracking mode goes away', () => {
    const session = new Session({ workingDir: '/tmp', mode: 'claude' });

    handleOutput(session, '\x1b[?1000h\x1b[?1002h\x1b[?1006h');
    expect(trackingOf(session)).toBe(true);

    // A TUI may disable a mode it never enabled; that must not clear the rest.
    handleOutput(session, '\x1b[?1003l');
    expect(trackingOf(session)).toBe(true);

    handleOutput(session, '\x1b[?1000l');
    expect(trackingOf(session)).toBe(true);

    handleOutput(session, '\x1b[?1002l');
    expect(trackingOf(session)).toBeUndefined();
  });

  it('emits only on a real transition, so a repainting TUI costs nothing', () => {
    const session = new Session({ workingDir: '/tmp', mode: 'claude' });
    const changes: boolean[] = [];
    session.on('mouseTrackingChanged', (active: boolean) => changes.push(active));

    handleOutput(session, '\x1b[?1002h\x1b[?1002h\x1b[?1002h');

    expect(changes).toEqual([true]);
  });

  it('sees a sequence split across PTY chunks, like the strip that carries it', () => {
    const session = new Session({ workingDir: '/tmp', mode: 'claude' });

    handleOutput(session, 'before\x1b[?100');
    handleOutput(session, '2h after');

    expect(session.terminalBuffer).toBe('before after');
    expect(trackingOf(session)).toBe(true);
  });

  it('tracks nothing for a mode whose DECSETs are never stripped', () => {
    // shell keeps its mouse DECSETs, so xterm sees them and owns the reporting.
    // A flag set here would mean a SECOND, hand-encoded report on every click.
    const session = new Session({ workingDir: '/tmp', mode: 'shell', useMux: true });

    handleOutput(session, '\x1b[?1002hhtop');

    expect(trackingOf(session)).toBeUndefined();
    expect(session.terminalBuffer).toBe('\x1b[?1002hhtop');
  });
});

describe('tmux mouse tracking on attach', () => {
  const muxName = 'codeman-aaaabbbb';
  const attachReset = '\x1b[?1000l\x1b[?1002l\x1b[?1003l';
  const attachEnable = '\x1b[?1006h\x1b[?1000h\x1b[?1002h';
  let session: Session | undefined;

  function muxSessionFor(mode: MuxSession['mode'], isRestored = true) {
    const getPaneMouseState = vi.fn<NonNullable<TerminalMultiplexer['getPaneMouseState']>>();
    getPaneMouseState.mockResolvedValue({ tmuxMouse: false, paneTracking: true });
    const muxSession: MuxSession = {
      muxName,
      sessionId: 'aaaabbbb',
      pid: 4242,
      createdAt: Date.now(),
      workingDir: '/tmp',
      mode,
      attached: false,
    };
    const mux = {
      backend: 'tmux',
      isAvailable: () => true,
      muxSessionExists: () => true,
      isPaneDead: () => false,
      setAttached: () => {},
      killSession: async () => true,
      respawnPane: async () => 4242,
      createSession: async () => muxSession,
      getPaneMouseState,
    } as unknown as TerminalMultiplexer;
    const listening = Promise.withResolvers<(data: string) => void>();
    vi.mocked(pty.spawn).mockReturnValue({
      pid: 0,
      onData: (listener) => {
        listening.resolve(listener);
        return { dispose: () => {} };
      },
      onExit: () => ({ dispose: () => {} }),
      kill: () => {},
    } as pty.IPty);
    session = new Session({
      id: muxSession.sessionId,
      workingDir: '/tmp',
      mode,
      useMux: true,
      mux,
      muxSession: isRestored ? muxSession : undefined,
    });
    return { session, getPaneMouseState, listening: listening.promise };
  }

  afterEach(async () => {
    await session?.stop();
    session = undefined;
  });

  it.each(['codex', 'claude', 'gemini'] as const)(
    'seeds tracking with tmux mouse off for reattached %s until a live change',
    async (mode) => {
      const { session, getPaneMouseState, listening } = muxSessionFor(mode);
      const changes = vi.fn();
      session.on('mouseTrackingChanged', changes);

      await session.startInteractive({ attachOnly: true });

      expect(getPaneMouseState).toHaveBeenCalledExactlyOnceWith(muxName);
      expect(trackingOf(session)).toBe(true);

      const output = await listening;
      output('\x1b[?1003l');

      expect(trackingOf(session)).toBeUndefined();
      expect(changes.mock.calls).toEqual([[true], [false]]);
    }
  );

  it.each(['before', 'after'] as const)(
    'keeps an untracked pane off when the real attach sequence arrives %s the probe resolves',
    async (timing) => {
      const { session, getPaneMouseState, listening } = muxSessionFor('codex');
      const probe = Promise.withResolvers<PaneMouseState>();
      getPaneMouseState.mockReturnValueOnce(probe.promise);
      const changes = vi.fn();
      session.on('mouseTrackingChanged', changes);

      const starting = session.startInteractive({ attachOnly: true });
      const output = await listening;
      if (timing === 'after') {
        probe.resolve({ tmuxMouse: true, paneTracking: false });
        await starting;
      }

      output(attachReset);
      expect(trackingOf(session)).toBeUndefined();
      output(attachEnable);
      expect(trackingOf(session)).toBeUndefined();

      if (timing === 'before') probe.resolve({ tmuxMouse: true, paneTracking: false });
      await starting;
      expect(trackingOf(session)).toBeUndefined();
      expect(changes).not.toHaveBeenCalled();

      if (timing === 'after') {
        const internal = session as unknown as SessionInternals;
        expect(internal._cliMouseModes.size).toBe(0);
        expect(internal._cliMouseModeObserved).toBe(false);
      }
    }
  );

  it('keeps a tracked pane on when the real attach reset arrives before the probe resolves', async () => {
    const { session, getPaneMouseState, listening } = muxSessionFor('codex');
    const probe = Promise.withResolvers<PaneMouseState>();
    getPaneMouseState.mockReturnValueOnce(probe.promise);
    const changes = vi.fn();
    session.on('mouseTrackingChanged', changes);

    const starting = session.startInteractive({ attachOnly: true });
    const output = await listening;
    output(attachReset);
    probe.resolve({ tmuxMouse: true, paneTracking: true });
    await starting;

    expect(trackingOf(session)).toBe(true);
    output(attachEnable + '\x1b[?1003h');
    expect(trackingOf(session)).toBe(true);
    expect(changes.mock.calls).toEqual([[true]]);
  });

  it('restores live DECSET tracking when tmux mouse mode turns off', async () => {
    const { session, getPaneMouseState, listening } = muxSessionFor('codex');
    getPaneMouseState.mockResolvedValue({ tmuxMouse: true, paneTracking: true });
    await session.startInteractive({ attachOnly: true });
    const output = await listening;
    expect(trackingOf(session)).toBe(true);

    session.setMuxMouseState({ tmuxMouse: false, paneTracking: false });
    expect(trackingOf(session)).toBeUndefined();
    output('\x1b[?1003h');
    expect(trackingOf(session)).toBe(true);
    output('\x1b[?1003l');
    expect(trackingOf(session)).toBeUndefined();
  });

  it('ignores synthetic attach enables for fresh local Codex until a refresh reports pane tracking', async () => {
    vi.useFakeTimers();
    const { session, getPaneMouseState, listening } = muxSessionFor('codex', false);
    const probe = Promise.withResolvers<PaneMouseState>();
    getPaneMouseState.mockReturnValueOnce(probe.promise);
    const changes = vi.fn();
    session.on('mouseTrackingChanged', changes);

    const starting = session.startInteractive();
    const output = await listening;
    output(attachEnable);
    expect(trackingOf(session)).toBeUndefined();
    probe.resolve({ tmuxMouse: true, paneTracking: false });
    await starting;

    expect(getPaneMouseState).toHaveBeenCalledExactlyOnceWith(muxName);
    expect(trackingOf(session)).toBeUndefined();
    expect(changes).not.toHaveBeenCalled();

    getPaneMouseState.mockResolvedValue({ tmuxMouse: true, paneTracking: true });
    output('\x1b[?1003h');
    await vi.advanceTimersByTimeAsync(249);
    expect(getPaneMouseState).toHaveBeenCalledTimes(1);
    expect(trackingOf(session)).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(getPaneMouseState.mock.calls).toEqual([[muxName], [muxName]]);
    expect(trackingOf(session)).toBe(true);
    expect(changes.mock.calls).toEqual([[true]]);
  });

  it.each(['opencode', 'antigravity'] as const)('skips the probe for reattached %s', async (mode) => {
    const { session, getPaneMouseState } = muxSessionFor(mode);

    await session.startInteractive({ attachOnly: true });

    expect(getPaneMouseState).not.toHaveBeenCalled();
    expect(trackingOf(session)).toBeUndefined();
  });

  it('preserves live mouse disables while tmux mouse mode is off', () => {
    const { session } = muxSessionFor('codex');
    handleOutput(session, '\x1b[?1003l');

    session.setMuxMouseState({ tmuxMouse: false, paneTracking: true });

    expect(trackingOf(session)).toBeUndefined();
  });

  it('leaves click reporting with xterm for shell sessions', () => {
    const { session } = muxSessionFor('shell');
    session.setMuxMouseState({ tmuxMouse: true, paneTracking: true });

    expect(trackingOf(session)).toBeUndefined();
  });

  it('clears pending refreshes on stop and ignores late pane mouse state', async () => {
    const { session } = muxSessionFor('codex');
    const changes = vi.fn();
    session.on('mouseTrackingChanged', changes);
    session.setMuxMouseState({ tmuxMouse: true, paneTracking: false });
    handleOutput(session, attachEnable);

    const internal = session as unknown as SessionInternals;
    expect(internal._muxMouseRefreshTimer).not.toBeNull();
    await session.stop();
    expect(internal._muxMouseRefreshTimer).toBeNull();

    session.setMuxMouseState({ tmuxMouse: true, paneTracking: true });
    expect(trackingOf(session)).toBeUndefined();
    expect(changes).not.toHaveBeenCalled();
  });

  it.each(['null', 'rejection'] as const)('leaves tracking off when the probe returns %s', async (result) => {
    const { session, getPaneMouseState } = muxSessionFor('codex');
    if (result === 'null') getPaneMouseState.mockResolvedValue(null);
    else getPaneMouseState.mockRejectedValue(new Error('tmux query failed'));

    await session.startInteractive({ attachOnly: true });

    expect(getPaneMouseState).toHaveBeenCalledExactlyOnceWith(muxName);
    expect(trackingOf(session)).toBeUndefined();
  });

  it('resets mouse authority, live modes, and pending refreshes on CLI restart', async () => {
    const { session } = muxSessionFor('codex');
    handleOutput(session, '\x1b[?1003h');
    session.setMuxMouseState({ tmuxMouse: true, paneTracking: true });
    handleOutput(session, attachReset);
    expect(trackingOf(session)).toBe(true);

    const internal = session as unknown as SessionInternals;
    expect(internal._muxMouseAuthoritative).toBe(true);
    expect(internal._cliMouseModeObserved).toBe(true);
    expect(internal._muxMouseRefreshTimer).not.toBeNull();

    expect(await session.restartCli()).toBe(true);

    expect(trackingOf(session)).toBeUndefined();
    expect(internal._muxMouseAuthoritative).toBe(false);
    expect(internal._muxMouseTracking).toBeUndefined();
    expect(internal._cliMouseModeObserved).toBe(false);
    expect(internal._cliMouseModes.size).toBe(0);
    expect(internal._muxMouseRefreshTimer).toBeNull();
  });
});

/**
 * The decision table in `CliCapabilities.altScreen`'s JSDoc, pinned for every stock CLI
 * with and without tmux, on both halves of the parity triangle that can drift apart: the
 * live stream (`_handleTerminalOutput`) and the replay of a stored buffer
 * (`stripReplayBuffer`, session-routes.ts). The frontend half reads only the published
 * `cliMouseTracking`, so the last column is what keeps it right.
 */
describe('strip decision table: live stream = replay, for every stock CLI', () => {
  const ALT = '\x1b[?1049h';
  const ERASE = '\x1b[3J';
  const MOUSE = '\x1b[?1002h\x1b[?1006h';
  const input = `A${ALT}B${ERASE}C${MOUSE}D`;

  /** Read straight off the table, not off the predicates under test. */
  function expected(altScreen: string, useMux: boolean): { out: string; tracking: boolean } {
    const strip = { alt: false, erase: false, mouse: false };
    if (altScreen === 'strip-full') Object.assign(strip, { alt: true, erase: true, mouse: true });
    else if (useMux && altScreen === 'strip-mux-and-mouse') Object.assign(strip, { alt: true, mouse: true });
    else if (useMux) strip.alt = true; // strip-mux-only and preserve: the same runtime row
    return {
      out: `A${strip.alt ? '' : ALT}B${strip.erase ? '' : ERASE}C${strip.mouse ? '' : MOUSE}D`,
      tracking: strip.mouse,
    };
  }

  for (const entry of STOCK_CLIS) {
    for (const useMux of [true, false]) {
      it(`${entry.id} (${entry.capabilities.altScreen}, ${useMux ? 'tmux' : 'direct PTY'})`, () => {
        const want = expected(entry.capabilities.altScreen, useMux);
        const session = new Session({ workingDir: '/tmp', mode: entry.id, useMux });
        handleOutput(session, input);
        expect(session.terminalBuffer).toBe(want.out);
        expect(stripReplayBuffer(input, entry.id, useMux)).toBe(want.out);
        expect(Boolean(session.toState().cliMouseTracking)).toBe(want.tracking);
      });
    }
  }
});

/**
 * GitHub Copilot CLI is the same shape as opencode: a full-screen TUI that turns mouse tracking
 * on itself. Left in, xterm reports a plain drag to the TUI instead of selecting, so Auto Copy and
 * copy-on-select did nothing (only Shift+drag selected). Same strip, same reason.
 */
describe('pi: alt-screen + mouse DECSETs stripped, 3J kept (#758)', () => {
  // What fullscreen pi really emits on entering its TUI, read off a pane on 1.1.0, 1.4.0 and 1.5.0.
  // Tracking comes on once, here, so a replay that drops it leaves the wheel dead unless the
  // server remembers it. ?1004h (focus reporting) is not a mouse mode and stays.
  const ENTER = '\x1b[?1049h\x1b[?7l\x1b[?1000h\x1b[?1002h\x1b[?1004h\x1b[?1006h';

  it('is a mouse-strip mode under tmux, and only there', () => {
    expect(isMuxMouseStripMode('pi', true)).toBe(true);
    expect(isMuxMouseStripMode('pi', false)).toBe(false);
  });

  it('drops the alt-screen and mouse enables, and keeps focus reporting and 3J', () => {
    const session = new Session({ workingDir: '/tmp', mode: 'pi' as never, useMux: true });
    handleOutput(session, `${ENTER}\x1b[3JTUI`);
    expect(session.terminalBuffer).toBe('\x1b[?7l\x1b[?1004h\x1b[3JTUI');
  });

  it('publishes cliMouseTracking so the wheel survives a replay', () => {
    const session = new Session({ workingDir: '/tmp', mode: 'pi' as never, useMux: true });
    handleOutput(session, `${ENTER}TUI`);
    expect(session.toState().cliMouseTracking).toBe(true);
    handleOutput(session, '\x1b[?1006l\x1b[?1004l\x1b[?1003l\x1b[?1002l\x1b[?1000l');
    expect(session.toState().cliMouseTracking).toBeFalsy();
  });

  it('never sets the flag for an inline pi, which emits no mouse enable', () => {
    const session = new Session({ workingDir: '/tmp', mode: 'pi' as never, useMux: true });
    handleOutput(session, '\x1b[?2004hpi');
    expect(session.toState().cliMouseTracking).toBeFalsy();
  });

  it('leaves a direct-PTY pi pane untouched', () => {
    const session = new Session({ workingDir: '/tmp', mode: 'pi' as never, useMux: false });
    handleOutput(session, '\x1b[?1049h\x1b[?1002hTUI');
    expect(session.terminalBuffer).toBe('\x1b[?1049h\x1b[?1002hTUI');
  });
});

describe('copilot: alt-screen + mouse DECSETs stripped, 3J kept', () => {
  it('is a mouse-strip mode under tmux, and only there', () => {
    expect(isMuxMouseStripMode('copilot', true)).toBe(true);
    expect(isMuxMouseStripMode('copilot', false)).toBe(false);
  });

  it('drops mouse tracking so xterm keeps local text selection, and keeps 3J', () => {
    const session = new Session({ workingDir: '/tmp', mode: 'copilot' as never, useMux: true });
    handleOutput(session, '\x1b[?1003h\x1b[?1006h\x1b[3JTUI\x1b[?1006l\x1b[?1003l');
    expect(session.terminalBuffer).toBe('\x1b[3JTUI');
  });

  it('publishes cliMouseTracking so the browser can forward the wheel and hand-encode clicks', () => {
    const session = new Session({ workingDir: '/tmp', mode: 'copilot' as never, useMux: true });
    handleOutput(session, '\x1b[?1002h\x1b[?1006hTUI');
    expect(session.toState().cliMouseTracking).toBe(true);
    handleOutput(session, '\x1b[?1002l\x1b[?1006l');
    expect(session.toState().cliMouseTracking).toBeFalsy();
  });

  it('leaves a direct-PTY copilot pane untouched', () => {
    const session = new Session({ workingDir: '/tmp', mode: 'copilot' as never, useMux: false });
    handleOutput(session, '\x1b[?1049h\x1b[?1002hTUI');
    expect(session.terminalBuffer).toBe('\x1b[?1049h\x1b[?1002hTUI');
  });
});
