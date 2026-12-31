/**
 * @fileoverview File Viewer text view: rendered markdown plus Lines/Wrap toggles.
 *
 * Clicking a `.md` in the Files panel showed wrapped source with no way to see
 * it rendered, although the Response Viewer's marked + DOMPurify pipeline
 * (`_renderMarkdown`) was already on the page. The viewer now renders markdown
 * through that same pipeline, with an MD toggle back to source, and the
 * plain-text view gained Lines and Wrap toggles. Pinned here:
 *
 *  1. `.md` renders into `.rv-text.file-preview-md[data-i18n-skip]` while the
 *     pref is on and into a `<pre>` of per-line spans while it is off; the MD
 *     toggle re-renders WITHOUT a second fetch and persists per device.
 *  2. Relative image refs are rebased onto the workspace-confined file-raw
 *     route under the document's directory and a failed load degrades to alt
 *     text; relative links become `a.rv-path` for the Response Viewer delegate
 *     and lose the `target` marked gave them, while fragment and http(s) links
 *     stay untouched.
 *  3. Markdown fetches the route's line ceiling; other text keeps 500.
 *  4. Lines/Wrap flip classes on the <pre> and persist, and the text the <pre>
 *     holds is byte-identical to the file; every toggle is hidden for an image
 *     and while editing.
 *  5. `FILE_PREVIEW_EXTENSIONS` gained avif/ico, and `md`/`markdown` (owner
 *     decision 2026-10-13: a markdown path clicked in the terminal opens this
 *     rendered view, not the streaming log viewer), while other in-workspace
 *     text keeps the tail viewer (see architecture-invariants).
 *  6. A preview opened by attachment id under a bare file name has no
 *     directory to resolve against, so its relative images degrade to alt text
 *     and its relative links to plain text instead of landing on the workspace
 *     root's files; an absolute-path attachment keeps resolving.
 *  7. A file renders without chat line breaks (`breaks: false`): a paragraph
 *     hard-wrapped in the source is one paragraph, while the Response Viewer
 *     keeps a <br> per newline.
 *
 * Loaded via `vm` with a jsdom document injected (the technique from
 * response-viewer-file-links.test.ts): constants.js + panels-ui.js only, with
 * the app.js markdown pipeline stubbed to a fixed fragment, except for rule 7,
 * which runs the shipping app.js + vendored marked + DOMPurify end to end.
 */

import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';

const PUBLIC = resolve(import.meta.dirname, '../src/web/public');
const publicFile = (name: string) => readFileSync(resolve(PUBLIC, name), 'utf8');
const constantsJs = publicFile('constants.js');
const panelsJs = publicFile('panels-ui.js');

// A real origin: vitest's equality walker reaches the window through a node's
// ownerDocument, and jsdom's localStorage getter throws on an opaque one.
const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', { url: 'http://localhost/' });
const { document } = dom.window;

/** What the stubbed `_renderMarkdown` hands back: every ref shape the rebase pass must classify. */
const MARKDOWN_HTML =
  '<h1>Title</h1><p>x</p>' +
  '<img src="img/a.png#gh-dark-mode-only" alt="Alt A">' +
  '<img src="https://cdn.example.com/r.png" alt="remote">' +
  '<a href="guide/x.md#sec" target="_blank" rel="noopener noreferrer">x</a>' +
  '<a href="../CHANGELOG.md" target="_blank" rel="noopener noreferrer">up</a>' +
  '<a href="#top">t</a>' +
  '<a href="https://e.com" target="_blank" rel="noopener noreferrer">e</a>' +
  // marked percent-encodes destinations; a query rides along on GitHub-style refs.
  '<img src="my%20image.png" alt="space">' +
  '<img src="raw.png?raw=true" alt="raw">' +
  '<img src="bad%zz.png" alt="bad">' +
  '<img src="/assets/root.png" alt="root">' +
  '<img src="//cdn.example.com/p.png" alt="protorel">' +
  '<a href="%E5%9B%BE%E7%89%87/%E6%88%AA%E5%9B%BE.md" target="_blank" rel="noopener noreferrer">cjk</a>' +
  '<a href="/docs/root.md" target="_blank" rel="noopener noreferrer">rootlink</a>';

const MD_CONTENT = '# Title\n\nx\n';
const TXT_CONTENT = 'one\n\n  three\tfour\n';

function jsonResponse(body: unknown) {
  return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
}

/** Answer file-content like the route does: text as JSON, an image as metadata. */
function fetchStub(url: string) {
  // An attachment's by-id raw route answers the bytes themselves.
  if (url.includes('/attachments/')) return { ok: true, status: 200, text: async () => MD_CONTENT };
  const path = decodeURIComponent(new URL(url, 'http://x').searchParams.get('path') || '');
  const ext = path.split('.').pop() || '';
  if (ext === 'png') {
    return jsonResponse({
      success: true,
      data: { type: 'image', url: `/file-raw?path=${path}`, size: 5, extension: ext },
    });
  }
  const content = ext === 'md' ? MD_CONTENT : TXT_CONTENT;
  if (url.includes('edit=1')) {
    return jsonResponse({
      success: true,
      data: { content, hash: 'h', eol: 'lf', totalLines: 3, size: content.length },
    });
  }
  return jsonResponse({
    success: true,
    data: { path, content, totalLines: 3, size: content.length, truncated: false, extension: ext, editable: true },
  });
}

/** The file-preview overlay's elements, as index.html ships them. */
function mountPreviewDom() {
  document.body.innerHTML = `
    <div id="filePreviewOverlay"></div><span id="filePreviewTitle"></span>
    <button id="filePreviewMdBtn" hidden></button>
    <button id="filePreviewLinesBtn" hidden></button>
    <button id="filePreviewWrapBtn" hidden></button>
    <button id="filePreviewEditBtn" hidden></button>
    <button id="filePreviewDetachBtn" hidden></button>
    <div id="filePreviewBody"></div><div id="filePreviewFooter"></div>`;
}

function loadApp(prefs: Record<string, string> = {}) {
  const store = new Map(Object.entries(prefs));
  const CodemanApp = function CodemanApp(this: unknown) {} as unknown as new () => Record<string, any>;
  const fetchMock = vi.fn(async (url: string) => fetchStub(url));
  const context = vm.createContext({
    CodemanApp,
    console: { ...console, warn: vi.fn(), error: vi.fn() },
    localStorage: {
      getItem: (k: string) => (store.has(k) ? store.get(k) : null),
      setItem: (k: string, v: string) => store.set(k, v),
      removeItem: (k: string) => store.delete(k),
    },
    document,
    window: { addEventListener: vi.fn(), removeEventListener: vi.fn(), open: vi.fn() },
    MobileDetection: {},
    setTimeout,
    clearTimeout,
    confirm: () => true,
    fetch: fetchMock,
  });
  vm.runInContext(`${constantsJs}\n${panelsJs}\nglobalThis.__exts = FILE_PREVIEW_EXTENSIONS;`, context, {
    filename: 'panels-ui.js',
  });

  mountPreviewDom();

  const app = new CodemanApp();
  app.$ = (id: string) => document.getElementById(id);
  app._resetFilePreviewEdit = () => {};
  app._isExternalPreviewPath = () => false;
  app._isOutsideWorktreePath = () => false;
  app.sessions = new Map();
  app.formatFileSize = (n: number) => `${n} B`;
  app.showToast = vi.fn();
  app.filePreviewContent = '';
  app._renderMarkdown = vi.fn(() => MARKDOWN_HTML);
  app._linkifyFilePaths = vi.fn();
  app._applyBlockDirection = vi.fn();
  app._bindResponseViewerInteractions = vi.fn();

  const byId = (id: string) => document.getElementById(id) as HTMLButtonElement;
  return {
    app,
    fetchMock,
    store,
    body: byId('filePreviewBody'),
    exts: (context as { __exts: Set<string> }).__exts,
    btn: { md: byId('filePreviewMdBtn'), lines: byId('filePreviewLinesBtn'), wrap: byId('filePreviewWrapBtn') },
  };
}

