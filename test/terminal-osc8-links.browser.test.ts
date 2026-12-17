import { readFileSync } from 'node:fs';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';

const root = new URL('../', import.meta.url);
const xterm = readFileSync(new URL('node_modules/@xterm/xterm/lib/xterm.js', root), 'utf8');
const css = readFileSync(new URL('node_modules/@xterm/xterm/css/xterm.css', root), 'utf8');
const terminalUi = readFileSync(new URL('src/web/public/terminal-ui.js', root), 'utf8');

it.each(['mouse', 'touch'])(
  'opens a wrapped OSC 8 URL once without forwarding a %s gesture',
  async (gesture) => {
    const browser = await chromium.launch();
    try {
      const context = await browser.newContext({ hasTouch: gesture === 'touch', deviceScaleFactor: 1 });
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
            _isActionableMobileTerminalTap: () => boolean;
            _tapIsOnCaretLine: () => boolean;
            _contentTouchStartBlurs: () => boolean;
            _blurMobileTerminalInput: () => void;
            _focusMobileTerminalInput: () => void;
            registerFilePathLinkProvider: () => void;
            _handleDesktopTerminalClick: (event: MouseEvent) => void;
            _handleMobileTerminalTap: (touch: Touch, focused: boolean, intent: string) => void;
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
        app._isActionableMobileTerminalTap = () => false;
        app._tapIsOnCaretLine = () => false;
        app._contentTouchStartBlurs = () => true;
        app._blurMobileTerminalInput = () => {};
        app._focusMobileTerminalInput = () => {};
        const mount = document.getElementById('terminal')!;
        terminal.open(mount);
        app.registerFilePathLinkProvider();
        mount.addEventListener('click', (event) => app._handleDesktopTerminalClick(event));
        mount.addEventListener(
          'touchend',
          (event) => {
            event.preventDefault();
            app._handleMobileTerminalTap(event.changedTouches[0], false, 'content');
          },
          { passive: false }
        );
        await new Promise<void>((resolve) =>
          terminal.write(`\x1b]8;;${url}\x07${url}\x1b]8;;\x07\r\nOrdinary terminal text`, resolve)
        );
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        const rect = mount.querySelector('.xterm-screen')!.getBoundingClientRect();
        const width = rect.width / terminal.cols;
        const height = rect.height / terminal.rows;
        return { x: rect.left + width * 2.5, linkY: rect.top + height * 2.5, plainY: rect.top + height * 4.5 };
      }, rawUrl);
      const tap = gesture === 'touch' ? page.touchscreen.tap.bind(page.touchscreen) : page.mouse.click.bind(page.mouse);
      if (gesture === 'mouse') await page.mouse.move(position.x, position.linkY);
      const [popup] = await Promise.all([context.waitForEvent('page'), tap(position.x, position.linkY)]);
      await popup.waitForLoadState('domcontentloaded');
      if (gesture === 'mouse') await page.mouse.move(position.x, position.plainY);
      await tap(position.x, position.plainY);
      const url = new URL(rawUrl).href;
      expect(confirmed).toEqual([`Open this link?\n\n${url}`]);
      expect(popup.url()).toBe(url);
      expect(context.pages()).toHaveLength(2);
      expect(await page.evaluate(() => (window as Window & { osc8Reports?: number[] }).osc8Reports)).toEqual([1]);
    } finally {
      await browser.close();
    }
  },
  15000
);
