/**
 * @fileoverview Folding or unfolding a phone on the home screen swaps the home
 * surface in place, whichever width the page loaded at (#702).
 *
 * Both breakpoint listeners (the phone overview's `(max-width: 599px)` and the
 * home list's, then `(min-width: 1180px)`, now the 1024px sidebar dock
 * breakpoint since #888) used to be wired from the first show of their own
 * surface. A page that loaded wide never showed the phone overview, so folding
 * it to phone width left the welcome screen up until something called
 * `showWelcome()` again. They are now installed once at startup.
 *
 * Real server, real Chromium, one page per direction, resized across 599/600
 * and 767/768 in both directions with no navigation, plus a height-only resize
 * (the on-screen keyboard) that must not re-decide the surface. Since #888 the
 * home list stays on screen from 600px up, so the walk also passes through its
 * three layouts (absolute rail, two columns, stacked) and checks at each stop
 * that the list does not overlap the welcome content.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { WebServer } from '../src/web/server.js';

type Surface = { welcome: boolean; overview: boolean; rail: boolean };

describe('home surface follows a fold or unfold without a reload', () => {
  let server: WebServer;
  let browser: Browser;
  let workDir: string;

  beforeAll(async () => {
    server = new WebServer(0, false, true);
    await server.start();
    // One session, so the desktop rail has a row to show (it hides when empty).
    workDir = mkdtempSync(join(tmpdir(), 'home-breakpoint-'));
    const res = await fetch(`http://localhost:${server.boundPort}/api/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workingDir: workDir }),
    });
    expect(res.ok).toBe(true);
    browser = await chromium.launch({ headless: true });
  }, 90000);

  afterAll(async () => {
    if (browser) await browser.close();
    if (server) await server.stop();
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  }, 60000);

  async function open(width: number, height: number): Promise<[BrowserContext, Page]> {
    const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 });
    const page = await context.newPage();
    await page.goto(`http://localhost:${server.boundPort}`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => (window as any).app?.terminal, null, { timeout: 30000 });
    // The load selects the one session; Home is where a fold has to swap surfaces.
    await page.waitForFunction(() => (window as any).app?.sessions?.size > 0, null, { timeout: 30000 });
    await page.evaluate(() => (window as any).app.goHome());
    await page.waitForFunction(
      () =>
        document.getElementById('welcomeOverlay')?.classList.contains('visible') ||
        document.getElementById('mobileOverview')?.classList.contains('visible'),
      null,
      { timeout: 30000 }
    );
    return [context, page];
  }

  const surface = (page: Page): Promise<Surface> =>
    page.evaluate(() => {
      const overview = document.getElementById('mobileOverview')!;
      const rail = document.getElementById('homeSessions')!;
      return {
        welcome: document.getElementById('welcomeOverlay')!.classList.contains('visible'),
        overview: !overview.hidden && overview.classList.contains('visible'),
        rail: !rail.hidden,
      };
    });

  /** Resize, then wait until the surface settles on what that width should show. */
  async function resizeTo(page: Page, width: number, height: number, expected: Surface) {
    await page.setViewportSize({ width, height });
    await expect
      .poll(() => surface(page), { timeout: 5000, message: `surface at ${width}x${height}` })
      .toEqual(expected);
  }

  const PHONE: Surface = { welcome: false, overview: true, rail: false };
  // Unfolded foldables / tablets (600-1179px) show the welcome screen WITH the
  // responsive Open Tabs list (stacked <=859px, 2-column 860-1179px) so live
  // sessions never vanish across a fold/unfold.
  const WIDE: Surface = { welcome: true, overview: false, rail: true };

  /** Verify #homeSessions is rendered with non-zero size and does not overlap .welcome-content. */
  async function assertHomeSessionsNoOverlap(page: Page, label: string) {
    const boxes = await page.evaluate(() => {
      const rail = document.getElementById('homeSessions')!.getBoundingClientRect();
      const content = document.querySelector('#welcomeOverlay .welcome-content')!.getBoundingClientRect();
      return {
        rail: { left: rail.left, right: rail.right, top: rail.top, bottom: rail.bottom, w: rail.width, h: rail.height },
        content: {
          left: content.left,
          right: content.right,
          top: content.top,
          bottom: content.bottom,
          w: content.width,
          h: content.height,
        },
      };
    });
    expect(boxes.rail.w, `${label}: rail width`).toBeGreaterThan(200);
    expect(boxes.rail.h, `${label}: rail height`).toBeGreaterThan(40);
    const overlapsX = boxes.rail.left < boxes.content.right - 1 && boxes.rail.right > boxes.content.left + 1;
    const overlapsY = boxes.rail.top < boxes.content.bottom - 1 && boxes.rail.bottom > boxes.content.top + 1;
    expect(overlapsX && overlapsY, `${label}: rail overlaps welcome-content ${JSON.stringify(boxes)}`).toBe(false);
  }

  it('loaded wide: folding to phone width shows the phone overview, unfolding keeps live sessions visible at every width', async () => {
    const [context, page] = await open(1440, 900);
    try {
      expect(await surface(page)).toEqual(WIDE);
      await assertHomeSessionsNoOverlap(page, '1440px');
      await resizeTo(page, 1124, 900, WIDE);
      await assertHomeSessionsNoOverlap(page, '1124px (Find N5 unfolded)');
      await resizeTo(page, 860, 900, WIDE);
      await assertHomeSessionsNoOverlap(page, '860px (2-col floor)');
      await resizeTo(page, 768, 900, WIDE);
      await assertHomeSessionsNoOverlap(page, '768px (tablet stacked)');
      await resizeTo(page, 626, 900, WIDE);
      await assertHomeSessionsNoOverlap(page, '626px (Duo unfolded)');
      await resizeTo(page, 600, 900, WIDE);
      await assertHomeSessionsNoOverlap(page, '600px (stacked floor)');
      await resizeTo(page, 599, 900, PHONE);
      await resizeTo(page, 390, 844, PHONE);
      await resizeTo(page, 600, 900, WIDE);
      await resizeTo(page, 767, 900, WIDE);
      await resizeTo(page, 768, 900, WIDE);
      await resizeTo(page, 1124, 900, WIDE);
      await resizeTo(page, 1440, 900, WIDE);
      // A straight fold, the way a real device changes posture, in one step.
      await resizeTo(page, 390, 844, PHONE);
    } finally {
      await context.close();
    }
  }, 60000);

  it('loaded narrow: unfolding keeps live sessions visible from 600px to desktop, folding brings the overview back', async () => {
    const [context, page] = await open(390, 844);
    try {
      expect(await surface(page)).toEqual(PHONE);
      await resizeTo(page, 599, 844, PHONE);
      await resizeTo(page, 600, 844, WIDE);
      await assertHomeSessionsNoOverlap(page, 'narrow->600px');
      await resizeTo(page, 767, 844, WIDE);
      await resizeTo(page, 768, 844, WIDE);
      await resizeTo(page, 1124, 900, WIDE);
      await assertHomeSessionsNoOverlap(page, 'narrow->1124px');
      await resizeTo(page, 1440, 900, WIDE);
      await resizeTo(page, 768, 900, WIDE);
      await resizeTo(page, 767, 900, WIDE);
      await resizeTo(page, 600, 900, WIDE);
      await resizeTo(page, 599, 900, PHONE);
    } finally {
      await context.close();
    }
  }, 60000);

  it('a height-only resize (the on-screen keyboard) does not re-decide the home surface', async () => {
    const [context, page] = await open(1440, 900);
    try {
      await resizeTo(page, 390, 844, PHONE);
      await page.evaluate(() => {
        const app = (window as any).app;
        app.__showWelcomeCalls = 0;
        const original = app.showWelcome;
        app.showWelcome = function (...args: unknown[]) {
          app.__showWelcomeCalls++;
          return original.apply(this, args);
        };
      });
      await page.setViewportSize({ width: 390, height: 480 });
      await page.waitForTimeout(400);
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(400);
      expect(await surface(page)).toEqual(PHONE);
      expect(await page.evaluate(() => (window as any).app.__showWelcomeCalls)).toBe(0);
    } finally {
      await context.close();
    }
  }, 60000);
});
