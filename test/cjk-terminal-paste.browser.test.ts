/**
 * @fileoverview Real-Chromium coverage for pasting onto xterm's hidden textarea
 * while the CJK input field is visible (Send on Enter and live mode).
 *
 * The unit harness has no browser default paste action, so it cannot catch
 * Shift+Insert inserting text twice after the self-heal moves focus into
 * #cjkInput during the paste event, nor can it drive Ctrl+V's real paste
 * trap flow. This suite loads the real app served by an ephemeral WebServer
 * and checks that both Shift+Insert and Ctrl+V deliver clipboard text exactly
 * once in both modes.
 *
 * Browser-driven, excluded from `npm run test:ci`:
 *   npm run test:browser -- test/cjk-terminal-paste.browser.test.ts
 *
 * Port: ephemeral
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { WebServer } from '../src/web/server.js';

const SESSION_ID = 'cjk-paste-probe';
const CLIPBOARD_TEXT = 'PASTE';

interface ProbeWindow {
  app: {
    activeSessionId: string | null;
    _localEchoEnabled: boolean;
    _serverCjkOverride?: boolean;
    _enqueueReliableInput: (sessionId: string, chunk: string) => void;
    _sendCjkPrompt: (text: string, sessionId?: string) => boolean;
    _updateCjkInputState?: () => void;
    loadAppSettingsFromStorage: () => Record<string, unknown>;
    saveAppSettingsToStorage: (settings: Record<string, unknown>) => void;
    sessions: Map<string, { id: string; mode: string }>;
    terminal: { focus(): void; textarea?: HTMLTextAreaElement };
  };
  cjkActive?: boolean;
  __wire: string[];
  __prompts: string[];
}

describe('CJK terminal paste in Chromium (Shift+Insert and Ctrl+V)', () => {
  let server: WebServer;
  let browser: Browser;
  let context: BrowserContext;
  let page: Page;
  let baseUrl: string;

  beforeAll(async () => {
    server = new WebServer(0, false, true);
    await server.start();
    baseUrl = `http://localhost:${server.boundPort}`;
    browser = await chromium.launch({ headless: true });
    context = await browser.newContext({
      permissions: ['clipboard-read', 'clipboard-write'],
    });
    page = await context.newPage();
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => Boolean((window as unknown as ProbeWindow).app?.terminal?.textarea), null, {
      timeout: 30000,
    });
  }, 90000);

  afterAll(async () => {
    if (context) await context.close();
    if (browser) await browser.close();
    if (server) await server.stop();
  }, 60000);

  beforeEach(async () => {
    await page.evaluate((text) => navigator.clipboard.writeText(text), CLIPBOARD_TEXT);
  });

  async function setupCjkMode(holdUntilEnter: boolean): Promise<void> {
    await page.evaluate(
      ({ sessionId, hold }) => {
        const w = window as unknown as ProbeWindow;
        const app = w.app;
        w.__wire = [];
        w.__prompts = [];
        app.activeSessionId = sessionId;
        app.sessions.set(sessionId, { id: sessionId, mode: 'claude' });
        app._localEchoEnabled = false;
        app._enqueueReliableInput = (_sid: string, chunk: string) => {
          w.__wire.push(chunk);
        };
        app._sendCjkPrompt = (text: string) => {
          w.__prompts.push(text);
          return true;
        };
        const settings = app.loadAppSettingsFromStorage();
        settings.cjkInputEnabled = true;
        settings.cjkInputHoldUntilEnter = hold;
        app.saveAppSettingsToStorage(settings);
        app._serverCjkOverride = true;
        app._updateCjkInputState?.();
        const cjkEl = document.getElementById('cjkInput') as HTMLTextAreaElement;
        cjkEl.value = '\u200B';
        cjkEl.focus();
      },
      { sessionId: SESSION_ID, hold: holdUntilEnter }
    );
  }

  async function focusTerminalTextareaWhileGateActive(): Promise<void> {
    await page.evaluate(() => {
      const w = window as unknown as ProbeWindow;
      w.app.terminal.textarea?.focus();
    });
    const state = await page.evaluate(() => ({
      activeIsXterm: document.activeElement === (window as unknown as ProbeWindow).app.terminal.textarea,
      cjkActive: (window as unknown as ProbeWindow).cjkActive === true,
    }));
    expect(state).toEqual({ activeIsXterm: true, cjkActive: true });
  }

  async function readState() {
    return page.evaluate(() => {
      const w = window as unknown as ProbeWindow;
      const cjkEl = document.getElementById('cjkInput') as HTMLTextAreaElement;
      return {
        cjkText: cjkEl.value.replace(/\u200B/g, ''),
        focusedId: document.activeElement?.id || '',
        wire: [...w.__wire],
        prompts: [...w.__prompts],
      };
    });
  }

  it.each(['Shift+Insert', 'Control+v'])(
    'Send on Enter: %s delivers clipboard text once into held draft',
    async (combo) => {
      await setupCjkMode(true);
      await page.keyboard.type('draft ');
      await focusTerminalTextareaWhileGateActive();

      await page.keyboard.press(combo);
      await page.waitForTimeout(150);

      const afterPaste = await readState();
      expect(afterPaste.cjkText).toBe(`draft ${CLIPBOARD_TEXT}`);
      expect(afterPaste.focusedId).toBe('cjkInput');
      expect(afterPaste.wire).toEqual([]);

      await page.keyboard.press('Enter');
      await page.waitForTimeout(100);

      const afterEnter = await readState();
      expect(afterEnter.prompts).toEqual([`draft ${CLIPBOARD_TEXT}`]);
      expect(afterEnter.wire).toEqual([]);
    }
  );

  it.each(['Shift+Insert', 'Control+v'])('Send on Enter: %s pastes at the caret of the held draft', async (combo) => {
    await setupCjkMode(true);
    await page.keyboard.type('foobar');
    for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowLeft');
    await focusTerminalTextareaWhileGateActive();

    await page.keyboard.press(combo);
    await page.waitForTimeout(150);
    expect((await readState()).cjkText).toBe(`foo${CLIPBOARD_TEXT}bar`);

    // Typing and Backspace on the terminal act at the same caret.
    await focusTerminalTextareaWhileGateActive();
    await page.keyboard.press('Backspace');
    await focusTerminalTextareaWhileGateActive();
    await page.keyboard.type('x');
    await page.waitForTimeout(100);

    const state = await readState();
    expect(state.cjkText).toBe(`foo${CLIPBOARD_TEXT.slice(0, -1)}xbar`);
    expect(state.wire).toEqual([]);
  });

  it.each(['Shift+Insert', 'Control+v'])('Live mode: %s delivers clipboard text once to the session', async (combo) => {
    await setupCjkMode(false);
    await focusTerminalTextareaWhileGateActive();

    await page.keyboard.press(combo);
    await page.waitForTimeout(300);

    const afterPaste = await readState();
    expect(afterPaste.wire.join('')).toBe(CLIPBOARD_TEXT);
    expect(afterPaste.cjkText).toBe('');
    expect(afterPaste.focusedId).toBe('cjkInput');
  });
});
