import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const PUBLIC = resolve(import.meta.dirname, '../src/web/public');
const sessionUiJs = readFileSync(resolve(PUBLIC, 'session-ui.js'), 'utf8');
const tabRailResizeJs = readFileSync(resolve(PUBLIC, 'tab-rail-resize.js'), 'utf8');

function loadAppProto(windowCatalog?: Array<{ id: string; transcript?: string }>) {
  const appended: Array<{ children: Array<{ textContent?: string }> }> = [];
  const ctx = vm.createContext({
    console,
    Set,
    encodeURIComponent,
    window: {
      __codemanCliCatalog: windowCatalog ?? [
        { id: 'claude', transcript: 'claude-jsonl' },
        { id: 'codex', transcript: 'codex-rollout' },
        { id: 'shell' },
      ],
      innerWidth: 1280,
      innerHeight: 800,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    },
    document: {
      documentElement: { classList: { contains: () => false } },
      querySelector: () => null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      createElement: (tag: string) => ({
        tagName: tag.toUpperCase(),
        className: '',
        textContent: '',
        style: {},
        children: [] as Array<{ textContent?: string }>,
        setAttribute: vi.fn(),
        appendChild: function (child: { textContent?: string }) {
          this.children.push(child);
        },
        addEventListener: vi.fn(),
        querySelector: () => null,
        querySelectorAll: () => [],
        getBoundingClientRect: () => ({ width: 200, height: 120 }),
      }),
      body: {
        appendChild: (el: { children: Array<{ textContent?: string }> }) => appended.push(el),
      },
    },
  });
  vm.runInContext(
    `function CodemanApp() {}
${sessionUiJs}
${tabRailResizeJs}
globalThis.__proto = CodemanApp.prototype;`,
    ctx
  );
  return { proto: (ctx as { __proto: Record<string, any> }).__proto, appended };
}

describe('retitleSession client helper', () => {
  it('posts to /api/sessions/:id/retitle, uses _applyLocalSessionName, and toasts', async () => {
    const { proto } = loadAppProto();
    const session = { id: 's1', name: 'w1-app: old' };
    const app = {
      sessions: new Map([['s1', session]]),
      showToast: vi.fn(),
      renderSessionTabs: vi.fn(),
      updateSubagentParentNames: vi.fn(),
      _applyLocalSessionName: proto._applyLocalSessionName,
      _api: vi.fn(async () => ({
        ok: true,
        json: async () => ({
          success: true,
          data: {
            title: 'Fix login bug',
            name: 'w1-app: Fix login bug',
            outcome: 'updated',
            surfaces: { codeman: 'updated', native: 'updated' },
          },
        }),
      })),
    };

    await proto.retitleSession.call(app, 's1');
    expect(app._api).toHaveBeenCalledWith('/api/sessions/s1/retitle', { method: 'POST', body: {} });
    expect(session.name).toBe('w1-app: Fix login bug');
    expect(app.updateSubagentParentNames).toHaveBeenCalledWith('s1');
    expect(app.renderSessionTabs).toHaveBeenCalled();
    expect(app.showToast).toHaveBeenCalledWith('Retitled: Fix login bug', 'success');
  });

  it('warns when only Codeman updated', async () => {
    const { proto } = loadAppProto();
    const session = { id: 's1', name: 'old' };
    const app = {
      sessions: new Map([['s1', session]]),
      showToast: vi.fn(),
      renderSessionTabs: vi.fn(),
      _applyLocalSessionName: proto._applyLocalSessionName,
      _api: vi.fn(async () => ({
        ok: true,
        json: async () => ({
          success: true,
          data: {
            title: 'New title',
            name: 'New title',
            outcome: 'updated',
            surfaces: { codeman: 'updated', native: 'failed' },
          },
        }),
      })),
    };

    await proto.retitleSession.call(app, 's1');
    expect(app.showToast).toHaveBeenCalledWith('Retitled in Codeman only: New title', 'warning');
  });

  it('shows a single Retitle failed prefix on error', async () => {
    const { proto } = loadAppProto();
    const app = {
      sessions: new Map([['s1', { id: 's1', name: 'old' }]]),
      showToast: vi.fn(),
      _api: vi.fn(async () => ({
        ok: false,
        json: async () => ({ success: false, error: 'timeout' }),
      })),
    };

    await proto.retitleSession.call(app, 's1');
    expect(app.showToast).toHaveBeenCalledWith('Retitle failed: timeout', 'error');
  });

  it('shows Retitle session only for local non-adopted claude-jsonl sessions when enabled', () => {
    const openLabels = (retitleSessionEnabled: boolean, session: Record<string, unknown>) => {
      const { proto, appended } = loadAppProto();
      const app = {
        sessions: new Map([[session.id as string, session]]),
        loadAppSettingsFromStorage: () => ({ retitleSessionEnabled }),
        closeTabRailActionMenu: proto.closeTabRailActionMenu,
        _canRetitleSession: proto._canRetitleSession,
      };
      const event = {
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
        currentTarget: {
          closest: () => null,
          getBoundingClientRect: () => ({ left: 0, right: 20, top: 0, bottom: 20 }),
        },
      };
      proto.openTabRailActionMenu.call(app, event, session.id);
      return appended[0].children.map((c) => c.textContent);
    };

    expect(openLabels(true, { id: 'c1', mode: 'claude' })).toContain('Retitle session');
    expect(openLabels(false, { id: 'c1', mode: 'claude' })).not.toContain('Retitle session');
    expect(openLabels(true, { id: 's1', mode: 'shell' })).not.toContain('Retitle session');
    expect(openLabels(true, { id: 'x1', mode: 'codex' })).not.toContain('Retitle session');
    expect(openLabels(true, { id: 'r1', mode: 'claude', remote: { host: 'h' } })).not.toContain('Retitle session');
    expect(openLabels(true, { id: 'd1', mode: 'claude', docker: { caseName: 'c' } })).not.toContain('Retitle session');
    // The wire shape of an adopted session (`SessionState.adopt`), never the server-only `isAdopted`.
    const adopt = { location: 'local', socketPath: '/tmp/tmux-1000/default', targetSession: 'work' };
    expect(openLabels(true, { id: 'a1', mode: 'claude', adopt })).not.toContain('Retitle session');
  });

  it('marks the rows the strip may offer it on, and follows the setting', () => {
    const appJs = readFileSync(resolve(PUBLIC, 'app.js'), 'utf8');
    const settingsJs = readFileSync(resolve(PUBLIC, 'settings-ui.js'), 'utf8');
    expect(appJs).toContain("${this._canRetitleSession?.(id) ? ' tab-can-retitle' : ''}");
    expect(settingsJs).toContain(
      "document.documentElement.classList.toggle('tabs-show-retitle', settings.retitleSessionEnabled === true);"
    );
  });
});
