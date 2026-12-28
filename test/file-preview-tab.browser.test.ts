/**
 * The file preview tab (`/file-preview`): opening the folder grid over a
 * Markdown preview, pressing Escape to close only the grid (never leaving the
 * tab blank), keeping the Show folder button afterwards, and paging between
 * files with ArrowLeft/ArrowRight after opening one from the grid.
 *
 * Browser-driven, so excluded from `npm run test:ci` (config/test-suites.ts). Run locally:
 *   npm run test:browser -- test/file-preview-tab.browser.test.ts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright';
import { WebServer } from '../src/web/server.js';

describe('file preview tab folder grid and keyboard navigation', () => {
  let server: WebServer;
  let browser: Browser;
  let page: Page;
  let root: string;
  let sessionId: string;

  beforeAll(async () => {
    root = mkdtempSync(join(homedir(), 'fp-tab-'));
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'a.md'), '# File A\n\nFirst document.\n');
    writeFileSync(join(root, 'b.md'), '# File B\n\nSecond document.\n');

    server = new WebServer(0, false, true);
    await server.start();

    const createRes = await fetch(`http://localhost:${server.boundPort}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workingDir: root, mode: 'shell' }),
    });
    sessionId = (await createRes.json()).data.session.id;

    browser = await chromium.launch({ headless: true });
    page = await (await browser.newContext({ viewport: { width: 1100, height: 700 } })).newPage();
    await page.goto(
      `http://localhost:${server.boundPort}/file-preview?session=${encodeURIComponent(sessionId)}&path=${encodeURIComponent(join(root, 'a.md'))}`,
      { waitUntil: 'domcontentloaded' }
    );
    await page.waitForSelector('#filePreviewBody .file-preview-md h1');
  }, 90000);

  afterAll(async () => {
    if (browser) await browser.close();
    if (server) await server.stop();
    rmSync(root, { recursive: true, force: true });
  }, 60000);

  const previewHeading = () =>
    page.evaluate(() => document.querySelector('#filePreviewBody .file-preview-md h1')?.textContent ?? null);
  const isVisible = (selector: string) =>
    page.evaluate((sel) => document.querySelector(sel)?.classList.contains('visible') ?? false, selector);
  const isHidden = (selector: string) =>
    page.evaluate((sel) => (document.querySelector(sel) as HTMLElement | null)?.hidden ?? true, selector);

  it('closes only the grid on Escape, keeps the preview and Show folder button, and pages with arrows', async () => {
    expect(await isVisible('#filePreviewOverlay')).toBe(true);
    expect(await previewHeading()).toBe('File A');
    expect(await isHidden('#filePreviewFolderBtn')).toBe(false);

    // Open the folder grid over the preview.
    await page.click('#filePreviewFolderBtn');
    await page.waitForSelector('#folderGridOverlay.visible .folder-grid-tile');

    // First Escape closes only the grid; preview and Show folder button stay visible.
    await page.keyboard.press('Escape');
    expect(await isVisible('#folderGridOverlay')).toBe(false);
    expect(await isVisible('#filePreviewOverlay')).toBe(true);
    expect(await previewHeading()).toBe('File A');
    expect(await isHidden('#filePreviewFolderBtn')).toBe(false);

    // Second Escape must never close the preview onto a blank tab.
    await page.keyboard.press('Escape');
    expect(await isVisible('#filePreviewOverlay')).toBe(true);
    expect(await previewHeading()).toBe('File A');

    // Re-open the grid, pick the first tile (a.md), and step between files with arrow keys.
    await page.click('#filePreviewFolderBtn');
    await page.waitForSelector('#folderGridOverlay.visible .folder-grid-tile');
    await page.locator('#folderGridOverlay .folder-grid-tile').first().click();
    await page.waitForFunction(() => !document.getElementById('folderGridOverlay')?.classList.contains('visible'));
    await page.waitForSelector('#filePreviewBody .file-preview-md h1');
    const first = await previewHeading();
    expect(first).toBe('File A');

    await page.keyboard.press('ArrowRight');
    await page.waitForFunction(
      () => document.querySelector('#filePreviewBody .file-preview-md h1')?.textContent === 'File B'
    );

    await page.keyboard.press('ArrowLeft');
    await page.waitForFunction(
      () => document.querySelector('#filePreviewBody .file-preview-md h1')?.textContent === 'File A'
    );

    // Escape while paging must still keep the preview open.
    await page.keyboard.press('Escape');
    expect(await isVisible('#filePreviewOverlay')).toBe(true);
    expect(await previewHeading()).toBe('File A');
  });
});
