/**
 * A popped-out session window (`/session/:id`) and the dashboard's detached mark, over two real
 * pages. Chromium fires `beforeunload`, and no `pagehide`, when a page hands a desktop link to the
 * OS, and the page stays open: the pop-out must not announce itself closed then, or the dashboard
 * takes the session back and two windows size one PTY. A real close must still announce it.
 *
 * Browser-driven, so excluded from `npm run test:ci` (config/test-suites.ts). Run locally:
 *   npm run test:browser -- test/popout-desktop-link.browser.test.ts
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { WebServer } from '../src/web/server.js';

// The dashboard waits 1.5 s before it acts on 'redocked' (_scheduleRedock).
const PAST_REDOCK_GRACE_MS = 2500;

describe('pop-out window and the dashboard detached mark', () => {
  let server: WebServer;
  let browser: Browser;
  let context: BrowserContext;
  let dashboard: Page;
  let popout: Page;
  let root: string;
  let sessionId: string;

  const isDetached = () => dashboard.evaluate((id) => (window as any).app.detachedSessions.has(id), sessionId);
  /** Messages the dashboard received from the pop-out about closing. */
  const redocks = () =>
    dashboard.evaluate(() => (window as any).popoutMessages.filter((m: any) => m.type === 'redocked').length);
  const unloadEvents = () => popout.evaluate(() => (window as any).unloadEvents as string[]);

  beforeAll(async () => {
    root = mkdtempSync(join(homedir(), 'popout-link-'));
    server = new WebServer(0, false, true);
    await server.start();
    const res = await fetch(`http://localhost:${server.boundPort}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workingDir: root, mode: 'shell' }),
    });
    sessionId = (await res.json()).data.session.id;
    browser = await chromium.launch();
  }, 90000);

  afterAll(async () => {
    await browser?.close();
    await server?.stop();
    rmSync(root, { recursive: true, force: true });
  }, 60000);

  beforeEach(async () => {
    context = await browser.newContext();
    const origin = `http://localhost:${server.boundPort}`;
    dashboard = await context.newPage();
    await dashboard.goto(origin, { waitUntil: 'domcontentloaded' });
    await dashboard.waitForFunction((id) => (window as any).app?.sessions?.has(id), sessionId);
    await dashboard.evaluate(() => {
      const messages: unknown[] = [];
      Object.assign(window, { popoutMessages: messages });
      new BroadcastChannel('codeman-windows').addEventListener('message', (e) => messages.push(e.data));
    });
    // Opened by its URL, so the dashboard holds no window reference.
    popout = await context.newPage();
    await popout.goto(`${origin}/session/${sessionId}`, { waitUntil: 'domcontentloaded' });
    await popout.waitForFunction((id) => (window as any).app?.activeSessionId === id, sessionId);
    await popout.evaluate(() => {
      const events: string[] = [];
      Object.assign(window, { unloadEvents: events });
      for (const type of ['beforeunload', 'pagehide']) window.addEventListener(type, () => events.push(type));
      const app = (window as any).app;
      app.saveAppSettingsToStorage({ ...app.loadAppSettingsFromStorage(), customLinkSchemes: ['evernote'] });
    });
    await dashboard.waitForFunction((id) => (window as any).app.detachedSessions.has(id), sessionId);
    // Without the 5 s roll-call only the pop-out's own message can end the mark. (One that
    // lands during a close is answered by the dying window and delays the redock.)
    await dashboard.evaluate(() => clearInterval((window as any).app._detachLivenessTimer));
  }, 60000);

  afterEach(() => context?.close());

  it('stays detached when the pop-out hands a desktop link to the OS', async () => {
    await popout.evaluate(() => (window as any).app._openTerminalUrl('evernote:///view/x'));
    // The hand-off really ran, and is the event order this test is about.
    await expect.poll(unloadEvents).toEqual(['beforeunload']);
    await dashboard.waitForTimeout(PAST_REDOCK_GRACE_MS);

    expect(await unloadEvents()).toEqual(['beforeunload']);
    expect(await redocks()).toBe(0);
    expect(await isDetached()).toBe(true);
  }, 30000);

  it.each([
    ['the window is closed', () => popout.close({ runBeforeUnload: true })],
    ['the page is navigated away', () => popout.goto('about:blank')],
  ])(
    'goes back to the dashboard when %s',
    async (_name, leave) => {
      await leave();
      // One announcement per close.
      await expect.poll(redocks, { timeout: 3000 }).toBe(1);
      await expect.poll(isDetached, { timeout: 3000 }).toBe(false);
    },
    30000
  );

  it('keeps the mark across a reload of the pop-out', async () => {
    await popout.reload({ waitUntil: 'domcontentloaded' });
    await dashboard.waitForTimeout(PAST_REDOCK_GRACE_MS);
    expect(await redocks()).toBe(1);
    expect(await isDetached()).toBe(true);
  }, 30000);
});
