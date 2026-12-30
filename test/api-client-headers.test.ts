/**
 * @fileoverview Tests that api-client.js and top-level polling fetches send
 * `X-Requested-With: fetch` so plain HTTP LAN servers can suppress Basic Auth prompts.
 *
 * Port: N/A (vm context with mocked fetch).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const read = (f: string) => readFileSync(resolve(import.meta.dirname, `../src/web/public/${f}`), 'utf8');

function loadApiClient(fetchImpl: (url: string, init?: RequestInit) => Promise<unknown>) {
  const fetchSpy = vi.fn(fetchImpl);
  function CodemanApp() {}
  const context = vm.createContext({
    CodemanApp,
    Headers,
    fetch: fetchSpy,
  });
  vm.runInContext(read('api-client.js'), context, { filename: 'api-client.js' });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const app = new (CodemanApp as unknown as new () => Record<string, any>)();
  return { app, fetchSpy };
}

describe('api-client X-Requested-With header', () => {
  it('adds X-Requested-With: fetch on GET requests with no body or custom headers', async () => {
    const { app, fetchSpy } = loadApiClient(async () => ({ ok: true }));
    await app._api('/api/sessions');
    expect(fetchSpy).toHaveBeenCalledWith('/api/sessions', {
      method: 'GET',
      signal: undefined,
      headers: { 'X-Requested-With': 'fetch' },
    });
  });

  it('adds X-Requested-With: fetch alongside Content-Type on JSON body requests', async () => {
    const { app, fetchSpy } = loadApiClient(async () => ({ ok: true }));
    await app._apiPost('/api/sessions', { name: 'demo' });
    expect(fetchSpy).toHaveBeenCalledWith('/api/sessions', {
      method: 'POST',
      signal: undefined,
      headers: {
        'X-Requested-With': 'fetch',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: 'demo' }),
    });
  });

  it('preserves caller-supplied headers across plain objects, tuples, and Headers instances', async () => {
    const { app, fetchSpy } = loadApiClient(async () => ({ ok: true }));
    await app._api('/api/a', { headers: { 'X-Custom': 'one' } });
    await app._api('/api/b', { headers: [['X-Tuple', 'two']] });
    await app._api('/api/c', { headers: new Headers({ 'x-from-headers': 'three' }) });
    await app._api('/api/d', {
      method: 'POST',
      body: { ok: true },
      headers: { 'content-type': 'application/merge-patch+json' },
    });

    expect(fetchSpy).toHaveBeenNthCalledWith(1, '/api/a', {
      method: 'GET',
      signal: undefined,
      headers: { 'X-Requested-With': 'fetch', 'X-Custom': 'one' },
    });
    expect(fetchSpy).toHaveBeenNthCalledWith(2, '/api/b', {
      method: 'GET',
      signal: undefined,
      headers: { 'X-Requested-With': 'fetch', 'X-Tuple': 'two' },
    });
    expect(fetchSpy).toHaveBeenNthCalledWith(3, '/api/c', {
      method: 'GET',
      signal: undefined,
      headers: { 'X-Requested-With': 'fetch', 'x-from-headers': 'three' },
    });
    expect(fetchSpy).toHaveBeenNthCalledWith(4, '/api/d', {
      method: 'POST',
      signal: undefined,
      headers: { 'X-Requested-With': 'fetch', 'content-type': 'application/merge-patch+json' },
      body: JSON.stringify({ ok: true }),
    });
  });

  it('sends X-Requested-With: fetch from top-level boot/polling fetches', () => {
    const appJs = read('app.js');
    const panelsUi = read('panels-ui.js');
    expect(appJs).toContain("fetch('/api/status', { headers: { 'X-Requested-With': 'fetch' } })");
    expect(appJs).toContain("fetch('/api/settings', { headers: { 'X-Requested-With': 'fetch' } })");
    // Timer-driven too: the queued-input sweep (2s) and the remote-host poll.
    expect(appJs).toMatch(
      /resp = await fetch\(`\/api\/sessions\/\$\{sessionId\}\/input`[\s\S]{0,220}'X-Requested-With': 'fetch'/
    );
    expect(read('host-wake-ui.js')).toMatch(/\/reachability[\s\S]{0,80}'X-Requested-With': 'fetch'/);
    expect(panelsUi).toMatch(
      /fetch\('\/api\/system\/stats'[\s\S]{0,120}headers:\s*\{\s*'X-Requested-With':\s*'fetch'\s*\}/
    );
  });

  it('sends the crash-diagnostics heartbeat with the header, in a request that outlives the page', () => {
    // app.js up to the end of the diagnostics block, with the interval captured instead of armed.
    const appJs = read('app.js');
    const source = appJs.slice(0, appJs.indexOf("window.addEventListener('error'"));
    const fetchSpy = vi.fn(async (_url: string, _init: RequestInit) => ({ ok: true }));
    const sendBeacon = vi.fn();
    const ticks: Array<() => void> = [];
    const context = vm.createContext({
      console: { log: vi.fn() },
      fetch: fetchSpy,
      navigator: { sendBeacon },
      CodemanBase: { url: (p: string) => `/base${p}` },
      localStorage: { getItem: () => 'old trail', setItem: () => {} },
      document: { addEventListener: () => {}, visibilityState: 'visible' },
      window: { addEventListener: () => {} },
      setInterval: (fn: () => void) => ticks.push(fn),
    });
    vm.runInContext(source, context, { filename: 'app.js' });
    for (const tick of ticks) tick();

    // The previous page's trail once at load, then this page's on each tick.
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    for (const [url, init] of fetchSpy.mock.calls) {
      expect(url).toBe('/base/api/crash-diag');
      expect(init).toMatchObject({ method: 'POST', keepalive: true, headers: { 'X-Requested-With': 'fetch' } });
    }
    const [previous, current] = fetchSpy.mock.calls.map(([, init]) => JSON.parse(String(init.body)));
    expect(previous.data).toBe('old trail');
    expect(previous.id).toBe(`${current.id}-prev`);
    expect(current.data).toContain('PAGE LOAD');
    expect(sendBeacon).not.toHaveBeenCalled();
  });
});