describe('file viewer rendered markdown', () => {
  it('renders .md through the shared markdown pipeline, inert to i18n, with the viewer delegate bound', async () => {
    const { app, body, btn } = loadApp();

    await app.openFilePreview('docs/README.md', 's1');

    const doc = body.firstElementChild as HTMLElement;
    expect(doc.matches('.rv-text.file-preview-md[data-i18n-skip]')).toBe(true);
    expect(doc.querySelector('h1')?.textContent).toBe('Title');
    // A file, not a chat message: source newlines inside a paragraph are not breaks.
    expect(app._renderMarkdown).toHaveBeenCalledWith(MD_CONTENT, { breaks: false });
    // Identity, not deep equality: DOM nodes are compared by reference here.
    expect(app._linkifyFilePaths.mock.calls[0][0]).toBe(doc);
    // After the linkifier: a dir="auto" block re-resolves on every insertion under it (#715).
    expect(app._applyBlockDirection.mock.calls[0][0]).toBe(doc);
    expect(app._applyBlockDirection.mock.invocationCallOrder[0]).toBeGreaterThan(
      app._linkifyFilePaths.mock.invocationCallOrder[0]
    );
    expect(app._bindResponseViewerInteractions.mock.calls[0][0]).toBe(body);
    // The source stays what Copy copies.
    expect(app.filePreviewContent).toBe(MD_CONTENT);
    // MD is the only toggle that applies to a rendered document; Edit still offered.
    expect(btn.md.hidden).toBe(false);
    expect(btn.md.getAttribute('aria-pressed')).toBe('true');
    expect(btn.lines.hidden).toBe(true);
    expect(btn.wrap.hidden).toBe(true);
    expect(document.getElementById('filePreviewEditBtn')!.hidden).toBe(false);
  });

  it('fetches the route ceiling for markdown and the 500-line cap for other text', async () => {
    const { app, fetchMock } = loadApp();

    await app.openFilePreview('docs/README.md', 's1');
    await app.openFilePreview('notes.txt', 's1');

    const urls = fetchMock.mock.calls.map((c) => c[0]);
    expect(urls[0]).toContain('lines=10000');
    expect(urls[1]).toContain('lines=500');
  });

  it('rebases relative images and links onto the document directory and leaves the rest alone', async () => {
    const { app, body } = loadApp();

    await app.openFilePreview('docs/README.md', 's1');

    const local = body.querySelector('img[alt="Alt A"]')!;
    expect(local.getAttribute('src')).toBe(`/api/sessions/s1/file-raw?path=${encodeURIComponent('docs/img/a.png')}`);
    expect(body.querySelector('img[alt="remote"]')!.getAttribute('src')).toBe('https://cdn.example.com/r.png');

    const rel = body.querySelector('a.rv-path')!;
    expect(rel.getAttribute('data-path')).toBe('docs/guide/x.md');
    expect(rel.getAttribute('href')).toBe('#');
    expect(rel.hasAttribute('target')).toBe(false);
    expect(rel.hasAttribute('rel')).toBe(false);

    const anchors = Array.from(body.querySelectorAll('a'));
    // `..` is collapsed against the document directory, so the title reads
    // CHANGELOG.md rather than docs/../CHANGELOG.md.
    const up = anchors.find((a) => a.textContent === 'up')!;
    expect(up.classList.contains('rv-path')).toBe(true);
    expect(up.getAttribute('data-path')).toBe('CHANGELOG.md');
    const fragment = anchors.find((a) => a.textContent === 't')!;
    expect(fragment.getAttribute('href')).toBe('#top');
    expect(fragment.classList.contains('rv-path')).toBe(false);
    const external = anchors.find((a) => a.textContent === 'e')!;
    expect(external.getAttribute('href')).toBe('https://e.com');
    expect(external.getAttribute('target')).toBe('_blank');
  });

  it('decodes percent-encoded refs, drops the query, and resolves root-relative refs against the workspace', async () => {
    const { app, body } = loadApp();
    // An absolute path in the document's prose, linked by the Response
    // Viewer's linkifier, which knows nothing of the preview's session.
    app._linkifyFilePaths.mockImplementation((root: HTMLElement) => {
      const a = root.ownerDocument.createElement('a');
      a.className = 'rv-path';
      a.dataset.path = '/tmp/out/run.log';
      root.appendChild(a);
    });

    await app.openFilePreview('docs/README.md', 's1');
    const src = (alt: string) => body.querySelector(`img[alt="${alt}"]`)!.getAttribute('src');
    const raw = (path: string) => `/api/sessions/s1/file-raw?path=${encodeURIComponent(path)}`;

    // Decoded once here, encoded once for the route: never `my%2520image.png`.
    expect(src('space')).toBe(raw('docs/my image.png'));
    expect(src('raw')).toBe(raw('docs/raw.png'));
    // A malformed escape keeps the ref as written.
    expect(src('bad')).toBe(raw('docs/bad%zz.png'));
    // Root-relative is the workspace root, as on GitHub; protocol-relative is remote.
    expect(src('root')).toBe(raw('assets/root.png'));
    expect(src('protorel')).toBe('//cdn.example.com/p.png');

    const anchors = Array.from(body.querySelectorAll('a'));
    expect(anchors.find((a) => a.textContent === 'cjk')!.getAttribute('data-path')).toBe('docs/图片/截图.md');
    expect(anchors.find((a) => a.textContent === 'rootlink')!.getAttribute('data-path')).toBe('docs/root.md');
    // Every rebased link, and every path the linkifier found in the prose,
    // names the preview's session, so the delegate opens it in that workspace
    // even when another tab is active.
    const rebased = body.querySelectorAll('a.rv-path');
    expect(rebased.length).toBe(5);
    for (const a of rebased) expect(a.getAttribute('data-session-id')).toBe('s1');
  });

  it('degrades relative refs of an attachment opened by bare file name instead of resolving them in the workspace', async () => {
    const { app, body, fetchMock } = loadApp();

    // An attachment card passes the registry's bare file name: the document's
    // directory is unknown, so `img/a.png` must not become the workspace root's.
    await app.openFilePreview('report.md', 's1', 'att-1');

    expect(fetchMock.mock.calls[0][0]).toContain('/attachments/att-1/raw');
    expect(body.innerHTML).not.toContain('file-raw');
    // Relative and root-relative images are their alt text, as a text node.
    for (const alt of ['Alt A', 'space', 'raw', 'bad', 'root']) {
      expect(body.querySelector(`img[alt="${alt}"]`)).toBeNull();
      expect(body.textContent).toContain(alt);
    }
    // Remote images and links keep today's handling.
    expect(body.querySelector('img[alt="remote"]')!.getAttribute('src')).toBe('https://cdn.example.com/r.png');
    expect(body.querySelector('img[alt="protorel"]')!.getAttribute('src')).toBe('//cdn.example.com/p.png');
    // Relative links are unwrapped to their text; fragment and http(s) links stay.
    expect(body.querySelectorAll('a.rv-path')).toHaveLength(0);
    const anchors = Array.from(body.querySelectorAll('a')).map((a) => a.textContent);
    expect(anchors).toEqual(['t', 'e']);
    for (const text of ['x', 'up', 'cjk', 'rootlink']) expect(body.textContent).toContain(text);
  });

  it('keeps resolving refs of an absolute-path attachment against its own directory', async () => {
    const { app, body } = loadApp();

    await app.openFilePreview('/tmp/out/report.md', 's1', 'att-2');

    const raw = (path: string) => `/api/sessions/s1/file-raw?path=${encodeURIComponent(path)}`;
    expect(body.querySelector('img[alt="Alt A"]')!.getAttribute('src')).toBe(raw('/tmp/out/img/a.png'));
    const rel = Array.from(body.querySelectorAll('a.rv-path')).find((a) => a.textContent === 'x')!;
    expect(rel.getAttribute('data-path')).toBe('/tmp/out/guide/x.md');
    expect(rel.getAttribute('data-session-id')).toBe('s1');
  });

  it('degrades an image that fails to load to its alt text', async () => {
    const { app, body } = loadApp();

    await app.openFilePreview('docs/README.md', 's1');
    const remote = body.querySelector('img[alt="remote"]')!;
    remote.dispatchEvent(new dom.window.Event('error'));

    expect(body.querySelector('img[alt="remote"]')).toBeNull();
    expect(body.textContent).toContain('remote');
  });

  it('MD toggle flips to per-line source and back without refetching, and persists', async () => {
    const { app, body, btn, fetchMock, store } = loadApp();

    await app.openFilePreview('docs/README.md', 's1');
    app.toggleFilePreviewMd();

    const pre = body.firstElementChild as HTMLElement;
    expect(pre.matches('pre.file-preview-text')).toBe(true);
    expect(pre.querySelectorAll('.fp-line')).toHaveLength(MD_CONTENT.split('\n').length);
    expect(pre.textContent).toBe(MD_CONTENT);
    expect(store.get('codeman:filePreviewMdRendered')).toBe('0');
    expect(btn.md.getAttribute('aria-pressed')).toBe('false');
    expect(btn.lines.hidden).toBe(false);
    expect(btn.wrap.hidden).toBe(false);

    app.toggleFilePreviewMd();
    expect((body.firstElementChild as HTMLElement).matches('.file-preview-md')).toBe(true);
    expect(store.get('codeman:filePreviewMdRendered')).toBe('1');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('opens as source when the device pref says so', async () => {
    const { app, body, btn } = loadApp({ 'codeman:filePreviewMdRendered': '0' });

    await app.openFilePreview('docs/README.md', 's1');

    expect((body.firstElementChild as HTMLElement).matches('pre.file-preview-text')).toBe(true);
    expect(btn.md.hidden).toBe(false);
    expect(btn.md.getAttribute('aria-pressed')).toBe('false');
  });
});

describe('file viewer Lines and Wrap toggles', () => {
  it('flip classes on the <pre>, persist, and never alter the text', async () => {
    const { app, body, btn, store } = loadApp();

    await app.openFilePreview('notes.txt', 's1');

    const pre = body.firstElementChild as HTMLElement;
    expect(pre.matches('pre.file-preview-text.wrap:not(.show-lines)')).toBe(true);
    expect(pre.textContent).toBe(TXT_CONTENT);
    expect(btn.md.hidden).toBe(true);

    app.toggleFilePreviewLines();
    expect(pre.classList.contains('show-lines')).toBe(true);
    expect(store.get('codeman:filePreviewLineNumbers')).toBe('1');
    expect(btn.lines.getAttribute('aria-pressed')).toBe('true');

    app.toggleFilePreviewWrap();
    expect(pre.classList.contains('wrap')).toBe(false);
    expect(store.get('codeman:filePreviewWrap')).toBe('0');
    expect(btn.wrap.getAttribute('aria-pressed')).toBe('false');
    // Same element, no re-render: the counter gutter is CSS, not text.
    expect(body.firstElementChild).toBe(pre);
    expect(pre.textContent).toBe(TXT_CONTENT);
  });

  it('are hidden for an image and while editing', async () => {
    const { app, btn, body } = loadApp();

    await app.openFilePreview('shot.png', 's1');
    expect(btn.md.hidden && btn.lines.hidden && btn.wrap.hidden).toBe(true);

    await app.openFilePreview('notes.txt', 's1');
    expect(btn.lines.hidden).toBe(false);
    await app.enterFilePreviewEdit();
    expect(body.querySelector('textarea.file-preview-editor')).not.toBeNull();
    expect(btn.md.hidden && btn.lines.hidden && btn.wrap.hidden).toBe(true);
  });
});

/** A vendored UMD build (or sanitize-html.js), evaluated as CommonJS the way the other suites do. */
function loadCommonJs<T>(name: string): T {
  const module: { exports: unknown } = { exports: {} };
  // eslint-disable-next-line @typescript-eslint/no-implied-eval, no-new-func
  new Function('module', 'exports', publicFile(name))(module, module.exports);
  return module.exports as T;
}

/**
 * The SHIPPING pipeline end to end: app.js (`_renderMarkdown` and the Response
 * Viewer's message builder) with panels-ui.js mixed in, the vendored marked,
 * and DOMPurify behind the real sanitize-html.js config. `content` is what the
 * file-content route answers for every path.
 */
function loadShippingApp(content: string, { base = '', search = '' } = {}) {
  const prefs = new Map<string, string>();
  const createDOMPurify = loadCommonJs<(win: unknown) => unknown>('vendor/dompurify.min.js');
  const { createMarkdownSanitizer } = loadCommonJs<{ createMarkdownSanitizer: (dp: unknown) => unknown }>(
    'sanitize-html.js'
  );
  const context = vm.createContext({
    console: { ...console, warn: vi.fn(), error: vi.fn() },
    performance,
    setInterval: vi.fn(),
    clearInterval: vi.fn(),
    setTimeout,
    clearTimeout,
    requestAnimationFrame: vi.fn(),
    HTMLCanvasElement: class HTMLCanvasElement {},
    document,
    crypto,
    location: { search },
    URLSearchParams,
    NodeFilter: dom.window.NodeFilter,
    localStorage: {
      length: 0,
      key: vi.fn(),
      getItem: (key: string) => prefs.get(key) ?? null,
      setItem: (key: string, value: string) => prefs.set(key, value),
      removeItem: (key: string) => prefs.delete(key),
    },
    // _sanitizeHtml fails closed without the page's sanitizer, which would make
    // every assertion below vacuous.
    window: {
      __CODEMAN_BASE__: base,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      sanitizeMarkdownHtml: createMarkdownSanitizer(createDOMPurify(dom.window)),
    },
    marked: loadCommonJs('vendor/marked.min.js'),
    MobileDetection: { init: vi.fn() },
    confirm: () => true,
    fetch: vi.fn(async (url: string) => {
      if (url === '/api/sessions/s1') return jsonResponse({ workingDir: '/work/project' });
      if (url.endsWith('/raw')) return { ok: true, status: 200, text: async () => content };
      return jsonResponse({
        success: true,
        data: { content, totalLines: 2, size: content.length, truncated: false, extension: 'md' },
      });
    }),
  });
  vm.runInContext(
    `${constantsJs}\n${publicFile('app.js')}\n${panelsJs}\nglobalThis.__CodemanApp = CodemanApp;`,
    context,
    { filename: 'app.js' }
  );
  const CodemanApp = (context as { __CodemanApp: { prototype: object } }).__CodemanApp;

  mountPreviewDom();
  const app = Object.create(CodemanApp.prototype) as Record<string, any>;
  app.$ = (id: string) => document.getElementById(id);
  app.sessions = new Map();
  app.filePreviewContent = '';
  return app;
}

describe('file viewer markdown line breaks', () => {
  // A README hard-wrapped at the column limit: one paragraph in the source.
  const WRAPPED = 'A paragraph hard-wrapped\nat the column limit.';

  it('renders a hard-wrapped paragraph as one paragraph in the file view, while chat keeps a break per newline', async () => {
    const app = loadShippingApp(`${WRAPPED}\n`);

    await app.openFilePreview('docs/README.md', 's1');
    const para = document.querySelector('#filePreviewBody .file-preview-md p')!;
    expect(para, 'the document rendered through marked').not.toBeNull();
    expect(para.querySelector('br')).toBeNull();
    expect(para.textContent).toBe(WRAPPED);

    // The Response Viewer renders the same text the chat way, a <br> per newline.
    const message = app._buildResponseViewerMessage(WRAPPED, 'assistant', 'Claude') as HTMLElement;
    const chatPara = message.querySelector('.rv-text p')!;
    expect(chatPara.querySelectorAll('br')).toHaveLength(1);
    expect(chatPara.textContent).toBe(WRAPPED.replace('\n', ''));
  });

  it('lets a document read right to left through the shipped viewer (#715)', async () => {
    const app = loadShippingApp('سلام، این یک تست است.\n');

    await app.openFilePreview('docs/README.md', 's1');

    expect(document.querySelector('#filePreviewBody .file-preview-md p')?.getAttribute('dir')).toBe('auto');
  });

  it('routes a host-absolute Markdown link through external attachment registration and keeps /docs/root.md in the workspace', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/attachments') && init?.method === 'POST') {
        return jsonResponse({ success: true, data: { attachmentId: 'att-wav', size: 44 } });
      }
      if (url.includes('/attachments/att-wav/raw')) {
        return { ok: true, status: 200, text: async () => '' };
      }
      const path = decodeURIComponent(new URL(url, 'http://x').searchParams.get('path') || '');
      const content =
        path === 'docs/README.md'
          ? 'Listen to [clip.wav](/mnt/c/work/clips/clip-0002.wav) or read [root](/docs/root.md).\n'
          : '# Root\n';
      return jsonResponse({
        success: true,
        data: { content, totalLines: 1, size: content.length, truncated: false, extension: 'md' },
      });
    });
    const createDOMPurify = loadCommonJs<(win: unknown) => unknown>('vendor/dompurify.min.js');
    const { createMarkdownSanitizer } = loadCommonJs<{ createMarkdownSanitizer: (dp: unknown) => unknown }>(
      'sanitize-html.js'
    );
    const context = vm.createContext({
      console: { ...console, warn: vi.fn(), error: vi.fn() },
      performance,
      setInterval: vi.fn(),
      clearInterval: vi.fn(),
      setTimeout,
      clearTimeout,
      requestAnimationFrame: vi.fn(),
      HTMLCanvasElement: class HTMLCanvasElement {},
      document,
      NodeFilter: dom.window.NodeFilter,
      localStorage: { length: 0, key: vi.fn(), getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() },
      window: {
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        sanitizeMarkdownHtml: createMarkdownSanitizer(createDOMPurify(dom.window)),
      },
      marked: loadCommonJs('vendor/marked.min.js'),
      MobileDetection: {},
      confirm: () => true,
      fetch: fetchMock,
    });
    vm.runInContext(
      `${constantsJs}\n${publicFile('app.js')}\n${panelsJs}\nglobalThis.__CodemanApp = CodemanApp;`,
      context,
      { filename: 'app.js' }
    );
    const CodemanApp = (context as { __CodemanApp: { prototype: object } }).__CodemanApp;
    mountPreviewDom();
    const shipped = Object.create(CodemanApp.prototype) as Record<string, any>;
    shipped.$ = (id: string) => document.getElementById(id);
    shipped.sessions = new Map([['s1', { workingDir: '/home/alice/repo' }]]);
    shipped.filePreviewContent = '';
    shipped.formatFileSize = (n: number) => `${n} B`;
    shipped._recordFilePreviewHistory = () => {};
    shipped._bindFilePreviewChrome = () => {};
    shipped._applyFilePreviewExpanded = () => {};
    shipped._updateFolderPreviewNav = () => {};

    await shipped.openFilePreview('docs/README.md', 's1');
    const links = Array.from(document.querySelectorAll<HTMLAnchorElement>('#filePreviewBody a.rv-path'));
    const wavLink = links.find((a) => a.textContent === 'clip.wav')!;
    const rootLink = links.find((a) => a.textContent === 'root')!;
    expect(wavLink.dataset.path).toBe('/mnt/c/work/clips/clip-0002.wav');
    expect(rootLink.dataset.path).toBe('docs/root.md');

    rootLink.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchMock.mock.calls.some(([url]) => url.includes('/file-content?path=docs%2Froot.md'))).toBe(true);

    // Re-open the README because clicking rootLink replaced the preview body.
    await shipped.openFilePreview('docs/README.md', 's1');
    const wavLinkAgain = Array.from(document.querySelectorAll<HTMLAnchorElement>('#filePreviewBody a.rv-path')).find(
      (a) => a.textContent === 'clip.wav'
    )!;
    wavLinkAgain.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 20));
    const postCall = fetchMock.mock.calls.find(
      ([url, init]) => url === '/api/sessions/s1/attachments' && init?.method === 'POST'
    );
    expect(postCall).toBeDefined();
    expect(JSON.parse(String(postCall![1]?.body))).toEqual({
      path: '/mnt/c/work/clips/clip-0002.wav',
      notify: false,
    });
  });
});

