/**
 * @fileoverview File Viewer outline, reading view and word count.
 *
 * A long rendered Markdown document in the preview overlay had no way to move
 * around it but scrolling. Pinned here:
 *
 *  1. The outline is read off the RENDERED, sanitized document (h1..h3 with
 *     text, document order), never a second parse: entries are buttons, each
 *     `dir="auto"`, indented relative to the shallowest level present. The
 *     document itself is not touched: no `data-md-anchor` and no `id` is added
 *     or changed (an author's `id` survives as written).
 *  2. Fewer than two entries: no outline button. At most 1000 entries, with the
 *     static note shown past the cap.
 *  3. The button opens and closes it and the choice is remembered per device
 *     (`codeman:filePreviewOutline`), except as an overlay (narrow container),
 *     where it neither opens on load nor writes the choice, and closes after a
 *     pick.
 *  4. A click scrolls the preview body (never the page) to put the heading at
 *     the top and marks the entry current; the scroll spy marks the last
 *     heading at or above the top, and at the end of the document keeps the
 *     picked one while it is on screen.
 *  5. No scroll listener outlives its document: the MD flip, a new file, edit
 *     mode and close all remove it, and a closed outline has none.
 *  6. Reading view: shown only for the rendered document, a class on the body,
 *     remembered per device, gone in every other view.
 *  7. Word count and reading time for md/markdown/txt, the same in both views,
 *     hidden for other text, images, edit mode and close.
 *  8. Markup, zh-CN strings and CSS: the list carries `data-i18n-skip`, the
 *     narrow layout is a container query, the outline rules use logical sides.
 *
 * Runs the shipping app.js + panels-ui.js with the vendored marked and
 * DOMPurify behind the real sanitize-html.js config, over the overlay markup
 * cut from the real index.html. jsdom has no layout, so the scroll tests give
 * the body and headings their rects by hand.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';

const PUBLIC = resolve(import.meta.dirname, '../src/web/public');
const publicFile = (name: string) => readFileSync(resolve(PUBLIC, name), 'utf8');
const constantsJs = publicFile('constants.js');
const appJs = publicFile('app.js');
const panelsJs = publicFile('panels-ui.js');
const indexHtml = publicFile('index.html');
const stylesCss = publicFile('styles.css');
const i18nJs = publicFile('i18n.js');

const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', { url: 'http://localhost/' });
const { document } = dom.window;

/** The overlay exactly as index.html ships it. */
const OVERLAY_HTML = (() => {
  const start = indexHtml.indexOf('<!-- File Preview Overlay -->');
  const open = indexHtml.indexOf('<div class="file-preview-overlay"', start);
  // The overlay is the first top-level div after the marker; walk its nesting.
  const tag = /<\/?div\b[^>]*>/g;
  tag.lastIndex = open;
  let depth = 0;
  let m: RegExpExecArray | null;
  while ((m = tag.exec(indexHtml))) {
    depth += m[0].startsWith('</') ? -1 : 1;
    if (depth === 0) return indexHtml.slice(open, tag.lastIndex);
  }
  throw new Error('file preview overlay not found in index.html');
})();

function loadCommonJs<T>(name: string): T {
  const module: { exports: unknown } = { exports: {} };
  new Function('module', 'exports', publicFile(name))(module, module.exports);
  return module.exports as T;
}

function jsonResponse(body: unknown) {
  return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
}

const DOC = [
  '# Guide',
  '',
  'Intro paragraph with some words.',
  '',
  '## Install',
  '',
  'Run it.',
  '',
  '### From source',
  '',
  'Build it.',
  '',
  '## Install',
  '',
  '<h2 id="custom">Custom id</h2>',
  '',
  '#### Deep',
  '',
  '##',
  '',
  'سلام',
  '===',
  '',
].join('\n');

interface Loaded {
  app: Record<string, any>;
  store: Map<string, string>;
  files: Record<string, string>;
  scroll: { added: number; removed: number; live: () => number };
  overlayMode: { on: boolean };
  raf: { flush: () => void };
  $: (id: string) => HTMLElement;
}

interface LoadOptions {
  truncated?: Record<string, boolean>;
  /** `size`: the file's whole size in bytes, sent as the Content-Range total of a 206. */
  attachments?: Record<string, { content: string; status?: number; size?: number }>;
}

