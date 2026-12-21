import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const PUBLIC = resolve(import.meta.dirname, '../src/web/public');
const sessionUiJs = readFileSync(resolve(PUBLIC, 'session-ui.js'), 'utf8');
const tabRailResizeJs = readFileSync(resolve(PUBLIC, 'tab-rail-resize.js'), 'utf8');

function loadAppProto() {
  const ctx = vm.createContext({
    console,
    Set,
    encodeURIComponent,
    document: {
      documentElement: { classList: { contains: () => false } },
      createElement: (tag: string) => ({
        tagName: tag.toUpperCase(),
        className: '',
        children: [] as unknown[],
        setAttribute: vi.fn(),
        appendChild: function (child: unknown) {
          this.children.push(child);
        },
        addEventListener: vi.fn(),
        querySelectorAll: () => [],
      }),
      body: { appendChild: vi.fn() },
    },
  });
  vm.runInContext(
    `function CodemanApp() {}
${sessionUiJs}
${tabRailResizeJs}
globalThis.__proto = CodemanApp.prototype;`,
    ctx
  );
  return (ctx as { __proto: Record<string, any> }).__proto;
}

describe('retitleSession client helper', () => {
  it('posts to /api/sessions/:id/retitle and updates tab name + toast', async () => {
    const proto = loadAppProto();
    const session = { id: 's1', name: 'w1-app: old' };
    const app = {
      sessions: new Map([['s1', session]]),
      showToast: vi.fn(),
      renderSessionTabs: vi.fn(),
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
    expect(app.renderSessionTabs).toHaveBeenCalled();
    expect(app.showToast).toHaveBeenCalledWith('Retitled: Fix login bug', 'success');
  });

  it('warns when only Codeman updated', async () => {
    const proto = loadAppProto();
    const session = { id: 's1', name: 'old' };
    const app = {
      sessions: new Map([['s1', session]]),
      showToast: vi.fn(),
      renderSessionTabs: vi.fn(),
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

  it('gates the tab menu item on retitleSessionEnabled', () => {
    expect(tabRailResizeJs).toContain('settings?.retitleSessionEnabled === true');
    expect(tabRailResizeJs).toContain("'Retitle session'");
  });
});
