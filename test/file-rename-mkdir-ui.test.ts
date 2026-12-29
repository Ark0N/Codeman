/**
 * @fileoverview The Files panel's rename, new-folder and upload buttons, in the browser module.
 *
 * Same harness as test/file-delete-ui.test.ts, for the same reason: workspace names come from
 * agents and cloned repos, so the buttons must carry no inline handler (jsdom runs with
 * `runScripts: 'dangerously'`, so an inline one would really execute here) and must act on the
 * exact path of their row. The escaper is the real one from constants.js; panels-ui.js loads via
 * `vm`. Port: N/A.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { afterAll, describe, expect, it, vi } from 'vitest';

const PUBLIC = resolve(import.meta.dirname, '../src/web/public');
const PANELS = readFileSync(resolve(PUBLIC, 'panels-ui.js'), 'utf8');
const CONSTANTS = readFileSync(resolve(PUBLIC, 'constants.js'), 'utf8');
const STYLES = readFileSync(resolve(PUBLIC, 'styles.css'), 'utf8');

// The shipped escaper: its map, its pattern and the function, cut from constants.js.
const ESCAPE_START = CONSTANTS.indexOf('const _htmlEscapeMap');
const ESCAPE_END = CONSTANTS.indexOf('\n}\n', CONSTANTS.indexOf('function escapeHtml(')) + 3;
const ESCAPE_SRC = CONSTANTS.slice(ESCAPE_START, ESCAPE_END);

const HOSTILE = ["x'-alert(1)-'.txt", "it's.txt", 'a "b" <i>c</i> & d.txt', "');alert(2);('.txt"];
const SESSION = 'sess-1';

const dom = new JSDOM(
  `<div id="fileBrowserPanel" class="visible"></div>
   <input id="fileBrowserSearch">
   <div id="fileBrowserStatus"></div>
   <div id="fileBrowserTree"></div>
   <button id="fileBrowserUploadBtn" hidden></button>
   <button id="fileBrowserMkdirBtn"></button>`,
  { runScripts: 'dangerously' }
);
afterAll(() => dom.window.close());
const document = dom.window.document;
const win = dom.window as unknown as Record<string, unknown>;
const treeEl = () => document.getElementById('fileBrowserTree') as HTMLElement;

interface FakeResponse {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
}
const reply = (body: unknown, status = 200): FakeResponse => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

function loadPanel(
  options: {
    confirm?: (message: string) => boolean;
    prompt?: (message: string, value?: string) => string | null;
    fetch?: (url: string, init?: { method?: string; body?: string }) => Promise<FakeResponse>;
    session?: Record<string, unknown>;
    /** The merged app settings; the upload is opt-in (`filesPanelUploadEnabled`), on by default here. */
    settings?: Record<string, unknown>;
  } = {}
) {
  const CodemanApp = function CodemanApp(this: unknown) {} as unknown as new () => Record<string, any>;
  const context = vm.createContext({
    CodemanApp,
    console,
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    document: {
      getElementById: () => null,
      addEventListener: vi.fn(),
      // The upload's hidden file input is a real jsdom element.
      createElement: (tag: string) => document.createElement(tag),
      body: document.body,
    },
    FormData: dom.window.FormData,
    window: { addEventListener: vi.fn() },
    // The search debounce, collapsed so the re-run lands on the next turn.
    setTimeout: (fn: () => void) => setTimeout(fn, 0),
    clearTimeout,
    CodemanBase: { url: (p: string) => p },
    confirm: vi.fn(options.confirm ?? (() => true)),
    prompt: vi.fn(options.prompt ?? (() => null)),
    fetch: vi.fn(options.fetch ?? (async () => reply({ success: true, data: {} }))),
  });
  vm.runInContext(ESCAPE_SRC, context, { filename: 'constants.js (escapeHtml)' });
  vm.runInContext(PANELS, context, { filename: 'panels-ui.js' });

  const app = new CodemanApp();
  app.$ = (id: string) => document.getElementById(id);
  app.activeSessionId = SESSION;
  app.sessions = new Map([[SESSION, options.session ?? { id: SESSION }]]);
  app.fileBrowserExpandedDirs = new Set(['src']);
  app.fileBrowserShowHidden = false;
  app.getFileIcon = () => '';
  app.formatFileSize = () => '';
  app.openFilePreview = vi.fn();
  app.showToast = vi.fn();
  app.loadAppSettingsFromStorage = () => options.settings ?? { filesPanelUploadEnabled: true };
  // The sentinel the old inline handler reached: `app.deleteFileFromBrowser(...)` ran in the page.
  win.app = app;
  win.alert = vi.fn();
  return { app, context: context as Record<string, any> };
}

