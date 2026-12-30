/**
 * @fileoverview The file-path / URL link provider can serve a second terminal.
 *
 * `registerFilePathLinkProvider()` (terminal-ui.js) was hardwired to the
 * primary terminal and the ACTIVE session: a path clicked anywhere opened
 * against `activeSessionId`. It now takes an optional target `{ terminal,
 * getSessionId, setHovered }`, so the split pane's second terminal (and later a
 * grid tile) gets clickable paths that open against ITS session. With no target
 * it behaves exactly as before, and only the primary registration is kept on
 * `_terminalLinkProvider`, which the touch-tap path reads.
 *
 * Real code under test: constants.js + terminal-ui.js in a `vm` context.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

type Link = { text: string; activate: (ev: unknown, text: string) => void; hover: () => void; leave: () => void };
type Provider = { provideLinks: (line: number, cb: (links: Link[] | undefined) => void) => void };

function loadHarness(fetchResponse = vi.fn()) {
  return loadHarnessWithWindow(fetchResponse).app;
}

function loadHarnessWithWindow(fetchResponse = vi.fn()) {
  const CodemanApp = function CodemanApp(this: unknown) {};
  const windowRef: Record<string, unknown> = {};
  const context = vm.createContext({
    window: windowRef,
    URL,
    AbortSignal,
    fetch: fetchResponse,
    document: {
      body: { classList: { contains: () => false } },
      activeElement: null,
      addEventListener: vi.fn(),
      getElementById: () => null,
    },
    CodemanApp,
    console: { warn: vi.fn(), log: vi.fn(), debug: vi.fn() },
    _crashDiag: { log: vi.fn() },
    performance: { now: () => 0 },
    requestAnimationFrame: () => 1,
    setTimeout: () => 1,
    MobileDetection: { isTouchDevice: () => false },
    DEC_SYNC_STRIP_RE: /\x1b\[\?2026[hl]/g,
    OSC52_STRIP_RE: /\x1b\]52;[^\x07\x1b]*(?:\x07|\x1b\\)/g,
    TERMINAL_CHUNK_SIZE: 32 * 1024,
  });
  const read = (f: string) => readFileSync(resolve(import.meta.dirname, `../src/web/public/${f}`), 'utf8');
  vm.runInContext(read('constants.js'), context, { filename: 'constants.js' });
  vm.runInContext(read('terminal-ui.js'), context, { filename: 'terminal-ui.js' });
  return { app: new (CodemanApp as unknown as new () => Record<string, any>)(), windowRef };
}

/** A one-screen xterm stand-in holding `lines`, recording every provider registered on it. */
function fakeTerminal(lines: string[], cols = 80) {
  const providers: Provider[] = [];
  return {
    cols,
    providers,
    registerLinkProvider: (p: Provider) => providers.push(p),
    buffer: {
      active: {
        length: lines.length,
        viewportY: 0,
        getLine: (row: number) =>
          row >= 0 && row < lines.length
            ? {
                isWrapped: false,
                getCell: (col: number) => ({ getChars: () => lines[row][col] ?? ' ', getWidth: () => 1 }),
                translateToString: (trim?: boolean, start = 0, end = cols) => {
                  const text = lines[row].padEnd(cols).slice(start, end);
                  return trim ? text.trimEnd() : text;
                },
              }
            : undefined,
      },
    },
  };
}

function linksOn(provider: Provider, line: number): Link[] {
  let out: Link[] = [];
  provider.provideLinks(line, (links) => {
    out = links || [];
  });
  return out;
}

function makeApp() {
  const app = loadHarness();
  app.activeSessionId = 'primary-session';
  app.openFilePreview = vi.fn();
  app.openLogViewerWindow = vi.fn();
  app._isExternalPreviewPath = () => false;
  app._isOutsideWorktreePath = () => false;
  return app;
}

