/**
 * @fileoverview File preview Escape stepping and unsaved-edit unload guard.
 *
 *  1. With app.js's global Escape listener and panels-ui.js's folder-grid listener
 *     both registered in capture phase on document, one Escape inside a docked
 *     preview closes only the preview and leaves the folder grid open; the next
 *     Escape closes the grid.
 *  2. Cancelling the unsaved-edits prompt inside a docked preview keeps both the
 *     preview and the grid open; another layer consuming Escape still lets the
 *     grid close on the same key.
 *  3. Leaving the page asks while a preview editor holds unsaved text, across
 *     dashboard, preview tab and pop-out windows. The beforeunload listener is
 *     attached only while dirty so clean pages stay eligible for bfcache, and a
 *     pop-out window that stays re-announces detached to the dashboard.
 *
 * Runs the shipping constants.js + app.js + panels-ui.js in a vm over the
 * shipping index.html markup (jsdom).
 */

import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';

const PUBLIC = resolve(import.meta.dirname, '../src/web/public');
const readPublic = (name: string) => readFileSync(resolve(PUBLIC, name), 'utf8');
const indexHtml = readPublic('index.html');
const constantsSrc = readPublic('constants.js');
const appSrc = readPublic('app.js');
const panelsSrc = readPublic('panels-ui.js');

const FILES: Record<string, string> = {
  'docs/a.md': '# Alpha\n\nBody.\n',
  'docs/b.md': '# Beta\n',
};

const LISTING = {
  folderId: 'fld_1',
  path: '/srv/repo/docs',
  files: [
    { name: 'a.md', extension: 'md', attachmentType: 'text', size: FILES['docs/a.md'].length, mtimeMs: 2 },
    { name: 'b.md', extension: 'md', attachmentType: 'text', size: FILES['docs/b.md'].length, mtimeMs: 1 },
  ],
  folders: [],
  truncated: false,
};

let dom: JSDOM;
let confirmMock: ReturnType<typeof vi.fn>;

function jsonResponse(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

function loadApp(standalone = false) {
  dom = new JSDOM(indexHtml, { url: 'http://localhost/' });
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  dom.window.matchMedia = () =>
    ({
      matches: true,
      media: '',
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
      onchange: null,
      dispatchEvent: () => false,
    }) as MediaQueryList;
  confirmMock = vi.fn(() => false);

  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/sessions/s1/folders' && init?.method === 'POST') {
      return jsonResponse(200, { success: true, data: LISTING });
    }
    if (url.includes('/folders/fld_1/files/') && url.endsWith('/raw')) {
      const name = url.split('/').at(-2)!;
      const content = FILES[`docs/${name}`] ?? '';
      return jsonResponse(200, content);
    }
    if (url.includes('/file-content')) {
      const parsed = new URL(url, 'http://localhost');
      const path = parsed.searchParams.get('path') || '';
      const content = FILES[path];
      if (content === undefined) {
        return jsonResponse(404, { success: false, error: 'File not found' });
      }
      return jsonResponse(200, {
        success: true,
        data: {
          content,
          totalLines: content.split('\n').length,
          size: content.length,
          truncated: false,
          extension: 'md',
          editable: true,
          hash: 'h1',
          eol: 'lf',
        },
      });
    }
    return jsonResponse(404, { success: false, error: 'Not found' });
  });

  const store = new Map<string, string>();
  const localStorage = {
    get length() {
      return store.size;
    },
    key: (i: number) => [...store.keys()][i] ?? null,
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
  };

  const context = vm.createContext({
    console: { ...console, warn: vi.fn(), error: vi.fn(), log: vi.fn() },
    performance,
    setInterval: vi.fn(),
    clearInterval: vi.fn(),
    setTimeout,
    clearTimeout,
    requestAnimationFrame: vi.fn(),
    HTMLCanvasElement: dom.window.HTMLCanvasElement,
    document: dom.window.document,
    NodeFilter: dom.window.NodeFilter,
    localStorage,
    location: { search: '', pathname: standalone ? '/file-preview' : '/', hash: '' },
    navigator: { sendBeacon: vi.fn(), userAgent: 'node', maxTouchPoints: 0 },
    crypto: { randomUUID: () => 'uuid-1' },
    window: dom.window,
    MobileDetection: { init: vi.fn() },
    NotificationManager: class NotificationManager {},
    URL,
    URLSearchParams,
    confirm: confirmMock,
    fetch: fetchMock,
  });

  const origDocAdd = dom.window.document.addEventListener.bind(dom.window.document);
  dom.window.document.addEventListener = ((type: string, listener: any, options?: any) => {
    if (type === 'DOMContentLoaded') return;
    return origDocAdd(type, listener, options);
  }) as typeof dom.window.document.addEventListener;
  vm.runInContext(`${constantsSrc}\n${appSrc}\n${panelsSrc}\nglobalThis.__CodemanApp = CodemanApp;`, context, {
    filename: 'app.js',
  });
  dom.window.document.addEventListener = origDocAdd;

  const CodemanApp = (context as { __CodemanApp: { prototype: Record<string, unknown> } }).__CodemanApp;
  const app = Object.create(CodemanApp.prototype) as Record<string, any>;
  app.sessions = new Map([['s1', { id: 's1', workingDir: '/srv/repo' }]]);
  app.activeSessionId = 's1';
  app._elemCache = {};
  app.$ = (id: string) => dom.window.document.getElementById(id);
  app.filePreviewContent = '';
  app.isFilePreviewPage = standalone;
  app.showToast = vi.fn();
  app.formatFileSize = (n: number) => `${n} B`;
  app.terminal = { focus: vi.fn() };
  app._codexFilePreviewsEnabled = () => true;
  app._isSessionSidebarOverlay = () => false;
  app._isFilePreviewOpen = () => !!app.$('filePreviewOverlay')?.classList.contains('visible');
  for (const name of [
    'setupColorPicker',
    'closeAllPanels',
    'closeHelp',
    'closeShortcutOverlay',
    'closeSessionManager',
  ]) {
    app[name] = vi.fn();
  }
  return { app, window: dom.window, document: dom.window.document };
}