describe('host-absolute Markdown links', () => {
  it('preserves host-root paths after decoding and normalizing segments', () => {
    const { app } = loadApp();
    const root = document.createElement('div');
    root.innerHTML =
      '<a href="/mnt/c/work/clips/clip-0002.wav">wav</a>' +
      '<a href="/tmp/out/my%20clip.wav#t=5?raw=1">spaced</a>' +
      '<a href="/home/alice/a/../b/./notes.md">norm</a>';

    app._rebaseFilePreviewMarkdownRefs(root, { sessionId: 's1', filePath: 'docs/README.md', attachmentId: null });

    const paths = Array.from(root.querySelectorAll<HTMLAnchorElement>('a.rv-path')).map((a) => a.dataset.path);
    expect(paths).toEqual(['/mnt/c/work/clips/clip-0002.wav', '/tmp/out/my clip.wav', '/home/alice/b/notes.md']);
  });

  it('preserves paths under a custom workingDir or outsideWorktree while guarding workingDir=/', () => {
    const { app } = loadApp();
    app.sessions.set('s1', {
      workingDir: '/app/project/',
      outsideWorktree: { outside: true, path: '/wt/feature/' },
    });
    const root = document.createElement('div');
    root.innerHTML =
      '<a href="/app/project/docs/guide.md">ws</a>' +
      '<a href="/wt/feature/notes.md">wt</a>' +
      '<a href="/docs/root.md">gh</a>';

    app._rebaseFilePreviewMarkdownRefs(root, { sessionId: 's1', filePath: 'docs/README.md', attachmentId: null });
    expect(Array.from(root.querySelectorAll<HTMLAnchorElement>('a.rv-path')).map((a) => a.dataset.path)).toEqual([
      '/app/project/docs/guide.md',
      '/wt/feature/notes.md',
      'docs/root.md',
    ]);

    app.sessions.set('s-root', { workingDir: '/' });
    const slashRoot = document.createElement('div');
    slashRoot.innerHTML = '<a href="/docs/root.md">gh</a>';
    app._rebaseFilePreviewMarkdownRefs(slashRoot, {
      sessionId: 's-root',
      filePath: 'docs/README.md',
      attachmentId: null,
    });
    expect(slashRoot.querySelector<HTMLAnchorElement>('a.rv-path')!.dataset.path).toBe('docs/root.md');
  });

  it('refuses traversal disguised as a host root and bare host roots', () => {
    const { app } = loadApp();
    const root = document.createElement('div');
    root.innerHTML =
      '<a href="/tmp/../../etc/passwd">t1</a>' +
      '<a href="/mnt/c/%2e%2e/%2e%2e/etc/passwd">t2</a>' +
      '<a href="/mnt/c/%2e%2e/%2e%2e/%2e%2e/etc/passwd">t3</a>' +
      '<a href="/tmp/">bare</a>';

    app._rebaseFilePreviewMarkdownRefs(root, { sessionId: 's1', filePath: 'docs/README.md', attachmentId: null });
    const paths = Array.from(root.querySelectorAll<HTMLAnchorElement>('a.rv-path')).map((a) => a.dataset.path);
    expect(paths).toEqual(['../etc/passwd', 'etc/passwd', '../etc/passwd', 'tmp']);
    for (const path of paths) expect(path?.startsWith('/')).toBe(false);
  });

  it('leaves image refs workspace-confined and still degrades bare-name attachment links', () => {
    const { app } = loadApp();
    const root = document.createElement('div');
    root.innerHTML = '<img src="/mnt/c/work/pic.png" alt="pic"><a href="/mnt/c/work/clip.wav">clip</a>';

    app._rebaseFilePreviewMarkdownRefs(root, { sessionId: 's1', filePath: 'docs/README.md', attachmentId: null });
    expect(root.querySelector('img')!.getAttribute('src')).toBe(
      `/api/sessions/s1/file-raw?path=${encodeURIComponent('mnt/c/work/pic.png')}`
    );

    const bare = document.createElement('div');
    bare.innerHTML = '<a href="/mnt/c/work/clip.wav">clip</a>';
    app._rebaseFilePreviewMarkdownRefs(bare, { sessionId: 's1', filePath: 'README.md', attachmentId: 'att-1' });
    expect(bare.querySelectorAll('a.rv-path')).toHaveLength(0);
    expect(bare.textContent).toBe('clip');
  });
});

