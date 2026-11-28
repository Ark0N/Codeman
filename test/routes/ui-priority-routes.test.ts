import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { UiPriorityRegistry } from '../../src/web/ui-priority.js';
import { registerUiPriorityRoutes } from '../../src/web/routes/ui-priority-routes.js';
import { installRouteErrorHandler } from '../../src/web/route-error-handler.js';

describe('UI priority routes', () => {
  let app: FastifyInstance;
  let registry: UiPriorityRegistry;
  beforeEach(() => {
    app = Fastify();
    registry = new UiPriorityRegistry({ onChange: () => {} });
    registerUiPriorityRoutes(app, { uiPriority: registry });
    installRouteErrorHandler(app);
  });
  afterEach(async () => {
    registry.dispose();
    await app.close();
  });

  it('returns the exact state and claim envelope for the synthetic admin', async () => {
    const initial = await app.inject('/api/ui-priority');
    expect(initial.json()).toEqual({ success: true, data: registry.state('admin') });
    const claim = { tabId: 'tab-aaaa', label: 'Phone', viewport: 'mobile' };
    const response = await app.inject({ method: 'POST', url: '/api/ui-priority/claim', payload: claim });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      success: true,
      data: { claimed: true, state: { holder: { ...claim, live: false } } },
    });
    const refused = await app.inject({
      method: 'POST',
      url: '/api/ui-priority/claim',
      payload: { ...claim, tabId: 'tab-bbbb', ifFree: true },
    });
    expect(refused.json().data.claimed).toBe(false);
  });

  it('returns an enabled flag and refuses all claims without mutation while switched off', async () => {
    registry.setEnabled(false);
    const state = registry.state('admin');
    expect(state).toMatchObject({ enabled: false, holder: null });
    expect((await app.inject('/api/ui-priority')).json()).toEqual({ success: true, data: state });
    for (const ifFree of [false, true]) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/ui-priority/claim',
        payload: { tabId: 'tab-aaaa', label: 'Phone', viewport: 'mobile', ifFree },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ success: true, data: { claimed: false, state } });
    }
    expect(registry.state('admin')).toEqual(state);
  });

  it.each([
    { tabId: 'short', label: '', viewport: 'desktop' },
    { tabId: 'tab-aaaa', label: 'x'.repeat(81), viewport: 'desktop' },
    { tabId: 'tab-aaaa', label: '', viewport: 'watch' },
    { tabId: 'tab-aaaa', label: '', viewport: 'desktop', unexpected: true },
  ])('rejects malformed claims strictly: %j', async (payload) => {
    const response = await app.inject({ method: 'POST', url: '/api/ui-priority/claim', payload });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ success: false, errorCode: 'INVALID_INPUT' });
  });

  it('keys a claim by the requesting user, not an administrator-selected target', async () => {
    app.addHook('onRequest', async (req) => {
      req.authUser = { username: 'alice', role: 'admin' } as typeof req.authUser;
    });
    await app.inject({
      method: 'POST',
      url: '/api/ui-priority/claim',
      payload: { tabId: 'tab-aaaa', label: '', viewport: 'desktop' },
    });
    expect(registry.state('alice').holder?.tabId).toBe('tab-aaaa');
    expect(registry.state('admin').holder).toBeNull();
  });
});
