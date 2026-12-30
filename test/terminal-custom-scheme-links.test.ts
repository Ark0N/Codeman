import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const read = (name: string) => readFileSync(resolve(import.meta.dirname, '../src/web/public', name), 'utf8');
const source = `${read('constants.js')}\n${read('terminal-ui.js')}`;
type Link = { text: string; activate(event: unknown, text: string): void };
type LinkProvider = { provideLinks(row: number, callback: (links?: Link[]) => void): void };

function harness(lines: string[], customLinkSchemes = ['evernote', 'my.app+v2']) {
  const assign = vi.fn();
  const open = vi.fn();
  const confirm = vi.fn(() => true);
  const context = vm.createContext({
    URL,
    console: { ...console, debug: vi.fn(), log: vi.fn() },
    CodemanApp: class CodemanApp {},
    document: { addEventListener: vi.fn() },
    window: { addEventListener: vi.fn(), location: { assign }, open, confirm },
  });
  vm.runInContext(`${source}\nglobalThis.terminalApp = new CodemanApp();`, context);
  const app = context.terminalApp as {
    terminal: unknown;
    loadAppSettingsFromStorage(): unknown;
    registerFilePathLinkProvider(): LinkProvider;
    _terminalOsc8LinkHandler(): Pick<Link, 'activate'> & { allowNonHttpProtocols: boolean };
    _handleTerminalLink(text: string): void;
  };
  const settings = { customLinkSchemes };
  app.loadAppSettingsFromStorage = () => settings;
  app.terminal = {
    cols: 100,
    registerLinkProvider: vi.fn(),
    buffer: {
      active: {
        length: lines.length,
        getLine: (index: number) =>
          index >= 0 && index < lines.length ? { isWrapped: false, translateToString: () => lines[index] } : undefined,
      },
    },
  };
  const provider = app.registerFilePathLinkProvider();
  const provide = (row: number) => {
    let links: Link[] | undefined;
    provider.provideLinks(row, (value) => {
      links = value;
    });
    return links ?? [];
  };
  return { app, assign, open, confirm, provide, settings };
}

describe('terminal desktop links', () => {
  it('opens a wrapped URL from either row without opening a new tab or exposing path fragments', () => {
    const note = 'evernote:///view/example/notes.md';
    const { assign, open, provide, settings } = harness(['  evernote:///view/example/', '  notes.md']);
    for (const row of [1, 2]) {
      const links = provide(row);
      expect(links.map((link) => link.text)).toEqual([note, note]);
      links[row - 1].activate(null, note);
    }
    expect(assign.mock.calls).toEqual([[note], [note]]);
    expect(open).not.toHaveBeenCalled();
    settings.customLinkSchemes = [];
    expect(provide(1).some((link) => link.text === note)).toBe(false);
  });

  it('confirms allowed OSC 8 destinations and honors cancellation', () => {
    const { app, assign, confirm, open, settings } = harness([]);
    const handler = app._terminalOsc8LinkHandler();
    expect(handler.allowNonHttpProtocols).toBe(true);
    const uri = 'my.app+v2://open/file';
    handler.activate(null, uri);
    expect(confirm).toHaveBeenCalledWith(`Open this link?\n\n${uri}`);
    expect(assign).toHaveBeenCalledWith(uri);
    confirm.mockReturnValue(false);
    handler.activate(null, uri);
    expect(assign).toHaveBeenCalledTimes(1);
    expect(open).not.toHaveBeenCalled();
    settings.customLinkSchemes = [];
    expect(handler.allowNonHttpProtocols).toBe(false);
    handler.activate(null, uri);
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  it('rejects credentials, controls, malformed destinations and unconfigured schemes before OS handoff', () => {
    const { app, assign, confirm, open } = harness([]);
    const handler = app._terminalOsc8LinkHandler();
    for (const link of [
      'evernote://open/a\tb',
      'evernote://open/a\u007fb',
      'evernote://alice:secret@host/note',
      'evernote://alice@host/note',
      'evernote://@host/note',
      'evernote://',
      'evernote:///',
      'evernote:////note',
      'https:///bad',
      'obsidian://open/file',
      'file:///tmp/note',
      'javascript:alert(1)',
      'data:text/plain,no',
    ]) {
      app._handleTerminalLink(link);
      handler.activate(null, link);
      expect(assign, link).not.toHaveBeenCalled();
      expect(open, link).not.toHaveBeenCalled();
      expect(confirm, link).not.toHaveBeenCalled();
    }
  });
});