const fileNode = (name: string) => ({ name, path: `src/${name}`, type: 'file', size: 1, extension: 'txt' });
const treeEnvelope = (names: string[]) => ({
  success: true,
  data: {
    root: '/repo',
    tree: [{ name: 'src', path: 'src', type: 'directory', children: names.map(fileNode) }],
    totalFiles: names.length,
    totalDirectories: 1,
    truncated: false,
  },
});
const searchEnvelope = (names: string[]) => ({
  success: true,
  data: { mode: 'search', matches: names.map(fileNode), matchCount: names.length, truncated: false },
});

const rowFor = (path: string) =>
  [...treeEl().querySelectorAll<HTMLElement>('.file-tree-item')].find((row) => row.dataset.path === path);
const buttonFor = (path: string, kind: 'rename' | 'mkdir' | 'upload') =>
  rowFor(path)?.querySelector<HTMLButtonElement>(`.file-tree-${kind}`);

function renderTree(app: Record<string, any>, names: string[]) {
  app.fileBrowserData = app._validateFileBrowserTreeEnvelope(treeEnvelope(names));
  app.renderFileBrowserTree(SESSION);
}

function renderSearch(app: Record<string, any>, names: string[]) {
  app._renderFileBrowserSearchResults(names.map(fileNode), SESSION, { matchCount: names.length, truncated: false });
}

describe('Files panel rename and new-folder buttons: no inline handler, the exact path', () => {
  it.each([
    ['tree', renderTree],
    ['search results', renderSearch],
  ])('%s: a click acts on exactly the hostile path and runs nothing', (_label, render) => {
    const { app } = loadPanel();
    app.renameFileInBrowser = vi.fn();
    app.createFolderInFileBrowser = vi.fn();
    render(app, HOSTILE);

    for (const name of HOSTILE) {
      const button = buttonFor(`src/${name}`, 'rename');
      expect(button, name).toBeTruthy();
      expect(button!.getAttribute('onclick')).toBeNull();
      expect(button!.type).toBe('button');
      button!.click();
      expect(app.renameFileInBrowser).toHaveBeenLastCalledWith(SESSION, `src/${name}`);
      // A file row has no new-folder button.
      expect(buttonFor(`src/${name}`, 'mkdir')).toBeNull();
    }
    expect(app.renameFileInBrowser).toHaveBeenCalledTimes(HOSTILE.length);
    expect(win.alert).not.toHaveBeenCalled();
    expect(app.openFilePreview).not.toHaveBeenCalled();
  });

  it('offers rename and new folder on a folder row, bound to its path', () => {
    const { app } = loadPanel();
    app.renameFileInBrowser = vi.fn();
    app.createFolderInFileBrowser = vi.fn();
    app.toggleFileBrowserFolder = vi.fn();
    renderTree(app, ['a.txt']);

    buttonFor('src', 'mkdir')!.click();
    buttonFor('src', 'rename')!.click();

    expect(app.createFolderInFileBrowser).toHaveBeenCalledWith(SESSION, 'src');
    expect(app.renameFileInBrowser).toHaveBeenCalledWith(SESSION, 'src');
    // The clicks stay on the buttons: the folder does not toggle.
    expect(app.toggleFileBrowserFolder).not.toHaveBeenCalled();
  });

  it('labels the buttons with the escaped name, as text', () => {
    const { app } = loadPanel();
    renderTree(app, ['a "b" <i>c</i> & d.txt']);
    const button = buttonFor('src/a "b" <i>c</i> & d.txt', 'rename')!;
    expect(button.getAttribute('aria-label')).toBe('Rename a "b" <i>c</i> & d.txt');
    expect(rowFor('src/a "b" <i>c</i> & d.txt')!.querySelector('i')).toBeNull();
  });

  it.each([
    ['a remote (SSH) session', { id: SESSION, remote: { host: 'h' } }],
    ['an adopted session', { id: SESSION, adopt: { kind: 'local' } }],
  ])('offers none for %s, which the routes refuse', (_label, session) => {
    const { app } = loadPanel({ session });
    renderTree(app, ['a.txt']);
    expect(rowFor('src/a.txt')).toBeTruthy();
    expect(buttonFor('src/a.txt', 'rename')).toBeNull();
    expect(buttonFor('src', 'mkdir')).toBeNull();
    renderSearch(app, ['a.txt']);
    expect(buttonFor('src/a.txt', 'rename')).toBeNull();
  });
});