function load(files: Record<string, string>, prefs: Record<string, string> = {}, options: LoadOptions = {}): Loaded {
  const store = new Map(Object.entries(prefs));
  const createDOMPurify = loadCommonJs<(win: unknown) => unknown>('vendor/dompurify.min.js');
  const { createMarkdownSanitizer } = loadCommonJs<{ createMarkdownSanitizer: (dp: unknown) => unknown }>(
    'sanitize-html.js'
  );
  const overlayMode = { on: false };
  const frames: Array<() => void> = [];
  const context = vm.createContext({
    console: { ...console, warn: vi.fn(), error: vi.fn() },
    performance,
    setInterval: vi.fn(),
    clearInterval: vi.fn(),
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (fn: () => void) => frames.push(fn),
    cancelAnimationFrame: (id: number) => {
      frames[id - 1] = () => {};
    },
    getComputedStyle: () => ({ position: overlayMode.on ? 'absolute' : 'static' }),
    HTMLCanvasElement: class HTMLCanvasElement {},
    document,
    NodeFilter: dom.window.NodeFilter,
    localStorage: {
      getItem: (k: string) => (store.has(k) ? store.get(k) : null),
      setItem: (k: string, v: string) => store.set(k, v),
      removeItem: (k: string) => store.delete(k),
    },
    window: {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      matchMedia: (q: string) => ({ matches: q === '(min-width: 1180px)' }),
      sanitizeMarkdownHtml: createMarkdownSanitizer(createDOMPurify(dom.window)),
    },
    marked: loadCommonJs('vendor/marked.min.js'),
    MobileDetection: {},
    confirm: () => true,
    fetch: vi.fn(async (url: string) => {
      const attMatch = url.match(/\/attachments\/([^/]+)\/raw$/);
      if (attMatch) {
        const att = options.attachments?.[decodeURIComponent(attMatch[1])] ?? { content: '', status: 200 };
        const status = att.status ?? 200;
        const headers = new Headers();
        if (att.size !== undefined) {
          headers.set('Content-Range', `bytes 0-${Math.min(att.size, 512 * 1024) - 1}/${att.size}`);
        }
        return { ok: true, status, headers, json: async () => ({}), text: async () => att.content };
      }
      const path = decodeURIComponent(new URL(url, 'http://x').searchParams.get('path') || '');
      const ext = path.split('.').pop() || '';
      if (ext === 'png') {
        return jsonResponse({ success: true, data: { type: 'image', url: '/x.png', size: 5, extension: ext } });
      }
      const content = files[path] ?? '';
      if (url.includes('edit=1')) {
        return jsonResponse({
          success: true,
          data: { content, hash: 'h', eol: 'lf', totalLines: 3, size: content.length },
        });
      }
      return jsonResponse({
        success: true,
        data: {
          content,
          totalLines: 3,
          size: content.length,
          truncated: !!options.truncated?.[path],
          extension: ext,
          editable: true,
        },
      });
    }),
  });
  vm.runInContext(`${constantsJs}\n${appJs}\n${panelsJs}\nglobalThis.__CodemanApp = CodemanApp;`, context, {
    filename: 'app.js',
  });
  const CodemanApp = (context as { __CodemanApp: { prototype: object } }).__CodemanApp;

  document.body.innerHTML = OVERLAY_HTML;
  const body = document.getElementById('filePreviewBody')!;
  const scroll = { added: 0, removed: 0, live: () => scroll.added - scroll.removed };
  const add = body.addEventListener.bind(body);
  const remove = body.removeEventListener.bind(body);
  body.addEventListener = ((type: string, fn: EventListener, opts?: unknown) => {
    if (type === 'scroll') scroll.added += 1;
    return add(type, fn, opts as AddEventListenerOptions);
  }) as typeof body.addEventListener;
  body.removeEventListener = ((type: string, fn: EventListener, opts?: unknown) => {
    if (type === 'scroll') scroll.removed += 1;
    return remove(type, fn, opts as EventListenerOptions);
  }) as typeof body.removeEventListener;

  const app = Object.create(CodemanApp.prototype) as Record<string, any>;
  app.$ = (id: string) => document.getElementById(id);
  app.sessions = new Map();
  app.filePreviewContent = '';
  app.formatFileSize = (n: number) => `${n} B`;
  app.showToast = vi.fn();
  return {
    app,
    store,
    files,
    scroll,
    overlayMode,
    raf: {
      flush: () => {
        for (const fn of frames.splice(0)) fn();
      },
    },
    $: (id: string) => document.getElementById(id)!,
  };
}

const entries = () => Array.from(document.querySelectorAll<HTMLButtonElement>('#filePreviewOutlineList button'));

/** Lay the body out at y 100..500 and each outline heading at the given tops (jsdom has no layout). */
function layout(l: Loaded, tops: number[], scroll = { top: 0, height: 400, scrollHeight: 4000 }) {
  const body = l.$('filePreviewBody');
  body.getBoundingClientRect = () => ({ top: 100, bottom: 500, height: 400 }) as DOMRect;
  Object.defineProperty(body, 'scrollTop', { configurable: true, writable: true, value: scroll.top });
  Object.defineProperty(body, 'clientHeight', { configurable: true, value: scroll.height });
  Object.defineProperty(body, 'scrollHeight', { configurable: true, value: scroll.scrollHeight });
  l.app._filePreviewOutline.entries.forEach((e: { heading: HTMLElement }, i: number) => {
    e.heading.getBoundingClientRect = () => ({ top: tops[i], bottom: tops[i] + 20, height: 20 }) as DOMRect;
  });
}

