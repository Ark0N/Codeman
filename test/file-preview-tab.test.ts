/**
 * @fileoverview The file preview tab (`/file-preview`): a Markdown file opened in a
 * new tab from the file preview overlay renders there as it did in the overlay.
 *
 * "Open in new tab" used to point a Markdown file at its raw route, so the new tab
 * showed the source (or downloaded it) while the overlay showed it rendered. It now
 * opens `/file-preview?session=..&path=..` (plus `attachment=` or `folder=`+`name=`),
 * and app.js `_initFilePreviewPage()` boots only the preview overlay there. Pinned:
 *
 *  1. The tab reads the session through its ownership-checked route first, then the
 *     file through the SAME session-scoped route the overlay used for that source
 *     (file-content for a path, the attachment or folder raw route by id), and
 *     renders the same document as the overlay, byte for byte.
 *  2. A session the browser cannot read, or a link missing its session or path,
 *     is an error in the page, and no file route is asked.
 *  3. A page flagged `__CODEMAN_FILE_PREVIEW__` never runs the dashboard `init()`
 *     and never loads or writes back the browser-wide input queue.
 *  4. The preview cannot close in its own tab, so "Show folder" opens the folder
 *     grid over it and a file picked in the grid steps the grid aside. A tile asks
 *     before it replaces an unsaved edit, and Escape closes only the grid.
 *  5. A link to a host path opens there, and falls back to the repository's own
 *     folder of that name when the host has no such file, in one history entry.
 *
 * Runs the shipping app.js + panels-ui.js + vendored marked + DOMPurify in a `vm`
 * context over jsdom, like file-preview-markdown.test.ts.
 */

import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';

const PUBLIC = resolve(import.meta.dirname, '../src/web/public');
const publicFile = (name: string) => readFileSync(resolve(PUBLIC, name), 'utf8');

const dom = new JSDOM('<!DOCTYPE html><html><head><title>codeman:host</title></head><body></body></html>', {
  url: 'http://localhost/',
});
const { document } = dom.window;

function loadCommonJs<T>(name: string): T {
  const module = { exports: {} as unknown };
  // eslint-disable-next-line @typescript-eslint/no-implied-eval, no-new-func
  new Function('module', 'exports', publicFile(name))(module, module.exports);
  return module.exports as T;
}

const MARKDOWN = [
  '# Release notes',
  '',
  'See [the guide](guide/setup.md) and ![diagram](img/flow.png).',
  '',
  '| a | b |',
  '|---|---|',
  '| 1 | 2 |',
  '',
  '```js',
  'const x = 1;',
  '```',
  '',
].join('\n');