describe('renameFileInBrowser', () => {
  it('asks with the current name and sends nothing when the answer is cancel or unchanged', async () => {
    for (const answer of [null, "it's.txt"]) {
      const { app, context } = loadPanel({ prompt: () => answer });
      await app.renameFileInBrowser(SESSION, "src/it's.txt");
      expect(context.prompt).toHaveBeenCalledWith("Rename src/it's.txt to:", "it's.txt");
      expect(context.fetch).not.toHaveBeenCalled();
    }
  });

  it('sends one POST with the path and the new name as JSON, then reloads keeping the query', async () => {
    const path = "src/x'-alert(1)-' & #?.txt";
    const { app, context } = loadPanel({
      prompt: () => 'renamed.txt',
      fetch: async () => reply({ success: true, data: { path: 'src/renamed.txt' } }),
    });
    app._reloadFileBrowserKeepingQuery = vi.fn(async () => {});

    await app.renameFileInBrowser(SESSION, path);

    expect(context.fetch).toHaveBeenCalledTimes(1);
    const [url, init] = context.fetch.mock.calls[0];
    expect(url).toBe(`/api/sessions/${SESSION}/files/rename`);
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ path, name: 'renamed.txt' });
    expect(app.showToast).toHaveBeenCalledWith('Renamed to src/renamed.txt', 'success');
    expect(app._reloadFileBrowserKeepingQuery).toHaveBeenCalledTimes(1);
  });

  it('keeps a renamed folder expanded under its new name', async () => {
    const { app } = loadPanel({
      prompt: () => 'lib',
      fetch: async () => reply({ success: true, data: { path: 'lib' } }),
    });
    app._reloadFileBrowserKeepingQuery = vi.fn(async () => {});
    app.fileBrowserExpandedDirs = new Set(['src', 'src/a', 'srcx']);

    await app.renameFileInBrowser(SESSION, 'src');

    expect([...app.fileBrowserExpandedDirs].sort()).toEqual(['lib', 'lib/a', 'srcx']);
  });

  it('shows the server reason and reloads nothing when the rename is refused', async () => {
    const { app } = loadPanel({
      prompt: () => 'b.txt',
      fetch: async () => reply({ success: false, error: '"b.txt" already exists in this folder' }, 409),
    });
    app._reloadFileBrowserKeepingQuery = vi.fn(async () => {});

    await app.renameFileInBrowser(SESSION, 'a.txt');

    expect(app.showToast).toHaveBeenCalledWith('Rename failed: "b.txt" already exists in this folder', 'error');
    expect(app._reloadFileBrowserKeepingQuery).not.toHaveBeenCalled();
  });
});

