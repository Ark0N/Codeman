/**
 * @fileoverview A tab switch picks its first paint so that nothing flashes when
 * nothing changed while the tab was away.
 *
 * When the shown terminal still holds exactly the cached capture it was
 * painted from (no live output written since), leaving and coming back
 * repaints from that capture instead of the serialized xterm snapshot, which
 * is a lossy copy of it. The fetch that follows compares the new capture
 * with the cache, so an unchanged pane is painted once and a changed one is
 * replayed as before. The choice only picks the first paint: every path
 * still ends on the fetched capture.
 *
 * Covers, against the shipped code:
 *   - `_persistXtermSnapshot` (app.js): a snapshot too large to persist
 *     removes the older persisted copy;
 *   - the real `selectSession`, `_cleanupPreviousSession` and `goHome` over a
 *     real `@xterm/headless` terminal, counting terminal resets, snapshot
 *     writes and replays, and comparing the final screen, cell styles
 *     included, with a fresh terminal fed the pane bytes.
 */
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const PUBLIC = resolve(import.meta.dirname, '../src/web/public');
const APP = readFileSync(resolve(PUBLIC, 'app.js'), 'utf8');

function loadTerminalUiPrototype() {
  const source = readFileSync(resolve(PUBLIC, 'terminal-ui.js'), 'utf8');
  const context = vm.createContext({
    console: { ...console, debug: vi.fn(), log: vi.fn() },
    CodemanApp: class CodemanApp {},
    performance,
    _crashDiag: { log: vi.fn() },
    setInterval: vi.fn(),
    clearInterval: vi.fn(),
    setTimeout,
    clearTimeout,
    requestAnimationFrame: vi.fn(),
    document: { addEventListener: vi.fn(), getElementById: vi.fn(), documentElement: { dataset: {} } },
    window: {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      document: { documentElement: { dataset: {} } },
    },
  });
  vm.runInContext(`${source}\nglobalThis.__proto = CodemanApp.prototype;`, context);
  return (context as unknown as { __proto: Record<string, (...args: never[]) => unknown> }).__proto;
}

const proto = loadTerminalUiPrototype();

function methodSource(source: string, method: string): string {
  const start = source.search(new RegExp(`^ {2}(?:async )?${method}\\(`, 'm'));
  expect(start, `${method} not found`).toBeGreaterThan(-1);
  const next = /^ {2}(?:async )?[A-Za-z_$][\w$]*\(/m.exec(source.slice(start + 1));
  return next ? source.slice(start, start + 1 + next.index) : source.slice(start);
}

function fakeStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  const storage = {
    getItem: (k: string) => (data.has(k) ? (data.get(k) as string) : null),
    setItem: (k: string, v: string) => void data.set(k, String(v)),
    removeItem: (k: string) => void data.delete(k),
  };
  // Object.keys(localStorage) lists the stored keys, as in a browser.
  return new Proxy(storage, {
    ownKeys: () => Array.from(data.keys()),
    getOwnPropertyDescriptor: (_t, k) =>
      typeof k === 'string' && data.has(k) ? { enumerable: true, configurable: true, value: data.get(k) } : undefined,
  }) as typeof storage;
}

function loadPersist(storage: ReturnType<typeof fakeStorage>) {
  const context = vm.createContext({ localStorage: storage });
  vm.runInContext(
    `class Probe {\n${methodSource(APP, '_persistXtermSnapshot')}\n}\nglobalThis.Probe = Probe;`,
    context
  );
  const Probe = (context as unknown as { Probe: new () => Record<string, unknown> }).Probe;
  const app = new Probe() as { sessions: Map<string, unknown>; _persistXtermSnapshot(k: string, s: string): void };
  app.sessions = new Map([['s1', {}]]);
  return app;
}

describe('_persistXtermSnapshot size cap', () => {
  const KEY = 'codeman-xs-s1';

  it('persists a snapshot under 256 KiB', () => {
    const storage = fakeStorage();
    loadPersist(storage)._persistXtermSnapshot(KEY, 'fresh snapshot');
    expect(storage.getItem(KEY)).toBe('fresh snapshot');
  });

  it('removes the older persisted snapshot when the new one is too large to persist', () => {
    const storage = fakeStorage({ [KEY]: 'older snapshot' });
    loadPersist(storage)._persistXtermSnapshot(KEY, 'x'.repeat(256 * 1024));
    expect(storage.getItem(KEY)).toBeNull();
  });

  it('leaves other sessions alone when refusing an oversized snapshot', () => {
    const storage = fakeStorage({ [KEY]: 'older', 'codeman-xs-s2': 'other session' });
    loadPersist(storage)._persistXtermSnapshot(KEY, 'x'.repeat(256 * 1024));
    expect(storage.getItem('codeman-xs-s2')).toBe('other session');
  });
});
// ---- selectSession over a real xterm ----------------------------------------

