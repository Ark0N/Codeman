import { readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const PUBLIC = resolve(import.meta.dirname, '../src/web/public');
const read = (name: string) => readFileSync(resolve(PUBLIC, name), 'utf8');
const MY_ID = 't-primary-test';
const OTHER_ID = 't-another-test';
interface PriorityHolder {
  tabId: string;
  live: boolean;
  label: string;
  viewport: string;
  since: number;
}
const holder = (tabId = MY_ID, live = true) => ({
  tabId,
  live,
  label: 'Chrome on Android',
  viewport: 'mobile',
  since: 1,
});
const snapshot = (h: PriorityHolder | null = holder(), rev = 1, bootId = 'boot-a', enabled = true) => ({
  bootId,
  rev,
  holder: h,
  enabled,
});

function storage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getItem: vi.fn((key: string) => values.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => values.set(key, value)),
    removeItem: vi.fn((key: string) => values.delete(key)),
  };
}

function channelBus() {
  const channels = new Set<Channel>();
  type Message = { t: string; id: string };
  class Channel {
    listeners = new Set<(event: { data: Message }) => void>();
    sent: Message[] = [];
    constructor() {
      channels.add(this);
    }
    addEventListener(_name: string, fn: (event: { data: Message }) => void) {
      this.listeners.add(fn);
    }
    removeEventListener(_name: string, fn: (event: { data: Message }) => void) {
      this.listeners.delete(fn);
    }
    postMessage(data: Message) {
      this.sent.push(data);
      for (const peer of channels) {
        if (peer !== this) for (const listen of peer.listeners) listen({ data });
      }
    }
    close() {
      channels.delete(this);
    }
  }
  return { factory: () => new Channel(), channels };
}

