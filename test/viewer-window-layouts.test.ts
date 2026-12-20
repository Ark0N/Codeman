/**
 * @fileoverview Floating & split-screen window layouts for Response Viewer and File Preview.
 *
 * Pinned here:
 *  1. Markup carries layout menu buttons, split handles, response-viewer resize grip, and menu container.
 *  2. Switching to float hides modal backdrops, sets non-blocking geometry vars, and persists across reopens.
 *  3. Header dragging moves floating windows inside stage bounds, ignores header buttons, and detaches split panes.
 *  4. Corner resize uses 1x delta when floating (both Response Viewer and File Preview) and guards iframes while dragging.
 *  5. Split modes (left/right/top/bottom) inset `.main` via CSS variables and call `fitTerminal()`, freeing space on close.
 *  6. Smart companion pairing opens the second viewer on the opposite half and auto-pairs when snapping with both open.
 *  7. Linked split divider drag resizes paired left/right or top/bottom viewers in lockstep.
 *  8. Viewport fold/unfold (e.g. Find N5 1124px <-> 404px) clamps floating windows back inside the visible stage.
 *  9. Escape closes the layout menu first, then a focused detached viewer, while leaving terminal Escape untouched.
 *
 * Port: N/A (JSDOM + vm harness, no server/browser).
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';

const PUBLIC = resolve(import.meta.dirname, '../src/web/public');
const panelsJs = readFileSync(resolve(PUBLIC, 'panels-ui.js'), 'utf8');
const indexHtml = readFileSync(resolve(PUBLIC, 'index.html'), 'utf8');
const stylesCss = readFileSync(resolve(PUBLIC, 'styles.css'), 'utf8');
const mobileCss = readFileSync(resolve(PUBLIC, 'mobile.css'), 'utf8');

function setup(width = 1124, height = 826) {
  const dom = new JSDOM(
    `<!doctype html><html><body>
      <div class="app">
        <header class="header"></header>
        <main class="main"><div class="terminal-wrap"><div id="terminalContainer"></div></div></main>
        <div class="file-preview-overlay" id="filePreviewOverlay">
          <div class="file-preview-window">
            <div class="file-preview-header">
              <span class="file-preview-title" id="filePreviewTitle">report.html</span>
              <div class="file-preview-actions">
                <button type="button" id="filePreviewDockBtn" hidden aria-pressed="false"></button>
                <button type="button" id="filePreviewLayoutBtn" class="viewer-layout-btn" aria-expanded="false"></button>
                <button type="button" id="filePreviewExpandBtn" aria-pressed="false"></button>
                <button type="button" id="filePreviewCloseBtn"></button>
              </div>
            </div>
            <div class="file-preview-body" id="filePreviewBody"></div>
            <div class="file-preview-footer" id="filePreviewFooter"></div>
            <div class="file-preview-resize" id="filePreviewResize"></div>
            <div class="viewer-split-handle" id="filePreviewSplitHandle"></div>
          </div>
        </div>
        <div class="response-viewer" id="responseViewer">
          <div class="response-viewer-header">
            <span id="responseViewerTitle">Last Response</span>
            <div class="response-viewer-actions">
              <button type="button" id="responseViewerMore">More</button>
              <button type="button" id="responseViewerLayoutBtn" class="viewer-layout-btn" aria-expanded="false"></button>
              <button type="button" class="response-viewer-close">&times;</button>
            </div>
          </div>
          <div class="response-viewer-body" id="responseViewerBody"></div>
          <div class="response-viewer-resize" id="responseViewerResize"></div>
          <div class="viewer-split-handle" id="responseViewerSplitHandle"></div>
        </div>
        <div class="response-viewer-backdrop" id="responseViewerBackdrop"></div>
        <div class="viewer-layout-menu" id="viewerLayoutMenu" role="menu" hidden></div>
        <footer class="toolbar"></footer>
      </div>
    </body></html>`
  );
  const { window } = dom;
  const { document } = window;

  let vw = width;
  let vh = height;
  Object.defineProperty(window, 'innerWidth', { get: () => vw, configurable: true });
  Object.defineProperty(window, 'innerHeight', { get: () => vh, configurable: true });

  const header = document.querySelector('.header')!;
  const toolbar = document.querySelector('.toolbar')!;
  header.getBoundingClientRect = () => ({ top: 0, bottom: 40, left: 0, right: vw, width: vw, height: 40 }) as DOMRect;
  toolbar.getBoundingClientRect = () =>
    ({ top: vh - 42, bottom: vh, left: 0, right: vw, width: vw, height: 42 }) as DOMRect;

  const store: Record<string, string> = {};
  const localStorage = {
    getItem: (k: string) => (k in store ? store[k] : null),
    setItem: (k: string, v: string) => {
      store[k] = String(v);
    },
    removeItem: (k: string) => {
      delete store[k];
    },
  };

  const CodemanApp = function CodemanApp() {};
  const context = vm.createContext({
    CodemanApp,
    document,
    window,
    localStorage,
    console: { ...console, warn: vi.fn(), error: vi.fn() },
    escapeHtml: (s: string) => String(s),
    CodemanBase: { base: '', url: (p: string) => p },
    rendersAsPage: () => false,
    requestAnimationFrame: (cb: () => void) => {
      cb();
      return 1;
    },
    setTimeout,
    clearTimeout,
    confirm: vi.fn(() => true),
    fetch: () => {
      throw new Error('fetch not stubbed');
    },
  });
  vm.runInContext(panelsJs, context, { filename: 'panels-ui.js' });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const app = Object.assign(Object.create(CodemanApp.prototype) as Record<string, any>, {
    $: (id: string) => document.getElementById(id),
    _resetFilePreviewEdit: vi.fn(),
    _isExternalPreviewPath: () => false,
    _codexFilePreviewsEnabled: () => false,
    showToast: vi.fn(),
    fitTerminal: vi.fn(),
    terminal: { focus: vi.fn() },
    closeResponseViewer: vi.fn(function (this: Record<string, unknown>) {
      document.getElementById('responseViewer')?.classList.remove('visible');
      document.getElementById('responseViewerBackdrop')?.classList.remove('visible');
      (this._onViewerWindowClose as (k: string) => void)('responseViewer');
      return true;
    }),
  });

  const openRv = () => {
    document.getElementById('responseViewer')!.classList.add('visible');
    app._applyViewerWindowOnOpen('responseViewer');
  };
  const openFp = async () => {
    await app.openFilePreview('/ws/report.pdf', 's1');
  };
  const setViewport = (w: number, h: number) => {
    vw = w;
    vh = h;
    window.dispatchEvent(new window.Event('resize'));
  };

  return { dom, window, document, app, store, openRv, openFp, setViewport };
}

function pointerEvent(win: Window, type: string, init: Record<string, unknown> = {}) {
  const ev = new win.Event(type, { bubbles: true, cancelable: true }) as Event & Record<string, unknown>;
  ev.button = init.button ?? 0;
  ev.clientX = init.clientX ?? 0;
  ev.clientY = init.clientY ?? 0;
  ev.pointerId = init.pointerId ?? 1;
  return ev;
}

describe('viewer window markup and stylesheet structure', () => {
  it('ships layout buttons, resize grips, split handles, and layout menu in index.html', () => {
    for (const id of [
      'filePreviewLayoutBtn',
      'filePreviewSplitHandle',
      'responseViewerLayoutBtn',
      'responseViewerResize',
      'responseViewerSplitHandle',
      'viewerLayoutMenu',
    ]) {
      expect(indexHtml, id).toContain(`id="${id}"`);
    }
  });

  it('disables iframe pointer-events while dragging and insets .main on splits', () => {
    expect(stylesCss).toContain('body.codeman-window-dragging iframe');
    expect(stylesCss).toContain('pointer-events: none !important;');
    expect(stylesCss).toContain('margin-left: var(--viewer-split-inset-left, 0px);');
    expect(stylesCss).toContain('.file-preview-overlay[data-window-layout]');
    expect(mobileCss).toContain(".file-preview-overlay[data-window-layout='float'] .file-preview-window");
  });
});

describe('floating mode for Response Viewer and File Preview', () => {
  it('hides the backdrop and persists floating layout for Response Viewer', () => {
    const { document, app, store, openRv } = setup();
    openRv();
    const rv = document.getElementById('responseViewer')!;
    const backdrop = document.getElementById('responseViewerBackdrop')!;
    expect(backdrop.classList.contains('visible')).toBe(true);
    expect(rv.dataset.windowLayout).toBeUndefined();

    app.setViewerWindowLayout('responseViewer', 'float');
    expect(rv.dataset.windowLayout).toBe('float');
    expect(backdrop.classList.contains('visible')).toBe(false);
    expect(rv.style.getPropertyValue('--vw-w')).toMatch(/^\d+px$/);
    expect(JSON.parse(store['codeman:viewerWindow:responseViewer']).layout).toBe('float');

    // Close and reopen: floating layout is restored with backdrop still hidden.
    app.closeResponseViewer();
    openRv();
    expect(rv.dataset.windowLayout).toBe('float');
    expect(backdrop.classList.contains('visible')).toBe(false);
  });

  it('moves a floating window via header drag and ignores clicks on header buttons', () => {
    const { window, document, app, openRv } = setup();
    openRv();
    app.setViewerWindowLayout('responseViewer', 'float');
    const rv = document.getElementById('responseViewer')!;
    const header = rv.querySelector('.response-viewer-header')!;
    const moreBtn = document.getElementById('responseViewerMore')!;
    const initialX = parseInt(rv.style.getPropertyValue('--vw-x'), 10);
    const initialY = parseInt(rv.style.getPropertyValue('--vw-y'), 10);

    // Button press inside header does not start a drag.
    moreBtn.dispatchEvent(pointerEvent(window, 'pointerdown', { clientX: 50, clientY: 50 }));
    header.dispatchEvent(pointerEvent(window, 'pointermove', { clientX: 150, clientY: 120 }));
    header.dispatchEvent(pointerEvent(window, 'pointerup'));
    expect(parseInt(rv.style.getPropertyValue('--vw-x'), 10)).toBe(initialX);

    // Header drag moves the window and toggles body dragging class cleanly.
    header.dispatchEvent(pointerEvent(window, 'pointerdown', { clientX: 100, clientY: 100 }));
    header.dispatchEvent(pointerEvent(window, 'pointermove', { clientX: 180, clientY: 60 }));
    expect(document.body.classList.contains('codeman-window-dragging')).toBe(true);
    header.dispatchEvent(pointerEvent(window, 'pointerup'));
    expect(document.body.classList.contains('codeman-window-dragging')).toBe(false);
    expect(parseInt(rv.style.getPropertyValue('--vw-x'), 10)).toBe(initialX + 80);
    expect(parseInt(rv.style.getPropertyValue('--vw-y'), 10)).toBe(Math.max(40, initialY - 40));
  });

  it('resizes floating File Preview with 1x pointer delta instead of centered 2x delta', async () => {
    const { window, document, app, openFp } = setup();
    await openFp();
    app.setViewerWindowLayout('filePreview', 'float');
    const win = document.querySelector('.file-preview-window') as HTMLElement;
    const grip = document.getElementById('filePreviewResize')!;
    Object.defineProperty(win, 'offsetWidth', { value: 420, configurable: true });
    Object.defineProperty(win, 'offsetHeight', { value: 360, configurable: true });

    grip.dispatchEvent(pointerEvent(window, 'pointerdown', { clientX: 400, clientY: 400 }));
    grip.dispatchEvent(pointerEvent(window, 'pointermove', { clientX: 460, clientY: 440 }));
    expect(document.body.classList.contains('codeman-window-dragging')).toBe(true);
    grip.dispatchEvent(pointerEvent(window, 'pointerup'));
    expect(document.body.classList.contains('codeman-window-dragging')).toBe(false);

    expect(win.style.getPropertyValue('--vw-w')).toBe('480px');
    expect(win.style.getPropertyValue('--vw-h')).toBe('400px');
  });

  it('clamps floating windows back inside the stage when folding Find N5 (1124px -> 404px)', () => {
    const { document, app, openRv, setViewport } = setup(1124, 826);
    openRv();
    app.setViewerWindowLayout('responseViewer', 'float');
    app._saveViewerWindowState('responseViewer', { float: { x: 600, y: 120, w: 500, h: 480 } });
    app._renderViewerWindowLayout('responseViewer');

    setViewport(404, 900);
    const rv = document.getElementById('responseViewer')!;
    const x = parseInt(rv.style.getPropertyValue('--vw-x'), 10);
    const w = parseInt(rv.style.getPropertyValue('--vw-w'), 10);
    expect(w).toBeLessThanOrEqual(392);
    expect(x + w).toBeLessThanOrEqual(404);
  });
});

describe('split-screen layouts, smart pairing, and linked divider resizing', () => {
  it('insets .main for a single snapped viewer and restores space on close', () => {
    const { document, app, openRv } = setup(1124, 826);
    openRv();
    app.setViewerWindowLayout('responseViewer', 'left');

    const rootStyle = document.documentElement.style;
    expect(rootStyle.getPropertyValue('--viewer-split-inset-left')).toBe('562px');
    expect(rootStyle.getPropertyValue('--viewer-split-inset-right')).toBe('0px');
    expect(app.fitTerminal).toHaveBeenCalled();

    app.closeResponseViewer();
    expect(rootStyle.getPropertyValue('--viewer-split-inset-left')).toBe('0px');
  });

  it('auto-opens File Preview on the opposite half when Response Viewer is snapped left', async () => {
    const { document, app, openRv, openFp } = setup(1124, 826);
    openRv();
    app.setViewerWindowLayout('responseViewer', 'left');
    await openFp();

    const fpOverlay = document.getElementById('filePreviewOverlay')!;
    const rv = document.getElementById('responseViewer')!;
    expect(rv.dataset.windowLayout).toBe('left');
    expect(fpOverlay.dataset.windowLayout).toBe('right');
    // Both halves occupied -> .main is not crushed to 0px underneath.
    expect(document.documentElement.style.getPropertyValue('--viewer-split-inset-left')).toBe('0px');
    expect(document.documentElement.style.getPropertyValue('--viewer-split-inset-right')).toBe('0px');
  });

  it('auto-pairs Response Viewer onto the opposite half when File Preview snaps while both are open', async () => {
    const { document, app, openRv, openFp } = setup(1124, 826);
    openRv();
    await openFp();

    app.setViewerWindowLayout('filePreview', 'top');
    expect(document.getElementById('filePreviewOverlay')!.dataset.windowLayout).toBe('top');
    expect(document.getElementById('responseViewer')!.dataset.windowLayout).toBe('bottom');
    expect(document.getElementById('responseViewerBackdrop')!.classList.contains('visible')).toBe(false);

    // One-tap axis flip: switching top -> right flips the bottom companion onto left.
    app.setViewerWindowLayout('filePreview', 'right');
    expect(document.getElementById('filePreviewOverlay')!.dataset.windowLayout).toBe('right');
    expect(document.getElementById('responseViewer')!.dataset.windowLayout).toBe('left');
  });

  it('resizes paired left and right viewers together when dragging the split divider', async () => {
    const { window, document, app, openRv, openFp } = setup(1000, 800);
    openRv();
    app.setViewerWindowLayout('responseViewer', 'left');
    await openFp();

    const rv = document.getElementById('responseViewer')!;
    const fpWin = document.querySelector('.file-preview-window') as HTMLElement;
    const handle = document.getElementById('responseViewerSplitHandle')!;

    handle.dispatchEvent(pointerEvent(window, 'pointerdown', { clientX: 500, clientY: 300 }));
    handle.dispatchEvent(pointerEvent(window, 'pointermove', { clientX: 600, clientY: 300 }));
    handle.dispatchEvent(pointerEvent(window, 'pointerup'));

    expect(rv.style.getPropertyValue('--vw-split-size')).toBe('600px');
    expect(fpWin.style.getPropertyValue('--vw-split-size')).toBe('400px');
  });

  it('detaches a snapped window into float when dragged beyond the threshold', () => {
    const { window, document, app, openRv } = setup(1000, 800);
    openRv();
    app.setViewerWindowLayout('responseViewer', 'left');
    const rv = document.getElementById('responseViewer')!;
    const header = rv.querySelector('.response-viewer-header')!;

    header.dispatchEvent(pointerEvent(window, 'pointerdown', { clientX: 100, clientY: 60 }));
    header.dispatchEvent(pointerEvent(window, 'pointermove', { clientX: 160, clientY: 120 }));
    header.dispatchEvent(pointerEvent(window, 'pointerup'));

    expect(rv.dataset.windowLayout).toBe('float');
  });
});

describe('layout menu, focus z-index, and Escape handling', () => {
  it('opens a 6-option menu, marks the active layout, and applies a selection', () => {
    const { document, app, openRv } = setup();
    openRv();
    app.toggleViewerLayoutMenu('responseViewer');
    const menu = document.getElementById('viewerLayoutMenu')!;
    expect(menu.hidden).toBe(false);
    const options = Array.from(menu.querySelectorAll('.viewer-layout-option')) as HTMLButtonElement[];
    expect(options).toHaveLength(6);
    expect(options.find((o) => o.dataset.layout === 'default')?.getAttribute('aria-checked')).toBe('true');

    options.find((o) => o.dataset.layout === 'right')!.click();
    expect(document.getElementById('responseViewer')!.dataset.windowLayout).toBe('right');
    expect(menu.hidden).toBe(true);
  });

  it('raises whichever detached window receives pointerdown and handles Escape cleanly', async () => {
    const { window, document, app, openRv, openFp } = setup();
    openRv();
    app.setViewerWindowLayout('responseViewer', 'float');
    await openFp();
    app.setViewerWindowLayout('filePreview', 'float');

    const rv = document.getElementById('responseViewer')!;
    const fpOverlay = document.getElementById('filePreviewOverlay')!;
    const fpWin = fpOverlay.querySelector('.file-preview-window')!;

    rv.dispatchEvent(pointerEvent(window, 'pointerdown'));
    expect(Number(rv.style.zIndex)).toBeGreaterThan(Number(fpOverlay.style.zIndex));

    fpWin.dispatchEvent(pointerEvent(window, 'pointerdown'));
    expect(Number(fpOverlay.style.zIndex)).toBeGreaterThan(Number(rv.style.zIndex));

    // Escape closes the layout menu first if open.
    app.toggleViewerLayoutMenu('responseViewer');
    const escMenu = { target: rv, preventDefault: vi.fn(), stopPropagation: vi.fn() };
    expect(app._maybeCloseDockedFilePreviewOnEscape(escMenu)).toBe(true);
    expect(document.getElementById('viewerLayoutMenu')!.hidden).toBe(true);
    expect(rv.classList.contains('visible')).toBe(true);

    // Escape from inside terminal leaves detached viewers untouched.
    const term = document.getElementById('terminalContainer')!;
    const escTerm = { target: term, preventDefault: vi.fn(), stopPropagation: vi.fn() };
    expect(app._maybeCloseDockedFilePreviewOnEscape(escTerm)).toBe(false);
    expect(rv.classList.contains('visible')).toBe(true);

    // Escape from inside detached Response Viewer closes only Response Viewer.
    const escRv = { target: rv, preventDefault: vi.fn(), stopPropagation: vi.fn() };
    expect(app._maybeCloseDockedFilePreviewOnEscape(escRv)).toBe(true);
    expect(rv.classList.contains('visible')).toBe(false);
    expect(fpOverlay.classList.contains('visible')).toBe(true);
  });
});