describe('registerFilePathLinkProvider with no target (the primary pane)', () => {
  it('registers on the primary terminal, keeps the provider for the tap path, opens against the active session', () => {
    const app = makeApp();
    app.terminal = fakeTerminal(['wrote /tmp/shot.png']);

    const provider = app.registerFilePathLinkProvider();

    expect(app.terminal.providers).toEqual([provider]);
    expect(app._terminalLinkProvider).toBe(provider);
    const [link] = linksOn(provider, 1);
    link.activate({}, link.text);
    expect(app.openFilePreview).toHaveBeenCalledWith('/tmp/shot.png', 'primary-session');
    link.hover();
    expect(app._linkHovered).toBe(true);
  });
});

describe('registerFilePathLinkProvider with a target (a second pane)', () => {
  it("registers on the target terminal and opens against the target's session, not the active one", () => {
    const app = makeApp();
    app.terminal = fakeTerminal([]);
    const primaryProvider = app.registerFilePathLinkProvider();
    const paneTerminal = fakeTerminal(['tail -f /var/log/app.log']);
    const setHovered = vi.fn();

    const provider = app.registerFilePathLinkProvider({
      terminal: paneTerminal,
      getSessionId: () => 'pane-session',
      setHovered,
    });

    expect(paneTerminal.providers).toEqual([provider]);
    expect(app.terminal.providers).toEqual([primaryProvider]);
    // The tap path's provider is still the primary one.
    expect(app._terminalLinkProvider).toBe(primaryProvider);

    const [link] = linksOn(provider, 1);
    link.activate({}, link.text);
    expect(app.openLogViewerWindow).toHaveBeenCalledWith('/var/log/app.log', 'pane-session');

    link.hover();
    link.leave();
    expect(setHovered.mock.calls).toEqual([[true], [false]]);
    expect(app._linkHovered).toBeUndefined();
  });

  it('reads the session at click time, so a pane rebound to another session follows it', () => {
    const app = makeApp();
    let sessionId = 'first';
    const paneTerminal = fakeTerminal(['see /tmp/a.pdf']);
    const provider = app.registerFilePathLinkProvider({ terminal: paneTerminal, getSessionId: () => sessionId });

    sessionId = 'second';
    const [link] = linksOn(provider, 1);
    link.activate({}, link.text);

    expect(app.openFilePreview).toHaveBeenCalledWith('/tmp/a.pdf', 'second');
  });
});

