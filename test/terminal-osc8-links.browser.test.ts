import { readFileSync } from 'node:fs';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';
import { WebServer } from '../src/web/server.js';

const root = new URL('../', import.meta.url);
const xterm = readFileSync(new URL('node_modules/@xterm/xterm/lib/xterm.js', root), 'utf8');
const css = readFileSync(new URL('node_modules/@xterm/xterm/css/xterm.css', root), 'utf8');
const terminalUi = readFileSync(new URL('src/web/public/terminal-ui.js', root), 'utf8');

it('opens a wrapped OSC 8 URL once without forwarding a mouse click', async () => {
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ deviceScaleFactor: 1 });
    await context.route('https://docs.example.com/**', (route) => route.fulfill({ body: 'Document' }));
    const page = await context.newPage();
    const confirmed: string[] = [];
    page.on('dialog', async (dialog) => {
      confirmed.push(dialog.message());
      await dialog.accept();
    });
    await page.setContent('<div id="terminal"></div>');
    await page.addStyleTag({ content: css });
    await page.addScriptTag({ content: xterm });
    await page.addScriptTag({ content: 'window.CodemanApp = class CodemanApp {};' });
    await page.addScriptTag({ content: terminalUi });
    const rawUrl = 'https://docs.example.com/Shared Documents/Event Demos/Demo Booth.pptx?web=1';
    const position = await page.evaluate(async (url) => {
      const harness = window as typeof window & {
        CodemanApp: new () => {
          terminal: unknown;
          _terminalOsc8LinkHandler: () => import('@xterm/xterm').ILinkHandler;
          _shouldReportMouseToCli: () => boolean;
          _sendSyntheticSgrTap: () => void;
          registerFilePathLinkProvider: () => void;
          _handleDesktopTerminalClick: (event: MouseEvent) => void;
        };
        Terminal: typeof import('@xterm/xterm').Terminal;
      };
      const app = new harness.CodemanApp();
      const terminal = new harness.Terminal({
        cols: 24,
        rows: 5,
        allowProposedApi: true,
        linkHandler: app._terminalOsc8LinkHandler(),
      });
      app.terminal = terminal;
      const reports: number[] = [];
      Object.assign(window, { osc8Reports: reports });
      app._shouldReportMouseToCli = () => true;
      app._sendSyntheticSgrTap = () => reports.push(1);
      const mount = document.getElementById('terminal')!;
      terminal.open(mount);
      app.registerFilePathLinkProvider();
      mount.addEventListener('click', (event) => app._handleDesktopTerminalClick(event));
      await new Promise<void>((resolve) =>
        terminal.write(`\x1b]8;;${url}\x07${url}\x1b]8;;\x07\r\nOrdinary terminal text`, resolve)
      );
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      const rect = mount.querySelector('.xterm-screen')!.getBoundingClientRect();
      const width = rect.width / terminal.cols;
      const height = rect.height / terminal.rows;
      return { x: rect.left + width * 2.5, linkY: rect.top + height * 2.5, plainY: rect.top + height * 4.5 };
    }, rawUrl);
    await page.mouse.move(position.x, position.linkY);
    const [popup] = await Promise.all([context.waitForEvent('page'), page.mouse.click(position.x, position.linkY)]);
    await popup.waitForLoadState('domcontentloaded');
    await page.mouse.move(position.x, position.plainY);
    await page.mouse.click(position.x, position.plainY);
    const url = new URL(rawUrl).href;
    expect(confirmed).toEqual([`Open this link?\n\n${url}`]);
    expect(popup.url()).toBe(url);
    expect(context.pages()).toHaveLength(2);
    expect(await page.evaluate(() => (window as Window & { osc8Reports?: number[] }).osc8Reports)).toEqual([1]);
  } finally {
    await browser.close();
  }
}, 15000);

// The app's own touch listeners, over the real page. A shell session never cancels
// touchstart, so Chromium holds back its compatibility mouse pair until the dialog
// closes, which is after the mouse guard (450 ms) ran out: a touchend left alone
// asked a second time and opened a second tab.
it.each(['accept', 'dismiss'] as const)(
  'asks once for a tapped OSC 8 link when the dialog stays open past the mouse guard (%s)',
  async (answer) => {
    const server = new WebServer(0, false, true);
    await server.start();
    const browser = await chromium.launch();
    try {
      const context = await browser.newContext({
        hasTouch: true,
        deviceScaleFactor: 1,
        viewport: { width: 1000, height: 800 },
      });
      await context.route('https://docs.example.com/**', (route) => route.fulfill({ body: 'Document' }));
      const page = await context.newPage();
      const confirmed: string[] = [];
      page.on('dialog', async (dialog) => {
        confirmed.push(dialog.message());
        await new Promise((resolve) => setTimeout(resolve, 1000));
        await dialog[answer]();
      });
      await page.goto(`http://localhost:${server.boundPort}`, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => document.body.classList.contains('app-loaded'), null, { timeout: 30000 });
      await page.waitForFunction(() => (window as any).app?.terminal, null, { timeout: 30000 });
      const rawUrl = 'https://docs.example.com/Shared Documents/Demo Booth.pptx?web=1';
      const point = await page.evaluate(async (url) => {
        const app = (window as any).app;
        app.sessions.set('osc8-probe', { id: 'osc8-probe', name: 'osc8-probe', mode: 'shell', status: 'idle' });
        app.activeSessionId = 'osc8-probe';
        app.hideWelcome();
        await new Promise<void>((resolve) =>
          app.terminal.write(`\x1bc\x1b]8;;${url}\x07Open the deck\x1b]8;;\x07\r\n\r\n$ `, resolve)
        );
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        const screen = document.querySelector('#terminalContainer .xterm-screen')!.getBoundingClientRect();
        const x = screen.left + (screen.width / app.terminal.cols) * 3.5;
        const y = screen.top + (screen.height / app.terminal.rows) * 0.5;
        return { x, y, intent: app._classifyMobileTerminalTap(x, y) };
      }, rawUrl);
      expect(point.intent).toBe('input'); // touchstart leaves this tap uncancelled
      await page.touchscreen.tap(point.x, point.y);
      await page.waitForTimeout(2500); // room for a second dialog and its answer
      expect(confirmed).toEqual([`Open this link?\n\n${new URL(rawUrl).href}`]);
      expect(context.pages()).toHaveLength(answer === 'accept' ? 2 : 1);
    } finally {
      await browser.close();
      await server.stop();
    }
  },
  90000
);