describe('outline from the rendered document', () => {
  it('lists h1..h3 with text in document order, indented from the shallowest level', async () => {
    const l = load({ 'docs/guide.md': DOC });
    await l.app.openFilePreview('docs/guide.md', 's1');

    expect(entries().map((b) => b.textContent)).toEqual([
      'Guide',
      'Install',
      'From source',
      'Install',
      'Custom id',
      'سلام',
    ]);
    expect(entries().map((b) => b.closest('li')!.className.match(/fp-outline-depth-\d/)![0])).toEqual([
      'fp-outline-depth-0',
      'fp-outline-depth-1',
      'fp-outline-depth-2',
      'fp-outline-depth-1',
      'fp-outline-depth-1',
      'fp-outline-depth-0',
    ]);
    for (const b of entries()) {
      expect(b.type).toBe('button');
      expect(b.getAttribute('dir')).toBe('auto');
    }
    // A document that starts at h2 is not indented.
    const m = load({ 'a.md': '## One\n\n### Two\n\n## Three\n' });
    await m.app.openFilePreview('a.md', 's1');
    expect(entries().map((b) => b.closest('li')!.className)).toEqual([
      'fp-outline-item fp-outline-depth-0',
      'fp-outline-item fp-outline-depth-1',
      'fp-outline-item fp-outline-depth-0',
    ]);
  });

  it('leaves the rendered document untouched: no slug, no added or changed id', async () => {
    const l = load({ 'docs/guide.md': DOC });
    await l.app.openFilePreview('docs/guide.md', 's1');
    const doc = l.$('filePreviewBody').querySelector('.file-preview-md')!;
    const headings = Array.from(doc.querySelectorAll('h1, h2, h3, h4, h5, h6'));
    expect(headings.length).toBeGreaterThan(5);
    // No render-time slug pass: the in-document link resolver assigns its own
    // on a click, and a pass here is quadratic over repeated heading text.
    expect(doc.querySelectorAll('[data-md-anchor]')).toHaveLength(0);
    expect(headings.filter((h) => h.id).map((h) => h.id)).toEqual(['custom']);
    // The document is still the body's first child: the outline lives outside it.
    expect(l.$('filePreviewBody').firstElementChild).toBe(doc);
    expect(l.$('filePreviewOutline').contains(doc)).toBe(false);
  });

  it('offers no outline for fewer than two headings, and none in the source view', async () => {
    const l = load({ 'one.md': '# Only\n\ntext\n', 'two.md': '# A\n\n## B\n', 'none.md': 'just text\n' });
    for (const file of ['one.md', 'none.md']) {
      await l.app.openFilePreview(file, 's1');
      expect(l.$('filePreviewOutlineBtn').hidden, file).toBe(true);
      expect(entries(), file).toHaveLength(0);
    }
    await l.app.openFilePreview('two.md', 's1');
    expect(l.$('filePreviewOutlineBtn').hidden).toBe(false);
    l.app.toggleFilePreviewMd();
    expect(l.$('filePreviewOutlineBtn').hidden).toBe(true);
    expect(entries()).toHaveLength(0);
    l.app.toggleFilePreviewMd();
    expect(l.$('filePreviewOutlineBtn').hidden).toBe(false);
  });

  it('a direct re-render never keeps the previous outline', async () => {
    const l = load({ 'a.md': DOC }, { 'codeman:filePreviewOutline': '1' });
    await l.app.openFilePreview('a.md', 's1');
    expect(entries()).toHaveLength(6);
    expect(l.scroll.live()).toBe(1);
    // Same view, new text, no toolbar pass in between.
    l.app.filePreviewContent = '# Only one\n\ntext\n';
    l.app._renderFilePreviewText();
    expect(entries()).toHaveLength(0);
    expect(l.$('filePreviewOutline').hidden).toBe(true);
    expect(l.scroll.live()).toBe(0);
  });

  it('caps the list at 1000 entries and says so', async () => {
    const big = Array.from({ length: 2500 }, (_, i) => `## Section ${i}\n\nLine ${i}.\n\n### Sub ${i}\n`).join('\n');
    expect(big.split('\n').length).toBeGreaterThanOrEqual(10000);
    const l = load({ 'big.md': big, 'small.md': '# A\n\n## B\n' });
    await l.app.openFilePreview('big.md', 's1');
    expect(entries()).toHaveLength(1000);
    expect(l.$('filePreviewOutlineMore').hidden).toBe(false);

    await l.app.openFilePreview('small.md', 's1');
    expect(l.$('filePreviewOutlineMore').hidden).toBe(true);
  });
});