const flush = () => new Promise((r) => setTimeout(r, 0));
const visible = (id: string) => !!dom.window.document.getElementById(id)?.classList.contains('visible');
const editor = () => dom.window.document.querySelector<HTMLTextAreaElement>('textarea.file-preview-editor');
const pressEscape = (target: EventTarget = dom.window.document.body) =>
  target.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));

async function editWithDraft(app: Record<string, any>) {
  await app.openFilePreview('docs/a.md', 's1');
  await app.enterFilePreviewEdit();
  const textarea = editor()!;
  textarea.value = 'DRAFT';
  textarea.dispatchEvent(new dom.window.Event('input'));
}

describe('Escape stepping between a docked preview and the folder grid', () => {
  async function dockedPreviewOverGrid() {
    const ctx = loadApp(false);
    const { app, document } = ctx;
    app.setupEventListeners();
    await app.openFolderGrid('/srv/repo/docs', 's1');
    const tile = Array.from(document.querySelectorAll<HTMLElement>('.folder-grid-tile')).find((t) =>
      t.textContent?.includes('b.md')
    )!;
    tile.click();
    await flush();
    app.toggleFilePreviewDock();
    expect(visible('filePreviewOverlay')).toBe(true);
    expect(visible('folderGridOverlay')).toBe(true);
    expect(app._isFilePreviewDocked()).toBe(true);
    return ctx;
  }

  it('closes only the docked preview on the first Escape and the grid on the second', async () => {
    const { app, document } = await dockedPreviewOverGrid();
    const inside = document.getElementById('filePreviewCloseBtn')!;

    pressEscape(inside);
    expect(visible('filePreviewOverlay')).toBe(false);
    expect(visible('folderGridOverlay')).toBe(true);
    expect(app.closeAllPanels).not.toHaveBeenCalled();

    pressEscape(document.body);
    expect(visible('folderGridOverlay')).toBe(false);
    expect(app.closeAllPanels).toHaveBeenCalledTimes(1);
  });

  it('keeps both open when cancelling the unsaved-edits prompt in a docked preview', async () => {
    const { app } = loadApp(false);
    app.setupEventListeners();
    await app.openFolderGrid('/srv/repo/docs', 's1');
    await app.openFilePreview('docs/a.md', 's1', null, { dock: true });
    expect(visible('filePreviewOverlay')).toBe(true);
    expect(visible('folderGridOverlay')).toBe(true);
    expect(app._isFilePreviewDocked()).toBe(true);

    await app.enterFilePreviewEdit();
    const textarea = editor()!;
    textarea.value = 'DRAFT';
    textarea.dispatchEvent(new dom.window.Event('input'));
    confirmMock.mockReturnValue(false);

    pressEscape(textarea);
    expect(confirmMock).toHaveBeenCalledWith('Discard unsaved changes?');
    expect(visible('filePreviewOverlay')).toBe(true);
    expect(visible('folderGridOverlay')).toBe(true);
    expect(app.closeAllPanels).not.toHaveBeenCalled();
  });

  it('opens a tile of a grid over a docked preview above the grid, not under it', async () => {
    const { app, document } = loadApp(false);
    app.setupEventListeners();
    await app.openFilePreview('docs/a.md', 's1', null, { dock: true });
    await app.openFolderGrid('/srv/repo/docs', 's1');
    expect(app._isFilePreviewDocked()).toBe(true);

    document.querySelectorAll<HTMLElement>('.folder-grid-tile')[1]!.click();
    await flush();
    expect(document.getElementById('filePreviewTitle')!.textContent).toContain('b.md');
    expect(document.getElementById('filePreviewOverlay')!.classList.contains('is-docked')).toBe(false);

    pressEscape();
    expect(visible('filePreviewOverlay')).toBe(false);
    expect(visible('folderGridOverlay')).toBe(true);
  });

  it('still lets the grid close when another layer consumes Escape', async () => {
    const { app, document } = await dockedPreviewOverGrid();
    pressEscape(document.getElementById('filePreviewCloseBtn')!);
    expect(visible('filePreviewOverlay')).toBe(false);
    expect(visible('folderGridOverlay')).toBe(true);

    app._tabGroupMenu = {};
    app._tabGroupMenuKeydown = vi.fn((ev: Event) => {
      ev.preventDefault();
    });
    pressEscape(document.body);
    expect(app._tabGroupMenuKeydown).toHaveBeenCalledTimes(1);
    expect(visible('folderGridOverlay')).toBe(false);
  });
});