describe('native Codex sidebar files', () => {
  const left = 'wrote /tmp/keep.png'.padEnd(42);
  const tab = ' Brief…26943.docx × +';
  const picker = ' › · Word draft.docx  Project root';

  function setupSidebar() {
    const app = makeApp();
    app._supportsCodexResponseFiles = () => true;
    app._codexFilePreviewsEnabled = () => true;
    const terminal = fakeTerminal([
      left + '│' + tab,
      ' '.repeat(42) + '│ Open in sidebar',
      ' '.repeat(42) + '│ Files 1',
      ' '.repeat(42) + '│' + picker,
      ' '.repeat(42) + '│ body /tmp/normal.png',
    ]);
    app.terminal = terminal;
    app._clientPointToCell = (col: number, row: number) => ({ col, row });
    return { app, terminal };
  }

  it('finds a shortened tab and a picker entry without claiming the close button or directory suffix', () => {
    const { app, terminal } = setupSidebar();
    expect(app._codexTerminalLinkLabel(terminal, 47, 1)).toMatchObject({ label: 'Brief…26943.docx', sidebar: true });
    expect(app._codexTerminalLinkLabel(terminal, 44 + tab.indexOf('×'), 1)).toBeNull();
    expect(app._codexTerminalLinkLabel(terminal, 52, 4)).toMatchObject({ label: 'Word draft.docx', sidebar: true });
    expect(app._codexTerminalLinkLabel(terminal, 44 + picker.indexOf('Project'), 4)).toBeNull();
  });

  it('suppresses generic sidebar suffixes and preserves ordinary paths beside and below them', () => {
    const { app } = setupSidebar();
    const provider = app.registerFilePathLinkProvider();
    expect(linksOn(provider, 1).map(({ text }) => text)).toEqual(['/tmp/keep.png']);
    expect(linksOn(provider, 4)).toEqual([]);
    expect(linksOn(provider, 5).map(({ text }) => text)).toEqual(['/tmp/normal.png']);
    app._supportsCodexResponseFiles = () => false;
    expect(linksOn(provider, 4).map(({ text }) => text)).toContain('draft.docx');
  });

  it('leaves sidebar rows to Codex while the Codex files setting is off', () => {
    const { app, terminal } = setupSidebar();
    app._codexFilePreviewsEnabled = () => false;
    // No sidebar label is taken, so the click is forwarded to Codex as before.
    expect(app._codexTerminalLinkLabel(terminal, 47, 1)).toBeNull();
    expect(app._codexTerminalLinkLabel(terminal, 52, 4)).toBeNull();
    // And the row keeps the ordinary linkifier's links, exactly as on master.
    const provider = app.registerFilePathLinkProvider();
    expect(linksOn(provider, 4).map(({ text }) => text)).toContain('draft.docx');
  });

  it('caches the parsed conversation per session until its next turn', async () => {
    const fetchResponse = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ data: { messages: [] } }) });
    const app = loadHarness(fetchResponse);
    const session = { status: 'idle', lastSubmitAt: 1 };
    app.sessions = new Map([['pane', session]]);
    await app._codexResponseMessages('pane');
    await app._codexResponseMessages('pane');
    expect(fetchResponse).toHaveBeenCalledTimes(1);
    session.lastSubmitAt = 2; // a new turn
    await app._codexResponseMessages('pane');
    expect(fetchResponse).toHaveBeenCalledTimes(2);
    session.status = 'busy'; // a growing rollout is never served from the cache
    await app._codexResponseMessages('pane');
    await app._codexResponseMessages('pane');
    expect(fetchResponse).toHaveBeenCalledTimes(4);
  });
});

describe('Codex response click fallback', () => {
  const clicked = { label: 'Word draft.docx', row: 1, start: 42, end: 57, sidebar: true };
  const point = { clientX: 40, clientY: 10 };

  it.each(['failed load', 'no match', 'superseded click', 'moved cell', 'matched file'])(
    'handles %s',
    async (outcome) => {
      const fetchResponse = vi.fn();
      const app = loadHarness(fetchResponse);
      const forward = vi.fn();
      const terminal = fakeTerminal([]);
      const match = vi.fn(() => (outcome === 'no match' ? null : '/work/Word draft.docx'));
      app._findCodexResponseFile = match;
      app._codexTerminalLinkLabel = () => (outcome === 'moved cell' ? { ...clicked, row: 2 } : clicked);
      app._openResponseFile = vi.fn();
      if (outcome === 'failed load') fetchResponse.mockRejectedValue(new Error('offline'));
      else fetchResponse.mockResolvedValue({ ok: true, json: async () => ({ data: { messages: [] } }) });
      await app._openCodexTerminalResponseFile(
        terminal,
        'pane',
        point,
        clicked,
        () => outcome !== 'superseded click',
        forward
      );
      expect(forward).toHaveBeenCalledTimes(Number(outcome === 'failed load' || outcome === 'no match'));
      if (outcome === 'matched file') {
        expect(app._openResponseFile).toHaveBeenCalledWith('/work/Word draft.docx', 'pane');
      } else {
        expect(app._openResponseFile).not.toHaveBeenCalled();
      }
      if (outcome === 'superseded click') expect(match).not.toHaveBeenCalled();
    }
  );
});