describe('createFolderInFileBrowser', () => {
  const posted = (context: Record<string, any>) => JSON.parse(context.fetch.mock.calls[0][1].body);

  it('creates in the folder of the row, expands it and reloads', async () => {
    const { app, context } = loadPanel({
      prompt: () => 'utils',
      fetch: async () => reply({ success: true, data: { path: 'src/utils' } }),
    });
    app._reloadFileBrowserKeepingQuery = vi.fn(async () => {});
    app.fileBrowserExpandedDirs = new Set();

    await app.createFolderInFileBrowser(SESSION, 'src');

    expect(context.prompt).toHaveBeenCalledWith('New folder in src:', '');
    expect(context.fetch.mock.calls[0][0]).toBe(`/api/sessions/${SESSION}/files/mkdir`);
    expect(posted(context)).toEqual({ path: 'src', name: 'utils' });
    expect(app.fileBrowserExpandedDirs.has('src')).toBe(true);
    expect(app.showToast).toHaveBeenCalledWith('Folder created: src/utils', 'success');
    expect(app._reloadFileBrowserKeepingQuery).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['the session folder', '/repo', ''],
    ['a worktree inside it', '/repo/.claude/worktrees/x', '.claude/worktrees/x'],
    ['a worktree outside it', '/elsewhere/x', '/elsewhere/x'],
  ])('from the header, creates at the root of the listing: %s', async (_label, root, expected) => {
    const { app, context } = loadPanel({
      session: { id: SESSION, workingDir: '/repo' },
      prompt: () => 'docs',
      fetch: async () => reply({ success: true, data: { path: 'docs' } }),
    });
    app._reloadFileBrowserKeepingQuery = vi.fn(async () => {});
    app.fileBrowserData = { root, tree: [] };

    await app.createFolderInFileBrowser();

    expect(posted(context)).toEqual({ path: expected, name: 'docs' });
  });

  it('sends nothing on cancel, and nothing for a session the route refuses', async () => {
    const cancelled = loadPanel({ prompt: () => null });
    await cancelled.app.createFolderInFileBrowser(SESSION, 'src');
    expect(cancelled.context.fetch).not.toHaveBeenCalled();

    const remote = loadPanel({ session: { id: SESSION, remote: { host: 'h' } }, prompt: () => 'x' });
    await remote.app.createFolderInFileBrowser();
    expect(remote.context.prompt).not.toHaveBeenCalled();
    expect(remote.context.fetch).not.toHaveBeenCalled();
    expect(remote.app.showToast).toHaveBeenCalledWith(expect.stringMatching(/cannot be created/), 'error');
  });
});

describe('Files panel rename and new-folder buttons: touch screens', () => {
  it('keeps them visible where there is no hover', () => {
    const blocks = [...STYLES.matchAll(/@media \(hover: none\) \{([^{}]*\{[^{}]*\})\s*\}/g)].map((m) => m[1]);
    expect(blocks.some((block) => /\.file-tree-mkdir,\s*\.file-tree-rename,/.test(block))).toBe(true);
  });
});

