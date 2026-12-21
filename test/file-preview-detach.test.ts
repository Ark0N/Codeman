/**
 * @fileoverview File viewer detach button: pop the previewed file into a browser tab.
 *
 * The header used to end in [copy ⎘] [close ×], and for a PDF/media preview the
 * copy button was completely dead: `filePreviewContent` stays empty for those
 * branches, the `if (content)` guard swallowed the click, and the ⎘ glyph reads
 * as a pop-out icon — so the visible symptom was "the detach button next to the
 * X does nothing". There is now a real detach button (`filePreviewDetachBtn`)
 * that opens the preview's own raw/preview route in a new tab, and the copy
 * button toasts instead of silently doing nothing.
 *
 * What is pinned here:
 *   1. opening a workspace PDF arms the detach URL (file-raw) and reveals the button,
 *   2. an attachment docx/pptx detaches through the converted-PDF /preview route,
 *      other attachments through /raw,
 *   3. detach opens the URL, severs opener, and closes the overlay,
 *   4. a blocked pop-up (window.open → null) keeps the overlay up and toasts,
 *   5. closing the preview disarms the button (no stale URL for the next file),
 *   6. copy with no text buffer toasts instead of the old dead-button silence,
 *   7. a Markdown file detaches to a file preview tab (`/file-preview`) that
 *      renders it, carrying the overlay's own source (path, attachment id or
 *      folder grant), under the base path; every other text file keeps its raw route.
 *
 * Loaded via `vm` against a stub app, same harness style as
 * file-preview-media.test.ts (no jsdom).
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const PUBLIC = resolve(import.meta.dirname, '../src/web/public');
const panelsJs = readFileSync(resolve(PUBLIC, 'panels-ui.js'), 'utf8');

/** What the file routes answer for a text file: file-content JSON, or the raw bytes by id. */
const textFetch = vi.fn(async (url: string) => ({
  ok: true,
  status: 200,
  text: async () => '# Title\n',
  json: async () => ({
    success: true,
    data: { content: '# Title\n', totalLines: 1, size: 8, truncated: false, extension: 'md' },
  }),
  url,
}));

