/**
 * @fileoverview Claude launch results with a stubbed toolbar and network.
 * Port: none.
 */
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const sessionUi = readFileSync(new URL('../src/web/public/session-ui.js', import.meta.url), 'utf8');

function launch(count: number, outcome: 'local' | 'remote' | 'failed') {
  const sample = { name: 'sample', path: '/tmp', ...(outcome === 'remote' ? { location: 'remote' } : {}) };
  const elements: Record<string, unknown> = {
    quickStartCase: { value: sample.name },
    tabCount: { value: String(count) },
    runBtn: { setAttribute: vi.fn(), removeAttribute: vi.fn(), classList: { add: vi.fn(), remove: vi.fn() } },
  };
  const requests: string[] = [];
  const ids = ['local-one', 'local-two'];
  const ok = (data: unknown) => Response.json({ success: true, data });
  async function fetch(url: string, init?: RequestInit) {
    const request = (init?.method ?? 'GET') + ' ' + url;
    if (request.endsWith('/ralph-config')) return ok({});
    requests.push(request);
    switch (request) {
      case 'GET /api/cases/sample':
        return ok(sample);
      case 'POST /api/sessions':
        return outcome === 'failed'
          ? Response.json({ success: false, error: 'No room' })
          : ok({ session: { id: ids.shift() } });
      case 'POST /api/quick-start':
        return ok({
          sessionId: 'remote-one',
          session: { id: 'remote-one' },
          caseName: sample.name,
          casePath: sample.path,
        });
      case 'POST /api/sessions/local-one/interactive':
      case 'POST /api/sessions/local-two/interactive':
        return ok({});
      default:
        throw new Error(request);
    }
  }

  class CodemanApp {}
  const document = { getElementById: (id: string) => elements[id] ?? null };
  vm.runInNewContext(sessionUi, {
    CodemanApp,
    document,
    fetch,
    console,
    setTimeout,
    localStorage: { getItem: () => null, setItem: vi.fn() },
  });
  const app = new CodemanApp() as Record<string, any>;
  app.$ = document.getElementById;
  app._runMode = 'claude';
  app._runMinLockMs = 0;
  app.showToast = vi.fn();
  app.cases = [sample];
  app.terminal = { clear: () => {}, writeln: () => {}, focus: () => {} };
  app.sessions = new Map();
  app.getCaseSettings = () => ({});
  app.loadAppSettingsFromStorage = () => ({});
  app.buildEnvOverrides = () => ({});
  app.getEffortSetting = () => undefined;
  app.getAdvisorSetting = () => undefined;
  app.isRalphTrackerEnabledByDefault = () => false;
  app.getTerminalDimensions = () => null;
  app.loadQuickStartCases = () => {};
  app.isCliAvailable = () => true;
  app._ensureCreatedSessionVisible = async () => {};
  app.selectSession = vi.fn(async () => {});
  return { result: app.run(), requests };
}

describe('Claude app.run()', () => {
  const lookup = 'GET /api/cases/sample';
  const create = 'POST /api/sessions';
  const first = 'POST /api/sessions/local-one/interactive';

  it('returns the local session id', async () => {
    const { result, requests } = launch(1, 'local');
    const id = await result;
    expect(requests).toEqual([lookup, create, first]);
    expect(id).toBe('local-one');
  });

  it('returns the first id for two instances', async () => {
    const { result, requests } = launch(2, 'local');
    const id = await result;
    expect(requests.sort()).toEqual([lookup, create, create, first, 'POST /api/sessions/local-two/interactive'].sort());
    expect(id).toBe('local-one');
  });

  it('returns the remote session id', async () => {
    const { result, requests } = launch(1, 'remote');
    const id = await result;
    expect(requests).toEqual([lookup, 'POST /api/quick-start']);
    expect(id).toBe('remote-one');
  });

  it('returns undefined when creation fails', async () => {
    const { result, requests } = launch(1, 'failed');
    await expect(result).resolves.toBeUndefined();
    expect(requests).toEqual([lookup, create]);
  });
});