describe('Markdown preview :line suffixes and trailing-slash folder links', () => {
  const rebase = (
    html: string,
    opts: {
      sessionId?: string;
      filePath?: string;
      attachmentId?: string | null;
      sessions?: Array<[string, Record<string, unknown>]>;
      external?: (p: string) => boolean;
      outsideWt?: (p: string) => boolean;
    } = {}
  ) => {
    const { app } = loadApp();
    for (const [id, data] of opts.sessions ?? [['s1', { workingDir: '/srv/repo' }]]) app.sessions.set(id, data);
    if (opts.external) app._isExternalPreviewPath = opts.external;
    if (opts.outsideWt) app._isOutsideWorktreePath = opts.outsideWt;
    const root = document.createElement('div');
    root.innerHTML = html;
    app._rebaseFilePreviewMarkdownRefs(root, {
      sessionId: opts.sessionId ?? 's1',
      filePath: opts.filePath ?? 'docs/README.md',
      attachmentId: opts.attachmentId ?? null,
    });
    return root;
  };

  it('strips :line and :line:col suffixes before decoding across workspace, root-relative, and host paths', () => {
    const root = rebase(
      [
        '<a href="src/app.ts:42">a</a>',
        '<a href="src/app.ts:42:7">b</a>',
        '<a href="../other.ts:10:2#heading?raw=1">c</a>',
        '<a href="/docs/guide.md:12">d</a>',
        '<a href="/tmp/out/note.md:42:7">e</a>',
        '<a href="/srv/repo/src/index.ts:1:1">f</a>',
        '<a href="my%20file.ts:42:7">g</a>',
        '<a href="dir/a%3A42:7">h</a>',
        '<a href="dir/a%3A42">i</a>',
        '<a href="./file.ts:foo">j</a>',
        '<a href="src/file.ts:L42">k</a>',
        '<img src="img/chart:12" alt="chart">',
      ].join(''),
      { external: (p) => p.startsWith('/tmp/') }
    );
    const links = Array.from(root.querySelectorAll<HTMLAnchorElement>('a.rv-path'));
    expect(links.map((a) => [a.dataset.path, a.dataset.folder, a.dataset.fallbackPath])).toEqual([
      ['docs/src/app.ts', undefined, undefined],
      ['docs/src/app.ts', undefined, undefined],
      ['other.ts', undefined, undefined],
      ['docs/guide.md', undefined, undefined],
      ['/tmp/out/note.md', undefined, 'tmp/out/note.md'],
      ['/srv/repo/src/index.ts', undefined, undefined],
      ['docs/my file.ts', undefined, undefined],
      ['docs/dir/a:42', undefined, undefined],
      ['docs/dir/a:42', undefined, undefined],
      ['docs/file.ts:foo', undefined, undefined],
      ['docs/src/file.ts:L42', undefined, undefined],
    ]);
    // Images do not strip :line suffixes.
    expect(root.querySelector('img')!.getAttribute('src')).toBe(
      `/api/sessions/s1/file-raw?path=${encodeURIComponent('docs/img/chart:12')}`
    );
  });

  it('unwraps bare :line and ?query links that leave no path and leaves external URLs untouched', () => {
    const root = rebase(
      '<a href=":42">bareLine</a>' +
        '<a href=":42:7">bareLineCol</a>' +
        '<a href="?tab=1">bareQuery</a>' +
        '<a href="https://example.com:8443/a:42">https</a>' +
        '<a href="http://localhost:3000/dir/">port</a>' +
        '<a href="C:/Users/alice/file.ts:42">win</a>' +
        '<a href="tel:1234">tel</a>' +
        '<a href="README.md:42">schemeShaped</a>' +
        '<a href="//cdn.example.com/dir/">proto</a>'
    );
    expect(root.querySelectorAll('a.rv-path')).toHaveLength(0);
    expect(root.querySelector('a[href=":42"]')).toBeNull();
    expect(root.querySelector('a[href="?tab=1"]')).toBeNull();
    expect(root.textContent).toContain('bareLinebareLineColbareQuery');
    expect(root.querySelector('a[href="https://example.com:8443/a:42"]')).not.toBeNull();
    expect(root.querySelector('a[href="http://localhost:3000/dir/"]')).not.toBeNull();
    expect(root.querySelector('a[href="C:/Users/alice/file.ts:42"]')).not.toBeNull();
    expect(root.querySelector('a[href="tel:1234"]')).not.toBeNull();
    expect(root.querySelector('a[href="README.md:42"]')).not.toBeNull();
    expect(root.querySelector('a[href="//cdn.example.com/dir/"]')).not.toBeNull();
  });

  it('marks trailing-slash folder links with dataset.folder and absolute paths for openFolderGrid', () => {
    const root = rebase(
      [
        '<a href="sub/">rel</a>',
        '<a href="../docs/">up</a>',
        '<a href="./">cur</a>',
        '<a href="../">parent</a>',
        '<a href="/">root</a>',
        '<a href="/data/">data</a>',
        '<a href="/data/sub/">dataSub</a>',
        '<a href="/tmp/out/">host</a>',
        '<a href="/mnt/c/work/My%20Clips/#top">spaced</a>',
        '<a href="src/dir:42/">colonDir</a>',
        '<a href="dir/:42">dirLine</a>',
        '<a href="dir%2F">encSlash</a>',
        '<a href="/tmp/out/Makefile">extless</a>',
      ].join(''),
      { external: (p) => p.startsWith('/data/') || p.startsWith('/tmp/') || p.startsWith('/mnt/') }
    );
    const links = Array.from(root.querySelectorAll<HTMLAnchorElement>('a.rv-path'));
    expect(links.map((a) => [a.dataset.path, a.dataset.folder, a.dataset.fallbackPath])).toEqual([
      ['/srv/repo/docs/sub', '1', undefined],
      ['/srv/repo/docs', '1', undefined],
      ['/srv/repo/docs', '1', undefined],
      ['/srv/repo', '1', undefined],
      ['/srv/repo', '1', undefined],
      ['/srv/repo/data', '1', undefined],
      ['/data/sub', '1', undefined],
      ['/tmp/out', '1', undefined],
      ['/mnt/c/work/My Clips', '1', undefined],
      ['/srv/repo/docs/src/dir:42', '1', undefined],
      ['/srv/repo/docs/dir', '1', undefined],
      ['/srv/repo/docs/dir', '1', undefined],
      ['/tmp/out/Makefile', undefined, 'tmp/out/Makefile'],
    ]);
  });

  it('handles root-level documents, exact workspace roots, outside worktrees, missing/root workingDir, and bare attachments', () => {
    const fromRoot = rebase('<a href="./">root</a><a href="docs/">docs</a>', { filePath: 'README.md' });
    expect(Array.from(fromRoot.querySelectorAll('a.rv-path')).map((a) => [a.dataset.path, a.dataset.folder])).toEqual([
      ['/srv/repo', '1'],
      ['/srv/repo/docs', '1'],
    ]);

    const exactWs = rebase('<a href="/app/project/">ws</a><a href="/app/project-other/">other</a>', {
      sessions: [['s1', { workingDir: '/app/project' }]],
    });
    expect(Array.from(exactWs.querySelectorAll('a.rv-path')).map((a) => [a.dataset.path, a.dataset.folder])).toEqual([
      ['/app/project', '1'],
      ['/app/project/app/project-other', '1'],
    ]);

    const wt = rebase('<a href="/sub/">wtRoot</a><a href="../other/">wtUp</a><a href="/">wtTop</a>', {
      sessionId: 's-wt',
      filePath: '/wt/feat/docs/README.md',
      sessions: [['s-wt', { workingDir: '/srv/repo', outsideWorktree: { outside: true, path: '/wt/feat' } }]],
      outsideWt: (p) => p.startsWith('/wt/feat/'),
    });
    expect(Array.from(wt.querySelectorAll('a.rv-path')).map((a) => [a.dataset.path, a.dataset.folder])).toEqual([
      ['/wt/feat/sub', '1'],
      ['/wt/feat/other', '1'],
      ['/wt/feat', '1'],
    ]);

    const noWd = rebase('<a href="sub/">sub</a><a href="/tmp/">bare</a>', { sessions: [['s1', {}]] });
    expect(Array.from(noWd.querySelectorAll('a.rv-path')).map((a) => [a.dataset.path, a.dataset.folder])).toEqual([
      ['docs/sub', undefined],
      ['tmp', undefined],
    ]);

    const slashWd = rebase('<a href="/tmp/">bare</a>', { sessions: [['s1', { workingDir: '/' }]] });
    const slashLink = slashWd.querySelector<HTMLAnchorElement>('a.rv-path')!;
    expect([slashLink.dataset.path, slashLink.dataset.folder]).toEqual(['tmp', undefined]);

    const traversal = rebase('<a href="/mnt/c/%2e%2e/%2e%2e/etc/">t1</a><a href="/tmp/../">t2</a>');
    expect(Array.from(traversal.querySelectorAll('a.rv-path')).map((a) => [a.dataset.path, a.dataset.folder])).toEqual([
      ['/srv/repo/etc', '1'],
      ['/srv/repo', '1'],
    ]);

    const bare = rebase('<a href="sub/">sub</a><a href="src/a.ts:42">line</a>', {
      filePath: 'README.md',
      attachmentId: 'att-1',
    });
    expect(bare.querySelectorAll('a.rv-path')).toHaveLength(0);
    expect(bare.textContent).toBe('subline');
  });

  it('routes clicked :line and trailing-slash folder links through the shipping click delegate', async () => {
    const loadCommonJs = <T>(name: string): T => {
      const mod = { exports: {} as T };
      vm.runInNewContext(publicFile(name), { module: mod, exports: mod.exports, window: dom.window });
      return mod.exports;
    };
    const folderCalls: string[] = [];
    const folderFailures = new Set<string>();
    let slowListing: Promise<void> | null = null;
    const fetchMock = vi.fn(async (url: string, init?: { body?: string }) => {
      if (url.endsWith('/folders')) {
        const folderPath = JSON.parse(init?.body || '{}').path as string;
        folderCalls.push(folderPath);
        if (slowListing) await slowListing;
        if (folderFailures.has(folderPath)) {
          return {
            ok: false,
            status: 404,
            json: async () => ({ success: false, error: 'Folder not found' }),
            text: async () => '',
          };
        }
        return jsonResponse({
          success: true,
          data: {
            folderId: 'fld_1',
            path: folderPath,
            files: [{ name: 'a.md', extension: 'md', attachmentType: 'text', size: 12, mtimeMs: 1 }],
            folders: [],
            truncated: false,
          },
        });
      }
      const path = decodeURIComponent(new URL(url, 'http://x').searchParams.get('path') || '');
      const content =
        path === 'docs/README.md' ? 'Open [note](./note.md:12:3), [sub](sub/), and [out](/tmp/out/).\n' : '# Note\n';
      return jsonResponse({
        success: true,
        data: { content, totalLines: 1, size: content.length, truncated: false, extension: 'md' },
      });
    });
    const createDOMPurify = loadCommonJs<(win: unknown) => unknown>('vendor/dompurify.min.js');
    const { createMarkdownSanitizer } = loadCommonJs<{ createMarkdownSanitizer: (dp: unknown) => unknown }>(
      'sanitize-html.js'
    );
    const context = vm.createContext({
      console: { ...console, warn: vi.fn(), error: vi.fn() },
      performance,
      setInterval: vi.fn(),
      clearInterval: vi.fn(),
      setTimeout,
      clearTimeout,
      requestAnimationFrame: vi.fn(),
      HTMLCanvasElement: class HTMLCanvasElement {},
      CodemanBase: { url: (p: string) => p },
      document,
      NodeFilter: dom.window.NodeFilter,
      localStorage: { length: 0, key: vi.fn(), getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() },
      window: {
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        sanitizeMarkdownHtml: createMarkdownSanitizer(createDOMPurify(dom.window)),
      },
      marked: loadCommonJs('vendor/marked.min.js'),
      MobileDetection: {},
      confirm: () => true,
      fetch: fetchMock,
    });
    vm.runInContext(
      `${constantsJs}\n${publicFile('app.js')}\n${panelsJs}\nglobalThis.__CodemanApp = CodemanApp;`,
      context,
      { filename: 'app.js' }
    );
    const CodemanApp = (context as { __CodemanApp: { prototype: object } }).__CodemanApp;
    mountPreviewDom();
    document.body.insertAdjacentHTML(
      'beforeend',
      `<div id="folderGridOverlay">
        <span id="folderGridTitle"></span>
        <button id="folderGridUpBtn"></button>
        <div id="folderGridFolders"></div>
        <div id="folderGridBody"></div>
        <div id="folderGridFooter"></div>
      </div>`
    );
    const shipped = Object.create(CodemanApp.prototype) as Record<string, any>;
    shipped.$ = (id: string) => document.getElementById(id);
    shipped.sessions = new Map([['s1', { workingDir: '/home/alice/repo' }]]);
    shipped.filePreviewContent = '';
    shipped.formatFileSize = (n: number) => `${n} B`;
    shipped.showToast = vi.fn();
    shipped._resetFilePreviewEdit = () => {};
    shipped._recordFilePreviewHistory = () => {};
    shipped._bindFilePreviewChrome = () => {};
    shipped._applyFilePreviewExpanded = () => {};
    shipped._updateFolderPreviewNav = () => {};
    shipped._updateFilePreviewHistoryNav = () => {};

    const previewOverlay = document.getElementById('filePreviewOverlay')!;
    const gridOverlay = document.getElementById('folderGridOverlay')!;
    const gridTitle = document.getElementById('folderGridTitle')!;
    const byText = (label: string) =>
      Array.from(document.querySelectorAll<HTMLAnchorElement>('#filePreviewBody a.rv-path')).find(
        (a) => a.textContent === label
      )!;

    await shipped.openFilePreview('docs/README.md', 's1');
    expect(previewOverlay.classList.contains('visible')).toBe(true);

    // Dashboard: opening a folder link shows the grid and closes the preview underneath.
    byText('sub').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(gridOverlay.classList.contains('visible')).toBe(true));
    expect(previewOverlay.classList.contains('visible')).toBe(false);
    expect(gridTitle.textContent).toBe('/home/alice/repo/docs/sub');

    // Failed folder listing: preview stays open and an error toast is shown.
    shipped.closeFolderGrid();
    await shipped.openFilePreview('docs/README.md', 's1');
    expect(previewOverlay.classList.contains('visible')).toBe(true);
    folderFailures.add('/home/alice/repo/docs/sub');
    byText('sub').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(shipped.showToast).toHaveBeenCalled());
    expect(previewOverlay.classList.contains('visible')).toBe(true);
    expect(gridOverlay.classList.contains('visible')).toBe(false);
    expect(shipped.showToast).toHaveBeenCalledWith(expect.stringContaining('Folder not found'), 'error');

    // Slow listing: a file opened while it loads is newer than the click, so it stays open.
    folderFailures.clear();
    let answer = () => {};
    slowListing = new Promise((done) => (answer = done));
    byText('sub').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    await shipped.openFilePreview('docs/newer.md', 's1');
    answer();
    await vi.waitFor(() => expect(gridOverlay.classList.contains('visible')).toBe(true));
    expect(previewOverlay.classList.contains('visible')).toBe(true);
    expect(document.getElementById('filePreviewBody')!.textContent).toContain('Note');
    slowListing = null;
    shipped.closeFolderGrid();
    await shipped.openFilePreview('docs/README.md', 's1');

    // Docked preview: the grid opens over it, so the document stays.
    previewOverlay.classList.add('is-docked');
    byText('sub').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(gridOverlay.classList.contains('visible')).toBe(true));
    expect(previewOverlay.classList.contains('visible')).toBe(true);
    previewOverlay.classList.remove('is-docked');
    shipped.closeFolderGrid();

    // File preview tab: the preview stays open while the grid opens over it.
    shipped.isFilePreviewPage = true;
    byText('out').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(gridOverlay.classList.contains('visible')).toBe(true));
    expect(previewOverlay.classList.contains('visible')).toBe(true);
    expect(gridTitle.textContent).toBe('/tmp/out');

    const sub = '/home/alice/repo/docs/sub';
    expect(folderCalls).toEqual([sub, sub, sub, sub, '/tmp/out']);

    shipped.isFilePreviewPage = false;
    byText('note').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchMock.mock.calls.some(([url]) => url.includes('/file-content?path=docs%2Fnote.md'))).toBe(true);
    expect(fetchMock.mock.calls.some(([url]) => url.includes('12'))).toBe(false);
  });
});