describe('opening, closing and remembering the outline', () => {
  it('toggles and remembers per device; a remembered open outline opens with the next document', async () => {
    const l = load({ 'a.md': '# A\n\n## B\n' });
    await l.app.openFilePreview('a.md', 's1');
    const nav = l.$('filePreviewOutline');
    const btn = l.$('filePreviewOutlineBtn');
    expect(nav.hidden).toBe(true);
    expect(btn.getAttribute('aria-pressed')).toBe('false');

    l.app.toggleFilePreviewOutline();
    expect(nav.hidden).toBe(false);
    expect(btn.getAttribute('aria-pressed')).toBe('true');
    expect(l.store.get('codeman:filePreviewOutline')).toBe('1');

    const next = load({ 'a.md': '# A\n\n## B\n' }, { 'codeman:filePreviewOutline': '1' });
    await next.app.openFilePreview('a.md', 's1');
    expect(next.$('filePreviewOutline').hidden).toBe(false);
    expect(next.$('filePreviewOutlineBtn').getAttribute('aria-pressed')).toBe('true');

    next.app.toggleFilePreviewOutline();
    expect(next.$('filePreviewOutline').hidden).toBe(true);
    expect(next.store.get('codeman:filePreviewOutline')).toBe('0');
  });

  it('as an overlay it waits for its button, never writes the choice, and closes after a pick', async () => {
    const l = load({ 'a.md': '# A\n\n## B\n' }, { 'codeman:filePreviewOutline': '1' });
    l.overlayMode.on = true;
    await l.app.openFilePreview('a.md', 's1');
    const nav = l.$('filePreviewOutline');
    expect(nav.hidden).toBe(true);

    l.app.toggleFilePreviewOutline();
    expect(nav.hidden).toBe(false);
    expect(l.store.get('codeman:filePreviewOutline')).toBe('1');
    layout(l, [100, 300]);
    entries()[1].click();
    expect(nav.hidden).toBe(true);
    expect(document.activeElement).toBe(l.$('filePreviewOutlineBtn'));
    expect(l.scroll.live()).toBe(0);
    expect(l.store.get('codeman:filePreviewOutline')).toBe('1');
    // Closing by the button does not write the choice either.
    l.app.toggleFilePreviewOutline();
    l.app.toggleFilePreviewOutline();
    expect(nav.hidden).toBe(true);
    expect(l.store.get('codeman:filePreviewOutline')).toBe('1');
  });

  it('closes an open outline when docking moves it into the overlay layout', async () => {
    const l = load({ 'a.md': '# A\n\n## B\n' }, { 'codeman:filePreviewOutline': '1' });
    const main = document.createElement('div');
    main.className = 'main';
    const terminalWrap = document.createElement('div');
    terminalWrap.className = 'terminal-wrap';
    const terminalContainer = document.createElement('div');
    terminalContainer.id = 'terminalContainer';
    terminalWrap.appendChild(terminalContainer);
    main.appendChild(terminalWrap);
    document.body.prepend(main);
    l.app._codexFilePreviewsEnabled = () => true;

    await l.app.openFilePreview('a.md', 's1');
    const overlay = l.$('filePreviewOverlay');
    const nav = l.$('filePreviewOutline');
    overlay.classList.add('visible');
    expect(nav.hidden).toBe(false);

    // Docking narrows the container into overlay mode.
    const origToggle = overlay.classList.toggle.bind(overlay.classList);
    overlay.classList.toggle = (token: string, force?: boolean) => {
      if (token === 'is-docked' && force === true) l.overlayMode.on = true;
      return origToggle(token, force);
    };
    l.app.toggleFilePreviewDock();
    expect(overlay.classList.contains('is-docked')).toBe(true);
    expect(nav.hidden).toBe(true);
    expect(l.$('filePreviewOutlineBtn').getAttribute('aria-pressed')).toBe('false');
    expect(l.scroll.live()).toBe(0);
  });
});