describe('Codex response URL labels', () => {
  const clicked = { label: 'Live Protect working deck, slide 9', row: 1, start: 2, end: 36 };
  const url = 'https://docs.example.com/Doc.aspx?sourcedoc=%7B123%7D&action=edit';

  it('confirms and opens a resolved Codex URL label without forwarding a terminal click', async () => {
    const { app, windowRef } = loadHarnessWithWindow();
    const confirm = vi.fn().mockReturnValue(true);
    windowRef.confirm = confirm;
    const forward = vi.fn();
    app._codexResponseMessages = vi.fn().mockResolvedValue([]);
    app._findCodexResponseUrl = vi.fn().mockReturnValue(url);
    app._findCodexResponseFile = vi.fn();
    app._codexTerminalLinkLabel = vi.fn().mockReturnValue(clicked);
    app._openTerminalUrl = vi.fn();

    await app._openCodexTerminalResponseFile(
      fakeTerminal([]),
      'pane',
      { clientX: 40, clientY: 10 },
      clicked,
      () => true,
      forward
    );

    expect(confirm).toHaveBeenCalledWith(`Open this link?\n\n${url}`);
    expect(app._openTerminalUrl).toHaveBeenCalledWith(url);
    expect(app._findCodexResponseFile).not.toHaveBeenCalled();
    expect(forward).not.toHaveBeenCalled();
  });

  it('does not open or forward when the user cancels the URL confirmation', async () => {
    const { app, windowRef } = loadHarnessWithWindow();
    windowRef.confirm = vi.fn().mockReturnValue(false);
    const forward = vi.fn();
    app._codexResponseMessages = vi.fn().mockResolvedValue([]);
    app._findCodexResponseUrl = vi.fn().mockReturnValue(url);
    app._codexTerminalLinkLabel = vi.fn().mockReturnValue(clicked);
    app._openTerminalUrl = vi.fn();

    await app._openCodexTerminalResponseFile(
      fakeTerminal([]),
      'pane',
      { clientX: 40, clientY: 10 },
      clicked,
      () => true,
      forward
    );

    expect(windowRef.confirm).toHaveBeenCalledWith(`Open this link?\n\n${url}`);
    expect(app._openTerminalUrl).not.toHaveBeenCalled();
    expect(forward).not.toHaveBeenCalled();
  });

  it.each([
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'file:///etc/passwd',
    'https://user:pass@example.com/deck',
  ])('refuses %s at the open layer even if a resolver returns it', async (unsafe) => {
    const { app, windowRef } = loadHarnessWithWindow();
    windowRef.confirm = vi.fn().mockReturnValue(true);
    const forward = vi.fn();
    app._codexResponseMessages = vi.fn().mockResolvedValue([]);
    app._findCodexResponseUrl = vi.fn().mockReturnValue(unsafe);
    app._codexTerminalLinkLabel = vi.fn().mockReturnValue(clicked);
    app._openTerminalUrl = vi.fn();

    await app._openCodexTerminalResponseFile(
      fakeTerminal([]),
      'pane',
      { clientX: 40, clientY: 10 },
      clicked,
      () => true,
      forward
    );

    expect(windowRef.confirm).not.toHaveBeenCalled();
    expect(app._openTerminalUrl).not.toHaveBeenCalled();
    expect(forward).toHaveBeenCalledTimes(1);
  });

  it('never consults the URL resolver for sidebar file tabs', async () => {
    const app = loadHarness();
    const sidebarClicked = { label: 'Word draft.docx', row: 1, start: 42, end: 57, sidebar: true };
    app._codexResponseMessages = vi.fn().mockResolvedValue([]);
    app._findCodexResponseUrl = vi.fn();
    app._findCodexResponseFile = vi.fn().mockReturnValue('/work/Word draft.docx');
    app._codexTerminalLinkLabel = vi.fn().mockReturnValue(sidebarClicked);
    app._openResponseFile = vi.fn();

    await app._openCodexTerminalResponseFile(
      fakeTerminal([]),
      'pane',
      { clientX: 40, clientY: 10 },
      sidebarClicked,
      () => true,
      vi.fn()
    );

    expect(app._findCodexResponseUrl).not.toHaveBeenCalled();
    expect(app._openResponseFile).toHaveBeenCalledWith('/work/Word draft.docx', 'pane');
  });

  it('reads a soft-wrapped underlined label across rows and guards cols and cap', () => {
    const app = loadHarness();
    const cols = 12;
    const rows = ['• Live Prote', 'ct deck     ', 'Next line   '];
    const wrapped = new Set([1]);
    const underlined = (r: number, c: number) => (r === 0 && c >= 2) || (r === 1 && c < 7);
    const terminal = {
      cols,
      buffer: {
        active: {
          viewportY: 0,
          length: rows.length,
          getLine: (r: number) =>
            rows[r] === undefined
              ? undefined
              : {
                  isWrapped: wrapped.has(r),
                  getCell: (c: number) => ({
                    getChars: () => rows[r][c] ?? ' ',
                    getWidth: () => 1,
                    isUnderline: () => underlined(r, c),
                  }),
                  translateToString: (_trim?: boolean, start = 0, end = cols) => rows[r].slice(start, end),
                },
        },
      },
    };
    app._clientPointToCell = (col: number, row: number) => ({ col, row });
    expect(app._codexTerminalLinkLabel(terminal, 4, 1)).toMatchObject({ label: 'Live Protect deck', row: 1 });
    expect(app._codexTerminalLinkLabel(terminal, 2, 2)).toMatchObject({ label: 'Live Protect deck', row: 2 });
    // Stopping at a non-wrapped row boundary
    wrapped.delete(1);
    expect(app._codexTerminalLinkLabel(terminal, 4, 1)).toMatchObject({ label: 'Live Prote', row: 1 });
    // Guard cols = 0
    expect(app._codexTerminalLinkLabel({ ...terminal, cols: 0 }, 4, 1)).toBeNull();
    // Respect 240-cell cap
    const longCols = 250;
    const longLine = 'x'.repeat(longCols);
    const longTerminal = {
      cols: longCols,
      buffer: {
        active: {
          viewportY: 0,
          length: 1,
          getLine: () => ({
            isWrapped: false,
            getCell: () => ({ getChars: () => 'x', getWidth: () => 1, isUnderline: () => true }),
            translateToString: (_trim?: boolean, start = 0, end = longCols) => longLine.slice(start, end),
          }),
        },
      },
    };
    expect(app._codexTerminalLinkLabel(longTerminal, 4, 1)).toBeNull();
  });

  it('gates _tryCodexTerminalLabel behind codexFilePreviewsEnabled and transcript capability', () => {
    const app = loadHarness();
    const terminal = fakeTerminal([]);
    app._codexTerminalLinkLabel = vi.fn().mockReturnValue(clicked);
    app._openCodexTerminalResponseFile = vi.fn().mockResolvedValue(undefined);

    app._codexFilePreviewsEnabled = () => false;
    app._supportsCodexResponseFiles = () => true;
    expect(app._tryCodexTerminalLabel(terminal, 'pane', { clientX: 4, clientY: 1 }, () => true, vi.fn())).toBe(false);

    app._codexFilePreviewsEnabled = () => true;
    app._supportsCodexResponseFiles = () => false;
    expect(app._tryCodexTerminalLabel(terminal, 'pane', { clientX: 4, clientY: 1 }, () => true, vi.fn())).toBe(false);

    expect(app._openCodexTerminalResponseFile).not.toHaveBeenCalled();
  });

  it('supersedes an in-flight label lookup when clicking plain text', () => {
    const app = loadHarness();
    const terminal = { ...fakeTerminal([]), hasSelection: () => false };
    app._codexFilePreviewsEnabled = () => true;
    app._supportsCodexResponseFiles = () => true;
    app._openCodexTerminalResponseFile = vi.fn().mockResolvedValue(undefined);

    app._codexTerminalLinkLabel = () => clicked;
    expect(app._tryCodexTerminalLabel(terminal, 'pane', { clientX: 4, clientY: 1 }, () => true, vi.fn())).toBe(true);
    const stillCurrent = app._openCodexTerminalResponseFile.mock.calls[0][4];
    expect(stillCurrent()).toBe(true);

    app._codexTerminalLinkLabel = () => null;
    expect(app._tryCodexTerminalLabel(terminal, 'pane', { clientX: 40, clientY: 2 }, () => true, vi.fn())).toBe(false);
    expect(stillCurrent()).toBe(false);
  });

  it('reads a wrapped double-width CJK label across 11 columns without the spacer cell', () => {
    const app = loadHarness();
    const cols = 11;
    // Mirror real xterm cells: col 10 on row 0 is an empty width-1 spacer before the wrapped wide glyph.
    const row0 = [
      { ch: '中', w: 2 },
      { ch: '', w: 0 },
      { ch: '文', w: 2 },
      { ch: '', w: 0 },
      { ch: '报', w: 2 },
      { ch: '', w: 0 },
      { ch: '告', w: 2 },
      { ch: '', w: 0 },
      { ch: '链', w: 2 },
      { ch: '', w: 0 },
      { ch: '', w: 1 },
    ];
    const row1 = [{ ch: '接', w: 2 }, { ch: '', w: 0 }, ...Array.from({ length: cols - 2 }, () => ({ ch: '', w: 1 }))];
    const grid = [row0, row1];
    const makeLine = (r: number) => ({
      isWrapped: r === 1,
      getCell: (c: number) => ({
        getChars: () => grid[r][c].ch,
        getWidth: () => grid[r][c].w,
        isUnderline: () => (r === 0 ? true : c < 2),
      }),
      translateToString: (_trim?: boolean, start = 0, end = cols) => {
        let out = '';
        for (let c = start; c < end; c++) {
          if (grid[r][c].w === 0) continue;
          out += grid[r][c].ch || ' ';
        }
        return out;
      },
    });
    const terminal = {
      cols,
      buffer: {
        active: {
          viewportY: 0,
          length: 2,
          getLine: (r: number) => (grid[r] ? makeLine(r) : undefined),
        },
      },
    };
    app._clientPointToCell = (col: number, row: number) => ({ col, row });
    expect(app._codexTerminalLinkLabel(terminal, 3, 1)).toMatchObject({ label: '中文报告链接', row: 1 });
    expect(app._codexTerminalLinkLabel(terminal, 1, 2)).toMatchObject({ label: '中文报告链接', row: 2 });
    // A genuine trailing space cell (chars === ' ') on a wrapped row is preserved.
    row0[10] = { ch: ' ', w: 1 };
    expect(app._codexTerminalLinkLabel(terminal, 3, 1)).toMatchObject({ label: '中文报告链 接', row: 1 });
  });

  it('does not forward an unresolved mobile label from local scrollback', () => {
    const app = loadHarness();
    app.terminal = fakeTerminal(['Old response']);
    app.terminal.buffer.active.baseY = 3;
    app.activeSessionId = 'pane';
    app._clientPointToCell = () => ({ col: 1, row: 1 });
    app._terminalLinkProvider = { provideLinks: (_row: number, callback: (links: Link[]) => void) => callback([]) };
    app._codexFilePreviewsEnabled = () => true;
    app._supportsCodexResponseFiles = () => true;
    app._shouldReportMouseToCli = () => true;
    app._tryCodexTerminalLabel = (
      _terminal: unknown,
      _session: string,
      _point: unknown,
      _isCurrent: unknown,
      fallback: () => void
    ) => {
      fallback();
      return true;
    };
    app._sendSyntheticSgrTap = vi.fn();
    app._focusMobileTerminalInput = vi.fn();

    expect(app._activateTerminalLinkAtPoint(10, 10)).toBe(true);
    expect(app._sendSyntheticSgrTap).not.toHaveBeenCalled();
    expect(app._focusMobileTerminalInput).toHaveBeenCalledTimes(1);
  });

  it('forwards an unresolved mobile label at the live bottom and restores focus', () => {
    const app = loadHarness();
    app.terminal = fakeTerminal(['Live response']);
    app.terminal.buffer.active.baseY = 0;
    app.terminal.buffer.active.viewportY = 0;
    app.activeSessionId = 'pane';
    app._clientPointToCell = () => ({ col: 1, row: 1 });
    app._terminalLinkProvider = { provideLinks: (_row: number, callback: (links: Link[]) => void) => callback([]) };
    app._codexFilePreviewsEnabled = () => true;
    app._supportsCodexResponseFiles = () => true;
    app._shouldReportMouseToCli = () => true;
    app._tryCodexTerminalLabel = (
      _terminal: unknown,
      _session: string,
      _point: unknown,
      _isCurrent: unknown,
      fallback: () => void
    ) => {
      fallback();
      return true;
    };
    app._sendSyntheticSgrTap = vi.fn();
    app._focusMobileTerminalInput = vi.fn();
    app._blurMobileTerminalInput = vi.fn();

    expect(app._activateTerminalLinkAtPoint(10, 10, { intent: 'content', startedWithTerminalFocus: false })).toBe(true);
    expect(app._sendSyntheticSgrTap).toHaveBeenCalledWith(10, 10);
    expect(app._focusMobileTerminalInput).toHaveBeenCalledTimes(1);
    expect(app._blurMobileTerminalInput).not.toHaveBeenCalled();

    // Tapping inert live content with the keyboard already up still forwards and blurs, matching _handleMobileTerminalTap.
    app._sendSyntheticSgrTap.mockClear();
    app._focusMobileTerminalInput.mockClear();
    expect(app._activateTerminalLinkAtPoint(10, 10, { intent: 'content', startedWithTerminalFocus: true })).toBe(true);
    expect(app._sendSyntheticSgrTap).toHaveBeenCalledWith(10, 10);
    expect(app._blurMobileTerminalInput).toHaveBeenCalledTimes(1);
    expect(app._focusMobileTerminalInput).not.toHaveBeenCalled();
  });

  it('passes tap intent and focus state from _handleMobileTerminalTap', () => {
    const app = loadHarness();
    app.terminal = fakeTerminal(['Live response']);
    app.terminal.buffer.active.baseY = 0;
    app.terminal.buffer.active.viewportY = 0;
    app.activeSessionId = 'pane';
    app._clientPointToCell = () => ({ col: 1, row: 1 });
    app._terminalLinkProvider = { provideLinks: (_row: number, callback: (links: Link[]) => void) => callback([]) };
    app._isActionableMobileTerminalTap = () => false;
    app._tapIsOnCaretLine = () => false;
    app._contentTouchStartBlurs = () => true;
    app._codexFilePreviewsEnabled = () => true;
    app._supportsCodexResponseFiles = () => true;
    app._shouldReportMouseToCli = () => true;
    app._tryCodexTerminalLabel = (
      _terminal: unknown,
      _session: string,
      _point: unknown,
      _isCurrent: unknown,
      fallback: () => void
    ) => {
      fallback();
      return true;
    };
    app._sendSyntheticSgrTap = vi.fn();
    app._focusMobileTerminalInput = vi.fn();
    app._blurMobileTerminalInput = vi.fn();

    expect(app._handleMobileTerminalTap({ clientX: 10, clientY: 10 }, false, 'content')).toBe('link');
    expect(app._sendSyntheticSgrTap).toHaveBeenCalledWith(10, 10);
    expect(app._focusMobileTerminalInput).toHaveBeenCalledTimes(1);
    expect(app._blurMobileTerminalInput).not.toHaveBeenCalled();
  });
});