describe('Files panel upload', () => {
  const file = (name: string, text = 'x') => new dom.window.File([text], name);

  it('offers an upload button on folder rows only, bound to the folder path, no inline handler', () => {
    const { app } = loadPanel();
    app.uploadFilesInFileBrowser = vi.fn();
    app.toggleFileBrowserFolder = vi.fn();
    renderTree(app, HOSTILE);

    const button = buttonFor('src', 'upload')!;
    expect(button.getAttribute('onclick')).toBeNull();
    expect(button.type).toBe('button');
    button.click();
    expect(app.uploadFilesInFileBrowser).toHaveBeenCalledWith(SESSION, 'src');
    expect(app.toggleFileBrowserFolder).not.toHaveBeenCalled();
    for (const name of HOSTILE) expect(buttonFor(`src/${name}`, 'upload')).toBeNull();
  });

  it('draws no upload button, on rows or in the header, while filesPanelUploadEnabled is off', () => {
    for (const settings of [{}, { filesPanelUploadEnabled: false }]) {
      const { app } = loadPanel({ settings });
      app.toggleFileBrowserFolder = vi.fn();
      renderTree(app, ['a.txt']);
      expect(buttonFor('src', 'upload')).toBeNull();
      expect(buttonFor('src', 'mkdir')).not.toBeNull();
      expect(document.getElementById('fileBrowserUploadBtn')!.hidden).toBe(true);
      renderSearch(app, ['a.txt']);
      expect(treeEl().querySelector('.file-tree-upload')).toBeNull();

      const before = document.querySelectorAll('input[type=file]').length;
      expect(app.uploadFilesInFileBrowser(SESSION, 'src')).toBeUndefined();
      expect(document.querySelectorAll('input[type=file]').length).toBe(before);
      expect(app.showToast).toHaveBeenCalledWith(expect.stringMatching(/Upload is off/), 'error');
    }
  });

  it('draws no pencil and no +, on rows or in the header, while filesPanelManageEnabled is off', async () => {
    const { app, context } = loadPanel({ settings: { filesPanelManageEnabled: false, filesPanelUploadEnabled: true } });
    app.toggleFileBrowserFolder = vi.fn();
    renderTree(app, ['a.txt']);
    expect(treeEl().querySelector('.file-tree-mkdir, .file-tree-rename')).toBeNull();
    expect(buttonFor('src', 'upload')).not.toBeNull();
    expect(document.getElementById('fileBrowserMkdirBtn')!.hidden).toBe(true);
    renderSearch(app, ['a.txt']);
    expect(treeEl().querySelector('.file-tree-mkdir, .file-tree-rename')).toBeNull();
    await app.createFolderInFileBrowser(SESSION, 'src');
    await app.renameFileInBrowser(SESSION, 'src/a.txt');
    expect(context.prompt).not.toHaveBeenCalled();
    expect(app.showToast).toHaveBeenCalledTimes(2);

    // An absent key means on.
    const on = loadPanel({ settings: {} }).app;
    on.toggleFileBrowserFolder = vi.fn();
    renderTree(on, ['a.txt']);
    expect(buttonFor('src', 'mkdir')).not.toBeNull();
    expect(buttonFor('src/a.txt', 'rename')).not.toBeNull();
    expect(document.getElementById('fileBrowserMkdirBtn')!.hidden).toBe(false);
  });

  it('shows the header button once the setting is on', () => {
    const { app } = loadPanel({ settings: { filesPanelUploadEnabled: true } });
    app.toggleFileBrowserFolder = vi.fn();
    document.getElementById('fileBrowserUploadBtn')!.hidden = true;
    renderTree(app, ['a.txt']);
    expect(document.getElementById('fileBrowserUploadBtn')!.hidden).toBe(false);
    expect(buttonFor('src', 'upload')).not.toBeNull();
  });

  it('stops at the first 429 and says once how many files were not sent', async () => {
    let calls = 0;
    const { app, context } = loadPanel({
      fetch: async () => {
        calls++;
        return calls === 1
          ? reply({ success: true, data: { path: 'a.png' } })
          : reply({ success: false, error: 'Too many file operations; wait a minute and try again' }, 429);
      },
    });
    app._reloadFileBrowserKeepingQuery = vi.fn(async () => {});

    const saved = await app._uploadFilesToFileBrowser(SESSION, '', [
      file('a.png'),
      file('b.md'),
      file('c.md'),
      file('d.md'),
    ]);

    expect(saved).toBe(1);
    expect(context.fetch).toHaveBeenCalledTimes(2);
    const errors = app.showToast.mock.calls.filter((c: unknown[]) => c[1] === 'error');
    expect(errors).toEqual([
      ['Too many file operations; 3 files were not sent. Wait a minute and try again.', 'error'],
    ]);
    expect(app.showToast).toHaveBeenCalledWith('Uploaded 1 file', 'success');
  });

  it('opens a picker that offers only the types the upload takes', () => {
    const { app } = loadPanel();
    // jsdom has no file dialog: stop the click so the input stays to be read.
    const click = vi.spyOn(dom.window.HTMLInputElement.prototype, 'click').mockImplementation(() => {});
    const before = document.querySelectorAll('input[type=file]').length;
    void app.uploadFilesInFileBrowser(SESSION, 'src');
    const inputs = document.querySelectorAll<HTMLInputElement>('input[type=file]');
    expect(inputs.length).toBe(before + 1);
    const input = inputs[inputs.length - 1];
    expect(click).toHaveBeenCalled();
    expect(input.multiple).toBe(true);
    const accept = input.accept.split(',');
    expect(accept).toEqual(expect.arrayContaining(['.png', '.heic', '.pdf', '.md', '.html']));
    for (const refused of ['image/*', 'video/*', '.svg', '.sh', '.mp4']) expect(accept).not.toContain(refused);
    input.dispatchEvent(new dom.window.Event('cancel'));
    click.mockRestore();
  });

  it('offers none for a remote session, and the header action asks for no file there', () => {
    const { app } = loadPanel({ session: { id: SESSION, remote: { host: 'h' } } });
    renderTree(app, ['a.txt']);
    expect(buttonFor('src', 'upload')).toBeNull();
    const before = document.querySelectorAll('input[type=file]').length;
    app.uploadFilesInFileBrowser();
    expect(document.querySelectorAll('input[type=file]').length).toBe(before);
    expect(app.showToast).toHaveBeenCalledWith(expect.stringMatching(/cannot be uploaded/), 'error');
  });

  it('sends one multipart POST per file, field "file", into the encoded folder, then reloads', async () => {
    const { app, context } = loadPanel({ fetch: async () => reply({ success: true, data: { path: 'x' } }) });
    app._reloadFileBrowserKeepingQuery = vi.fn(async () => {});
    app.fileBrowserExpandedDirs = new Set();
    const folder = "src/it's & #?";

    const saved = await app._uploadFilesToFileBrowser(SESSION, folder, [file('a.png'), file('b.md')]);

    expect(saved).toBe(2);
    expect(context.fetch).toHaveBeenCalledTimes(2);
    for (const [i, name] of ['a.png', 'b.md'].entries()) {
      const [url, init] = context.fetch.mock.calls[i];
      expect(url).toBe(`/api/sessions/${SESSION}/files/upload?path=${encodeURIComponent(folder)}`);
      expect(init.method).toBe('POST');
      expect([...init.body.keys()]).toEqual(['file']);
      expect(init.body.get('file').name).toBe(name);
    }
    expect(app.fileBrowserExpandedDirs.has(folder)).toBe(true);
    expect(app.showToast).toHaveBeenCalledWith('Uploaded 2 files', 'success');
    expect(app._reloadFileBrowserKeepingQuery).toHaveBeenCalledTimes(1);
  });

  it('names each refused file with the server reason and reloads nothing when none was saved', async () => {
    const { app } = loadPanel({
      fetch: async () => reply({ success: false, error: '"a.txt" already exists in this folder' }, 409),
    });
    app._reloadFileBrowserKeepingQuery = vi.fn(async () => {});

    expect(await app._uploadFilesToFileBrowser(SESSION, '', [file('a.txt')])).toBe(0);

    expect(app.showToast).toHaveBeenCalledWith('Upload failed: a.txt: "a.txt" already exists in this folder', 'error');
    expect(app._reloadFileBrowserKeepingQuery).not.toHaveBeenCalled();
  });

  it('from the header, uploads the picked files into the root of the listing', async () => {
    const { app, context } = loadPanel({
      session: { id: SESSION, workingDir: '/repo' },
      fetch: async () => reply({ success: true, data: { path: 'x' } }),
    });
    app._reloadFileBrowserKeepingQuery = vi.fn(async () => {});
    app.fileBrowserData = { root: '/repo/.claude/worktrees/x', tree: [] };

    const done = app.uploadFilesInFileBrowser();
    const input = [...document.querySelectorAll<HTMLInputElement>('input[type=file]')].pop()!;
    expect(input.multiple).toBe(true);
    Object.defineProperty(input, 'files', { value: [file('n.txt')] });
    input.dispatchEvent(new dom.window.Event('change'));
    expect(await done).toBe(1);

    expect(context.fetch.mock.calls[0][0]).toBe(
      `/api/sessions/${SESSION}/files/upload?path=${encodeURIComponent('.claude/worktrees/x')}`
    );
    expect(input.isConnected).toBe(false);
  });
});

describe('Files panel upload button: touch screens', () => {
  it('stays visible where there is no hover', () => {
    const blocks = [...STYLES.matchAll(/@media \(hover: none\) \{([^{}]*\{[^{}]*\})\s*\}/g)].map((m) => m[1]);
    expect(blocks.some((block) => /\.file-tree-upload,\s*\.file-tree-mkdir,/.test(block))).toBe(true);
  });
});