/**
 * The REAL selectSession / _cleanupPreviousSession / goHome and the snapshot
 * helpers from app.js, with the REAL terminal-ui.js load and keep helpers, run
 * in a `vm` over a real `@xterm/headless` terminal and `@xterm/addon-serialize`
 * (the addon production snapshots with). The server is a fake pane per session
 * whose frame a test can change while the tab is away.
 */

describe('a tab switch over a real terminal', () => {
  const require = createRequire(import.meta.url);
  const { Terminal } = require('@xterm/headless') as typeof import('@xterm/headless');
  const { SerializeAddon } = require('@xterm/addon-serialize') as typeof import('@xterm/addon-serialize');

  const APP_METHODS = [
    'selectSession',
    '_cleanupPreviousSession',
    'goHome',
    '_isUsableXtermSnapshot',
    '_persistXtermSnapshot',
    '_resetTerminalForReplay',
    '_isStaleSelect',
    '_bufferLoadFinishOpts',
    '_onSessionTerminal',
    '_onSessionCompletion',
  ];
  const MIXIN_METHODS = [
    'scrollToLastNonEmptyLine',
    '_beginBufferLoad',
    '_finishBufferLoad',
    // Live output takes the production path into the terminal, which is
    // what counts it in `_liveOutputGen`.
    'batchTerminalWrite',
    '_scheduleTerminalWriteFlush',
    'flushPendingWrites',
  ];

  function makeHarness({ cols = 80, rows = 10 } = {}) {
    const storage = fakeStorage();
    const errors: unknown[] = [];
    const context = vm.createContext({
      console: {
        log: vi.fn(),
        info: vi.fn(),
        debug: vi.fn(),
        warn: vi.fn(),
        error: (...a: unknown[]) => errors.push(a),
      },
      performance,
      setTimeout,
      clearTimeout,
      localStorage: storage,
      document: { querySelector: () => null, getElementById: () => null },
      requestIdleCallback: vi.fn(),
      _crashDiag: { log: vi.fn() },
      TERMINAL_TAIL_SIZE: 1024 * 1024,
      TERMINAL_CHUNK_SIZE: 32 * 1024,
      SHELL_LOAD_QUERY: 'full=1&tail=1048576',
      TUI_REDRAW_SETTLE_MS: 0,
    });
    const Probe = vm.runInContext(
      `(class Probe {\n${APP_METHODS.map((m) => methodSource(APP, m)).join('\n')}\n})`,
      context
    ) as { prototype: Record<string, unknown> };
    for (const m of MIXIN_METHODS) Probe.prototype[m] = proto[m];

    const terminal = new Terminal({ cols, rows, scrollback: 50000, allowProposedApi: true });
    const serializeAddon = new SerializeAddon();
    terminal.loadAddon(serializeAddon as never);
    const write = (s: string) => new Promise<void>((r) => terminal.write(s, r));
    /** Every write into the terminal, in order: a snapshot paint is one of these. */
    const writes: string[] = [];
    /** Every serialized snapshot `_cleanupPreviousSession` stored. */
    const snapshotsTaken = new Set<string>();
    const rawWrite = terminal.write.bind(terminal);
    terminal.write = ((data: string | Uint8Array, cb?: () => void) => {
      writes.push(String(data));
      rawWrite(data, cb);
    }) as typeof terminal.write;

    /** What each fake tmux pane shows now; a test edits it while the tab is away. */
    const panes = new Map<string, string>();
    const urls: string[] = [];
    const replays: string[] = [];

    const app = Object.assign(new (Probe as unknown as new () => Record<string, unknown>)(), {
      terminal,
      _serializeAddon: serializeAddon,
      _xtermSnapshots: Object.assign(new Map<string, string>(), {
        set(this: Map<string, string>, k: string, v: string) {
          snapshotsTaken.add(v);
          return Map.prototype.set.call(this, k, v);
        },
      }),
      terminalBufferCache: new Map<string, string>(),
      sessions: new Map([
        ['A', { id: 'A', name: 'A', mode: 'claude', status: 'idle', pid: 1 }],
        ['B', { id: 'B', name: 'B', mode: 'claude', status: 'idle', pid: 2 }],
      ]),
      activeSessionId: null as string | null,
      detachedSessions: new Set<string>(),
      isSoloWindow: false,
      _selectGeneration: 0,
      _fullHistoryLoaded: new Set<string>(),
      _paneHistoryLines: new Map<string, number>(),
      _liveOutputSinceFullPull: new Set<string>(),
      _historyReloadDismissed: new Set<string>(),
      _liveOutputGen: new Map<string, number>(),
      _bufferCachePaintGen: new Map<string, number>(),
      _leftOnCachePaint: new Set<string>(),
      pendingWrites: [] as string[],
      flickerFilterBuffer: '',
      _safeYield: (fn: () => void) => setTimeout(fn, 0),
      isTerminalAtBottom: () => true,
      _hasRecentUserScrollUp: () => false,
      _shouldFocusTerminalForTabSwitch: () => false,
      sendResize: async () => false,
      getTerminalDimensions: () => ({ cols: terminal.cols, rows: terminal.rows }),
      _fetchTerminalCapture: vi.fn(async (url: string) => {
        urls.push(url);
        const id = /\/sessions\/([^/]+)\//.exec(url)![1];
        return {
          headersAt: performance.now(),
          headers: { get: () => '' },
          json: { success: true, data: { terminalBuffer: panes.get(id), source: 'mux-full-history' } },
        };
      }),
      chunkedTerminalWrite: vi.fn(async function (
        this: Record<string, Function>,
        buffer: string,
        _size: number,
        owner: string,
        opts?: object
      ) {
        replays.push(buffer);
        // The shipped method finishes the load once the bytes are queued, before the parse.
        const parsed = write(buffer);
        this._finishBufferLoad(owner, opts);
        await parsed;
        return { parsedAt: performance.now(), bufferLength: buffer.length, completed: true };
      }),
    });
    for (const name of [
      '_retireUrlSession',
      '_setTerminalLoadState',
      '_clearTerminalLoadState',
      '_hideWebviewLayer',
      '_settleMainInput',
      '_disconnectWs',
      '_clearTimer',
      '_renderHistoryTruncationBanner',
      '_setHistoryTruncation',
      '_syncHistoryReloadAction',
      '_updateSseSubscription',
      'hideWelcome',
      'showWelcome',
      'markIdleAlertSeen',
      '_updateActiveTabImmediate',
      'closeSessionSidebarOnHandheld',
      'renderSessionTabs',
      'renderRalphStatePanel',
      '_updateLocalEchoState',
      'syncTerminalGeometry',
      '_markTerminalBufferReconciled',
      '_notePaneHistory',
      '_recordTerminalLoadTiming',
      '_connectWs',
      '_restoreTerminalViewport',
      '_noteMobileImeAuthoritativeOutput',
      '_scheduleDroppedOutputRecovery',
      'updateCost',
      '_notifySession',
    ]) {
      Reflect.set(app, name, vi.fn());
    }

    /** Let the real write pipeline drain, then xterm parse what it wrote. */
    const drain = async () => {
      while ((app.pendingWrites as string[]).length || app._terminalWriteInFlight || app.writeFrameScheduled) {
        await new Promise((r) => setTimeout(r, 0));
      }
      await write('');
    };
    const select = async (id: string) => {
      await (app.selectSession as Function).call(app, id);
      await drain();
    };
    /** Live output for the shown tab, through `_onSessionTerminal` and the real write pipeline. */
    const live = async (data: string) => {
      (app._onSessionTerminal as Function).call(app, { id: app.activeSessionId, data });
      await drain();
    };
    /** The rendered screen: the viewport rows, trailing blanks trimmed. */
    const screen = () => {
      const buf = terminal.buffer.active;
      const out: string[] = [];
      for (let y = 0; y < terminal.rows; y++) out.push(buf.getLine(buf.viewportY + y)?.translateToString(true) ?? '');
      while (out.length && !out[out.length - 1]) out.pop();
      return out;
    };
    /** Terminal resets (RIS) written since the last `clear()`: one per repaint. */
    const resets = () => writes.filter((w) => w === '\x1bc').length;
    /** Whether a serialized snapshot was painted since the last `clear()`. */
    const snapshotPaints = () => writes.filter((w) => snapshotsTaken.has(w)).length;
    const clear = () => {
      writes.length = 0;
      replays.length = 0;
    };
    return {
      app,
      terminal,
      write,
      live,
      panes,
      urls,
      replays,
      writes,
      resets,
      snapshotPaints,
      clear,
      select,
      screen,
      storage,
      errors,
    };
  }

  /** Every cell's text and style, the cursor and the buffer kind: what the user sees. */
  const cells = (t: InstanceType<typeof Terminal>) => {
    const b = t.buffer.active;
    const rows: string[] = [];
    for (let y = 0; y < b.length; y++) {
      const line = b.getLine(y)!;
      const row: string[] = [];
      for (let x = 0; x < t.cols; x++) {
        const c = line.getCell(x)!;
        row.push(
          [
            c.getChars(),
            c.getFgColorMode(),
            c.getFgColor(),
            c.getBgColorMode(),
            c.getBgColor(),
            c.isBold(),
            c.isDim(),
            c.isItalic(),
            c.isUnderline(),
            c.isInverse(),
          ].join(',')
        );
      }
      rows.push(row.join('|'));
    }
    while (rows.length && /^(,0,-1,0,-1,0,0,0,0,0\|?)+$/.test(rows[rows.length - 1])) rows.pop();
    return { type: b.type, cursor: [b.cursorX, b.cursorY], rows };
  };
  /** A fresh terminal of the same size fed the pane bytes: the screen the user should get. */
  const paneScreen = async (h: ReturnType<typeof makeHarness>, bytes: string) => {
    const fresh = new Terminal({
      cols: h.terminal.cols,
      rows: h.terminal.rows,
      scrollback: 50000,
      allowProposedApi: true,
    });
    await new Promise<void>((r) => fresh.write(bytes, r));
    return cells(fresh);
  };
  /** A, then B, then back to A with nothing changed: what the return writes. */
  const roundTrip = async (h: ReturnType<typeof makeHarness>, paneA: string) => {
    h.panes.set('A', paneA);
    h.panes.set('B', 'B: other tab\r\n');
    await h.select('A');
    await h.select('B');
    h.clear();
    await h.select('A');
  };

  it('repaints an unchanged tab once, from the cached capture, never from the serialized snapshot', async () => {
    const h = makeHarness();
    await roundTrip(h, 'A: question\r\n');
    expect(h.errors).toEqual([]);
    expect(h.resets()).toBe(1);
    expect(h.snapshotPaints()).toBe(0);
    expect(h.replays).toEqual(['A: question\r\n']);
    expect(h.screen()).toEqual(['A: question']);
    expect(cells(h.terminal)).toEqual(await paneScreen(h, 'A: question\r\n'));
  });

  it('replays the fetched frame over the cached one when the pane changed while away', async () => {
    const h = makeHarness();
    h.panes.set('A', 'A: question\r\n');
    h.panes.set('B', 'B: other tab\r\n');
    await h.select('A');
    await h.select('B');
    h.panes.set('A', 'A: question\r\nA: answer\r\n');
    h.clear();
    await h.select('A');
    expect(h.errors).toEqual([]);
    expect(h.snapshotPaints()).toBe(0);
    expect(h.replays).toEqual(['A: question\r\n', 'A: question\r\nA: answer\r\n']);
    expect(h.resets()).toBe(2);
    expect(h.screen()).toEqual(['A: question', 'A: answer']);
  });

  it('after leaving through Home, paints the snapshot first and replays the capture over it', async () => {
    const h = makeHarness();
    h.panes.set('A', 'A: question\r\n');
    h.panes.set('B', 'B: other tab\r\n');
    await h.select('A');
    await h.select('B');
    h.panes.set('A', 'A: question\r\nA: answer\r\n');
    await h.select('A');
    (h.app.goHome as Function).call(h.app); // no snapshot is saved on this way out
    await h.write('');
    h.clear();
    await h.select('A');
    expect(h.errors).toEqual([]);
    expect(h.screen()).toEqual(['A: question', 'A: answer']);
    expect(h.replays).toEqual(['A: question\r\nA: answer\r\n']);
  });

  it('restores the caret when the last row is written to the right edge', async () => {
    const h = makeHarness({ cols: 80, rows: 10 });
    await roundTrip(h, `A: prompt\r\n> \r\n${'status'.padEnd(80)}\x1b[0m\x1b[1A\r\x1b[2C`);
    expect(h.snapshotPaints()).toBe(0);
    await h.live('hi');
    expect(h.screen()[1]).toBe('> hi');
  });

  it('a terminal that shrank and grew back with no redraw comes back whole', async () => {
    const h = makeHarness({ cols: 80, rows: 10 });
    const frame = 'A: prompt\r\n> \r\n\r\nfooter line\x1b[2A\r\x1b[2C';
    h.panes.set('A', frame);
    h.panes.set('B', 'B: other tab\r\n');
    await h.select('A');
    h.terminal.resize(80, 2); // a shrink drops the footer below the caret
    h.terminal.resize(80, 10);
    await h.write('');
    await h.select('B');
    h.clear();
    await h.select('A');
    expect(h.errors).toEqual([]);
    expect(h.replays).toEqual([frame]);
    expect(h.screen()).toEqual(['A: prompt', '> ', '', 'footer line']);
  });

  it('replays the capture when the width changed between leaving and returning', async () => {
    const h = makeHarness({ cols: 80, rows: 10 });
    const frameAt = (width: number) => `A: prompt\r\n${'-'.repeat(width)}`;
    h.panes.set('A', frameAt(80));
    h.panes.set('B', 'B: other tab\r\n');
    await h.select('A');
    h.terminal.resize(100, 10);
    await h.live(`\x1b[H\x1b[2J${frameAt(100)}`); // the CLI redraws at 100 columns, live
    await h.select('B');
    h.terminal.resize(80, 10);
    h.clear();
    await h.select('A');
    expect(h.errors).toEqual([]);
    expect(h.screen()).toEqual(['A: prompt', '-'.repeat(80)]);
    expect(h.replays).toEqual([frameAt(80)]);
  });

  it('a tab with live output since its paint is painted from its snapshot, then replayed', async () => {
    const h = makeHarness();
    h.panes.set('A', 'A: prompt\r\n> ');
    h.panes.set('B', 'B: other tab\r\n');
    await h.select('A');
    await h.live('draft text');
    await h.select('B');
    h.panes.set('A', 'A: prompt\r\n> '); // cleared from another device while away
    h.clear();
    await h.select('A');
    expect(h.errors).toEqual([]);
    expect(h.snapshotPaints()).toBe(1);
    expect(h.replays).toEqual(['A: prompt\r\n> ']);
    expect(h.screen()).toEqual(['A: prompt', '> ']);
  });

  it('output queued behind a load counts as live output', async () => {
    const h = makeHarness();
    h.panes.set('A', 'A: prompt\r\n> ');
    h.panes.set('B', 'B: other tab\r\n');
    await h.select('A');
    await h.select('B');
    h.panes.set('A', 'A: prompt\r\n> x');
    const fetchCapture = (h.app._fetchTerminalCapture as ReturnType<typeof vi.fn>).getMockImplementation()!;
    (h.app._fetchTerminalCapture as ReturnType<typeof vi.fn>).mockImplementationOnce(async (url: string) => {
      const capture = await fetchCapture(url);
      (h.app._onSessionTerminal as Function).call(h.app, { id: 'A', data: 'yz' });
      return capture;
    });
    await h.select('A');
    expect(h.screen()).toEqual(['A: prompt', '> xyz']);
    await h.select('B');
    h.panes.set('A', 'A: prompt\r\n> x');
    h.clear();
    await h.select('A');
    expect(h.errors).toEqual([]);
    expect(h.snapshotPaints()).toBe(1);
    expect(h.screen()).toEqual(['A: prompt', '> x']);
  });

  it('output that arrives during the fetch after a cache paint lands after the capture, not under it', async () => {
    const h = makeHarness();
    h.panes.set('A', 'A: prompt\r\n> ');
    h.panes.set('B', 'B: other tab\r\n');
    await h.select('A');
    await h.select('B');
    h.panes.set('A', 'A: prompt\r\nA: answer\r\n> ');
    const fetchCapture = (h.app._fetchTerminalCapture as ReturnType<typeof vi.fn>).getMockImplementation()!;
    (h.app._fetchTerminalCapture as ReturnType<typeof vi.fn>).mockImplementationOnce(async (url: string) => {
      const capture = await fetchCapture(url);
      (h.app._onSessionTerminal as Function).call(h.app, { id: 'A', data: 'z' });
      // A browser paints a frame while the response is in flight: let the
      // write pipeline run, so an ungated 'z' reaches xterm before the replay.
      await new Promise((r) => setTimeout(r, 5));
      return capture;
    });
    h.clear();
    await h.select('A');
    expect(h.errors).toEqual([]);
    expect(h.screen()).toEqual(['A: prompt', 'A: answer', '> z']);
  });

  it('output that arrives during the fetch of an unchanged pane lands once, after the cache paint', async () => {
    const h = makeHarness();
    h.panes.set('A', 'A: prompt\r\n> ');
    h.panes.set('B', 'B: other tab\r\n');
    await h.select('A');
    await h.select('B');
    const fetchCapture = (h.app._fetchTerminalCapture as ReturnType<typeof vi.fn>).getMockImplementation()!;
    (h.app._fetchTerminalCapture as ReturnType<typeof vi.fn>).mockImplementationOnce(async (url: string) => {
      const capture = await fetchCapture(url);
      (h.app._onSessionTerminal as Function).call(h.app, { id: 'A', data: 'z' });
      await new Promise((r) => setTimeout(r, 5));
      return capture;
    });
    h.clear();
    await h.select('A');
    expect(h.errors).toEqual([]);
    expect(h.resets()).toBe(1);
    expect(h.screen()).toEqual(['A: prompt', '> z']);
  });

  it('output that arrives while the cache paint is still parsing does not outlive an unchanged capture', async () => {
    const h = makeHarness();
    h.panes.set('A', 'A: prompt\r\n> ');
    h.panes.set('B', 'B: other tab\r\n');
    await h.select('A');
    await h.select('B');
    const live = (data: string) => (h.app._onSessionTerminal as Function).call(h.app, { id: 'A', data });
    const paint = h.app.chunkedTerminalWrite as ReturnType<typeof vi.fn>;
    const shipped = paint.getMockImplementation()!;
    paint.mockImplementationOnce(function (this: unknown, ...args: unknown[]) {
      const done = shipped.apply(this, args);
      live('HINT'); // the pane draws a hint before xterm has parsed the paint
      return done;
    });
    const capture = h.app._fetchTerminalCapture as ReturnType<typeof vi.fn>;
    const fetchCapture = capture.getMockImplementation()!;
    capture.mockImplementationOnce(async (url: string) => {
      live('\r\x1b[K> '); // and takes it away again before the capture
      await new Promise((r) => setTimeout(r, 5));
      return fetchCapture(url);
    });
    await h.select('A');
    expect(h.errors).toEqual([]);
    expect(h.screen()).toEqual(['A: prompt', '> ']);
  });

  it('a cache paint whose fetch fails still lets live output through afterwards', async () => {
    const h = makeHarness();
    h.panes.set('A', 'A: prompt\r\n> ');
    h.panes.set('B', 'B: other tab\r\n');
    await h.select('A');
    await h.select('B');
    (h.app._fetchTerminalCapture as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      throw new Error('offline');
    });
    h.clear();
    await h.select('A');
    expect(h.errors).toHaveLength(1);
    expect(h.screen()).toEqual(['A: prompt', '> ']);
    expect(h.app._isLoadingBuffer).toBeFalsy();
    await h.live('typed');
    expect(h.screen()).toEqual(['A: prompt', '> typed']);
    // No paint was recorded by the failed load, so the next return uses the snapshot.
    expect((h.app._bufferCachePaintGen as Map<string, number>).has('A')).toBe(false);
  });

  it('drops a line Codeman wrote into the terminal itself, since the cache paint never held it', async () => {
    const h = makeHarness();
    h.panes.set('A', 'A: prompt\r\n');
    h.panes.set('B', 'B: other tab\r\n');
    await h.select('A');
    (h.app._onSessionCompletion as Function).call(h.app, { id: 'A', cost: 0 });
    await h.write('');
    expect(h.screen()).toContain(' Done (Cost: $0.0000)');
    await h.select('B');
    h.clear();
    await h.select('A');
    expect(h.errors).toEqual([]);
    expect(h.screen()).toEqual(['A: prompt']);
    expect(h.replays).toHaveLength(1);
  });

  it('brings back the whole normal buffer behind an alternate screen', async () => {
    const h = makeHarness();
    let history = '';
    for (let i = 0; i < 3000; i++) history += `line ${i}\r\n`;
    await roundTrip(h, `${history}\x1b[?1049halt frame`);
    expect(h.errors).toEqual([]);
    expect(h.snapshotPaints()).toBe(0);
    expect(h.terminal.buffer.active.type).toBe('alternate');
    expect(h.screen().at(-1)).toBe('alt frame');
    expect(h.terminal.buffer.normal.getLine(0)?.translateToString(true)).toBe('line 0');
  });

  it('uses the snapshot for a capture over 256 KiB, then replays the capture over it', async () => {
    const h = makeHarness();
    let big = '';
    for (let i = 0; big.length <= 256 * 1024; i++) big += `line ${i} ${'x'.repeat(60)}\r\n`;
    await roundTrip(h, big);
    expect(h.errors).toEqual([]);
    expect(h.snapshotPaints()).toBe(1);
    expect(h.replays).toEqual([big]);
    expect(h.resets()).toBe(2);
  });

  it('a failed load leaves no paint behind for the snapshot it left on screen', async () => {
    const h = makeHarness();
    h.panes.set('A', 'A: first\r\n');
    h.panes.set('B', 'B: other tab\r\n');
    await h.select('A');
    await h.select('B'); // persisted snapshot S0: "A: first"
    h.panes.set('A', 'A: first\r\nA: second\r\n');
    await h.select('A');
    (h.app.goHome as Function).call(h.app);
    (h.app._xtermSnapshots as Map<string, unknown>).delete('A');
    const fetchCapture = (h.app._fetchTerminalCapture as ReturnType<typeof vi.fn>).getMockImplementation()!;
    (h.app._fetchTerminalCapture as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      throw new Error('offline');
    });
    await h.select('A'); // S0 from localStorage, then the fetch fails
    expect(h.errors).toHaveLength(1);
    expect(h.screen()).toEqual(['A: first']);
    (h.app._fetchTerminalCapture as ReturnType<typeof vi.fn>).mockImplementation(fetchCapture);
    await h.select('B');
    h.clear();
    await h.select('A');
    expect(h.screen()).toEqual(['A: first', 'A: second']);
  });

  it('ignores a snapshot read back from localStorage when the cache paint is still on screen', async () => {
    const h = makeHarness();
    h.panes.set('A', 'A: question\r\n');
    h.panes.set('B', 'B: other tab\r\n');
    await h.select('A');
    await h.select('B');
    expect(h.storage.getItem('codeman-xs-A')).toBeTruthy();
    (h.app._xtermSnapshots as Map<string, unknown>).delete('A');
    h.clear();
    await h.select('A');
    expect(h.errors).toEqual([]);
    expect(h.writes.filter((w) => w === h.storage.getItem('codeman-xs-A'))).toEqual([]);
    expect(h.replays).toEqual(['A: question\r\n']);
  });

  it('paints a full=1 load from the cache too', async () => {
    const h = makeHarness();
    (h.app._paneHistoryLines as Map<string, number>).set('A', 0);
    await roundTrip(h, 'A: fullscreen frame\r\n');
    expect(h.errors).toEqual([]);
    expect(h.urls.at(-1)).toBe('/api/sessions/A/terminal?full=1');
    expect(h.replays).toEqual(['A: fullscreen frame\r\n']);
    expect(h.resets()).toBe(1);
  });

  it('does not lend a tab passed through on the way elsewhere the screen of the tab before it', async () => {
    const h = makeHarness();
    h.panes.set('A', 'A: prompt\r\n> ');
    h.panes.set('B', 'B: other tab\r\n');
    await h.select('A');
    await h.select('B');
    let answer!: () => void;
    h.app.sendResize = () => new Promise<boolean>((r) => (answer = () => r(false)));
    const passing = (h.app.selectSession as Function).call(h.app, 'A');
    await new Promise((r) => setTimeout(r, 0));
    h.app.sendResize = async () => false;
    const back = h.select('B');
    answer();
    await Promise.all([passing, back]);
    await h.select('A');
    expect(h.errors).toEqual([]);
    expect(h.screen()).toEqual(['A: prompt', '> ']);
  });

  it('keeps OSC 8 links, which the serializer drops', async () => {
    const h = makeHarness();
    const pane = 'A: see \x1b]8;;https://example.com/pr/1\x1b\\PR #1\x1b]8;;\x1b\\\r\n';
    await roundTrip(h, pane);
    expect(h.errors).toEqual([]);
    expect(h.snapshotPaints()).toBe(0);
    expect(h.replays).toEqual([pane]);
    expect(h.screen()).toEqual(['A: see PR #1']);
  });

  it('forgets a session it no longer caches, and a session that was cleaned up', async () => {
    const h = makeHarness();
    const cache = h.app.terminalBufferCache as Map<string, string>;
    const paints = h.app._bufferCachePaintGen as Map<string, number>;
    for (let i = 0; i < 20; i++) {
      cache.set(`X${i}`, 'x');
      paints.set(`X${i}`, 0);
    }
    h.panes.set('A', 'A: prompt\r\n');
    await h.select('A'); // the 21st entry evicts the oldest
    expect(cache.has('X0')).toBe(false);
    expect(paints.has('X0')).toBe(false);
    expect(paints.has('A')).toBe(true);
    const cleanup = methodSource(APP, '_cleanupSessionData');
    expect(cleanup).toContain('this._bufferCachePaintGen?.delete(sessionId)');
    expect(cleanup).toContain('this._leftOnCachePaint?.delete(sessionId)');
  });

  /** Mouse tracking, report encoding and cursor visibility as xterm holds them. */
  const modes = (terminal: InstanceType<typeof Terminal>) => {
    const core = (terminal as unknown as { _core: Record<string, Record<string, unknown>> })._core;
    return {
      tracking: terminal.modes.mouseTrackingMode,
      encoding: core.coreMouseService.activeEncoding,
      cursorHidden: core.coreService.isCursorHidden,
    };
  };

  for (const [name, setup] of [
    ['SGR mouse reports and a hidden cursor', '\x1b[?1002h\x1b[?1006h\x1b[?25l'],
    ['SGR-pixel reports', '\x1b[?1003h\x1b[?1016h'],
    ['default-encoded reports and a shown cursor', '\x1b[?1000h\x1b[?25h'],
    ['no mouse tracking and a hidden cursor', '\x1b[?25l'],
  ] as const) {
    it(`an unchanged tab comes back with the modes it left with: ${name}`, async () => {
      const h = makeHarness();
      h.panes.set('A', `${setup}A: tui\r\n`);
      await h.select('A');
      const before = modes(h.terminal);
      h.panes.set('B', `${before.cursorHidden ? '\x1b[?25h' : '\x1b[?25l'}B: other tab\r\n`);
      await h.select('B');
      expect(modes(h.terminal)).toEqual({ tracking: 'none', encoding: 'DEFAULT', cursorHidden: !before.cursorHidden });
      h.clear();
      await h.select('A');
      expect(h.errors).toEqual([]);
      expect(h.resets()).toBe(1);
      // xterm's RIS leaves DECTCEM alone (only DECSTR clears it), so a pane
      // that never states the cursor keeps the visibility the previous tab
      // left. Every capture replay shares that, master's fetched one included.
      const statesCursor = /\x1b\[\?25[hl]/.test(setup);
      const after = modes(h.terminal);
      expect(statesCursor ? after : { ...after, cursorHidden: before.cursorHidden }).toEqual(before);
    });
  }

  /** Frames whose styles a serialized snapshot is known to get wrong, or that a CLI draws often. */
  const STYLED_FRAMES = [
    [
      'a background colour on the first screenful last row',
      Array.from({ length: 8 }, (_, i) => (i === 4 ? `\x1b[44mbar${i}\x1b[K\x1b[0m` : `row${i}`)).join('\r\n'),
    ],
    ['faint text, then bold (`1;22`)', 'A: \x1b[2mfaint\x1b[22;1mbold\x1b[0m\r\n'],
    ['bold and faint, then bold alone (a bare `22`)', 'A: \x1b[1;2mboth\x1b[22;1mbold\x1b[0m\r\n'],
    ['bold and faint, then faint alone (a bare `22`)', 'A: \x1b[1;2mboth\x1b[22;2mfaint\x1b[0m\r\n'],
    ['bold, then faint (`22;2`)', 'A: \x1b[1mbold\x1b[22;2mfaint\x1b[0m\r\n'],
    [
      'truecolor and 256-colour text and backgrounds',
      '\x1b[38;2;255;100;0mtrue fg\x1b[0m \x1b[48;2;10;20;30mtrue bg\x1b[0m \x1b[38;5;208m256 fg\x1b[48;5;17m256 bg\x1b[0m\r\n' +
        '\x1b[38;2;1;2;3;48;2;250;251;252;1mboth, bold\x1b[0m\r\n',
    ],
    [
      'a Codex-style frame: faint text, then a bold prompt',
      '\x1b[2m• Ran npm test\x1b[0m\r\n\x1b[2m  └ 42 passed\x1b[0m\r\n\r\n' +
        '\x1b[2mWorked for 12s\x1b[22m\r\n\x1b[1m›\x1b[22m \x1b[2mAsk Codex to do anything\x1b[0m\r\n' +
        '\x1b[2m  ⏎ send   ⇧⏎ newline\x1b[0m\x1b[3A\r\x1b[2C',
    ],
  ] as const;

  for (const [name, pane] of STYLED_FRAMES) {
    it(`an unchanged tab comes back cell for cell, styles included: ${name}`, async () => {
      const h = makeHarness({ cols: 40, rows: 5 });
      await roundTrip(h, pane);
      expect(h.errors).toEqual([]);
      expect(h.resets()).toBe(1);
      expect(h.snapshotPaints()).toBe(0);
      expect(cells(h.terminal)).toEqual(await paneScreen(h, pane));
    });

    it(`a tab with live output ends cell for cell on the capture: ${name}`, async () => {
      const h = makeHarness({ cols: 40, rows: 5 });
      h.panes.set('A', pane);
      h.panes.set('B', 'B: other tab\r\n');
      await h.select('A');
      await h.live('x');
      await h.select('B');
      h.clear();
      await h.select('A');
      expect(h.errors).toEqual([]);
      expect(h.snapshotPaints()).toBe(1);
      expect(cells(h.terminal)).toEqual(await paneScreen(h, pane));
    });
  }
});
