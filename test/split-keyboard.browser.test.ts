/**
 * @fileoverview Keyboard routing across a split-view tab switch and terminal capture retry.
 *
 * Port: ephemeral (new WebServer(0, false, true), read through server.boundPort)
 */

import { afterAll, beforeAll, expect, it } from 'vitest';
import { chromium, type Browser, type Page, type Route } from 'playwright';
import { WebServer } from '../src/web/server.js';

let server: WebServer;
let browser: Browser;

beforeAll(async () => {
  server = new WebServer(0, false, true);
  await server.start();
  browser = await chromium.launch({ headless: true });
}, 60_000);

afterAll(async () => {
  await browser?.close();
  await server?.stop();
}, 30_000);

async function capture(route: Route, text: string, oversized = false) {
  const full = new URL(route.request().url()).searchParams.get('full') === '1';
  await route.fulfill({
    json: {
      success: true,
      data: {
        terminalBuffer: text + '\r\n',
        status: 'idle',
        source: full ? 'mux-full-history' : 'mux-visible',
        paneHistoryLines: 20,
        ...(oversized && { captureCols: 500, captureRows: 200 }),
      },
    },
  });
}

async function openSplit(page: Page, chatViewDefault: boolean, primary: 'alder' | 'cedar' = 'alder') {
  const keys: Record<string, string[]> = { alder: [], birch: [], cedar: [] };
  await page.route('**/api/sessions/*/input', (route) => {
    const request = route.request();
    if (request.method() !== 'POST') return route.fallback();
    const id = new URL(request.url()).pathname.split('/')[3];
    keys[id].push(request.postDataJSON().input);
    return route.fulfill({ json: { success: true, data: {} } });
  });
  await page.routeWebSocket('**/ws/sessions/*/terminal*', (socket) => {
    const id = new URL(socket.url()).pathname.split('/')[3];
    socket.onMessage((message) => {
      const frame = JSON.parse(message.toString());
      if (frame.t === 'i') keys[id].push(frame.d);
    });
  });
  await page.route('**/api/sessions/*/terminal*', (route) => capture(route, 'initial'));
  await page.addInitScript((chatViewDefault) => {
    localStorage.setItem('codeman-app-settings', JSON.stringify({ chatViewDefault }));
  }, chatViewDefault);
  await page.goto(`http://localhost:${server.boundPort}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(
    () => document.body.classList.contains('app-loaded') && (window as any).app?._initGeneration > 0
  );
  await page.evaluate(async (primary) => {
    const app = (window as any).app;
    app.sessionOrder = ['alder', 'birch', 'cedar'];
    for (const id of app.sessionOrder) {
      app.sessions.set(id, {
        id,
        name: id,
        status: 'idle',
        workingDir: '/tmp',
        mode: id === 'cedar' ? 'claude' : 'shell',
      });
    }
    app.hideWelcome();
    app._fullRenderSessionTabs();
    await app.selectSession('cedar');
    if (primary === 'alder') await app.selectSession('alder');
    await app.openSplitPane('birch');
  }, primary);
  await page.locator('.terminal-pane-b .xterm-screen').waitFor();
  return keys;
}

async function holdCedarLoad(page: Page) {
  const pending: Route[] = [];
  await page.route('**/api/sessions/cedar/terminal*', (route) => {
    pending.push(route);
  });
  return pending;
}

async function finishCedarLoad(page: Page, pending: Route[]) {
  await capture(pending.at(-1)!, 'cedar loaded');
  await page.waitForFunction(() => {
    const app = (window as any).app;
    const buffer = app.terminal.buffer.active;
    return (
      !app._isLoadingBuffer &&
      app._wsSessionId === 'cedar' &&
      app._ws?.readyState === WebSocket.OPEN &&
      Array.from({ length: buffer.length }, (_, i) => buffer.getLine(i)?.translateToString(true)).includes(
        'cedar loaded'
      )
    );
  });
}

for (const retry of [false, true]) {
  for (const scenario of ['during', 'before', 'never', 'chat', 'touch'] as const) {
    if (retry && scenario === 'touch') continue;
    it(`routes keys to ${scenario === 'before' || scenario === 'never' ? 'C' : 'B'} (Pane B click: ${scenario}, retry: ${retry})`, async () => {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, hasTouch: scenario === 'touch' });
      page.setDefaultTimeout(5000);
      try {
        const chat = scenario === 'chat';
        const keys = await openSplit(page, chat);
        const pane = page.locator('.terminal-pane-b .xterm-screen');
        const pending = await holdCedarLoad(page);
        const before = scenario === 'before';
        const clickDuring = !before && scenario !== 'never';
        if (before) {
          await pane.click();
          await page.keyboard.press('w');
          await expect.poll(() => keys.birch).toEqual(['w']);
        }
        await page.locator('[data-id="cedar"] .tab-name').click();
        await expect.poll(() => pending.length).toBe(1);
        if (clickDuring) await pane.click();
        await page.keyboard.press('x');
        if (retry) {
          await capture(pending[0], 'oversized', true);
          await expect.poll(() => pending.length).toBe(2);
          await page.keyboard.press('y');
        }
        await finishCedarLoad(page, pending);
        const input = page.locator('.chat-view-input');
        if (chat) await input.waitFor();
        await page.waitForTimeout(100);
        await page.keyboard.press('z');
        const typed = retry ? ['x', 'y', 'z'] : ['x', 'z'];
        expect(pending.length).toBe(retry ? 2 : 1);
        expect(await page.evaluate(() => (window as any).app.activeSessionId)).toBe('cedar');
        if (chat) expect.soft(await input.inputValue()).toBe('');
        await expect
          .poll(() => keys)
          .toEqual({
            alder: [],
            birch: clickDuring ? typed : before ? ['w'] : [],
            cedar: clickDuring ? [] : typed,
          });
      } finally {
        await page.close();
      }
    });
  }
}

for (const retry of [false, true]) {
  for (const scenario of ['close split', 'header after Pane B', 'header only'] as const) {
    if (!retry && scenario === 'close split') continue;
    it(`returns typing to cedar after losing focus (${scenario}, retry: ${retry})`, async () => {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      page.setDefaultTimeout(5000);
      try {
        const keys = await openSplit(page, false);
        const pending = await holdCedarLoad(page);
        await page.locator('[data-id="cedar"] .tab-name').click();
        await expect.poll(() => pending.length).toBe(1);
        if (scenario !== 'header only') await page.locator('.terminal-pane-b .xterm-screen').click();
        if (retry) {
          await capture(pending[0], 'oversized', true);
          await expect.poll(() => pending.length).toBe(2);
        }
        if (scenario === 'close split') {
          await page.locator('.terminal-pane-b .terminal-pane-b-close').click();
        } else {
          const settings = page.locator('header .btn-settings');
          await settings.focus();
          expect(await settings.evaluate((el) => el === document.activeElement)).toBe(true);
        }
        await finishCedarLoad(page, pending);
        await page.keyboard.press('z');
        await expect.poll(() => keys).toEqual({ alder: [], birch: [], cedar: ['z'] });
      } finally {
        await page.close();
      }
    });
  }

  it(`leaves terminal and chat inputs unfocused on touch screens (retry: ${retry})`, async () => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, hasTouch: true });
    page.setDefaultTimeout(5000);
    try {
      await openSplit(page, false);
      const pending = await holdCedarLoad(page);
      const focused = page.locator('.xterm-helper-textarea:focus, .chat-view-input:focus');
      await page.locator('[data-id="cedar"] .tab-name').click();
      expect.soft(await focused.count()).toBe(0);
      await expect.poll(() => pending.length).toBe(1);
      if (retry) {
        await capture(pending[0], 'oversized', true);
        await expect.poll(() => pending.length).toBe(2);
      }
      await finishCedarLoad(page, pending);
      expect(await focused.count()).toBe(0);
    } finally {
      await page.close();
    }
  });
}

for (const draft of [false, true]) {
  it(`gives cedar's chat input the keyboard after loading (draft: ${draft})`, async () => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(5000);
    try {
      const keys = await openSplit(page, true);
      const input = page.locator('.chat-view-input');
      if (draft) {
        await page.evaluate(() => (window as any).app.selectSession('cedar'));
        await input.click();
        await page.keyboard.type('draft');
        await page.evaluate(() => (window as any).app.selectSession('alder'));
      }
      const pending = await holdCedarLoad(page);
      await page.locator('[data-id="cedar"] .tab-name').click();
      await expect.poll(() => pending.length).toBe(1);
      await finishCedarLoad(page, pending);
      await input.waitFor();
      if (draft) {
        expect(await input.inputValue()).toBe('draft');
        expect(await input.evaluate((el) => el === document.activeElement)).toBe(true);
      } else {
        await page.keyboard.type('hello');
        expect(await input.inputValue()).toBe('hello');
      }
      expect(keys).toEqual({ alder: [], birch: [], cedar: [] });
    } finally {
      await page.close();
    }
  });
}