describe('navigation and scroll spy', () => {
  it('scrolls the preview body to the heading and marks the entry current', async () => {
    const l = load({ 'docs/guide.md': DOC }, { 'codeman:filePreviewOutline': '1' });
    await l.app.openFilePreview('docs/guide.md', 's1');
    const body = l.$('filePreviewBody');
    layout(l, [100, 600, 900, 1500, 2000, 2600], { top: 50, height: 400, scrollHeight: 4000 });
    const scrollTo = vi.fn();
    body.scrollTo = scrollTo as typeof body.scrollTo;

    entries()[2].click();
    expect(scrollTo.mock.calls[0][0]).toEqual({ top: 50 + (900 - 100), behavior: 'smooth' });
    expect(entries()[2].getAttribute('aria-current')).toBe('location');
    // A long jump is instant: a smooth scroll across a long document runs for
    // seconds with the spy walking the highlight through every heading.
    entries()[5].click();
    expect(scrollTo.mock.calls[1][0]).toEqual({ top: 50 + (2600 - 100), behavior: 'auto' });
    expect(entries()[5].getAttribute('aria-current')).toBe('location');
    expect(entries().filter((b) => b.hasAttribute('aria-current'))).toHaveLength(1);
  });

  it('marks the last heading at or above the top of the body, on scroll, once per frame', async () => {
    const l = load({ 'docs/guide.md': DOC }, { 'codeman:filePreviewOutline': '1' });
    await l.app.openFilePreview('docs/guide.md', 's1');
    const body = l.$('filePreviewBody');
    const current = () => entries().findIndex((b) => b.hasAttribute('aria-current'));

    layout(l, [150, 600, 900, 1500, 2000, 2600]);
    body.dispatchEvent(new dom.window.Event('scroll'));
    l.raf.flush();
    expect(current()).toBe(-1); // intro above the first heading: nothing current

    layout(l, [-900, -300, 105, 700, 1200, 1800], { top: 1000, height: 400, scrollHeight: 4000 });
    body.dispatchEvent(new dom.window.Event('scroll'));
    body.dispatchEvent(new dom.window.Event('scroll'));
    l.raf.flush();
    expect(current()).toBe(2);

    // End of the document: the last entries can never reach the top, so the
    // one picked stays current while it is on screen.
    layout(l, [-3000, -2500, -2000, -300, 200, 450], { top: 3600, height: 400, scrollHeight: 4000 });
    body.scrollTo = (() => {}) as typeof body.scrollTo;
    entries()[5].click();
    body.dispatchEvent(new dom.window.Event('scroll'));
    l.raf.flush();
    expect(current()).toBe(5);
  });

  it('leaves no scroll listener behind: MD flip, a new file, edit mode, close, closing the outline', async () => {
    const l = load(
      { 'a.md': DOC, 'b.md': DOC, 'notes.txt': 'plain words here\n' },
      { 'codeman:filePreviewOutline': '1' }
    );
    await l.app.openFilePreview('a.md', 's1');
    expect(l.scroll.live()).toBe(1);

    l.app.toggleFilePreviewMd();
    expect(l.scroll.live()).toBe(0);
    l.app.toggleFilePreviewMd();
    expect(l.scroll.live()).toBe(1);

    await l.app.openFilePreview('b.md', 's1');
    expect(l.scroll.live()).toBe(1);
    await l.app.openFilePreview('notes.txt', 's1');
    expect(l.scroll.live()).toBe(0);
    await l.app.openFilePreview('a.md', 's1');
    expect(l.scroll.live()).toBe(1);

    await l.app.enterFilePreviewEdit();
    expect(l.$('filePreviewBody').querySelector('textarea')).not.toBeNull();
    expect(l.scroll.live()).toBe(0);
    expect(l.$('filePreviewOutlineBtn').hidden).toBe(true);
    expect(l.$('filePreviewOutline').hidden).toBe(true);
    l.app.cancelFilePreviewEdit();
    await vi.waitFor(() => expect(l.scroll.live()).toBe(1));

    l.app.toggleFilePreviewOutline();
    expect(l.scroll.live()).toBe(0);
    l.app.toggleFilePreviewOutline();
    expect(l.scroll.live()).toBe(1);

    l.app.closeFilePreview();
    expect(l.scroll.live()).toBe(0);
    expect(entries()).toHaveLength(0);
    expect(l.app._filePreviewOutline).toBeNull();
    expect(l.scroll.added).toBeGreaterThan(3);
  });
});

