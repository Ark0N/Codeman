/**
 * Connection-loss UI policy.
 *
 * `CodemanConnectionLoss.compute(input)` is the pure decision behind the
 * offline banner and the full-screen "can't reach Codeman" overlay in app.js:
 * given the browser's online flag, the SSE transport status, whether server
 * state has ever loaded this page load, and how long the transport has been
 * down, it returns which surface to show and what it should say.
 *
 * The regression it guards: with the service worker serving the cached app
 * shell, an unreachable server rendered a normal-looking empty dashboard whose
 * only hint was an 8px red dot in the header corner.
 *
 * Loaded in a plain node VM context (no jsdom), mirroring
 * test/ws-reconnect-plan.test.ts.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type LossInput = {
  isOnline?: boolean;
  status?: 'connected' | 'connecting' | 'reconnecting' | 'disconnected' | 'offline';
  everLoaded?: boolean;
  downSince?: number | null;
  now?: number;
  nextRetryAt?: number | null;
  overlayDismissed?: boolean;
  retryPending?: boolean;
  signedOut?: boolean;
};

type LossState = {
  mode: 'hidden' | 'banner' | 'overlay';
  kind: 'connected' | 'connecting' | 'offline' | 'unreachable' | 'signed-out';
  title: string;
  detail: string;
  retryInSec: number | null;
};

function loadPolicy() {
  const context = vm.createContext({ window: {}, globalThis: {} });
  const source = readFileSync(resolve(import.meta.dirname, '../src/web/public/constants.js'), 'utf8');
  vm.runInContext(source, context, { filename: 'constants.js' });
  return (
    context.window as {
      CodemanConnectionLoss: { compute: (input: LossInput) => LossState; GRACE_MS: number };
    }
  ).CodemanConnectionLoss;
}

const T0 = 1_000_000;

describe('connection-loss UI policy', () => {
  it('shows nothing while the SSE stream is connected', () => {
    const { compute } = loadPolicy();
    expect(compute({ isOnline: true, status: 'connected', everLoaded: true, now: T0 }).mode).toBe('hidden');
  });

  it('stays hidden through a deploy-length blip (the grace window)', () => {
    const { compute, GRACE_MS } = loadPolicy();
    // A COM deploy restarts the server; SSE is back in ~200ms. Shouting on
    // every deploy would train the user to ignore the banner.
    const during = compute({
      isOnline: true,
      status: 'reconnecting',
      everLoaded: true,
      downSince: T0,
      now: T0 + GRACE_MS - 1,
    });
    expect(during.mode).toBe('hidden');
    expect(during.kind).toBe('connecting');

    const after = compute({
      isOnline: true,
      status: 'reconnecting',
      everLoaded: true,
      downSince: T0,
      now: T0 + GRACE_MS,
    });
    expect(after.mode).toBe('banner');
    expect(after.kind).toBe('unreachable');
  });

  it('blocks with the overlay when no server state ever loaded this page load', () => {
    const { compute, GRACE_MS } = loadPolicy();
    // The cold-start case: app shell served from the service-worker cache with
    // nothing reachable behind it. There is no UI worth preserving.
    const state = compute({
      isOnline: true,
      status: 'reconnecting',
      everLoaded: false,
      downSince: T0,
      now: T0 + GRACE_MS + 5000,
    });
    expect(state.mode).toBe('overlay');
    expect(state.title).toMatch(/reach the Codeman server/i);
    // The VPN/Tailscale hint is the whole point on a phone off the tailnet.
    expect(state.detail).toMatch(/Tailscale|VPN/i);
  });

  it('uses the non-blocking banner once state has loaded, so the terminal stays readable', () => {
    const { compute, GRACE_MS } = loadPolicy();
    const state = compute({
      isOnline: true,
      status: 'disconnected',
      everLoaded: true,
      downSince: T0,
      now: T0 + GRACE_MS + 60_000,
    });
    expect(state.mode).toBe('banner');
  });

  it('skips the grace window when the device itself reports no network', () => {
    const { compute } = loadPolicy();
    // navigator.onLine === false is never a 200ms blip.
    const viaFlag = compute({ isOnline: false, status: 'connecting', everLoaded: true, downSince: T0, now: T0 });
    expect(viaFlag.mode).toBe('banner');
    expect(viaFlag.kind).toBe('offline');
    expect(viaFlag.title).toMatch(/no network/i);

    const viaStatus = compute({ isOnline: true, status: 'offline', everLoaded: false, downSince: T0, now: T0 });
    expect(viaStatus.mode).toBe('overlay');
    expect(viaStatus.kind).toBe('offline');
  });

  it('demotes the overlay to the banner once dismissed, never back to hidden', () => {
    const { compute, GRACE_MS } = loadPolicy();
    const base: LossInput = {
      isOnline: true,
      status: 'reconnecting',
      everLoaded: false,
      downSince: T0,
      now: T0 + GRACE_MS + 1000,
    };
    expect(compute(base).mode).toBe('overlay');
    expect(compute({ ...base, overlayDismissed: true }).mode).toBe('banner');
  });

  it('counts down to the next scheduled retry, floored at zero', () => {
    const { compute, GRACE_MS } = loadPolicy();
    const at = (nextRetryAt: number | null, extra: Partial<LossInput> = {}) =>
      compute({
        isOnline: true,
        status: 'reconnecting',
        everLoaded: true,
        downSince: T0,
        now: T0 + GRACE_MS,
        nextRetryAt,
        ...extra,
      }).retryInSec;

    expect(at(T0 + GRACE_MS + 4000)).toBe(4);
    expect(at(T0 + GRACE_MS + 4001)).toBe(5); // rounds up, never shows "0s" while waiting
    expect(at(T0)).toBe(0); // already overdue
    expect(at(null)).toBeNull(); // no retry scheduled -> indeterminate label
    // A user-triggered retry has no scheduled time; the caller renders "Reconnecting…".
    expect(at(T0 + GRACE_MS + 4000, { retryPending: true })).toBeNull();
  });

  it('treats a missing downSince as freshly down rather than long-dead', () => {
    const { compute } = loadPolicy();
    const state = compute({ isOnline: true, status: 'connecting', everLoaded: false, downSince: null, now: T0 });
    expect(state.mode).toBe('hidden');
  });

  it('tolerates an empty input', () => {
    const { compute } = loadPolicy();
    expect(compute({}).mode).toBe('hidden');
  });

  it('returns signed-out immediately when signedOut is true and disconnected', () => {
    const { compute } = loadPolicy();
    const banner = compute({
      isOnline: true,
      status: 'disconnected',
      everLoaded: true,
      downSince: T0,
      now: T0,
      signedOut: true,
    });
    expect(banner.mode).toBe('banner');
    expect(banner.kind).toBe('signed-out');
    expect(banner.title).toBe('Session expired');
    expect(banner.detail).toBe('You have been signed out. Reload the page to sign in again.');
    expect(banner.retryInSec).toBeNull();

    const overlay = compute({
      isOnline: true,
      status: 'reconnecting',
      everLoaded: false,
      downSince: T0,
      now: T0,
      signedOut: true,
    });
    expect(overlay.mode).toBe('overlay');
    expect(overlay.kind).toBe('signed-out');
    expect(overlay.retryInSec).toBeNull();

    // Still hidden if status is connected.
    expect(compute({ isOnline: true, status: 'connected', signedOut: true }).mode).toBe('hidden');
  });
});

class FakeProbeEventSource {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 2;
  static all: FakeProbeEventSource[] = [];
  readyState = FakeProbeEventSource.CONNECTING;
  closed = false;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) {
    FakeProbeEventSource.all.push(this);
  }
  addEventListener() {}
  removeEventListener() {}
  close() {
    this.closed = true;
    this.readyState = FakeProbeEventSource.CLOSED;
  }
  open() {
    this.readyState = FakeProbeEventSource.OPEN;
    this.onopen?.();
  }
  fail() {
    this.onerror?.();
  }
}

type FakeElement = {
  hidden: boolean;
  textContent: string;
  classList: { toggle: (cls: string, force?: boolean) => void };
};

function makeEl(): FakeElement {
  return {
    hidden: true,
    textContent: '',
    classList: { toggle: vi.fn() },
  };
}

function loadAppHarness(fetchImpl: (url: string, init?: RequestInit) => Promise<{ status: number }>) {
  const elements = new Map<string, FakeElement>([
    ['offlineBanner', makeEl()],
    ['offlineBannerText', makeEl()],
    ['offlineBannerDetail', makeEl()],
    ['offlineBannerRetry', makeEl()],
    ['offlineOverlay', makeEl()],
    ['offlineOverlayTitle', makeEl()],
    ['offlineOverlayBody', makeEl()],
    ['offlineOverlayHost', makeEl()],
    ['offlineOverlayHints', makeEl()],
    ['offlineOverlayRetry', makeEl()],
    ['offlineOverlayStatus', makeEl()],
  ]);
  const reload = vi.fn();
  const bodyToggle = vi.fn();
  const fetchSpy = vi.fn(fetchImpl);
  const pageUrl = new URL('http://codeman.test/');
  const windowStub: Record<string, unknown> = {
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    location: { reload },
    fetch: fetchSpy,
  };
  const read = (f: string) => readFileSync(resolve(import.meta.dirname, `../src/web/public/${f}`), 'utf8');
  const context = vm.createContext({
    console: { ...console, log: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
    performance: { now: () => 0 },
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout: (fn: () => void, ms?: number) => globalThis.setTimeout(fn, ms),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => globalThis.clearTimeout(id),
    HTMLCanvasElement: class {},
    EventSource: FakeProbeEventSource,
    URLSearchParams,
    fetch: (url: string | Request, init?: RequestInit) =>
      (windowStub.fetch as (input: string | Request, init?: RequestInit) => Promise<Response>)(url, init),
    AbortController,
    URL,
    Request,
    Headers,
    Response,
    CodemanBase: { base: '', url: (p: string) => p },
    navigator: { onLine: true },
    location: pageUrl,
    document: {
      baseURI: pageUrl.href,
      addEventListener: () => {},
      removeEventListener: () => {},
      body: { classList: { toggle: bodyToggle } },
      documentElement: { dataset: {} },
      getElementById: (id: string) => elements.get(id) ?? null,
      querySelector: () => null,
      querySelectorAll: () => [],
    },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    window: windowStub,
    MobileDetection: { isTouchDevice: () => false, isHandheldDevice: () => false, getDeviceType: () => 'desktop' },
  });
  vm.runInContext(`${read('constants.js')}\n${read('app.js')}\nglobalThis.__CodemanApp = CodemanApp;`, context);
  const CodemanApp = (context as unknown as { __CodemanApp: { prototype: object } }).__CodemanApp;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const app = Object.create(CodemanApp.prototype) as Record<string, any>;
  app._clientId = 'client-1';
  app.activeSessionId = null;
  app.reconnectAttempts = 0;
  app.maxReconnectAttempts = 10;
  app.sseReconnectTimeout = null;
  app._sseListenerCleanup = null;
  app._sseStaleWatchdog = null;
  app._sseConnectTimeout = null;
  app._sseConnectTimeoutMs = 15000;
  app._sseLastMessageAt = 0;
  app._nextSseRetryAt = null;
  app._connDownSince = null;
  app._initGeneration = 1;
  app._offlineOverlayDismissed = false;
  app._offlineRetryPending = false;
  app._offlineUiTicker = null;
  app._lastOfflineUiKey = '';
  app._signedOut = false;
  app._sseAuthProbeInFlight = false;
  app._connectionStatus = 'connected';
  app.isOnline = true;
  app.eventSource = null;
  app.$ = (id: string) => elements.get(id) ?? null;
  app._updateConnectionIndicator = vi.fn();
  app._redeliverSweep = vi.fn();
  windowStub.app = app;
  const fetchApp = (input: string | Request, init?: RequestInit): Promise<Response> => context.fetch(input, init);
  return { app, elements, fetchSpy, fetchApp, reload, bodyToggle };
}

async function flushMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe('SSE failure 401 probe and signed-out UI', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeProbeEventSource.all = [];
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('probes /api/status with X-Requested-With and offers reload after a 401', async () => {
    const { app, elements, fetchSpy, reload } = loadAppHarness(async () => ({ status: 401 }));
    app.connectSSE();
    FakeProbeEventSource.all[0].fail();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledWith(
      '/api/status',
      expect.objectContaining({ headers: { 'X-Requested-With': 'fetch' } })
    );

    await flushMicrotasks();

    expect(app._signedOut).toBe(true);
    expect(app.sseReconnectTimeout).toBeNull();
    expect(app._nextSseRetryAt).toBeNull();
    expect(elements.get('offlineOverlay')!.hidden).toBe(false);
    app.dismissOfflineOverlay();
    expect(elements.get('offlineOverlay')!.hidden).toBe(true);
    expect(elements.get('offlineBanner')!.hidden).toBe(false);
    expect(elements.get('offlineBannerText')!.textContent).toBe('Session expired');
    expect(elements.get('offlineBannerDetail')!.textContent).toBe(
      'You have been signed out. Reload the page to sign in again.'
    );
    expect(elements.get('offlineBannerRetry')!.textContent).toBe('Reload to sign in');

    // No reconnect fires even after backoff expires.
    vi.advanceTimersByTime(60_000);
    expect(FakeProbeEventSource.all).toHaveLength(1);

    // Calling connectSSE() directly while signed out stays stopped.
    app.connectSSE();
    expect(FakeProbeEventSource.all).toHaveLength(1);

    // Action button reloads the page instead of retrying SSE.
    app.retryConnection();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('pauses same-origin API polling after the first 401 while preserving other fetches', async () => {
    const { app, elements, fetchApp, fetchSpy, reload } = loadAppHarness(async () => ({ status: 401 }));
    app.connectSSE();
    FakeProbeEventSource.all[0].open();
    const socket = { close: vi.fn() };
    app._ws = socket;
    const request = new Request('http://codeman.test/api/status', { headers: { 'X-Test': 'kept' } });
    expect((await fetchApp(request)).status).toBe(401);
    const sent = fetchSpy.mock.calls[0][1]?.headers as Headers;
    expect(sent.get('X-Test')).toBe('kept');
    expect(sent.get('X-Requested-With')).toBe('fetch');
    expect(app._signedOut).toBe(true);
    expect(socket.close).toHaveBeenCalledOnce();
    expect(FakeProbeEventSource.all[0].closed).toBe(true);
    expect(elements.get('offlineOverlay')!.hidden).toBe(false);
    expect((await fetchApp('/api/status')).status).toBe(401);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    await fetchApp('https://external.example/api/status');
    await fetchApp('/translations.json');
    expect(fetchSpy.mock.calls.slice(1)).toEqual([
      ['https://external.example/api/status', undefined],
      ['/translations.json', undefined],
    ]);
    app.retryConnection();
    expect(reload).toHaveBeenCalledOnce();
  });

  it('shows signed-out overlay without network hints when no server state has loaded yet', async () => {
    const { app, elements } = loadAppHarness(async () => ({ status: 401 }));
    app._initGeneration = 0;
    app.connectSSE();
    FakeProbeEventSource.all[0].fail();
    await flushMicrotasks();

    expect(elements.get('offlineOverlay')!.hidden).toBe(false);
    expect(elements.get('offlineOverlayTitle')!.textContent).toBe('Session expired');
    expect(elements.get('offlineOverlayBody')!.textContent).toBe(
      'You have been signed out. Reload the page to sign in again.'
    );
    expect(elements.get('offlineOverlayRetry')!.textContent).toBe('Reload to sign in');
    expect(elements.get('offlineOverlayHints')!.hidden).toBe(true);
    expect(elements.get('offlineOverlayStatus')!.textContent).toBe('');
  });

  it('keeps normal reconnect UI when the probe returns a non-401 status', async () => {
    const { app, elements, reload } = loadAppHarness(async () => ({ status: 503 }));
    app.connectSSE();
    FakeProbeEventSource.all[0].fail();
    await flushMicrotasks();

    expect(app._signedOut).toBe(false);
    expect(app.sseReconnectTimeout).not.toBeNull();

    // Advance past grace window and confirm normal unreachable banner + Retry now label.
    app._connDownSince = Date.now() - 3000;
    app._updateConnectionLossUi();
    expect(elements.get('offlineBanner')!.hidden).toBe(false);
    expect(elements.get('offlineBannerText')!.textContent).toBe("Can't reach the Codeman server");
    expect(elements.get('offlineBannerRetry')!.textContent).toBe('Retry now');
    expect(reload).not.toHaveBeenCalled();
  });

  it('guards against duplicate in-flight probes on repeated SSE failures', async () => {
    let resolveProbe!: (v: { status: number }) => void;
    const { app, fetchSpy } = loadAppHarness(
      () =>
        new Promise<{ status: number }>((resolve) => {
          resolveProbe = resolve;
        })
    );
    app.connectSSE();
    FakeProbeEventSource.all[0].fail();
    vi.advanceTimersByTime(200); // second SSE attempt starts while first probe is still in flight
    FakeProbeEventSource.all[1].fail();

    expect(fetchSpy).toHaveBeenCalledTimes(1);

    resolveProbe({ status: 503 });
    await flushMicrotasks();
    expect(app._sseAuthProbeInFlight).toBe(false);
  });

  it('gives up on a probe that is never answered, so the next SSE failure can probe again', async () => {
    const { app, fetchSpy } = loadAppHarness(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        })
    );
    app._connectionStatus = 'reconnecting';
    app._probeSseAuthFailure();
    await vi.advanceTimersByTimeAsync(9_000);
    expect(app._sseAuthProbeInFlight).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(app._sseAuthProbeInFlight).toBe(false);
    expect(app._signedOut).toBe(false);

    fetchSpy.mockResolvedValueOnce({ status: 401 });
    app._probeSseAuthFailure();
    await vi.advanceTimersByTimeAsync(0);
    expect(app._signedOut).toBe(true);
  });

  it('pauses split pane B along with grid tiles on sign-out', () => {
    const { app } = loadAppHarness(async () => ({ status: 200 }));
    const pauseTile = vi.fn();
    const pauseSplit = vi.fn();
    app._tileGrid = { tiles: new Map([['tile', { tile: { pauseForSignOut: pauseTile } }]]) };
    app._splitPane = { pauseForSignOut: pauseSplit };

    app._markSignedOut();

    expect(pauseTile).toHaveBeenCalledOnce();
    expect(pauseSplit).toHaveBeenCalledOnce();
  });

  it('ignores a late SSE open from a stream closed on sign-out', () => {
    const { app, elements } = loadAppHarness(async () => ({ status: 200 }));
    app.connectSSE();
    const es = FakeProbeEventSource.all[0];
    app._markSignedOut();
    expect(elements.get('offlineOverlay')!.hidden).toBe(false);
    es.open();

    expect(app._signedOut).toBe(true);
    expect(app.eventSource).toBeNull();
    expect(elements.get('offlineOverlay')!.hidden).toBe(false);
    expect(elements.get('offlineBanner')!.hidden).toBe(true);
  });
});