function harness() {
  const localStorage = storage();
  const sessionStorage = storage();
  const listeners = new Map<string, (event?: unknown) => void>();
  const documentListeners = new Map<string, () => void>();
  const elements = new Map<string, any>();
  for (const id of [
    'uiPriorityOverlay',
    'uiPriorityTitle',
    'uiPriorityBody',
    'uiPriorityHolder',
    'uiPriorityTake',
    'uiPriorityDismiss',
    'uiPriorityStatus',
  ]) {
    elements.set(id, { hidden: true, textContent: '', inert: false, disabled: false, focus: vi.fn() });
  }
  const surface = { inert: false };
  const alreadyInert = { inert: true };
  const overlay = elements.get('uiPriorityOverlay');
  const attributes = new Map<string, string>();
  overlay.firstElementChild = {
    setAttribute: (name: string, value: string) => attributes.set(name, value),
    removeAttribute: (name: string) => attributes.delete(name),
    getAttribute: (name: string) => attributes.get(name) ?? null,
  };
  overlay.parentElement = { children: [surface, alreadyInert, overlay] };
  const traps: Array<{ activate: ReturnType<typeof vi.fn>; deactivate: ReturnType<typeof vi.fn> }> = [];
  const bus = channelBus();
  const windowStub: Record<string, any> = {
    sessionStorage,
    crypto: webcrypto,
    BroadcastChannel: class {
      constructor() {
        return bus.factory();
      }
    },
    history: { state: null, replaceState: vi.fn() },
    addEventListener: (name: string, fn: (event?: unknown) => void) => listeners.set(name, fn),
  };
  const documentStub = {
    visibilityState: 'visible',
    addEventListener: (name: string, fn: () => void) => documentListeners.set(name, fn),
    getElementById: (id: string) => elements.get(id) ?? null,
  };
  const fetchMock = vi
    .fn()
    .mockResolvedValue({ ok: true, status: 200, json: async () => ({ success: true, data: null }) });
  const context = vm.createContext({
    console,
    URLSearchParams,
    Uint8Array,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    _crashDiag: { log: vi.fn() },
    performance: { now: () => Date.now() },
    HTMLCanvasElement: class {},
    requestAnimationFrame: vi.fn(),
    window: windowStub,
    document: documentStub,
    location: { pathname: '/session/session-a', search: '', hash: '' },
    localStorage,
    fetch: fetchMock,
    navigator: { userAgent: 'Chrome/1 Android' },
    MobileDetection: { getDeviceType: () => 'mobile' },
    WebSocket: { OPEN: 1 },
    FocusTrap: class {
      activate = vi.fn();
      deactivate = vi.fn();
      constructor() {
        traps.push(this);
      }
    },
  });
  vm.runInContext(
    `${read('constants.js')}\n${read('app.js')}\n${read('api-client.js')}\n${read('ui-priority.js')}\nglobalThis.App = CodemanApp;`,
    context
  );
  const app = Object.create(context.App.prototype);
  app._uiTabId = MY_ID;
  app._uiIdentityFrozen = true;
  app._uiIdentityReady = Promise.resolve();
  app._uiPriority = {
    known: false,
    enabled: true,
    holder: false,
    rev: -1,
    bootId: null,
    state: null,
    decided: false,
    wasHolder: false,
  };
  app._inputClientId = `shared.${MY_ID}`;
  app._seqCounters = new Map();
  app._pendingDeliveries = new Map();
  app._postDraining = new Set();
  app._inputFifos = new Map();
  app._pendingInput = new Map();
  app._inputFlushTimeout = new Map();
  app._reliableMaxBytes = 256 * 1024;
  app._updateConnectionIndicator = vi.fn();
  app._inputSocketFor = vi.fn().mockReturnValue(null);
  app._startMobileResizeRetry = vi.fn();
  app._stopMobileResizeRetry = vi.fn();
  app._disconnectWs = vi.fn();
  app._localEchoOverlay = { clear: vi.fn() };
  app.terminal = { focus: vi.fn(), blur: vi.fn() };
  app.sendResize = vi.fn();
  app.activeSessionId = 'session-a';
  windowStub.app = app;
  return {
    app,
    pure: windowStub.CodemanUiPriority,
    localStorage,
    sessionStorage,
    listeners,
    documentListeners,
    elements,
    surface,
    alreadyInert,
    traps,
    documentStub,
    windowStub,
    fetchMock,
    context,
    bus,
  };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

async function tick<T>(promise: Promise<T>, ms = 1000): Promise<T> {
  await vi.advanceTimersByTimeAsync(ms);
  return promise;
}

describe('priority tab identity before transports', () => {
  it('regenerates a duplicated stored id using who/mine, without Web Locks', async () => {
    const { pure } = harness();
    const bus = channelBus();
    const original = storage({ 'codeman:uiTabId': MY_ID });
    expect(await tick(pure.acquireTabId({ storage: original, channelFactory: bus.factory }))).toBe(MY_ID);
    const duplicate = storage({ 'codeman:uiTabId': MY_ID });
    const random = vi.fn(() => OTHER_ID);
    expect(await tick(pure.acquireTabId({ storage: duplicate, channelFactory: bus.factory, random }))).toBe(OTHER_ID);
    expect(random).toHaveBeenCalledTimes(1);
    expect(duplicate.values.get('codeman:uiTabId')).toBe(OTHER_ID);
    expect([...bus.channels].flatMap((channel) => channel.sent).some((msg) => msg.t === 'mine')).toBe(true);
  });

  it('survives throwing storage with an in-memory identity', async () => {
    const { pure } = harness();
    const broken = {
      getItem() {
        throw new Error('disabled');
      },
      setItem: vi.fn(),
    };
    const id = await tick(pure.acquireTabId({ storage: broken, channelFactory: channelBus().factory }));
    expect(id).toMatch(/^t-[a-z0-9]{20}$/);
    expect(broken.setItem).not.toHaveBeenCalled();
  });

  it('inherits an answered holder query and never answers who', async () => {
    const { pure } = harness();
    const bus = channelBus();
    await tick(pure.acquireTabId({ storage: storage({ 'codeman:uiTabId': MY_ID }), channelFactory: bus.factory }));
    const popStorage = storage();
    const result = vi.fn();
    expect(
      await tick(
        pure.acquireTabId({
          storage: popStorage,
          channelFactory: bus.factory,
          search: `?holder=${MY_ID}`,
          isSolo: true,
          onReady: result,
        })
      )
    ).toBe(MY_ID);
    expect(result.mock.calls[0][0].inherited).toBe(true);
    expect(popStorage.setItem).not.toHaveBeenCalled();
    expect(bus.channels.size).toBe(1); // Only the primary retains a responder.
  });

  it('ignores an unanswered holder query and the copied opener storage', async () => {
    const { pure } = harness();
    const popStorage = storage({ 'codeman:uiTabId': MY_ID });
    const result = vi.fn();
    expect(
      await tick(
        pure.acquireTabId({
          storage: popStorage,
          channelFactory: channelBus().factory,
          search: `?holder=${MY_ID}`,
          isSolo: true,
          random: () => OTHER_ID,
          onReady: result,
        })
      )
    ).toBe(OTHER_ID);
    expect(result.mock.calls[0][0].inherited).toBe(false);
    expect(popStorage.values.get('codeman:uiTabId')).toBe(OTHER_ID);
  });

  it('removes an unproven holder query so reload retains the independent primary id', async () => {
    const { app, context, windowStub, sessionStorage } = harness();
    app.isSoloWindow = true;
    context.location.search = `?holder=${MY_ID}&keep=1`;
    context.location.hash = '#terminal';
    sessionStorage.values.set('codeman:uiTabId', MY_ID);
    windowStub.history.replaceState.mockImplementation((_state: unknown, _title: string, path: string) => {
      const url = new URL(path, 'http://codeman.test');
      context.location.search = url.search;
    });
    await tick(app._acquireUiIdentity());
    const independentId = app._uiTabId;
    expect(independentId).not.toBe(MY_ID);
    expect(windowStub.history.replaceState).toHaveBeenCalledWith(null, '', '/session/session-a?keep=1#terminal');
    await tick(app._acquireUiIdentity());
    expect(app._uiTabId).toBe(independentId);
    expect(windowStub.history.replaceState).toHaveBeenCalledTimes(1);
  });

  it('uses the stored primary id without BroadcastChannel, but never trusts a holder URL', async () => {
    const { pure } = harness();
    const noChannel = () => {
      throw new Error('unavailable');
    };
    expect(await pure.acquireTabId({ storage: storage({ 'codeman:uiTabId': MY_ID }), channelFactory: noChannel })).toBe(
      MY_ID
    );
    expect(
      await pure.acquireTabId({
        storage: storage({ 'codeman:uiTabId': MY_ID }),
        channelFactory: noChannel,
        isSolo: true,
        search: `?holder=${MY_ID}`,
        random: () => OTHER_ID,
      })
    ).toBe(OTHER_ID);
  });

  it('bootstraps with GET independently of SSE and refetches on visibility/pageshow', async () => {
    const { app, fetchMock, listeners, documentListeners, documentStub } = harness();
    app._uiIdentityFrozen = false;
    app._uiIdentityReady = app._initUiPriority();
    expect(fetchMock).not.toHaveBeenCalled(); // Identity handshake still pending.
    await tick(app._uiIdentityReady);
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/ui-priority',
      expect.objectContaining({
        headers: { 'X-Codeman-Tab': app._uiTabId },
      })
    );
    fetchMock.mockClear();
    documentStub.visibilityState = 'hidden';
    documentListeners.get('visibilitychange')!();
    expect(fetchMock).not.toHaveBeenCalled();
    documentStub.visibilityState = 'visible';
    documentListeners.get('visibilitychange')!();
    listeners.get('pageshow')!({ persisted: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    app._refreshUiPriority = vi.fn();
    app.handleInit = vi.fn();
    app._onInit({ sessions: [] });
    expect(app._refreshUiPriority).toHaveBeenCalledTimes(1);
  });

  it('revalidates bfcache identity, isolates a collision, and reconnects both transports', async () => {
    const { app, sessionStorage, bus, listeners } = harness();
    app._uiIdentityReady = app._initUiPriority();
    await tick(app._uiIdentityReady);
    const oldId = app._uiTabId;
    // The duplicate responds only when this page returns from bfcache.
    const peer = bus.factory();
    peer.addEventListener('message', ({ data }) => {
      if (data.t === 'who' && data.id === oldId) peer.postMessage({ t: 'mine', id: oldId });
    });
    app.connectSSE = vi.fn();
    app._connectWs = vi.fn();
    const tile = { _openSocket: vi.fn() };
    app._forEachTile = (fn: (value: unknown) => void) => fn(tile);
    app._pendingDeliveries.set('session-a', [{ seq: 1, data: 'old' }]);
    listeners.get('pageshow')!({ persisted: true });
    expect(app._uiIdentityFrozen).toBe(false);
    expect(app._uiHoldsPriority()).toBe(false);
    await tick(app._uiIdentityReady);
    expect(app._uiTabId).not.toBe(oldId);
    expect(sessionStorage.values.get('codeman:uiTabId')).toBe(app._uiTabId);
    expect(app._pendingDeliveries.size).toBe(0);
    expect(app.connectSSE).toHaveBeenCalledTimes(1);
    expect(app._connectWs).toHaveBeenCalledWith('session-a');
    expect(tile._openSocket).toHaveBeenCalledTimes(1);
  });
});

describe('HTTP-only bootstrap recovery', () => {
  it('retries a failed bootstrap with capped backoff and cancels on an applied snapshot', async () => {
    const { app } = harness();
    app._acquireUiIdentity = vi.fn().mockResolvedValue(undefined);
    app._loadReliableState = vi.fn();
    app._apiJson = vi.fn().mockResolvedValue(null);
    await app._initUiPriority();
    expect(app._apiJson).toHaveBeenCalledTimes(1);
    let calls = 1;
    for (const delay of [1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(app._apiJson).toHaveBeenCalledTimes(calls);
      await vi.advanceTimersByTimeAsync(1);
      expect(app._apiJson).toHaveBeenCalledTimes(++calls);
    }
    app._applyUiPriority(snapshot(holder(OTHER_ID)));
    await vi.advanceTimersByTimeAsync(60000);
    expect(app._apiJson).toHaveBeenCalledTimes(calls);
    expect(app._uiRetryTimer).toBeNull();
    expect(app._uiRetryDelay).toBe(1000);
  });

  it('retries a failed automatic claim without SSE and stops after success', async () => {
    const { app } = harness();
    app._apiJson = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ claimed: true, state: snapshot(holder(), 2) });
    app._applyUiPriority(snapshot(null));
    await vi.advanceTimersByTimeAsync(1500);
    expect(app._apiJson).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(app._apiJson).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(app._apiJson).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2000);
    expect(app._apiJson).toHaveBeenCalledTimes(3);
    expect(app._apiJson).toHaveBeenLastCalledWith('/api/ui-priority/claim', {
      method: 'POST',
      body: { tabId: MY_ID, label: 'Chrome on Android', viewport: 'mobile', ifFree: true },
    });
    expect(app._uiHoldsPriority()).toBe(true);
    await vi.advanceTimersByTimeAsync(60000);
    expect(app._apiJson).toHaveBeenCalledTimes(3);
    expect(app._uiRetryTimer).toBeNull();
  });

  it('does not restart recovery when an older failed request finishes after a snapshot', async () => {
    const { app } = harness();
    const { promise, resolve } = Promise.withResolvers<null>();
    app._apiJson = vi.fn(() => promise);
    const refresh = app._refreshUiPriority();
    app._applyUiPriority(snapshot());
    resolve(null);
    await refresh;
    await vi.advanceTimersByTimeAsync(60000);
    expect(app._apiJson).toHaveBeenCalledTimes(1);
    expect(app._uiRetryTimer).toBeNull();
  });
});