describe('reading view', () => {
  it('is offered for the rendered document only, flips a body class and is remembered', async () => {
    const l = load({ 'a.md': '# A\n\ntext\n', 'notes.txt': 'words\n' });
    await l.app.openFilePreview('a.md', 's1');
    const btn = l.$('filePreviewReadingBtn');
    const body = l.$('filePreviewBody');
    expect(btn.hidden).toBe(false);
    expect(btn.getAttribute('aria-pressed')).toBe('false');
    expect(body.classList.contains('fp-reading')).toBe(false);

    l.app.toggleFilePreviewReadingView();
    expect(body.classList.contains('fp-reading')).toBe(true);
    expect(btn.getAttribute('aria-pressed')).toBe('true');
    expect(l.store.get('codeman:filePreviewReadingView')).toBe('1');

    l.app.toggleFilePreviewMd(); // source view
    expect(btn.hidden).toBe(true);
    expect(body.classList.contains('fp-reading')).toBe(false);
    l.app.toggleFilePreviewMd();
    expect(body.classList.contains('fp-reading')).toBe(true);

    await l.app.openFilePreview('notes.txt', 's1');
    expect(btn.hidden).toBe(true);
    expect(body.classList.contains('fp-reading')).toBe(false);
    await l.app.openFilePreview('a.md', 's1');
    expect(body.classList.contains('fp-reading')).toBe(true);
    l.app.closeFilePreview();
    expect(body.classList.contains('fp-reading')).toBe(false);
  });

  it('keeps the first visible block at the same offset across a Reading view toggle', async () => {
    const l = load(
      { 'a.md': '# One\n\nFirst paragraph.\n\n## Two\n\nSecond paragraph.\n\n## Three\n\nThird paragraph.\n' },
      { 'codeman:filePreviewOutline': '1' }
    );
    await l.app.openFilePreview('a.md', 's1');
    const body = l.$('filePreviewBody');
    const doc = body.querySelector('.file-preview-md')!;
    const blocks = Array.from(doc.children) as HTMLElement[];
    expect(blocks.length).toBeGreaterThanOrEqual(4);

    // Simulate scrolling so block 2 sits 15px below the top of the body.
    body.getBoundingClientRect = () => ({ top: 100, bottom: 500, height: 400 }) as DOMRect;
    Object.defineProperty(body, 'scrollTop', { configurable: true, writable: true, value: 400 });
    Object.defineProperty(body, 'clientHeight', { configurable: true, value: 400 });
    Object.defineProperty(body, 'scrollHeight', { configurable: true, value: 2000 });
    blocks.forEach((el, i) => {
      const top = i < 2 ? 20 : 115 + (i - 2) * 80;
      const bottom = i < 2 ? 80 : top + 40;
      el.getBoundingClientRect = () => ({ top, bottom, height: bottom - top }) as DOMRect;
    });

    // After reflow into reading width, block 2 shifts down by +120px until compensated.
    const origUpdateToolbar = l.app._updateFilePreviewToolbar.bind(l.app);
    l.app._updateFilePreviewToolbar = (mode: string) => {
      origUpdateToolbar(mode);
      blocks.forEach((el, i) => {
        const shift = i < 2 ? 0 : 120;
        const top = (i < 2 ? 20 : 115 + (i - 2) * 80) + shift;
        const bottom = (i < 2 ? 80 : 115 + (i - 2) * 80 + 40) + shift;
        el.getBoundingClientRect = () => ({ top, bottom, height: bottom - top }) as DOMRect;
      });
    };

    l.app.toggleFilePreviewReadingView();
    expect(body.scrollTop).toBe(520);
  });

  it('descends into a long list when anchoring a Reading view toggle', async () => {
    const l = load({ 'list.md': '# Top\n\n- item 0\n- item 1\n- item 2\n- item 3\n' });
    await l.app.openFilePreview('list.md', 's1');
    const body = l.$('filePreviewBody');
    const doc = body.querySelector('.file-preview-md')!;
    const heading = doc.children[0] as HTMLElement;
    const ul = doc.children[1] as HTMLElement;
    const items = Array.from(ul.children) as HTMLElement[];
    expect(ul.tagName).toBe('UL');
    expect(items).toHaveLength(4);

    body.getBoundingClientRect = () => ({ top: 100, bottom: 500, height: 400 }) as DOMRect;
    Object.defineProperty(body, 'scrollTop', { configurable: true, writable: true, value: 300 });
    Object.defineProperty(body, 'clientHeight', { configurable: true, value: 400 });
    Object.defineProperty(body, 'scrollHeight', { configurable: true, value: 2000 });
    heading.getBoundingClientRect = () => ({ top: -200, bottom: -160, height: 40 }) as DOMRect;
    ul.getBoundingClientRect = () => ({ top: -150, bottom: 600, height: 750 }) as DOMRect;
    // item 2 is the first visible <li> (bottom 140 > bodyTop 100).
    items.forEach((li, i) => {
      const top = i < 2 ? -100 + i * 80 : 110 + (i - 2) * 80;
      li.getBoundingClientRect = () => ({ top, bottom: top + 30, height: 30 }) as DOMRect;
    });

    // After reflow, the outer <ul> shifts by +10px while item 2 shifts by +75px.
    const origUpdateToolbar = l.app._updateFilePreviewToolbar.bind(l.app);
    l.app._updateFilePreviewToolbar = (mode: string) => {
      origUpdateToolbar(mode);
      ul.getBoundingClientRect = () => ({ top: -140, bottom: 610, height: 750 }) as DOMRect;
      items.forEach((li, i) => {
        const shift = i < 2 ? 0 : 75;
        const top = (i < 2 ? -100 + i * 80 : 110 + (i - 2) * 80) + shift;
        li.getBoundingClientRect = () => ({ top, bottom: top + 30, height: 30 }) as DOMRect;
      });
    };

    l.app.toggleFilePreviewReadingView();
    expect(body.scrollTop).toBe(375);
  });

  it('keeps the first visible block in place when the outline opens beside the document', async () => {
    const l = load({ 'a.md': '# One\n\nFirst.\n\n## Two\n\nSecond.\n' });
    await l.app.openFilePreview('a.md', 's1');
    const body = l.$('filePreviewBody');
    body.getBoundingClientRect = () => ({ top: 100, bottom: 500, height: 400 }) as DOMRect;
    Object.defineProperty(body, 'scrollTop', { configurable: true, writable: true, value: 400 });
    // The outline narrows the text, so everything on screen moves down by 90px.
    const blocks = Array.from(body.querySelector('.file-preview-md')!.children) as HTMLElement[];
    blocks.forEach((el, i) => {
      el.getBoundingClientRect = () => {
        const top = i < 2 ? -50 : 120 + (i - 2) * 80 + (l.$('filePreviewOutline').hidden ? 0 : 90);
        return { top, bottom: top + 40, height: 40 } as DOMRect;
      };
    });

    l.app.toggleFilePreviewOutline();
    expect(body.scrollTop).toBe(490);
    l.app.toggleFilePreviewOutline();
    expect(body.scrollTop).toBe(400);
  });
});