describe('leaving the page with unsaved text', () => {
  const leave = () => {
    const ev = new dom.window.Event('beforeunload', { cancelable: true });
    dom.window.dispatchEvent(ev);
    return ev.defaultPrevented ? 'asks' : 'leaves';
  };
  const type = (text: string) => {
    editor()!.value = text;
    editor()!.dispatchEvent(new dom.window.Event('input'));
  };

  it.each([
    ['dashboard', false],
    ['preview tab', true],
  ])('asks on the %s only while the text is dirty', async (_name, standalone) => {
    const { app } = loadApp(standalone);
    await app.openFilePreview('docs/a.md', 's1');
    expect(leave()).toBe('leaves');
    await app.enterFilePreviewEdit();
    expect(leave()).toBe('leaves');
    type('DRAFT');
    expect(leave()).toBe('asks');
    type(FILES['docs/a.md']!);
    expect(leave()).toBe('leaves');
    type('DRAFT');
    confirmMock.mockReturnValue(true);
    app.cancelFilePreviewEdit();
    await flush();
    expect(leave()).toBe('leaves');
  });

  it('holds no beforeunload listener without unsaved text', async () => {
    const { app, window: win } = loadApp(false);
    const held = new Set<unknown>();
    const { addEventListener, removeEventListener } = win;
    vi.spyOn(win, 'addEventListener').mockImplementation((...args: any[]) => {
      if (args[0] === 'beforeunload') held.add(args[1]);
      return (addEventListener as any).apply(win, args);
    });
    vi.spyOn(win, 'removeEventListener').mockImplementation((...args: any[]) => {
      if (args[0] === 'beforeunload') held.delete(args[1]);
      return (removeEventListener as any).apply(win, args);
    });

    await editWithDraft(app);
    expect(held.size).toBe(1);
    editor()!.value = 'DRAFT 2';
    editor()!.dispatchEvent(new win.Event('input'));
    expect(held.size).toBe(1);
    confirmMock.mockReturnValue(true);
    app.closeFilePreview();
    expect(held.size).toBe(0);
  });

  it('a pop-out that stays takes its session back from the dashboard', async () => {
    const { app } = loadApp(false);
    const calls: string[] = [];
    Object.assign(app, {
      isSoloWindow: true,
      soloSessionId: 's1',
      _postWindowMessage: vi.fn(() => calls.push('detached')),
      sendResize: vi.fn(async () => calls.push('resize')),
    });
    await editWithDraft(app);
    expect(leave()).toBe('asks');
    await flush();
    expect(app._postWindowMessage).toHaveBeenCalledWith({ type: 'detached', id: 's1' });
    // The dashboard may have redocked and resized the pane while the prompt was open.
    expect(app.sendResize).toHaveBeenCalledWith('s1', { force: true });
    expect(calls).toEqual(['detached', 'resize']);
  });

  it('a released pop-out that stays keeps its draft within reach of the "Session moved" overlay', async () => {
    const { app, document } = loadApp(false);
    Object.assign(app, {
      isSoloWindow: true,
      soloSessionId: 's1',
      _postWindowMessage: vi.fn(),
      _closeSoloWindow: vi.fn(),
    });
    await editWithDraft(app);
    app.toggleFilePreviewDock();
    expect(app._isFilePreviewDocked()).toBe(true);

    app._releaseSoloWindow();
    await vi.waitFor(() => expect(document.querySelector('.solo-gone-overlay')).not.toBeNull());

    expect(app._isFilePreviewDocked()).toBe(false);
    expect(visible('filePreviewOverlay')).toBe(true);
    expect(editor()!.value).toBe('DRAFT');
    app.toggleFilePreviewDock();
    expect(app._isFilePreviewDocked()).toBe(false);
  });

  it('a released pop-out does not re-announce detached', async () => {
    const { app } = loadApp(false);
    Object.assign(app, {
      isSoloWindow: true,
      soloSessionId: 's1',
      _soloReleased: true,
      _postWindowMessage: vi.fn(),
      sendResize: vi.fn(),
    });
    await editWithDraft(app);
    expect(leave()).toBe('asks');
    await flush();
    expect(app._postWindowMessage).not.toHaveBeenCalled();
    expect(app.sendResize).not.toHaveBeenCalled();
  });
});