describe('priority decisions and prompt rules', () => {
  it('disabling hides the overlay, releases a non-holder, drains queued input, and cancels claims without resizing', async () => {
    const { app, elements, surface } = harness();
    app._applyUiPriority(snapshot(holder(OTHER_ID)));
    expect(elements.get('uiPriorityOverlay').hidden).toBe(false);
    const fifo = { ops: [{ write: 'queued' }], timer: null, draining: false };
    app._inputFifos.set('session-a', fifo);
    const rec = { seq: 7, data: 'already sent', sentAt: 123, tries: 1 };
    app._pendingDeliveries.set('session-b', [rec]);
    app._seqCounters.set('session-b', 7);
    const send = vi.fn();
    app._inputSocketFor.mockReturnValue({ ws: { send } });
    app._uiClaimTimer = setTimeout(() => app._claimUiPriority(), 10);
    app._scheduleUiPriorityRetry({ ifFree: true });
    app._claimUiPriority = vi.fn();
    app._applyUiPriority(snapshot(null, 2, 'boot-a', false));
    expect(app._uiPriority).toMatchObject({ enabled: false, holder: false, prompting: false, decided: false });
    expect(app._uiHoldsPriority()).toBe(true);
    expect(elements.get('uiPriorityOverlay').hidden).toBe(true);
    expect(surface.inert).toBe(false);
    expect(fifo.ops).toEqual([]);
    expect(send.mock.calls.map(([frame]) => JSON.parse(frame))).toEqual([
      { t: 'i', d: 'queued', seq: 1, cid: `shared.${MY_ID}` },
      { t: 'i', d: 'already sent', seq: 7, cid: `shared.${MY_ID}` },
    ]);
    expect(app._pendingDeliveries.get('session-b')).toEqual([rec]);
    expect(app._seqCounters.get('session-b')).toBe(7);
    app._enqueueInput('session-c', [{ write: 'new FIFO input' }]);
    app._enqueueReliableInput('session-d', 'new reliable input');
    app._sendInputEphemeral('session-d', 'scroll');
    expect(send).toHaveBeenCalledTimes(5);
    expect(app.sendResize).not.toHaveBeenCalled();
    expect(app._startMobileResizeRetry).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60000);
    expect(app._claimUiPriority).not.toHaveBeenCalled();
    expect(app._uiClaimTimer).toBeNull();
    expect(app._uiRetryTimer).toBeNull();
    app._uiIdentityFrozen = false;
    expect(app._uiHoldsPriority()).toBe(false);
  });

  it('re-enabling a free lease schedules the existing ifFree claim and ignores stale OFF snapshots', async () => {
    const { app } = harness();
    app._claimUiPriority = vi.fn();
    app._applyUiPriority(snapshot(null, 1, 'boot-a', false));
    app._applyUiPriority(snapshot(null, 2));
    expect(app._uiHoldsPriority()).toBe(false);
    expect(app._uiPriority.enabled).toBe(true);
    app._applyUiPriority(snapshot(null, 1, 'boot-a', false));
    expect(app._uiPriority.enabled).toBe(true);
    await vi.advanceTimersByTimeAsync(1499);
    expect(app._claimUiPriority).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(app._claimUiPriority).toHaveBeenCalledExactlyOnceWith({ ifFree: true });
  });

  it.each([
    [holder(), {}, true, 'become-holder'],
    [holder(), { holder: true }, true, 'none'],
    [null, {}, true, 'claim-if-free'],
    [null, {}, false, 'wait-visible'],
    [null, { holder: true, wasHolder: true }, true, 'claim-if-free'],
    [null, { holder: true, wasHolder: true }, false, 'wait-visible'],
    [holder(OTHER_ID, false), {}, true, 'prompt'],
    [holder(OTHER_ID, false), { decided: true }, true, 'update-overlay'],
    [holder(OTHER_ID, false), { holder: true, wasHolder: true, decided: true }, true, 'lose'],
    [holder(OTHER_ID), {}, true, 'prompt'],
    [holder(OTHER_ID), { holder: true, wasHolder: true, decided: true }, true, 'lose'],
    [holder(OTHER_ID), { decided: true }, true, 'update-overlay'],
  ])('decides %j / %j', (h, local, visible, expected) => {
    const { pure } = harness();
    expect(pure.decide(local, snapshot(h), { myId: MY_ID, visible })).toBe(expected);
  });

  it('delays a first free claim, sends ifFree, and waits while hidden', async () => {
    const { app, documentStub } = harness();
    app._claimUiPriority = vi.fn();
    app._applyUiPriority(snapshot(null));
    await vi.advanceTimersByTimeAsync(1499);
    expect(app._claimUiPriority).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(app._claimUiPriority).toHaveBeenCalledWith({ ifFree: true });
    app._claimUiPriority.mockClear();
    documentStub.visibilityState = 'hidden';
    app._applyUiPriority(snapshot(null, 2));
    await vi.advanceTimersByTimeAsync(2000);
    expect(app._claimUiPriority).not.toHaveBeenCalled();
  });

  it('waits for a disconnected holder and claims only once the lease is free', async () => {
    const { app, elements } = harness();
    app._claimUiPriority = vi.fn();
    app._applyUiPriority(snapshot(holder(OTHER_ID, false)));
    await vi.advanceTimersByTimeAsync(45000);
    expect(app._claimUiPriority).not.toHaveBeenCalled();
    expect(elements.get('uiPriorityHolder').textContent).toContain('(disconnected)');
    app._applyUiPriority(snapshot(null, 2));
    await vi.advanceTimersByTimeAsync(1500);
    expect(app._claimUiPriority).toHaveBeenCalledExactlyOnceWith({ ifFree: true });
  });

  it('does not claim a disconnected takeover after losing priority', async () => {
    const { app } = harness();
    app._claimUiPriority = vi.fn();
    app._applyUiPriority(snapshot());
    app._applyUiPriority(snapshot(holder(OTHER_ID, false), 2));
    await vi.advanceTimersByTimeAsync(45000);
    expect(app._claimUiPriority).not.toHaveBeenCalled();
    app._applyUiPriority(snapshot(null, 3));
    await vi.advanceTimersByTimeAsync(0);
    expect(app._claimUiPriority).toHaveBeenCalledExactlyOnceWith({ ifFree: true });
  });

  it.each(['null response', 'network error'])(
    'shows pending and failure feedback for an explicit claim: %s',
    async (failure) => {
      const { app, elements } = harness();
      const { promise, resolve, reject } = Promise.withResolvers<null>();
      app._apiJson = vi.fn(() => promise);
      app._applyUiPriority(snapshot(holder(OTHER_ID)));
      const pending = elements.get('uiPriorityTake').onclick();
      const card = elements.get('uiPriorityOverlay').firstElementChild;
      expect(elements.get('uiPriorityTake').disabled).toBe(true);
      expect(elements.get('uiPriorityDismiss').disabled).toBe(true);
      expect(card.getAttribute('aria-busy')).toBe('true');
      expect(elements.get('uiPriorityStatus').textContent).toBe('Taking priority…');
      if (failure === 'network error') reject(new Error('Network unavailable'));
      else resolve(null);
      await pending;
      expect(elements.get('uiPriorityTake').disabled).toBe(false);
      expect(elements.get('uiPriorityDismiss').disabled).toBe(false);
      expect(card.getAttribute('aria-busy')).toBeNull();
      expect(elements.get('uiPriorityStatus').textContent).toBe("Couldn't take priority. Try again.");
    }
  );

  it('clears explicit claim feedback on success without changing it for a background claim', async () => {
    const { app, elements } = harness();
    app._applyUiPriority(snapshot(holder(OTHER_ID)));
    elements.get('uiPriorityStatus').textContent = 'Existing status';
    app._apiJson = vi.fn().mockResolvedValue(null);
    await app._claimUiPriority({ ifFree: true });
    expect(elements.get('uiPriorityStatus').textContent).toBe('Existing status');
    app._apiJson.mockResolvedValue({ claimed: true, state: snapshot(holder(), 2) });
    await elements.get('uiPriorityTake').onclick();
    expect(elements.get('uiPriorityOverlay').hidden).toBe(true);
    expect(elements.get('uiPriorityStatus').textContent).toBe('');
    expect(elements.get('uiPriorityTake').disabled).toBe(false);
    expect(elements.get('uiPriorityDismiss').disabled).toBe(false);
  });

  it('keeps the first prompt until Not now, then blocks the main surfaces with an unconditional Take', async () => {
    const { app, elements, surface, alreadyInert, traps } = harness();
    app._claimUiPriority = vi.fn();
    app._applyUiPriority(snapshot(holder(OTHER_ID)));
    expect(elements.get('uiPriorityTitle').textContent).toBe('Codeman is open in another window');
    expect(elements.get('uiPriorityDismiss').hidden).toBe(false);
    expect(surface.inert).toBe(true);
    app._applyUiPriority(snapshot(holder(OTHER_ID)));
    expect(elements.get('uiPriorityDismiss').hidden).toBe(false);
    elements.get('uiPriorityDismiss').onclick();
    expect(elements.get('uiPriorityDismiss').hidden).toBe(true);
    expect(elements.get('uiPriorityTake').focus).toHaveBeenCalledTimes(1);
    expect(elements.get('uiPriorityTake').textContent).toBe('Take priority');
    elements.get('uiPriorityTake').onclick();
    expect(app._claimUiPriority).toHaveBeenCalledWith();
    app._applyUiPriority(snapshot(holder(), 2));
    expect(elements.get('uiPriorityOverlay').hidden).toBe(true);
    expect(surface.inert).toBe(false);
    expect(alreadyInert.inert).toBe(true);
    expect(traps[0].deactivate).toHaveBeenCalledWith({ restoreFocus: false });
    app._applyUiPriority(snapshot(holder(OTHER_ID), 3));
    expect(elements.get('uiPriorityTitle').textContent).toBe('Another window has priority');
    expect(elements.get('uiPriorityTake').textContent).toBe('Take back priority');
  });

  it('omits ifFree for an explicit Take and applies the returned snapshot', async () => {
    const { app } = harness();
    app._apiJson = vi.fn().mockResolvedValue({ claimed: true, state: snapshot() });
    await app._claimUiPriority();
    expect(app._apiJson).toHaveBeenCalledWith('/api/ui-priority/claim', {
      method: 'POST',
      body: { tabId: MY_ID, label: 'Chrome on Android', viewport: 'mobile' },
    });
    expect(app._uiHoldsPriority()).toBe(true);
  });
});