describe('word count and reading time', () => {
  it('counts words with letters or digits, each unspaced-script character as one', () => {
    const l = load({});
    // The helpers are top-level in panels-ui.js; reach them through a render.
    const count = (text: string) => {
      l.app.filePreviewContent = text;
      l.app.filePreviewText = { ext: 'txt', sessionId: 's1', filePath: 'x.txt' };
      l.app._renderFilePreviewText();
      return l.$('filePreviewStats');
    };
    expect(count('').hidden).toBe(true);
    expect(count('# Title\n\n- one\n- two\n\n| a | b |\n|---|---|\n').textContent).toBe('5 words • 1 min read');
    expect(count('hello').textContent).toBe('1 word • 1 min read');
    expect(count('中文字 and kana かな').textContent).toBe('7 words • 1 min read');
    expect(count('word '.repeat(1234)).textContent).toBe('1,234 words • 6 min read');
  });

  it('shows for markdown in both views and for txt, and hides for code, images, edit mode and close', async () => {
    const md = `# Title\n\n${'alpha beta '.repeat(300)}\n`;
    const l = load({ 'a.md': md, 'notes.txt': 'one two three\n', 'x.ts': 'const a = 1;\n' });
    const stats = l.$('filePreviewStats');
    await l.app.openFilePreview('a.md', 's1');
    expect(stats.hidden).toBe(false);
    expect(stats.textContent).toBe('601 words • 3 min read');
    l.app.toggleFilePreviewMd();
    expect(stats.textContent).toBe('601 words • 3 min read');
    // The file's own footer text is untouched beside it.
    expect(l.$('filePreviewFooter').textContent).toContain('lines');

    await l.app.openFilePreview('notes.txt', 's1');
    expect(stats.hidden).toBe(false);
    expect(stats.textContent).toBe('3 words • 1 min read');
    await l.app.openFilePreview('x.ts', 's1');
    expect(stats.hidden).toBe(true);
    await l.app.openFilePreview('shot.png', 's1');
    expect(stats.hidden).toBe(true);

    await l.app.openFilePreview('notes.txt', 's1');
    await l.app.enterFilePreviewEdit();
    expect(stats.hidden).toBe(true);
    l.app.closeFilePreview();
    expect(stats.hidden).toBe(true);
  });

  it('hides word count when /file-content or an attachment Range read marks the preview truncated', async () => {
    const lineClipped = Array.from({ length: 505 }, (_, i) => `line ${i}`).join('\n');
    const byteClipped = `# Title\n\n${'word '.repeat(Math.ceil((512 * 1024) / 5))}`.slice(0, 512 * 1024);
    // One 3-byte character: the same 512 KB of bytes decode to fewer UTF-16 units.
    const byteClippedNonAscii = `# T…\n\n${byteClipped.slice(8)}`.slice(0, 512 * 1024 - 2);
    expect(Buffer.byteLength(byteClippedNonAscii)).toBe(512 * 1024);
    const l = load(
      { 'big.md': '# Title\n\nalpha beta gamma\n', 'big.txt': 'alpha beta gamma\n' },
      {},
      {
        truncated: { 'big.md': true, 'big.txt': true },
        attachments: {
          'att-lines': { content: lineClipped, status: 200 },
          'att-bytes': { content: byteClipped, status: 206, size: 700 * 1024 },
          'att-bytes-utf8': { content: byteClippedNonAscii, status: 206, size: 700 * 1024 },
          'att-whole': { content: '# Title…\n\nalpha beta\n', status: 206, size: 24 },
        },
      }
    );

    await l.app.openFilePreview('big.md', 's1');
    expect(l.$('filePreviewStats').hidden).toBe(true);
    expect(l.$('filePreviewStats').textContent).toBe('');

    l.app.toggleFilePreviewMd();
    expect(l.$('filePreviewStats').hidden).toBe(true);
    expect(l.$('filePreviewStats').textContent).toBe('');

    await l.app.openFilePreview('big.txt', 's1');
    expect(l.$('filePreviewStats').hidden).toBe(true);
    expect(l.$('filePreviewStats').textContent).toBe('');

    await l.app.openFilePreview('log.txt', 's1', 'att-lines');
    expect(l.$('filePreviewStats').hidden).toBe(true);
    expect(l.$('filePreviewStats').textContent).toBe('');

    for (const id of ['att-bytes', 'att-bytes-utf8']) {
      await l.app.openFilePreview('doc.md', 's1', id);
      expect(l.$('filePreviewStats').hidden, id).toBe(true);
      expect(l.$('filePreviewStats').textContent, id).toBe('');
      expect(l.$('filePreviewFooter').textContent, id).toContain('showing the start of the file');
    }

    // The Range read answers 206 for a small file too, which is whole.
    await l.app.openFilePreview('doc.md', 's1', 'att-whole');
    expect(l.$('filePreviewStats').textContent).toBe('3 words • 1 min read');
    expect(l.$('filePreviewFooter').textContent).not.toContain('showing');
  });
});