describe('file viewer workspace wiki links', () => {
  const prose = () => document.querySelector('#filePreviewBody .file-preview-md')!;
  const anchors = () => Array.from(prose().querySelectorAll('a'));
  const destination = (link: HTMLAnchorElement) => new URL(link.href).searchParams;

  it('preserves defined numeric and named references inside brackets', async () => {
    const app = loadShippingApp(
      '[[1]] [[Foo]] [[Multi   Word]] [[guide]] [[constructor]] [[__proto__]]\n\n' +
        '[1]: https://example.com/one\n[foo]: https://example.com/foo\n[multi word]: https://example.com/multi'
    );
    await app.openFilePreview('docs/README.md', 's1');

    expect(anchors().map((link) => [link.textContent, destination(link).get('path') ?? link.href])).toEqual([
      ['1', 'https://example.com/one'],
      ['Foo', 'https://example.com/foo'],
      ['Multi   Word', 'https://example.com/multi'],
      ['guide', 'docs/guide.md'],
      ['constructor', 'docs/constructor.md'],
      ['__proto__', 'docs/__proto__.md'],
    ]);
    expect(prose().textContent).toContain('[1] [Foo] [Multi   Word]');
  });

  it('preserves known preview extensions and adds .md to names and version numbers', async () => {
    const app = loadShippingApp(
      '[[diagram.png]] [[config.json]] [[table.CSV]] [[app.rs]] [[settings.env]] [[notes]] [[v1.2]] [[release-2.0]]'
    );
    await app.openFilePreview('docs/README.md', 's1');

    expect(anchors().map((link) => destination(link).get('path'))).toEqual([
      'docs/diagram.png',
      'docs/config.json',
      'docs/table.CSV',
      'docs/app.rs',
      'docs/settings.env',
      'docs/notes.md',
      'docs/v1.2.md',
      'docs/release-2.0.md',
    ]);
  });

  it('resolves siblings and relative paths in the preview session', async () => {
    const app = loadShippingApp('[[Guide]] [[./Setup Notes|Set up]] [[../\u8cc7\u6599.markdown]] [[notes.txt#]]', {
      base: '/codeman',
    });
    app.activeSessionId = 'other-session';
    await app.openFilePreview('docs/README.md', 's1');

    expect(anchors().map((link) => [link.textContent, destination(link).get('path')])).toEqual([
      ['Guide', 'docs/Guide.md'],
      ['Set up', 'docs/Setup Notes.md'],
      ['\u8cc7\u6599', '\u8cc7\u6599.markdown'],
      ['notes', 'docs/notes.txt'],
    ]);
    for (const link of anchors()) {
      expect(new URL(link.href).pathname).toBe('/codeman/file-preview');
      expect(destination(link).get('session')).toBe('s1');
    }
    expect(destination(anchors()[3]).has('heading')).toBe(false);

    const link = anchors()[1];
    const open = vi.spyOn(app, 'openFilePreview').mockResolvedValue(undefined);
    const click = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true });
    link.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
    expect(open).toHaveBeenCalledWith('docs/Setup Notes.md', 's1', null, { heading: '' });
  });

  it.each([false, true])('handles modified and middle wiki clicks when hasHostWindows is %s', async (hosted) => {
    const app = loadShippingApp('[[Guide#Install]]');
    vi.spyOn(app, 'hasHostWindows').mockReturnValue(hosted);
    await app.openFilePreview('docs/README.md', 's1');

    const [link] = anchors();
    const open = vi.spyOn(app, 'openFilePreview').mockResolvedValue(undefined);
    for (const [type, modifiers] of [
      ['click', { ctrlKey: true }],
      ['click', { metaKey: true }],
      ['auxclick', { button: 1 }],
    ] as const) {
      let intercepted = false;
      link.addEventListener(
        type,
        (event) => {
          intercepted = event.defaultPrevented;
          event.preventDefault();
        },
        { once: true }
      );
      link.dispatchEvent(new dom.window.MouseEvent(type, { bubbles: true, cancelable: true, ...modifiers }));
      expect(intercepted, `${type} ${JSON.stringify(modifiers)}`).toBe(hosted);
    }
    expect(open).toHaveBeenCalledTimes(hosted ? 3 : 0);
    if (hosted) expect(open).toHaveBeenLastCalledWith('docs/Guide.md', 's1', null, { heading: 'Install' });
    else {
      expect(new URL(link.href).pathname).toBe('/file-preview');
      expect(destination(link).get('path')).toBe('docs/Guide.md');
      expect(destination(link).get('heading')).toBe('Install');
    }
  });

  it('keeps fenced, indented, inline and escaped wiki syntax literal', async () => {
    const source = [
      'Inline: ' + '\x60[[/tmp/inline.md]] and /tmp/ordinary.md\x60',
      'Indented:\n\n    [[/tmp/indented.md]]',
      '\x60\x60\x60md\n[[/tmp/fenced.md]]\n\x60\x60\x60',
      '~~~md\n[[/tmp/tilde.md]]\n~~~',
      'Escaped: \\[\\[/tmp/escaped.md\\]\\] and \\[[escaped]]; live: [[Live]].',
    ].join('\n\n');
    const app = loadShippingApp(source);
    await app.openFilePreview('docs/README.md', 's1');

    expect(anchors().map((link) => link.textContent)).toEqual(['/tmp/ordinary.md', 'Live']);
    expect(Array.from(prose().querySelectorAll('code'), (code) => code.textContent?.trim())).toEqual([
      '[[/tmp/inline.md]] and /tmp/ordinary.md',
      '[[/tmp/indented.md]]',
      '[[/tmp/fenced.md]]',
      '[[/tmp/tilde.md]]',
    ]);
    expect(prose().textContent).toContain('Escaped: [[/tmp/escaped.md]] and [[escaped]]; live: Live.');
  });

  it('keeps invalid, absolute, escaping, scheme and nested references literal', async () => {
    const invalid = [
      '[[]]',
      '[[|alias]]',
      '[[#]]',
      '[[/tmp/absolute.md]]',
      '[[//server/path.md]]',
      '[[~/outside.md]]',
      '[[C:\\folder\\file.md]]',
      '[[../../outside.md]]',
      '[[sub/../../../outside.md]]',
      '[[../.hidden/file.md]]',
      '[[sub/]]',
      '[[sub/..]]',
      '[[javascript:example]]',
      '[[file:///tmp/file.md]]',
      '[[data:text/plain,example]]',
      '[[http://example.test/path]]',
      '[[https://example.test/path]]',
      '[[outer [[nested]] and [[another]]]]',
      '[[[triple]]]',
      '![[embed.md]]',
    ];
    const app = loadShippingApp(invalid.join('\n\n'));
    await app.openFilePreview('docs/README.md', 's1');

    expect(anchors()).toHaveLength(0);
    expect(Array.from(prose().querySelectorAll('p'), (p) => p.textContent)).toEqual(invalid);
  });

  it('keeps markup in wiki labels and headings inert and encodes the destination', async () => {
    const heading = 'Install #2 <b>now</b> & more';
    const alias = '<img src="test" onerror="marker"> & <b>read</b>';
    const oversized = '[[Guide|' + '<b>'.repeat(350) + ']]';
    const app = loadShippingApp('[[A & B#' + heading + '|' + alias + ']]\n\n[[<img src="test">]]\n\n' + oversized);
    await app.openFilePreview('docs/README.md', 's1');

    expect(anchors()).toHaveLength(1);
    const [link] = anchors();
    expect(link.textContent).toBe(alias);
    expect(link.childElementCount).toBe(0);
    expect(prose().querySelector('img, b, [onerror]')).toBeNull();
    expect(prose().textContent).toContain('[[<img src="test">]]');
    expect(prose().textContent).toContain(oversized);
    expect(destination(link).get('path')).toBe('docs/A & B.md');
    expect(destination(link).get('heading')).toBe(heading);
  });

  it('scrolls to local and cross-file headings and preserves headings in standalone previews', async () => {
    const source =
      '[[#Duplicate-1|local]] [[Other#Install / Run|away]] [[Other#Install / Run]]\n\n' +
      '## Duplicate\n\n## Duplicate\n\n## Install / Run';
    const app = loadShippingApp(source);
    const scroll = vi.spyOn(app, '_scrollFilePreviewToHeading').mockImplementation(() => {});
    await app.openFilePreview('docs/README.md', 's1');
    const [local, away, defaultLabel] = anchors();
    expect(defaultLabel.textContent).toBe('Install / Run');
    local.click();
    expect(scroll.mock.calls[0][0]).toBe(prose().querySelectorAll('h2')[1]);
    expect(app.filePreviewText.filePath).toBe('docs/README.md');

    const url = new URL(away.href);
    expect(url.searchParams.get('heading')).toBe('Install / Run');
    away.click();
    await vi.waitFor(() => expect(app.filePreviewText?.filePath).toBe('docs/Other.md'));
    expect(scroll.mock.calls[1][0]).toBe(prose().querySelectorAll('h2')[2]);
    expect(new URL(app.filePreviewDetachUrl, url).searchParams.get('heading')).toBe('Install / Run');

    const standalone = loadShippingApp(source, { search: url.search });
    standalone.applySkin = vi.fn();
    standalone.applyLocalization = vi.fn();
    const standaloneScroll = vi.spyOn(standalone, '_scrollFilePreviewToHeading').mockImplementation(() => {});
    await standalone._initFilePreviewPage();
    expect(standalone.filePreviewText.filePath).toBe('docs/Other.md');
    expect(standaloneScroll.mock.calls[0]?.[0]).toBe(prose().querySelectorAll('h2')[2]);
  });

  it('jumps to a linked heading once across MD view toggles', async () => {
    const app = loadShippingApp('[[Guide#Install]]\n\n## Install');
    const scroll = vi.spyOn(app, '_scrollFilePreviewToHeading').mockImplementation(() => {});
    await app.openFilePreview('docs/README.md', 's1');
    anchors()[0].click();
    await vi.waitFor(() => expect(app.filePreviewText.filePath).toBe('docs/Guide.md'));
    expect(scroll).toHaveBeenCalledExactlyOnceWith(prose().querySelector('h2'));

    app.toggleFilePreviewMd();
    expect(document.querySelector('#filePreviewBody > pre.file-preview-text')).not.toBeNull();
    app.toggleFilePreviewMd();
    expect(prose().querySelector('h2')?.textContent).toBe('Install');
    expect(scroll).toHaveBeenCalledTimes(1);
  });

  it('keeps inner Markdown links active inside nested brackets', async () => {
    const app = loadShippingApp('[[a](x.md), [b]] [[Guide]]\n\n[b]: https://example.com/b');
    await app.openFilePreview('docs/README.md', 's1');

    expect(anchors().map((link) => link.textContent)).toEqual(['a', 'b', 'Guide']);
    expect(anchors()[0].dataset.path).toBe('docs/x.md');
    expect(anchors()[1].href).toBe('https://example.com/b');
    expect(destination(anchors()[2]).get('path')).toBe('docs/Guide.md');
    expect(prose().textContent).toContain('[a, b] Guide');
  });

  it('composes with Markdown links, line suffixes, folders, fragments and table cells', async () => {
    const source = [
      '## Section',
      '> [[Guide]]',
      '- [[Checklist]] and [section](#section) and [online](https://example.test)',
      '[line](./code.ts:42:7) [folder](sub/) [[label]](ordinary.md)',
      'Compare [a \\[\\[guide\\]\\] label](manual.md) and <a href="#section">[[word]]</a>.',
      '| Note | Link |\n| --- | --- |\n| See | [[Guide\\|Read]] |',
    ].join('\n\n');
    const app = loadShippingApp(source);
    app.sessions.set('s1', { workingDir: '/work/project' });
    await app.openFilePreview('docs/README.md', 's1');

    expect(prose().querySelector('blockquote a')?.textContent).toBe('Guide');
    expect(prose().querySelector('li a')?.textContent).toBe('Checklist');
    expect(prose().querySelector('td a')?.textContent).toBe('Read');
    expect(prose().querySelector('a[href="#section"]')?.textContent).toBe('section');
    expect(prose().querySelector('a[href="https://example.test"]')?.getAttribute('target')).toBe('_blank');
    expect(prose().querySelector('a[data-path="docs/code.ts"]')?.textContent).toBe('line');
    expect(prose().querySelector('a[data-path="/work/project/docs/sub"][data-folder]')?.textContent).toBe('folder');
    expect(prose().querySelector('a[data-path="docs/ordinary.md"]')?.textContent).toBe('[label]');
    expect(prose().querySelector('a[data-path="docs/manual.md"]')?.textContent).toBe('a [[guide]] label');
    expect(prose().querySelectorAll('a[href="#section"]')[1]?.textContent).toBe('[[word]]');
  });

  it('confines wiki paths to the root of an absolute workspace or followed worktree preview', async () => {
    const app = loadShippingApp('[[../Root]] [[../../outside]]');
    app.sessions.set('s1', {
      workingDir: '/work/project',
      outsideWorktree: { outside: true, path: '/work/feature' },
    });
    for (const root of ['/work/project', '/work/feature']) {
      await app.openFilePreview(root + '/docs/README.md', 's1');
      expect(anchors()).toHaveLength(1);
      expect(destination(anchors()[0]).get('path')).toBe(root + '/Root.md');
      expect(prose().textContent).toContain('[[../../outside]]');
    }
    await app.openFilePreview('/work/project/docs/README.md', 's1', null, {
      folderFile: { folderId: 'folder-1', name: 'README.md' },
    });
    expect(destination(anchors()[0]).get('path')).toBe('/work/project/Root.md');

    await app.openFilePreview('/tmp/report.md', 's1', 'att-1');
    expect(anchors()).toHaveLength(0);
    expect(prose().textContent).toContain('[[../Root]]');
  });
});

describe('FILE_PREVIEW_EXTENSIONS', () => {
  it('routes avif, ico and markdown paths to the viewer and leaves other text with the tail viewer', () => {
    const { exts } = loadApp();
    expect(exts.has('avif')).toBe(true);
    expect(exts.has('ico')).toBe(true);
    // Markdown is a document to read rendered, not a log to follow.
    expect(exts.has('md')).toBe(true);
    expect(exts.has('markdown')).toBe(true);
    for (const text of ['log', 'txt', 'json', 'ts', 'yaml', 'csv']) expect(exts.has(text), text).toBe(false);
  });
});