describe('snapshot ordering and refused input recovery', () => {
  it('keeps an in-flight HTTP reliable seq across OFF and re-enable without a second POST', async () => {
    const { app, fetchMock } = harness();
    app._applyUiPriority(snapshot());
    const response = Promise.withResolvers<unknown>();
    fetchMock.mockReturnValue(response.promise);
    app._reliableSend('session-a', 'in flight');
    const rec = app._pendingDeliveries.get('session-a')[0];
    expect(rec.seq).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    app._applyUiPriority(snapshot(null, 2, 'boot-a', false));
    app._applyUiPriority(snapshot(null, 3));
    app._applyUiPriority(snapshot(holder(), 4));
    expect(app._pendingDeliveries.get('session-a')).toEqual([rec]);
    expect(app._seqCounters.get('session-a')).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    response.resolve({ ok: true, status: 200 });
    await vi.advanceTimersByTimeAsync(0);
    expect(app._pendingDeliveries.size).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])(
    'waits for an in-flight POST before OFF hands input to a reconnected WS (success=%s)',
    async (ok) => {
      const { app, fetchMock } = harness();
      app._applyUiPriority(snapshot());
      const response = Promise.withResolvers<unknown>();
      fetchMock.mockReturnValueOnce(response.promise);
      app._reliableSend('session-a', 'first');
      const first = app._pendingDeliveries.get('session-a')[0];
      const send = vi.fn();
      app._inputSocketFor.mockReturnValue({ ws: { send } });
      app._onWsReady('session-a');
      app._applyUiPriority(snapshot(null, 2, 'boot-a', false));
      app._enqueueReliableInput('session-a', 'second');
      expect(send).not.toHaveBeenCalled();
      expect(app._pendingDeliveries.get('session-a')[0]).toBe(first);
      expect(app._seqCounters.get('session-a')).toBe(2);
      response.resolve({ ok, status: ok ? 200 : 503 });
      await vi.advanceTimersByTimeAsync(0);
      const frames = send.mock.calls.map(([frame]) => JSON.parse(frame));
      expect(frames.map((frame) => frame.seq)).toEqual(ok ? [2] : [1, 2]);
      expect(frames.map((frame) => frame.d)).toEqual(ok ? ['second'] : ['first', 'second']);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      if (!ok) {
        expect(first.tries).toBe(2);
        app._onWsInputAck(1, { dup: true, last: 1 }, 'session-a');
        expect(app._seqCounters.get('session-a')).toBe(2);
        expect(send).toHaveBeenCalledTimes(2);
      }
      app._onWsInputAck(2, {}, 'session-a');
      expect(app._pendingDeliveries.size).toBe(0);
    }
  );

  it('retries a refused HTTP seq unchanged after a concurrent OFF snapshot', async () => {
    const { app, fetchMock } = harness();
    app._applyUiPriority(snapshot());
    const response = Promise.withResolvers<unknown>();
    fetchMock.mockReturnValueOnce(response.promise).mockResolvedValue({ ok: true, status: 200 });
    app._apiJson = vi.fn().mockResolvedValue(snapshot(null, 2, 'boot-a', false));
    app._reliableSend('session-a', 'refused before OFF');
    app._applyUiPriority(snapshot(null, 2, 'boot-a', false));
    response.resolve({ ok: false, status: 409, json: async () => ({ errorCode: 'NOT_PRIORITY_HOLDER' }) });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const bodies = fetchMock.mock.calls.map(([, options]) => JSON.parse(options.body));
    expect(bodies).toEqual([
      { input: 'refused before OFF', seq: 1, clientId: `shared.${MY_ID}` },
      { input: 'refused before OFF', seq: 1, clientId: `shared.${MY_ID}` },
    ]);
    expect(app._pendingDeliveries.size).toBe(0);
    expect(app._seqCounters.get('session-a')).toBe(1);
  });

  it('ignores lower revisions in a boot and accepts a new boot with a lower revision', () => {
    const { app } = harness();
    app._applyUiPriority(snapshot(holder(), 5));
    app._applyUiPriority(snapshot(holder(OTHER_ID), 4));
    expect(app._uiHoldsPriority()).toBe(true);
    app._applyUiPriority(snapshot(holder(OTHER_ID), 1, 'boot-b'));
    expect(app._uiHoldsPriority()).toBe(false);
    expect(app._uiPriority.bootId).toBe('boot-b');
  });

  it('refetches a refusal, keeps a self-holder queue and retries the same unconsumed seq', async () => {
    const { app } = harness();
    app._applyUiPriority(snapshot(holder(), 5));
    const rec = { seq: 7, data: 'prompt', sentAt: 123, tries: 1 };
    app._pendingDeliveries.set('session-a', [rec]);
    const send = vi.fn();
    app._inputSocketFor.mockReturnValue({ ws: { send } });
    const { promise, resolve: resolveState } = Promise.withResolvers<unknown>();
    app._apiJson = vi.fn(() => promise);
    const denied = app._onUiPriorityDenied('session-a', 7);
    expect(app._pendingDeliveries.get('session-a')).toEqual([rec]);
    expect(app._apiJson).toHaveBeenCalledWith('/api/ui-priority');
    resolveState(snapshot(holder(), 5));
    await denied;
    expect(app._pendingDeliveries.get('session-a')).toEqual([rec]);
    expect(JSON.parse(send.mock.calls[0][0])).toMatchObject({ seq: 7, d: 'prompt', cid: `shared.${MY_ID}` });
  });

  it('preserves refused input through a free lease and drains the same seq after ifFree reclaim', async () => {
    const { app } = harness();
    app._applyUiPriority(snapshot(holder(), 5));
    const rec = { seq: 7, data: 'prompt', sentAt: 123, tries: 1 };
    const fifo = { ops: [], timer: null, draining: false };
    app._seqCounters.set('session-a', 7);
    app._pendingDeliveries.set('session-a', [rec]);
    app._inputFifos.set('session-a', fifo);
    app._pendingInput.set('session-a', 'buffered');
    const send = vi.fn();
    app._inputSocketFor.mockReturnValue({ ws: { send } });
    app._apiJson = vi
      .fn()
      .mockResolvedValueOnce(snapshot(null, 6))
      .mockResolvedValueOnce({ claimed: true, state: snapshot(holder(), 7) });
    await app._onUiPriorityDenied('session-a', 7);
    expect(app._pendingDeliveries.get('session-a')).toEqual([rec]);
    expect(app._inputFifos.get('session-a')).toBe(fifo);
    expect(app._pendingInput.get('session-a')).toBe('buffered');
    expect(app._seqCounters.get('session-a')).toBe(7);
    expect(app._localEchoOverlay.clear).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(0);
    expect(app._apiJson).toHaveBeenLastCalledWith('/api/ui-priority/claim', {
      method: 'POST',
      body: { tabId: MY_ID, label: 'Chrome on Android', viewport: 'mobile', ifFree: true },
    });
    expect(app._uiHoldsPriority()).toBe(true);
    expect(JSON.parse(send.mock.calls[0][0])).toMatchObject({ seq: 7, d: 'prompt', cid: `shared.${MY_ID}` });
    expect(app._pendingDeliveries.get('session-a')).toEqual([rec]);
  });

  it('ignores a refusal whose seq has already left the queue', async () => {
    const { app } = harness();
    app._apiJson = vi.fn();
    await app._onUiPriorityDenied('session-a', 99);
    expect(app._apiJson).not.toHaveBeenCalled();
  });

  it('keeps a refused seq undrained after a failed refetch until a snapshot resolves it', async () => {
    const { app } = harness();
    app._applyUiPriority(snapshot(holder(), 5));
    const rec = { seq: 7, data: 'prompt', sentAt: 123, tries: 1 };
    app._pendingDeliveries.set('session-a', [rec]);
    const send = vi.fn();
    app._inputSocketFor.mockReturnValue({ ws: { send } });
    app._apiJson = vi.fn().mockResolvedValueOnce(null);
    await app._onUiPriorityDenied('session-a', 7);
    rec.sentAt = 0;
    app._drainSession('session-a');
    expect(send).not.toHaveBeenCalled();
    expect(app._pendingDeliveries.get('session-a')).toEqual([rec]);
    app._apiJson = vi.fn().mockResolvedValueOnce(snapshot(holder(), 5));
    await vi.advanceTimersByTimeAsync(1000);
    app._drainSession('session-a');
    expect(JSON.parse(send.mock.calls[0][0])).toMatchObject({ seq: 7, d: 'prompt' });
  });

  it('WS not_holder goes through refetch and a newer other-holder snapshot clears all queued surfaces', async () => {
    const { app } = harness();
    app._applyUiPriority(snapshot(holder(), 1));
    app._seqCounters.set('session-a', 8);
    app._pendingDeliveries.set('session-a', [{ seq: 8, data: 'old' }]);
    app._inputFifos.set('session-a', { ops: [{ write: 'late' }], timer: setTimeout(vi.fn(), 100), draining: false });
    app._pendingInput.set('session-a', 'buffered');
    app._apiJson = vi.fn().mockResolvedValue(snapshot(holder(OTHER_ID), 2));
    app._onWsInputAck(8, { err: 'not_holder' }, 'session-a');
    await vi.advanceTimersByTimeAsync(0);
    expect(app._pendingDeliveries.size).toBe(0);
    expect(app._inputFifos.size).toBe(0);
    expect(app._pendingInput.size).toBe(0);
    expect(app._seqCounters.get('session-a')).toBe(8);
    expect(app._localEchoOverlay.clear).toHaveBeenCalled();
  });

  it('HTTP NOT_PRIORITY_HOLDER refetches instead of acknowledging the refused seq', async () => {
    const { app, fetchMock } = harness();
    app._applyUiPriority(snapshot());
    app._apiJson = vi.fn().mockResolvedValue(snapshot(holder(OTHER_ID), 2));
    fetchMock.mockResolvedValue({ ok: false, status: 409, json: async () => ({ errorCode: 'NOT_PRIORITY_HOLDER' }) });
    app._reliableSend('session-a', 'queued');
    await vi.advanceTimersByTimeAsync(0);
    expect(app._apiJson).toHaveBeenCalledWith('/api/ui-priority');
    expect(app._uiHoldsPriority()).toBe(false);
    expect(app._seqCounters.get('session-a')).toBe(1);
  });
});