describe('markup, strings and styles', () => {
  it('ships the buttons hidden, the outline list inert to i18n, and zh-CN labels', () => {
    for (const id of ['filePreviewOutlineBtn', 'filePreviewReadingBtn']) {
      const tag = OVERLAY_HTML.match(new RegExp(`<button[^>]*id="${id}"[^>]*>`))![0];
      expect(tag, id).toMatch(/\shidden[\s>]/);
      expect(tag, id).toContain('aria-pressed="false"');
    }
    expect(OVERLAY_HTML).toMatch(/<ol[^>]*id="filePreviewOutlineList"[^>]*data-i18n-skip/);
    for (const label of ['Outline', 'Reading view', 'Document outline', 'Only the first 1000 headings are listed.']) {
      expect(i18nJs, label).toMatch(new RegExp(`\\n\\s+'?${label.replace('.', '\\.')}'?: '`));
    }
  });

  it('lays the outline over the document in a narrow container and uses logical sides', () => {
    expect(stylesCss).toMatch(/\.file-preview-main \{[^}]*container: file-preview-main \/ inline-size;/);
    expect(stylesCss).toMatch(
      /@container file-preview-main \(max-width: 719px\) \{\s*\.file-preview-outline \{[^}]*position: absolute;/
    );
    const outlineRules = stylesCss.match(/\/\* ---- File Viewer outline[\s\S]*?\/\* ---- File Viewer reading view/)![0];
    expect(outlineRules).not.toMatch(
      /(^|[\s;{])(left|right|margin-left|margin-right|padding-left|padding-right|border-left|border-right|text-align: (left|right))\s*:/m
    );
    expect(stylesCss).toMatch(
      /\.file-preview-body\.fp-reading > \.file-preview-md \{[^}]*max-width: calc\(72ch \+ 2\.5rem\);/
    );
  });
});

describe('a document cannot take over the preview chrome by id', () => {
  it('writes the word count into the footer even when a heading is named filePreviewStats', async () => {
    const l = load({ 'a.md': '<h2 id="filePreviewStats">Named like the span</h2>\n\n## Two\n\nsome words here\n' });
    // Chrome's getElementById answers in tree order (jsdom's answers in
    // registration order, which would hide the clash), so look ids up that way.
    l.app.$ = (id: string) => document.querySelector(`[id="${id}"]`);
    await l.app.openFilePreview('a.md', 's1');
    const heading = l.$('filePreviewBody').querySelector('h2')!;
    expect(heading.id).toBe('filePreviewStats');
    expect(heading.textContent).toBe('Named like the span');
    const stats = document.querySelector('.file-preview-footer > .file-preview-stats')!;
    expect(stats.textContent).toMatch(/^\d+ words • 1 min read$/);
    // The outline's own elements precede the document in tree order.
    expect(entries().map((b) => b.textContent)).toEqual(['Named like the span', 'Two']);
  });
});
