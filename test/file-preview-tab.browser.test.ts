/**
 * The file preview tab (`/file-preview`): opening the folder grid over a
 * Markdown preview, pressing Escape to close only the grid (never leaving the
 * tab blank), keeping the Show folder button afterwards, and paging between
 * files with ArrowLeft/ArrowRight after opening one from the grid. Plus an unsaved
 * edit under the grid, and the outline, Reading view and host-path links in the tab.
 *
 * Browser-driven, so excluded from `npm run test:ci` (config/test-suites.ts). Run locally:
 *   npm run test:browser -- test/file-preview-tab.browser.test.ts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright';
import { WebServer } from '../src/web/server.js';

describe('file preview tab folder grid and keyboard navigation', () => {
  let server: WebServer;
  let browser: Browser;
  let page: Page;
  let root: string;
  let outside: string;
  let sessionId: string;

  beforeAll(async () => {
    root = mkdtempSync(join(homedir(), 'fp-tab-'));
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'a.md'), '# File A\n\nFirst document.\n');
    writeFileSync(join(root, 'b.md'), '# File B\n\nSecond document.\n');
    writeFileSync(join(root, 'wiki.md'), '# Wiki\n\n[[b#File B|Read file B]]\n');

    // A document long enough to scroll, with a link to a host file outside the workspace and one to
    // the repository's own top-level folder that is named like a host root.
    outside = mkdtempSync(join(tmpdir(), 'fp-tab-host-'));
    writeFileSync(join(outside, 'host.md'), '# Host file\n');
    const repoFolder = join(root, 'data', basename(outside));
    mkdirSync(repoFolder, { recursive: true });
    writeFileSync(join(repoFolder, 'schema.md'), '# Repo schema\n');
    const prose = 'The quick brown fox jumps over the lazy dog and keeps going. '.repeat(12);
    const sections = Array.from({ length: 30 }, (_, i) => `## Section ${i + 1}\n\n${prose}\n`).join('\n');
    writeFileSync(
      join(root, 'long.md'),
      `# Long\n\n[host](${join(outside, 'host.md')}) [repo](/data/${basename(outside)}/schema.md)\n\n${sections}`
    );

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
    await page.goto(previewUrl('a.md'), { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#filePreviewBody .file-preview-md h1');
  }, 90000);

  afterAll(async () => {
    if (browser) await browser.close();
    if (server) await server.stop();
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }, 60000);

  const previewUrl = (name: string) =>
    `http://localhost:${server.boundPort}/file-preview?session=${encodeURIComponent(sessionId)}&path=${encodeURIComponent(join(root, name))}`;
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

    // Re-open the grid, pick a.md by name (the grid lists newest first), and step between files with arrow keys.
    await page.click('#filePreviewFolderBtn');
    await page.waitForSelector('#folderGridOverlay.visible .folder-grid-tile');
    await page.click('#folderGridOverlay .folder-grid-tile[title^="a.md"]');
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

  it('asks before a tile replaces an unsaved edit, and Escape closes the grid over the editor', async () => {
    await page.goto(previewUrl('a.md'), { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#filePreviewEditBtn:not([hidden])');
    await page.click('#filePreviewEditBtn');
    await page.locator('textarea.file-preview-editor').press('End');
    await page.keyboard.type(' unsaved');

    await page.click('#filePreviewFolderBtn');
    await page.waitForSelector('#folderGridOverlay.visible .folder-grid-tile');
    const dialogs: string[] = [];
    page.once('dialog', (d) => {
      dialogs.push(d.message());
      void d.dismiss();
    });
    await page.click('#folderGridOverlay .folder-grid-tile[title^="b.md"]');
    expect(dialogs).toEqual(['Discard unsaved changes?']);

    await page.keyboard.press('Escape');
    expect(await isVisible('#folderGridOverlay')).toBe(false);
    expect(await page.inputValue('textarea.file-preview-editor')).toContain('unsaved');

    // Drop the edit so the next test can navigate without the unload prompt.
    page.once('dialog', (d) => void d.accept());
    await page.click('#filePreviewEditBar button:has-text("Cancel")');
    await page.waitForSelector('#filePreviewBody .file-preview-md h1');
  });

  it('keeps the place when the outline or Reading view reflows the document', async () => {
    await page.goto(previewUrl('long.md'), { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#filePreviewOutlineBtn:not([hidden])');
    // With and without the browser's own scroll anchoring (not every browser has it).
    for (const anchoring of ['none', 'auto']) {
      await page.evaluate((value) => {
        const body = document.getElementById('filePreviewBody')!;
        body.style.setProperty('overflow-anchor', value);
        const target = [...body.querySelectorAll('h2')].find((h) => h.textContent === 'Section 20')!;
        body.scrollTop += target.getBoundingClientRect().top - body.getBoundingClientRect().top - 5;
      }, anchoring);
      const state = () =>
        page.evaluate(async () => {
          await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
          const body = document.getElementById('filePreviewBody')!;
          const target = [...body.querySelectorAll('h2')].find((h) => h.textContent === 'Section 20')!;
          return {
            offset: Math.round(target.getBoundingClientRect().top - body.getBoundingClientRect().top),
            width: target.getBoundingClientRect().width,
          };
        });
      const before = await state();
      for (const button of ['#filePreviewOutlineBtn', '#filePreviewReadingBtn', '#filePreviewReadingBtn']) {
        const was = await state();
        await page.click(button);
        const now = await state();
        expect(now.width, `${button} ${anchoring}`).not.toBe(was.width);
        expect(Math.abs(now.offset - before.offset), `${button} ${anchoring}`).toBeLessThanOrEqual(2);
      }
      expect(await page.textContent('#filePreviewOutlineList [aria-current]')).toBe('Section 20');
      await page.click('#filePreviewOutlineBtn');
    }
  });

  it('opens host-path links, and the repository folder of the same name when the host has none', async () => {
    await page.goto(previewUrl('long.md'), { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#filePreviewBody a.rv-path');
    await page.click('#filePreviewBody a.rv-path:text-is("host")');
    await page.waitForSelector('#filePreviewBody h1:text-is("Host file")');
    await page.click('#filePreviewBackBtn');
    await page.waitForSelector('#filePreviewBody h1:text-is("Long")');
    await page.click('#filePreviewBody a.rv-path:text-is("repo")');
    await page.waitForSelector('#filePreviewBody h1:text-is("Repo schema")');
    // One step back is the document, not the host path that failed.
    await page.click('#filePreviewBackBtn');
    await page.waitForSelector('#filePreviewBody h1:text-is("Long")');
  });

  it('opens a middle-clicked wiki link in a browser tab or the desktop overlay', async () => {
    const wikiLink = (view: Page) => view.locator('#filePreviewBody').getByRole('link', { name: 'Read file B' });
    await page.goto(previewUrl('wiki.md'), { waitUntil: 'domcontentloaded' });
    const [tab] = await Promise.all([page.context().waitForEvent('page'), wikiLink(page).click({ button: 'middle' })]);
    try {
      await tab.waitForSelector('#filePreviewBody h1:text-is("File B")');
      expect(new URL(tab.url()).searchParams.get('heading')).toBe('File B');
      expect(await previewHeading()).toBe('Wiki');
    } finally {
      await tab.close();
    }

    const desktop = await browser.newContext({ viewport: { width: 1100, height: 700 } });
    try {
      await desktop.addInitScript(() => Object.assign(window, { CodemanHost: { openWindow: () => false } }));
      const view = await desktop.newPage();
      await view.goto(previewUrl('wiki.md'), { waitUntil: 'domcontentloaded' });
      await wikiLink(view).click({ button: 'middle' });
      await view.waitForSelector('#filePreviewBody h1:text-is("File B")');
      expect(desktop.pages()).toHaveLength(1);
    } finally {
      await desktop.close();
    }
  });
});