describe('input isolation and geometry takeover', () => {
  it('keeps unknown input without sending, but drops new input while a known non-holder', () => {
    const { app, fetchMock } = harness();
    const send = vi.fn();
    app._inputSocketFor.mockReturnValue({ ws: { send } });
    app._enqueueInput('session-a', [{ write: 'waiting' }]);
    app._sendInputEphemeral('session-a', 'scroll');
    expect(app._inputFifos.get('session-a').ops).toEqual([{ write: 'waiting' }]);
    expect(send).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    app._uiPriority.known = true;
    app._enqueueInput('session-b', [{ write: 'drop' }]);
    app._enqueueReliableInput('session-b', 'drop too');
    expect(app._inputFifos.has('session-b')).toBe(false);
    expect(app._pendingDeliveries.size).toBe(0);
  });

  it('lets resizes out before the first snapshot and while disabled, but not for a known non-holder', () => {
    const { app } = harness();
    expect(app._uiPriority.known).toBe(false);
    expect(app._uiMaySendResize()).toBe(true);
    expect(app._uiHoldsPriority()).toBe(false);
    app._applyUiPriority(snapshot(holder(OTHER_ID), 2));
    expect(app._uiMaySendResize()).toBe(false);
    app._applyUiPriority({ ...snapshot(null, 3), enabled: false });
    expect(app._uiMaySendResize()).toBe(true);
    app._applyUiPriority(snapshot(holder(), 4));
    expect(app._uiMaySendResize()).toBe(true);
  });

  it('force-reasserts main and every tile geometry and drains previously unknown input once', () => {
    const { app } = harness();
    const tiles = [
      { _lastSentDims: { cols: 1, rows: 1 }, fit: vi.fn() },
      { _lastSentDims: {}, fit: vi.fn() },
    ];
    app._forEachTile = (fn: (tile: unknown) => void) => tiles.forEach(fn);
    app._lastResizeDims = { cols: 1, rows: 1 };
    app._enqueueInput('session-a', [{ write: 'waiting' }]);
    app._reliableSend = vi.fn();
    app._applyUiPriority(snapshot());
    expect(app._lastResizeDims).toBeNull();
    expect(app.sendResize).toHaveBeenCalledWith('session-a', { force: true });
    for (const tile of tiles) {
      expect(tile._lastSentDims).toBeNull();
      expect(tile.fit).toHaveBeenCalledWith({ force: true });
    }
    expect(app._reliableSend).toHaveBeenCalledWith('session-a', 'waiting', false);
    expect(app._startMobileResizeRetry).toHaveBeenCalledWith('session-a');
    app._applyUiPriority(snapshot());
    expect(app.sendResize).toHaveBeenCalledTimes(1);
  });

  it('namespaces counters and pending input, removes the legacy queue, and caps composite clientId at 128', () => {
    const { app, localStorage } = harness();
    localStorage.values.set('codeman:clientId', 'c'.repeat(128));
    localStorage.values.set('codeman:pendingInput', JSON.stringify({ seqs: { legacy: 99 } }));
    app._uiTabId = 't'.repeat(64);
    const key = `codeman:pendingInput:${app._uiTabId}`;
    localStorage.values.set(
      key,
      JSON.stringify({ seqs: { own: 7 }, pending: { own: [{ seq: 7, data: 'own input' }] } })
    );
    app._loadReliableState();
    expect(localStorage.values.has('codeman:pendingInput')).toBe(false);
    expect(app._seqCounters.get('legacy')).toBeUndefined();
    expect(app._seqCounters.get('own')).toBe(7);
    expect(app._inputClientId).toHaveLength(128);
    expect(app._inputClientId.endsWith('.' + app._uiTabId)).toBe(true);
    app._persistReliableNow();
    expect(JSON.parse(localStorage.values.get(key)!)).toMatchObject({
      seqs: { own: 7 },
      pending: { own: [{ data: 'own input' }] },
    });
  });
});
