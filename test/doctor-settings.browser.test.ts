/** @fileoverview Settings > System > Diagnostics in a real browser with GET /api/doctor stubbed. */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright';
import { WebServer } from '../src/web/server.js';

const REPORT = {
  platform: { environment: 'linux' },
  summary: { ok: 2, requiredMissing: 1, optionalMissing: 1, exitCode: 1 },
  tmux: {
    client: { path: '/opt/tmux/bin/tmux', version: 'tmux 3.8a', buildDate: '2026-12-26T00:00:00.000Z' },
    destinationSocket: 'codeman',
    destinationClient: { path: '/opt/tmux/bin/tmux', version: 'tmux 3.8a', buildDate: '2026-12-26T00:00:00.000Z' },
    servers: [
      { socket: 'codeman', status: 'not running' },
      { socket: 'default', status: 'running', version: '3.6', pid: 123, paneCount: 2, versionMismatch: true },
    ],
  },
  tools: [
    {
      id: 'node',
      label: 'Node.js',
      category: 'core',
      required: true,
      usedBy: [],
      status: 'ok',
      version: '22.1.0',
      path: '/usr/bin/node',
    },
    {
      id: 'tmux',
      label: 'tmux',
      category: 'core',
      required: true,
      usedBy: [],
      status: 'ok',
      version: '3.8',
      path: '/opt/tmux/bin/tmux',
    },
    {
      id: 'claude',
      label: 'Claude CLI',
      category: 'core',
      required: true,
      usedBy: [],
      status: 'missing',
      installHint: 'https://claude.ai/download',
    },
    {
      id: 'codex',
      label: 'Codex CLI',
      category: 'core',
      required: false,
      usedBy: [],
      status: 'error',
      version: '0.179.0',
      path: '/opt/node/bin/codex',
      reason: 'installed at /opt/node/bin/codex, but the Codeman service cannot find it there',
      installHint: 'link it into /home/u/.local/bin',
    },
    // Host-supplied strings must be rendered as text, never as markup.
    {
      id: 'x',
      label: '<img src=x onerror=window.__pwned=1>',
      category: 'other',
      required: false,
      usedBy: [],
      status: 'missing',
    },
  ],
};

describe('Diagnostics panel in a real browser', () => {
  let server: WebServer;
  let browser: Browser;
  let page: Page;

  beforeAll(async () => {
    server = new WebServer(0, false, true);
    await server.start();
    browser = await chromium.launch({ headless: true });
    // A controlling service worker can swallow requests before page.route() sees them, letting the
    // real /api/doctor (a forked Node process) answer instead. Block it so the stub is reliable.
    page = await (await browser.newContext({ serviceWorkers: 'block' })).newPage();
    await page.goto(`http://localhost:${server.boundPort}`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => (window as any).app?.terminal, null, { timeout: 30000 });
    await page.evaluate(() => (window as any).app.openAppSettings());
  }, 90000);

  afterAll(async () => {
    if (browser) await browser.close();
    if (server) await server.stop();
  }, 60000);

  it('lists each tool with status, version, path and install hint, and renders host strings as text', async () => {
    await page.route('**/api/doctor', (route) =>
      route.fulfill({ contentType: 'application/json', body: JSON.stringify({ success: true, data: REPORT }) })
    );
    await page.click('#doctorRunBtn');
    await page.waitForFunction(() => /2 ok/.test(document.getElementById('doctorResult')?.textContent ?? ''));
    const text = await page.textContent('#doctorResult');
    expect(text).toContain('2 ok · 1 required missing · 1 optional missing (linux)');
    expect(text).toContain('✓ Node.js ok · 22.1.0');
    expect(text).toContain('/usr/bin/node');
    expect(text).toContain('✗ Claude CLI missing · required');
    const runtime = page.locator('#doctorResult section');
    expect(await runtime.isVisible()).toBe(true);
    const inventory = await runtime.textContent();
    expect(inventory).toContain('tmux runtime');
    expect(inventory).toContain('New sessions: codeman');
    expect(inventory).toContain('Installed version: tmux 3.8a');
    expect(inventory).toContain('Executable: /opt/tmux/bin/tmux');
    expect(inventory).toContain('Build date: 2026-12-26T00:00:00.000Z');
    expect(await runtime.locator('dt').allTextContents()).toEqual([
      'New sessions: codeman',
      'Socket: codeman',
      'Socket: default',
    ]);
    expect(inventory).toContain('Server is not running');
    expect(inventory).toContain('Server version: 3.6');
    expect(inventory).toContain('Panes: 2');
    expect(inventory).toContain('Version mismatch: running server differs from the installed client.');
    // A missing OPTIONAL tool is not an error: ○, as the terminal doctor marks it.
    expect(text).toContain('○ <img src=x onerror=window.__pwned=1> missing · optional');
    expect(text).toContain('Install: https://claude.ai/download');
    // Installed, but the service cannot find it: the fix belongs on that row too.
    expect(text).toContain('Install: link it into /home/u/.local/bin');
    expect(text).toContain('<img src=x onerror=window.__pwned=1>'); // shown literally
    expect(await page.evaluate(() => (window as any).__pwned)).toBeUndefined();
    expect(await page.$('#doctorResult img')).toBeNull();
    expect(await page.isDisabled('#doctorRunBtn')).toBe(false);
  });

  it('translates the fixed labels of the tmux section, and leaves host values alone', async () => {
    await page.evaluate(() => (window as any).CodemanI18n.configure({ language: 'zh-CN' }));
    try {
      await page.click('#doctorRunBtn');
      await page.waitForFunction(() =>
        /tmux 运行环境/.test(document.getElementById('doctorResult')?.textContent ?? '')
      );
      const section = page.locator('#doctorResult section');
      expect(await section.locator('dt').allTextContents()).toEqual([
        '新会话： codeman',
        '套接字： codeman',
        '套接字： default',
      ]);
      const inventory = await section.textContent();
      for (const label of ['已安装版本： tmux 3.8a', '服务器未运行', '窗格数： 2', '版本不匹配']) {
        expect(inventory).toContain(label);
      }
      expect(inventory).toContain('/opt/tmux/bin/tmux');
    } finally {
      await page.evaluate(() => (window as any).CodemanI18n.configure({ language: 'en' }));
    }
  });

  it('shows the server’s message when the check fails, and re-enables the button', async () => {
    await page.unroute('**/api/doctor');
    await page.route('**/api/doctor', (route) =>
      route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ success: false, errorCode: 'OPERATION_FAILED', error: 'doctor failed: boom' }),
      })
    );
    await page.click('#doctorRunBtn');
    await page.waitForFunction(() => /boom/.test(document.getElementById('doctorResult')?.textContent ?? ''));
    expect(await page.isDisabled('#doctorRunBtn')).toBe(false);
  });

  it('hides the Diagnostics group from a non-admin in multi-user mode and shows it to an admin', async () => {
    const visible = (user: Record<string, unknown>) =>
      page.evaluate((u) => {
        (window as any).__codemanUser = u;
        document.dispatchEvent(new CustomEvent('codeman:me'));
        return getComputedStyle(document.getElementById('doctorGroup')!).display !== 'none';
      }, user);
    expect(await visible({ multiUser: true, role: 'user' })).toBe(false);
    expect(await visible({ multiUser: true, role: 'admin' })).toBe(true);
    expect(await visible({ multiUser: false })).toBe(true);
  });
});
