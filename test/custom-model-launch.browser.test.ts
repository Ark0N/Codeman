/**
 * @fileoverview Claude custom model launches across tab changes in Chromium.
 * Port: ephemeral, from WebServer.boundPort.
 */
import { chromium, type Browser, type Page, type Route } from 'playwright';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { WebServer } from '../src/web/server.js';

let server: WebServer;
let browser: Browser;
let page: Page;

beforeAll(async () => {
  server = new WebServer(0, false, true);
  await server.start();
  browser = await chromium.launch();
}, 60000);

afterEach(async () => {
  await page?.close();
});

afterAll(async () => {
  await browser?.close();
  await server?.stop();
}, 30000);

const sessions = ['sample-one', 'sample-two'].map((id, i) => ({
  id,
  name: id,
  mode: 'shell',
  status: 'idle',
  pid: 500 + i,
  workingDir: '/tmp',
}));
const session = { ...sessions[0], id: 'sample-three', name: 'sample-three', pid: 502, mode: 'claude' };

function ok(route: Route, data: unknown) {
  return route.fulfill({ json: { success: true, data } });
}

function capture(route: Route) {
  const url = new URL(route.request().url());
  const terminalBuffer = url.pathname.split('/')[3] + '\r\n';
  return ok(route, {
    terminalBuffer,
    status: 'idle',
    fullSize: terminalBuffer.length,
    retainedBytes: terminalBuffer.length,
    truncated: false,
    source: url.searchParams.has('full') ? 'mux-full-history' : 'mux-visible',
  });
}

async function start() {
  page = await browser.newPage({ viewport: { width: 1920, height: 900 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(4000);
  await page.addInitScript(() =>
    localStorage.setItem('codeman-app-settings', JSON.stringify({ chatViewDefault: false }))
  );
  await page.routeWebSocket('**/ws/sessions/*/terminal*', () => {});
  await page.route('**/api/settings', (route) => ok(route, {}));
  await page.route('**/api/sessions/*/**', (route) => ok(route, { messages: [] }));
  await page.route('**/api/sessions/*/terminal*', capture);
  await page.goto('http://localhost:' + server.boundPort, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => (window as any).app?.terminal && document.body.classList.contains('app-loaded'));
  await page.evaluate(async (entries) => {
    const app = (window as any).app;
    for (const entry of entries) app.sessions.set(entry.id, entry);
    app.sessionOrder = entries.map((s) => s.id);
    await app.selectSession(entries[0].id);
  }, sessions);
  await page.locator('#terminalContainer .xterm-screen').waitFor();
  await page.route('**/api/cases/**', (route) => ok(route, { name: 'sample', path: '/tmp' }));
}

async function hold(url: string, method: string) {
  let pending: Route | undefined;
  await page.route(url, (route) => {
    if (pending || route.request().method() !== method) return route.fallback();
    pending = route;
    return undefined;
  });
  return async () => {
    await expect.poll(() => pending?.request().method(), { timeout: 4000 }).toBe(method);
    return pending!;
  };
}

async function switchTab() {
  await page.locator('#sessionTabs .session-tab[data-id="sample-two"]').click();
  await page.waitForFunction(() => (window as any).app.activeSessionId === 'sample-two');
}

for (const [move, outcome] of [
  ['switch during terminal load', 'created'],
  ['switch during creation', 'failed'],
  ['no switch', 'created'],
  ['no switch', 'failed'],
  ['switch during creation', 'created'],
] as const) {
  it(`Claude custom model with ${move} (${outcome})`, async () => {
    await start();
    const calls: string[] = [];
    await page.route('**/api/sessions/*/{wait,custom-model}*', (route) => {
      const request = route.request();
      calls.push(request.method() + ' ' + new URL(request.url()).pathname);
      return ok(route, {});
    });
    const create = await hold('**/api/sessions', 'POST');
    const terminal =
      move === 'switch during terminal load' ? await hold('**/api/sessions/sample-three/terminal*', 'GET') : undefined;
    const run = page.evaluate(() => (window as any).app.runCustomModelEntry('claude', 'endpoint-a', 'model-a'));
    const route = await create();
    if (move === 'switch during creation') await switchTab();
    if (outcome === 'failed') await route.fulfill({ json: { success: false, error: 'No room' } });
    else await ok(route, { session });
    if (terminal) {
      const screen = await terminal();
      await page.locator('#sessionTabs .session-tab[data-id="sample-three"]').waitFor();
      await switchTab();
      await Promise.all([
        page.waitForEvent('requestfinished', (request) => request === screen.request()),
        capture(screen),
      ]);
    }
    await run;
    expect(calls).toEqual(
      outcome === 'failed'
        ? []
        : ['GET /api/sessions/sample-three/wait', 'POST /api/sessions/sample-three/custom-model']
    );
  });
}