function response(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

interface Options {
  search?: string;
  session?: { status: number; body: unknown };
  preview?: boolean;
}

function loadShipping({ search = '', session, preview = false }: Options = {}) {
  const createDOMPurify = loadCommonJs<(win: unknown) => unknown>('vendor/dompurify.min.js');
  const { createMarkdownSanitizer } = loadCommonJs<{ createMarkdownSanitizer: (dp: unknown) => unknown }>(
    'sanitize-html.js'
  );
  const fetchMock = vi.fn(async (url: string) => {
    if (/^\/api\/sessions\/[^/?]+$/.test(url)) {
      const s = session ?? { status: 200, body: { id: 's1', workingDir: '/ws' } };
      return response(s.status, s.body);
    }
    if (url.includes('/file-content')) {
      return response(200, {
        success: true,
        data: { content: MARKDOWN, totalLines: 12, size: MARKDOWN.length, truncated: false, extension: 'md' },
      });
    }
    if (url.endsWith('/raw')) return response(200, MARKDOWN);
    return response(404, { success: false, error: 'Not found' });
  });
  const windowStub: Record<string, unknown> = {
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    sanitizeMarkdownHtml: createMarkdownSanitizer(createDOMPurify(dom.window)),
  };
  if (preview) windowStub.__CODEMAN_FILE_PREVIEW__ = true;
  const store = new Map<string, string>();
  const localStorage = {
    get length() {
      return store.size;
    },
    key: (i: number) => [...store.keys()][i] ?? null,
    getItem: (k: string) => store.get(k) ?? null,
    setItem: vi.fn((k: string, v: string) => store.set(k, v)),
    removeItem: (k: string) => store.delete(k),
  };
  const context = vm.createContext({
    console: { ...console, warn: vi.fn(), error: vi.fn(), log: vi.fn() },
    performance,
    setInterval: vi.fn(),
    clearInterval: vi.fn(),
    setTimeout,
    clearTimeout,
    requestAnimationFrame: vi.fn(),
    HTMLCanvasElement: class HTMLCanvasElement {},
    document,
    NodeFilter: dom.window.NodeFilter,
    localStorage,
    location: { search, pathname: '/file-preview', hash: '' },
    navigator: { sendBeacon: vi.fn(), userAgent: 'node', maxTouchPoints: 0 },
    crypto: { randomUUID: () => 'uuid-1' },
    window: windowStub,
    marked: loadCommonJs('vendor/marked.min.js'),
    MobileDetection: { init: vi.fn() },
    NotificationManager: class NotificationManager {},
    URL,
    URLSearchParams,
    confirm: () => true,
    fetch: fetchMock,
  });
  vm.runInContext(
    `${publicFile('constants.js')}\n${publicFile('app.js')}\n${publicFile('panels-ui.js')}\nglobalThis.__CodemanApp = CodemanApp;`,
    context,
    { filename: 'app.js' }
  );
  const CodemanApp = (context as { __CodemanApp: { prototype: Record<string, unknown> } }).__CodemanApp;
  // settings-ui.js is not loaded: the two appliers it owns are stubbed.
  CodemanApp.prototype.applySkin = vi.fn();
  CodemanApp.prototype.applyLocalization = vi.fn();
  document.documentElement.className = 'mobile-init';
  document.body.className = '';
  document.body.innerHTML = `
    <div id="filePreviewOverlay"></div><span id="filePreviewTitle"></span>
    <button id="filePreviewMdBtn" hidden></button>
    <button id="filePreviewLinesBtn" hidden></button>
    <button id="filePreviewWrapBtn" hidden></button>
    <button id="filePreviewEditBtn" hidden></button>
    <button id="filePreviewDetachBtn" hidden></button>
    <div id="filePreviewBody"></div><div id="filePreviewFooter"></div>`;
  return { CodemanApp, fetchMock, localStorage, context };
}

/** A page-mode app booted the way the constructor boots it. */
async function bootPage(options: Options) {
  const loaded = loadShipping(options);
  const app = Object.create(loaded.CodemanApp.prototype) as Record<string, any>;
  app.sessions = new Map();
  app._elemCache = {};
  app.$ = (id: string) => document.getElementById(id);
  app.filePreviewContent = '';
  app.isFilePreviewPage = true;
  await app._initFilePreviewPage();
  const urls = loaded.fetchMock.mock.calls.map((call) => call[0] as string);
  return { ...loaded, app, urls };
}

const body = () => document.getElementById('filePreviewBody')!;

describe('file preview tab', () => {
  it('reads the session first, then renders the workspace file through file-content', async () => {
    const { urls, app } = await bootPage({ search: '?session=s1&path=docs%2FNOTES.md' });

    expect(urls[0]).toBe('/api/sessions/s1');
    expect(urls[1]).toMatch(/^\/api\/sessions\/s1\/file-content\?path=docs%2FNOTES\.md&lines=\d+$/);
    expect(app.sessions.get('s1')?.workingDir).toBe('/ws');
    expect(document.getElementById('filePreviewOverlay')!.classList.contains('visible')).toBe(true);
    const doc = body().querySelector('.rv-text.file-preview-md[data-i18n-skip]')!;
    expect(doc.querySelector('h1')?.textContent).toBe('Release notes');
    expect(doc.querySelector('table')).not.toBeNull();
    expect(doc.textContent).not.toContain('# Release');
    // Relative refs resolve against the document's own folder, on the confined routes.
    expect(doc.querySelector('img')?.getAttribute('src')).toBe('/api/sessions/s1/file-raw?path=docs%2Fimg%2Fflow.png');
    const link = doc.querySelector('a.rv-path') as HTMLAnchorElement;
    expect(link.dataset.path).toBe('docs/guide/setup.md');
    expect(link.dataset.sessionId).toBe('s1');
    expect(document.title).toBe('NOTES.md');
    expect(document.documentElement.classList.contains('mobile-init')).toBe(false);
    expect(document.body.classList.contains('app-loaded')).toBe(true);
  });

  it('renders the same document the overlay renders', async () => {
    const { app } = await bootPage({ search: '?session=s1&path=docs%2FNOTES.md' });
    const inTab = body().innerHTML;

    app.isFilePreviewPage = false;
    body().innerHTML = '';
    await app.openFilePreview('docs/NOTES.md', 's1');

    expect(body().innerHTML).toBe(inTab);
  });

  it('reads an attachment and a folder file by id, as the overlay did', async () => {
    const att = await bootPage({ search: '?session=s1&path=%2Ftmp%2Fplan.md&attachment=att-1' });
    expect(att.urls).toEqual(['/api/sessions/s1', '/api/sessions/s1/attachments/att-1/raw']);
    expect(body().querySelector('.file-preview-md h1')?.textContent).toBe('Release notes');

    const folder = await bootPage({ search: '?session=s1&path=%2Fsrv%2Fd%2Fa.md&folder=f-9&name=a.md' });
    expect(folder.urls).toEqual(['/api/sessions/s1', '/api/sessions/s1/folders/f-9/files/a.md/raw']);
    expect(body().querySelector('.file-preview-md h1')?.textContent).toBe('Release notes');
  });

  it('shows the route refusal and asks no file route for a session it cannot read', async () => {
    const { urls } = await bootPage({
      search: '?session=other-users&path=README.md',
      session: { status: 404, body: { success: false, error: 'Session not found', errorCode: 'NOT_FOUND' } },
    });

    expect(urls).toEqual(['/api/sessions/other-users']);
    expect(body().textContent).toBe('Session not found');
    expect(document.getElementById('filePreviewOverlay')!.classList.contains('visible')).toBe(true);
  });

  it('says the link is incomplete, without a request, when session or path is missing', async () => {
    for (const search of ['', '?session=s1', '?path=README.md']) {
      const { urls } = await bootPage({ search });
      expect(urls, search).toEqual([]);
      expect(body().textContent, search).toBe('This preview link is incomplete.');
    }
  });
});

describe('file preview tab and the folder grid', () => {
  it('opens the folder grid over the preview instead of closing the only thing in the tab', async () => {
    const { app } = await bootPage({ search: '?session=s1&path=docs%2FNOTES.md' });
    app.openFolderGrid = vi.fn();
    app.closeFilePreview = vi.fn();
    app.filePreviewFolderTarget = { dir: '/ws/docs', sessionId: 's1' };

    app.openFolderOfPreview();
    expect(app.openFolderGrid).toHaveBeenCalledWith('/ws/docs', 's1');
    expect(app.closeFilePreview).not.toHaveBeenCalled();

    // The dashboard still closes the preview first, as before.
    app.isFilePreviewPage = false;
    app.openFolderOfPreview();
    expect(app.closeFilePreview).toHaveBeenCalledTimes(1);
  });

  it('steps the grid aside for a file opened from it, keeping its paging', async () => {
    const { app } = await bootPage({ search: '?session=s1&path=docs%2FNOTES.md' });
    const grid = document.createElement('div');
    grid.id = 'folderGridOverlay';
    grid.className = 'visible';
    document.body.append(grid);
    app.openFilePreview = vi.fn();
    app._updateFolderPreviewNav = vi.fn();
    app.folderGrid = {
      path: '/ws/docs',
      sessionId: 's1',
      folderId: 'f-1',
      files: [{ name: 'a.md', size: 3 }],
      index: null,
    };

    app._openFolderGridFile(0);
    expect(app.openFilePreview).toHaveBeenCalledWith('/ws/docs/a.md', 's1', null, {
      folderFile: { folderId: 'f-1', name: 'a.md' },
      size: 3,
    });
    expect(grid.classList.contains('visible')).toBe(false);
    expect(app.folderGrid.index).toBe(0);

    // The dashboard leaves the grid where it is (the preview opens over it).
    grid.classList.add('visible');
    app.isFilePreviewPage = false;
    app._openFolderGridFile(0);
    expect(grid.classList.contains('visible')).toBe(true);
  });

  it('keeps the folder target and Show folder button when the grid closes in a file preview tab', async () => {
    const { app } = await bootPage({ search: '?session=s1&path=docs%2FNOTES.md' });
    const grid = document.createElement('div');
    grid.id = 'folderGridOverlay';
    grid.className = 'visible';
    const gridBody = document.createElement('div');
    gridBody.id = 'folderGridBody';
    gridBody.innerHTML = '<div>tile</div>';
    const folderBtn = document.createElement('button');
    folderBtn.id = 'filePreviewFolderBtn';
    folderBtn.hidden = true;
    document.body.append(grid, gridBody, folderBtn);

    app.filePreviewFolderTarget = { dir: '/ws/docs', sessionId: 's1' };
    app.folderGrid = { path: '/ws/docs', sessionId: 's1', folderId: 'f-1', files: [], index: null };
    app.closeFolderGrid();
    expect(grid.classList.contains('visible')).toBe(false);
    expect(app.filePreviewFolderTarget).toEqual({ dir: '/ws/docs', sessionId: 's1' });
    expect(folderBtn.hidden).toBe(false);

    // On the dashboard closing the grid still clears the target.
    app.isFilePreviewPage = false;
    app.closeFolderGrid();
    expect(app.filePreviewFolderTarget).toBeNull();
    expect(folderBtn.hidden).toBe(true);
  });

  it('warns before unloading a file preview tab only while edits are dirty', async () => {
    const { app, context } = await bootPage({ search: '?session=s1&path=docs%2FNOTES.md' });
    const win = (
      context as {
        window: { addEventListener: ReturnType<typeof vi.fn>; removeEventListener: ReturnType<typeof vi.fn> };
      }
    ).window;
    const beforeUnloadCalls = () => win.addEventListener.mock.calls.filter(([type]) => type === 'beforeunload');
    expect(beforeUnloadCalls()).toHaveLength(0);

    const textarea = document.createElement('textarea');
    textarea.className = 'file-preview-editor';
    textarea.value = 'changed';
    body().replaceChildren(textarea);
    app.filePreviewEdit = { original: 'initial', dirty: false, saving: false };
    app._onFilePreviewEditInput();
    expect(beforeUnloadCalls()).toHaveLength(1);
    const beforeUnload = beforeUnloadCalls()[0]![1] as (ev: {
      preventDefault: () => void;
      returnValue?: boolean | string;
    }) => void;

    const dirtyEvent = { preventDefault: vi.fn(), returnValue: undefined as boolean | string | undefined };
    beforeUnload(dirtyEvent);
    expect(dirtyEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(dirtyEvent.returnValue).toBe(true);

    app._resetFilePreviewEdit();
    expect(win.removeEventListener).toHaveBeenCalledWith('beforeunload', beforeUnload);
  });
});

describe('unsaved edits under the folder grid of a file preview tab', () => {
  async function editUnderGrid() {
    const loaded = await bootPage({ search: '?session=s1&path=docs%2FNOTES.md' });
    const { app } = loaded;
    for (const id of [
      'folderGridOverlay',
      'folderGridTitle',
      'folderGridFolders',
      'folderGridBody',
      'folderGridFooter',
    ]) {
      const el = document.createElement('div');
      el.id = id;
      document.body.append(el);
    }
    const grid = document.getElementById('folderGridOverlay')!;
    app.formatFileSize = (n: number) => `${n} B`;
    app.folderGrid = {
      path: '/ws/docs',
      sessionId: 's1',
      folderId: 'f-1',
      folders: [],
      files: [{ name: 'b.md', size: 3, extension: 'md' }],
      index: null,
    };
    dom.window.HTMLElement.prototype.scrollIntoView = () => {};
    app._renderFolderGrid();
    grid.classList.add('visible');
    app._bindFolderGridKeys();
    app.openFilePreview = vi.fn();
    app.filePreviewEdit = { dirty: true };
    const confirmMock = vi.fn(() => false);
    (loaded.context as { confirm: unknown }).confirm = confirmMock;
    return { app, grid, confirmMock, tile: document.querySelector<HTMLElement>('.folder-grid-tile')! };
  }

  it('asks before a tile replaces an unsaved edit', async () => {
    const { app, confirmMock, tile } = await editUnderGrid();
    tile.click();
    expect(confirmMock).toHaveBeenCalledWith('Discard unsaved changes?');
    expect(app.openFilePreview).not.toHaveBeenCalled();

    confirmMock.mockReturnValue(true);
    tile.click();
    expect(app.openFilePreview).toHaveBeenCalledTimes(1);

    app.filePreviewEdit = { dirty: false };
    tile.click();
    expect(confirmMock).toHaveBeenCalledTimes(2);
    expect(app.openFilePreview).toHaveBeenCalledTimes(2);
  });

  it('closes the grid on Escape and leaves the editor, whose own keys stay untouched', async () => {
    const { app, grid, confirmMock } = await editUnderGrid();
    const press = (key: string) => {
      const ev = new dom.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      document.body.dispatchEvent(ev);
      return ev.defaultPrevented;
    };
    expect(press('ArrowRight')).toBe(false);
    expect(app.openFilePreview).not.toHaveBeenCalled();
    expect(press('Escape')).toBe(true);
    expect(grid.classList.contains('visible')).toBe(false);
    expect(app.filePreviewEdit).toEqual({ dirty: true });
    expect(confirmMock).not.toHaveBeenCalled();
    // With the grid gone, Escape belongs to the editor again.
    expect(press('Escape')).toBe(false);
  });
});

describe('host-absolute links in a file preview tab', () => {
  const click = (text: string) =>
    [...body().querySelectorAll<HTMLElement>('a.rv-path')]
      .find((a) => a.textContent === text)!
      .dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
  const heading = () => body().querySelector('h1')?.textContent;

  /** docs/NOTES.md links to /data/x.md; `host` and `workspace` say where that file exists. */
  async function openLinks({ host = false, workspace = false, registerStatus = 404 }) {
    const loaded = await bootPage({ search: '?session=s1&path=missing.md' });
    const { app, fetchMock } = loaded;
    fetchMock.mockImplementation((async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        return host
          ? response(200, { success: true, data: { attachmentId: 'att-1', size: 7 } })
          : response(registerStatus, { success: false, error: 'Attachment file not found' });
      }
      if (url.endsWith('/attachments/att-1/raw')) return response(200, '# Host file\n');
      const path = new URL(url, 'http://x').searchParams.get('path');
      const content =
        path === 'docs/NOTES.md'
          ? '# Notes\n\n[schema](/data/x.md) [ws](/ws/docs/y.md)\n'
          : path === 'data/x.md' && workspace
            ? '# Workspace file\n'
            : null;
      return content === null
        ? response(200, { success: false, error: 'File not found' })
        : response(200, { success: true, data: { content, totalLines: 1, size: content.length, extension: 'md' } });
    }) as never);
    app.filePreviewHistory = null;
    await app.openFilePreview('docs/NOTES.md', 's1');
    return app;
  }

  it('opens the host file when there is one', async () => {
    const app = await openLinks({ host: true, workspace: true });
    click('schema');
    await vi.waitFor(() => expect(heading()).toBe('Host file'));
    expect(app.filePreviewDetachUrl).toContain('attachment=att-1');
  });

  it("falls back to the repository's own folder on a 404, in the same history entry", async () => {
    const app = await openLinks({ workspace: true });
    click('schema');
    await vi.waitFor(() => expect(heading()).toBe('Workspace file'));
    const paths = () => app.filePreviewHistory.entries.map((e: { filePath: string }) => e.filePath);
    expect(paths()).toEqual(['docs/NOTES.md', 'data/x.md']);

    await app.stepFilePreviewHistory(-1);
    expect(heading()).toBe('Notes');
    await app.stepFilePreviewHistory(1);
    expect(heading()).toBe('Workspace file');
    expect(paths()).toEqual(['docs/NOTES.md', 'data/x.md']);
    expect(app.filePreviewHistory.index).toBe(1);
  });

  it('keeps the first answer when neither exists, and when the host path is refused', async () => {
    await openLinks({});
    click('schema');
    await vi.waitFor(() => expect(body().textContent).toBe('Attachment file not found'));
    expect(document.getElementById('filePreviewTitle')!.textContent).toBe('/data/x.md');

    await openLinks({ workspace: true, registerStatus: 403 });
    click('schema');
    await vi.waitFor(() => expect(body().textContent).toBe('Attachment file not found'));
  });

  it('does not reopen a preview closed while the host path was being looked up', async () => {
    const app = await openLinks({ workspace: true });
    click('schema');
    app.closeFilePreview();
    await new Promise((done) => setTimeout(done, 20));
    expect(document.getElementById('filePreviewOverlay')!.classList.contains('visible')).toBe(false);
  });

  it('carries no fallback for a path inside the workspace', async () => {
    await openLinks({});
    const links = [...body().querySelectorAll<HTMLElement>('a.rv-path')];
    expect(links.map((a) => [a.dataset.path, a.dataset.fallbackPath])).toEqual([
      ['/data/x.md', 'data/x.md'],
      ['/ws/docs/y.md', undefined],
    ]);
  });
});