it('keeps typing in Pane B when it takes focus in the same task as chat selection', async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(5000);
  try {
    const keys = await openSplit(page, true);
    await holdCedarLoad(page);
    await page.evaluate(() => {
      void (window as any).app.selectSession('cedar');
      document.querySelector<HTMLTextAreaElement>('.terminal-pane-b .xterm-helper-textarea')!.focus();
      return new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    });
    await page.keyboard.press('z');
    expect.soft(await page.locator('.chat-view-input').inputValue()).toBe('');
    await expect.poll(() => keys).toEqual({ alder: [], birch: ['z'], cedar: [] });
  } finally {
    await page.close();
  }
});

it('routes typing from Pane B to cedar immediately on Alt+3 and after loading', async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(5000);
  try {
    const keys = await openSplit(page, false);
    const pending = await holdCedarLoad(page);
    await page.locator('.terminal-pane-b .xterm-screen').click();
    await page.keyboard.press('w');
    await expect.poll(() => keys.birch).toEqual(['w']);
    await page.keyboard.press('Alt+3');
    await expect.poll(() => pending.length).toBe(1);
    await page.keyboard.press('x');
    await expect.poll(() => keys).toEqual({ alder: [], birch: ['w'], cedar: ['x'] });
    await finishCedarLoad(page, pending);
    await page.keyboard.press('z');
    await expect.poll(() => keys).toEqual({ alder: [], birch: ['w'], cedar: ['x', 'z'] });
  } finally {
    await page.close();
  }
});

it("routes typing from Pane B to cedar's chat input on Alt+Shift+C", async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(5000);
  try {
    const keys = await openSplit(page, false, 'cedar');
    await page.locator('.terminal-pane-b .xterm-screen').click();
    await page.keyboard.press('w');
    await expect.poll(() => keys.birch).toEqual(['w']);
    await page.keyboard.press('Alt+Shift+C');
    await page.evaluate(() => {
      return new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    });
    await page.keyboard.type('hello');
    expect(await page.locator('.chat-view-input').inputValue()).toBe('hello');
    expect(keys.birch).toEqual(['w']);
  } finally {
    await page.close();
  }
});
