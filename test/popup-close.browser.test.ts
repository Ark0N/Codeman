/**
 * @fileoverview The close button of every popup is easy to see and to hit, measured in a real page:
 * its size, that it lies fully inside the window, and that nothing covers it.
 *
 * Port: ephemeral (`new WebServer(0, ...)`).
 */
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { WebServer } from '../src/web/server.js';

const SESSION = 'popup-close-probe';
const ANDROID =
  'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36';
const SHOTS = process.env.POPUP_CLOSE_SHOTS;

/** Popup, how the page opens it, its close button, and whether it is one of the compact ones. */
const POPUPS: Array<[string, string, string, 'compact'?]> = [
  ['settings', 'app.openAppSettings()', '#appSettingsModal .set-head-actions .modal-close'],
  ['session options', `app.openSessionOptions('${SESSION}')`, '#sessionOptionsModal .set-head-actions .modal-close'],
  ['local model', 'app.openLocalModelWindow()', '#localModelModal .modal-close'],
  ['case picker', 'app.showMobileCasePicker()', '#mobileCasePickerModal .modal-close'],
  ['help', 'app.showHelp()', '#helpModal .modal-close'],
  ['keyboard shortcuts', 'app.showShortcutOverlay()', '#shortcutOverlayModal .modal-close'],
  ['files', 'app.toggleFileBrowserButton()', '#fileBrowserPanel .popup-close'],
  ['changes', 'app.toggleGitStatusPanel()', '#gitStatusPanel .popup-close'],
  ['attachments', 'app.openAttachmentHistory()', '#attachmentHistoryCloseBtn'],
  ['file preview', `app.openFilePreview('/tmp/notes.md', '${SESSION}')`, '#filePreviewCloseBtn'],
  [
    'response viewer',
    "document.getElementById('responseViewer').classList.add('visible')",
    '#responseViewer .response-viewer-close',
  ],
  ['notifications', 'app.toggleNotifications()', '#notifDrawer .popup-close', 'compact'],
  ['lifecycle log', 'app.openLifecycleLog()', '#lifecycleWindow .popup-close', 'compact'],
  [
    'log window',
    `app.openLogViewerWindow('/tmp/server.log', '${SESSION}')`,
    '.log-viewer-window .popup-close',
    'compact',
  ],
  [
    'picture',
    `app.openImagePopup({ sessionId: '${SESSION}', filePath: '/tmp/a.png', fileName: 'a.png', relativePath: 'a.png', timestamp: 1, size: 1 })`,
    '.image-popup-window .popup-close',
    'compact',
  ],
  ['message', "app.showToast('Something happened', 'info')", '.toast-close', 'compact'],
];

describe.each([
  ['desktop', { viewport: { width: 1280, height: 800 } }, 36, 30],
  ['tablet', { viewport: { width: 1180, height: 820 }, hasTouch: true }, 44, 38],
  ['phone', { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, userAgent: ANDROID }, 44, 38],
])('the close button of popups on a %s', (device, options, size, compactSize) => {
  let server: WebServer;
  let browser: Browser;
  let context: BrowserContext;
  let page: Page;

  beforeAll(async () => {
    server = new WebServer(0, false, true);
    await server.start();
    browser = await chromium.launch({ headless: true });
    context = await browser.newContext({ ...options, deviceScaleFactor: 1, serviceWorkers: 'block' });
  }, 60000);

  afterAll(async () => {
    await browser?.close();
    await server?.stop();
  }, 60000);

  it.each(POPUPS)('%s', async (name, open, selector, compact) => {
    page = await context.newPage();
    try {
      await page.goto(`http://localhost:${server.boundPort}`, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => (window as any).app?.terminal);
      await page.waitForTimeout(1500);
      await page.evaluate(
        ([id, code]) => {
          const app = (window as any).app;
          app.sessions.set(id, { id, name: 'Probe', mode: 'claude', status: 'idle', workingDir: '/tmp' });
          app.activeSessionId = id;
          app.hideWelcome?.();
          new Function('app', code)(app);
        },
        [SESSION, open]
      );
      const close = page.locator(selector).first();
      await close.waitFor({ state: 'visible', timeout: 5000 });
      // Popups slide in.
      await page.waitForTimeout(600);
      if (SHOTS) await page.screenshot({ path: join(SHOTS, `${device}-${name.replaceAll(' ', '-')}.png`) });
      const box = (await close.boundingBox())!;
      const wanted = compact ? compactSize : size;
      expect([Math.round(box.width), Math.round(box.height)]).toEqual([wanted, wanted]);
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(options.viewport.width);
      // Every corner is really the button's own, so no header cuts it off.
      const hit = await close.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return [r.top + 4, r.bottom - 4].map((y) => el.contains(document.elementFromPoint(r.left + r.width / 2, y)));
      });
      expect(hit).toEqual([true, true]);
      if (device === 'phone' && name === 'help') {
        const modalBox = (await page.locator('#helpModal > .modal-content').boundingBox())!;
        expect(Math.round(modalBox.height)).toBe(options.viewport.height);
      }
    } finally {
      await page.close();
    }
  });

  it('keeps the icons of the file preview header level with its taller close button', async () => {
    page = await context.newPage();
    try {
      await page.goto(`http://localhost:${server.boundPort}`, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => (window as any).app?.terminal);
      const icons = await page.evaluate((id) => {
        const app = (window as any).app;
        app.sessions.set(id, { id, name: 'Probe', mode: 'claude', status: 'idle', workingDir: '/tmp' });
        app._codexFilePreviewsEnabled = () => true;
        app.openFilePreview('/tmp/notes.md', id);
        return [...document.querySelectorAll('#filePreviewOverlay .file-preview-actions button')]
          .filter((button) => button.getClientRects().length && button.querySelector('svg'))
          .map((button) => {
            const box = button.getBoundingClientRect();
            const icon = button.querySelector('svg')!.getBoundingClientRect();
            return { id: button.id, off: Math.abs(icon.y + icon.height / 2 - (box.y + box.height / 2)) };
          });
      }, SESSION);
      // The Dock button has room only from 1180px.
      expect(icons.some((icon) => icon.id === 'filePreviewDockBtn')).toBe(device !== 'phone');
      expect(icons.filter((icon) => icon.off > 2)).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it('scrolls the lifecycle log to its last row, whatever its header takes', async () => {
    page = await context.newPage();
    try {
      await page.goto(`http://localhost:${server.boundPort}`, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => (window as any).app?.terminal);
      const last = await page.evaluate(() => {
        const app = (window as any).app;
        app.loadLifecycleLog = () => {};
        app.openLifecycleLog();
        const rows = document.getElementById('lifecycleTableBody')!;
        rows.innerHTML = Array.from({ length: 60 }, (_, i) => `<tr><td>row ${i}</td></tr>`).join('');
        const body = document.getElementById('lifecycleTable')!.parentElement!;
        body.scrollTop = body.scrollHeight;
        const win = document.getElementById('lifecycleWindow')!;
        return {
          scrolled: body.scrollTop > 0,
          row: rows.lastElementChild!.getBoundingClientRect().bottom,
          // Inside the window's own 1px border.
          window: win.getBoundingClientRect().bottom - 1,
        };
      });
      expect(last.scrolled).toBe(true);
      expect(last.row).toBeLessThanOrEqual(last.window);
    } finally {
      await page.close();
    }
  });
});