describe('file preview tab boot', () => {
  it('runs only the preview bootstrap: no dashboard init and no input queue', () => {
    const { CodemanApp, localStorage, context } = loadShipping({ preview: true });
    const proto = CodemanApp.prototype;
    proto.init = vi.fn();
    proto._initFilePreviewPage = vi.fn();
    proto._loadReliableState = vi.fn();
    vm.runInContext('globalThis.__app = new CodemanApp();', context);

    expect(proto._initFilePreviewPage).toHaveBeenCalledTimes(1);
    expect(proto.init).not.toHaveBeenCalled();
    expect(proto._loadReliableState).not.toHaveBeenCalled();
    expect(localStorage.setItem).not.toHaveBeenCalledWith('codeman:pendingInput', expect.anything());
  });

  it('boots the dashboard as before when the page is not flagged', () => {
    const { CodemanApp, context } = loadShipping();
    const proto = CodemanApp.prototype;
    proto.init = vi.fn();
    proto._initFilePreviewPage = vi.fn();
    proto._loadReliableState = vi.fn();
    vm.runInContext('globalThis.__app = new CodemanApp();', context);

    expect(proto.init).toHaveBeenCalledTimes(1);
    expect(proto._loadReliableState).toHaveBeenCalledTimes(1);
    expect(proto._initFilePreviewPage).not.toHaveBeenCalled();
  });
});