function loadApp(base = '') {
  const CodemanApp = function CodemanApp(this: unknown) {} as unknown as new () => Record<string, unknown>;
  const windowStub: Record<string, unknown> = { addEventListener: vi.fn(), open: vi.fn() };
  const context = vm.createContext({
    CodemanApp,
    console: { ...console, warn: vi.fn(), error: vi.fn() },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    escapeHtml: (s: string) => String(s),
    // Reverse-proxy route builder from constants.js (not loaded here); identity at root.
    CodemanBase: { base, url: (p: string) => base + p },
    // Also from constants.js: no file in this suite renders as an HTML page.
    rendersAsPage: () => false,
    document: { getElementById: () => null, addEventListener: vi.fn() },
    window: windowStub,
    setTimeout,
    clearTimeout,
    confirm: () => true,
    fetch: textFetch,
  });
  vm.runInContext(panelsJs, context, { filename: 'panels-ui.js' });

  const body = {
    innerHTML: '',
    querySelectorAll: () => [] as unknown[],
    querySelector: () => null,
  };
  const overlay = {
    classes: new Set<string>(['visible']),
    classList: {
      add: (c: string) => overlay.classes.add(c),
      remove: (c: string) => overlay.classes.delete(c),
      contains: (c: string) => overlay.classes.has(c),
    },
  };
  const detachBtn = { hidden: true };
  const elements: Record<string, unknown> = {
    filePreviewBody: body,
    filePreviewOverlay: overlay,
    filePreviewTitle: { textContent: '' },
    filePreviewFooter: { textContent: '' },
    filePreviewDetachBtn: detachBtn,
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const app = new CodemanApp() as Record<string, any>;
  app.$ = (id: string) => elements[id] ?? null;
  app._resetFilePreviewEdit = () => {};
  app._isExternalPreviewPath = () => false;
  app.showToast = vi.fn();
  app._renderFilePreviewText = vi.fn();
  app.filePreviewContent = '';
  return { app, body, overlay, detachBtn, windowStub };
}

describe('file viewer detach button', () => {
  it('arms the detach URL and reveals the button for a workspace PDF', async () => {
    const { app, detachBtn, body } = loadApp();

    await app.openFilePreview('/ws/report.pdf', 's1');

    expect(app.filePreviewDetachUrl).toBe('/api/sessions/s1/file-raw?path=%2Fws%2Freport.pdf');
    expect(detachBtn.hidden).toBe(false);
    expect(body.innerHTML).toContain('<iframe');
  });

  it('routes attachment office docs through /preview and other attachments through /raw', async () => {
    const { app } = loadApp();

    await app.openFilePreview('/tmp/deck.pptx', 's1', 'att-1');
    expect(app.filePreviewDetachUrl).toBe('/api/sessions/s1/attachments/att-1/preview');

    await app.openFilePreview('/tmp/scan.pdf', 's1', 'att-2');
    expect(app.filePreviewDetachUrl).toBe('/api/sessions/s1/attachments/att-2/raw');
  });

  // Markdown renders as a document in the overlay; its raw bytes are source
  // text (or a download), so it detaches to a file preview tab instead, naming
  // the source the overlay already resolved, never a new one.
  it('detaches a workspace markdown file to a file preview tab', async () => {
    const { app, detachBtn } = loadApp();

    await app.openFilePreview('docs/READ ME.md', 's1');
    expect(app.filePreviewDetachUrl).toBe('/file-preview?session=s1&path=docs%2FREAD%20ME.md');
    expect(detachBtn.hidden).toBe(false);

    await app.openFilePreview('/ws/notes.markdown', 's1');
    expect(app.filePreviewDetachUrl).toBe('/file-preview?session=s1&path=%2Fws%2Fnotes.markdown');
  });

  it('keeps the attachment id or the folder grant of a markdown preview read by id', async () => {
    const { app } = loadApp();

    await app.openFilePreview('/tmp/plan.md', 's1', 'att-1');
    expect(app.filePreviewDetachUrl).toBe('/file-preview?session=s1&path=%2Ftmp%2Fplan.md&attachment=att-1');

    await app.openFilePreview('/srv/docs/a&b.md', 's1', null, { folderFile: { folderId: 'f-9', name: 'a&b.md' } });
    expect(app.filePreviewDetachUrl).toBe(
      '/file-preview?session=s1&path=%2Fsrv%2Fdocs%2Fa%26b.md&folder=f-9&name=a%26b.md'
    );
  });

  it('builds the file preview tab URL under the reverse-proxy base path', async () => {
    const { app } = loadApp('/codeman');

    await app.openFilePreview('README.md', 's1');
    expect(app.filePreviewDetachUrl).toBe('/codeman/file-preview?session=s1&path=README.md');
  });

  it('keeps the raw route for markdown under a native host window opener', async () => {
    const { app } = loadApp();
    app.hasHostWindows = () => true;

    await app.openFilePreview('README.md', 's1');
    expect(app.filePreviewDetachUrl).toBe('/api/sessions/s1/file-raw?path=README.md');

    await app.openFilePreview('/tmp/plan.md', 's1', 'att-1');
    expect(app.filePreviewDetachUrl).toBe('/api/sessions/s1/attachments/att-1/raw');

    await app.openFilePreview('/srv/docs/a.md', 's1', null, { folderFile: { folderId: 'f-9', name: 'a.md' } });
    expect(app.filePreviewDetachUrl).toBe('/api/sessions/s1/folders/f-9/files/a.md/raw');
  });

  it('leaves every other text file on its raw route', async () => {
    const { app } = loadApp();

    await app.openFilePreview('src/app.ts', 's1');
    expect(app.filePreviewDetachUrl).toBe('/api/sessions/s1/file-raw?path=src%2Fapp.ts');

    await app.openFilePreview('/tmp/log.txt', 's1', 'att-3');
    expect(app.filePreviewDetachUrl).toBe('/api/sessions/s1/attachments/att-3/raw');
  });

  it('opens the URL, severs opener, and closes the overlay on detach', () => {
    const { app, overlay, windowStub } = loadApp();
    const win: Record<string, unknown> = { opener: {} };
    (windowStub.open as ReturnType<typeof vi.fn>).mockReturnValue(win);
    app.filePreviewDetachUrl = '/api/sessions/s1/file-raw?path=doc.pdf';

    app.detachFilePreview();

    expect(windowStub.open).toHaveBeenCalledWith('/api/sessions/s1/file-raw?path=doc.pdf', '_blank');
    expect(win.opener).toBeNull();
    expect(overlay.classList.contains('visible')).toBe(false);
  });

  it('keeps the overlay and toasts when the pop-up is blocked', () => {
    const { app, overlay, windowStub } = loadApp();
    (windowStub.open as ReturnType<typeof vi.fn>).mockReturnValue(null);
    app.filePreviewDetachUrl = '/api/sessions/s1/file-raw?path=doc.pdf';

    app.detachFilePreview();

    expect(overlay.classList.contains('visible')).toBe(true);
    expect(app.showToast).toHaveBeenCalledWith(expect.stringContaining('Pop-up blocked'), 'error');
  });

  it('hands the URL to a host window opener instead of window.open', () => {
    const { app, overlay, windowStub } = loadApp();
    app.openInHostWindow = vi.fn().mockReturnValue(true);
    app.filePreviewDetachUrl = '/api/sessions/s1/file-raw?path=doc.pdf';

    app.detachFilePreview();

    expect(app.openInHostWindow).toHaveBeenCalledWith('/api/sessions/s1/file-raw?path=doc.pdf');
    expect(windowStub.open).not.toHaveBeenCalled();
    expect(overlay.classList.contains('visible')).toBe(false);
  });

  it('keeps the overlay and toasts when the host could not open a window', () => {
    const { app, overlay, windowStub } = loadApp();
    app.openInHostWindow = vi.fn().mockReturnValue(false);
    app.filePreviewDetachUrl = '/api/sessions/s1/file-raw?path=doc.pdf';

    app.detachFilePreview();

    expect(windowStub.open).not.toHaveBeenCalled();
    expect(overlay.classList.contains('visible')).toBe(true);
    expect(app.showToast).toHaveBeenCalledWith(expect.stringContaining('Could not open'), 'error');
  });

  it('does nothing when no preview is armed', () => {
    const { app, windowStub } = loadApp();
    app.filePreviewDetachUrl = '';

    app.detachFilePreview();

    expect(windowStub.open).not.toHaveBeenCalled();
  });

  it('disarms the button when the preview closes', () => {
    const { app, detachBtn } = loadApp();
    app.filePreviewDetachUrl = '/api/sessions/s1/file-raw?path=doc.pdf';
    detachBtn.hidden = false;

    app.closeFilePreview();

    expect(app.filePreviewDetachUrl).toBe('');
    expect(detachBtn.hidden).toBe(true);
  });

  it('copy with no text buffer toasts instead of staying silent', () => {
    const { app } = loadApp();
    app.filePreviewContent = '';

    app.copyFilePreviewContent();

    expect(app.showToast).toHaveBeenCalledWith('Nothing to copy in this preview', 'info');
  });
});
