/**
 * @fileoverview Unit and static contract tests for shared project monogram badges,
 * slot-preserving name stripping, and adaptive rail density.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';

const PUBLIC = join(import.meta.dirname, '..', 'src', 'web', 'public');
const JS = readFileSync(join(PUBLIC, 'project-badge.js'), 'utf-8');
const CSS = readFileSync(join(PUBLIC, 'project-badge.css'), 'utf-8');
const HTML = readFileSync(join(PUBLIC, 'index.html'), 'utf-8');
const STYLES = readFileSync(join(PUBLIC, 'styles.css'), 'utf-8');

interface ProjectBadgeApi {
  TONES: string[];
  computeDefaultMonogram: (caseName: string) => string;
  computeDefaultTone: (caseName: string, sessionColor?: string) => string;
  resolveCaseBadge: (
    caseName: string,
    cases?: Array<{ name: string; badge?: { code?: string; tone?: string } }>,
    sessionColor?: string
  ) => { caseName: string; code: string; tone: string; customCode: string; customTone: string };
  formatSessionDisplayName: (
    rawName: string,
    caseName?: string,
    badgeCode?: string
  ) => { slot: string; topic: string; displayText: string; strippedCase: boolean };
  renderSessionNameNodes: (doc: Document, formatted: { slot: string; topic: string }) => Node[];
  renderSessionNameHtml: (doc: Document, formatted: { slot: string; topic: string }) => string;
  createBadgeEl: (
    doc: Document,
    badge: { caseName?: string; code?: string; tone?: string },
    opts?: { extraClass?: string }
  ) => HTMLElement;
}

function loadApi(): { api: ProjectBadgeApi; doc: Document } {
  const dom = new JSDOM('<!doctype html><html><body></body></html>');
  const ctx = vm.createContext({
    window: dom.window,
    document: dom.window.document,
    console,
  });
  vm.runInContext(JS, ctx, { filename: 'project-badge.js' });
  return { api: dom.window.CodemanProjectBadge as ProjectBadgeApi, doc: dom.window.document };
}

describe('Project monogram badges & slot-preserving names', () => {
  it('wires project-badge.css and project-badge.js into index.html with zero HTML sinks', () => {
    expect(HTML).toContain('href="project-badge.css"');
    expect(HTML).toContain('src="project-badge.js"');
    expect(HTML).toContain('id="caseBadgeEditor"');
    expect(() => new vm.Script(JS, { filename: 'project-badge.js' })).not.toThrow();
    expect(JS).not.toMatch(/\.innerHTML\s*=/);
    expect(JS).not.toMatch(/outerHTML\s*=/);
    expect(JS).not.toMatch(/insertAdjacentHTML/);
  });

  it('scopes adaptive density and group badge deduplication to the opt-in rail', () => {
    expect(STYLES).toContain('container: tab-rail-groups / inline-size;');
    expect(STYLES).toContain('.tab-rail:has(> .tabs-project-badges)');
    expect(CSS).toContain('@container tab-rail-groups (max-width: 259px)');
    expect(CSS).toContain('@container tab-rail-groups (max-width: 169px)');
    expect(CSS).toContain("[data-group-case-badge='1'] .session-tab .pb-badge");
  });

  it('computes default monograms and honors per-case custom overrides', () => {
    const { api } = loadApi();
    expect(api.computeDefaultMonogram('')).toBe('CM');
    expect(api.computeDefaultMonogram('kb')).toBe('KB');
    expect(api.computeDefaultMonogram('codeman')).toBe('CO');
    expect(api.computeDefaultMonogram('smobile')).toBe('SM');
    expect(api.computeDefaultMonogram('api-gateway')).toBe('AG');
    expect(api.computeDefaultMonogram('myApp')).toBe('MA');

    const cases = [{ name: 'codeman', badge: { code: 'CD', tone: 'emerald' } }];
    expect(api.resolveCaseBadge('codeman', cases)).toEqual({
      caseName: 'codeman',
      code: 'CD',
      tone: 'emerald',
      customCode: 'CD',
      customTone: 'emerald',
    });
    expect(api.resolveCaseBadge('Codeman', cases).code).toBe('CD');
    expect(api.resolveCaseBadge('kb', cases).customCode).toBe('');
  });

  it('strips <case> while keeping slot (w10, w12, s1) intact', () => {
    const { api, doc } = loadApi();
    expect(api.formatSessionDisplayName('w10-codeman: Proposal to bring T3', 'codeman', 'CM')).toEqual({
      slot: 'w10',
      topic: 'Proposal to bring T3',
      displayText: 'w10 Proposal to bring T3',
      strippedCase: true,
    });
    expect(api.formatSessionDisplayName('w12-codeman', 'codeman', 'CM')).toEqual({
      slot: 'w12',
      topic: '',
      displayText: 'w12',
      strippedCase: true,
    });
    expect(api.formatSessionDisplayName('s1-sm: Fix triage model cutoffs', 'smobile', 'SM')).toEqual({
      slot: 's1',
      topic: 'Fix triage model cutoffs',
      displayText: 's1 Fix triage model cutoffs',
      strippedCase: true,
    });
    expect(api.formatSessionDisplayName('codeman: Quick fix', 'codeman', 'CM')).toEqual({
      slot: '',
      topic: 'Quick fix',
      displayText: 'Quick fix',
      strippedCase: true,
    });
    // Non-matching prefix stays intact.
    expect(api.formatSessionDisplayName('w3-other: Unrelated topic', 'codeman', 'CM')).toEqual({
      slot: '',
      topic: 'w3-other: Unrelated topic',
      displayText: 'w3-other: Unrelated topic',
      strippedCase: false,
    });

    const nodes = api.renderSessionNameNodes(doc, { slot: 'w10', topic: 'Hello' });
    expect(nodes.map((n) => n.textContent)).toEqual(['w10', 'Hello']);
    const badgeEl = api.createBadgeEl(doc, { caseName: 'codeman', code: 'COD', tone: 'emerald' });
    expect(badgeEl.textContent).toBe('COD');
    expect(badgeEl.classList.contains('pb-badge--emerald')).toBe(true);
    expect(badgeEl.classList.contains('pb-badge--3ch')).toBe(true);
    expect(badgeEl.title).toBe('codeman');
  });

  it('rejects unsafe badge codes and tones and renders topic text without markup', () => {
    const { api, doc } = loadApi();
    const payload = '<img src=x onerror=alert(1)>';
    const tone = 'red; background: url(https://example.invalid)';
    const resolved = api.resolveCaseBadge('x', [{ name: 'x', badge: { code: payload, tone } }]);
    expect(resolved).toMatchObject({ code: 'X', customCode: '', customTone: '' });
    expect(api.TONES).toContain(resolved.tone);
    expect(api.resolveCaseBadge('x', [{ name: 'x', badge: { code: '\u00df' } }]).customCode).toBe('');
    const badge = api.createBadgeEl(doc, { caseName: payload, code: payload, tone });
    expect(badge.className).toBe('pb-badge pb-badge--violet');
    expect(badge.textContent).toBe('CM');
    expect(badge.getAttribute('style')).toBeNull();
    const wrapper = doc.createElement('div');
    wrapper.innerHTML = badge.outerHTML + api.renderSessionNameHtml(doc, { slot: 'w1', topic: payload });
    expect(wrapper.querySelector('img')).toBeNull();
    expect(wrapper.querySelector('.pb-topic')?.textContent).toBe(payload);
  });

  it('keeps rail rows, group headings, and Quick Switcher names unchanged while off', async () => {
    const dom = new JSDOM(
      '<html data-tab-orientation="vertical"><body><aside class="tab-rail"><div id="sessionTabs" class="session-tabs"></div></aside>' +
        '<div id="commandPaletteList"></div></body></html>',
      { runScripts: 'outside-only', url: 'https://localhost/' }
    );
    const { window } = dom;
    const { document } = window;
    if (document.readyState !== 'complete') {
      await new Promise((resolve) => window.addEventListener('load', resolve, { once: true }));
    }
    const read = (file: string) => readFileSync(join(PUBLIC, file), 'utf8');
    window.requestAnimationFrame = vi.fn();
    window.eval(
      [
        read('constants.js'),
        'var MobileDetection = { isTouchDevice: () => false, getDeviceType: () => "desktop" };',
        read('tab-layout-browser.js'),
        read('app.js'),
        read('panels-ui.js'),
        JS,
        'window.fixture = Object.create(CodemanApp.prototype);',
      ].join('\n')
    );
    const app = window.fixture;
    const ref = { kind: 'session', id: 'one' };
    const topic = 'Review layout';
    const name = `w10-app: ${topic}`;
    const session = { id: 'one', name, workingDir: '/tmp/app', status: 'idle' };
    const noop = () => {};
    Object.assign(app, {
      $: (id: string) => document.getElementById(id),
      sessions: new Map([['one', session]]),
      sessionOrder: ['one'],
      cases: [{ name: 'app', badge: { code: 'APP', tone: 'sky' } }],
      tabAlerts: new Map(),
      terminalLoadStates: new Map(),
      minimizedSubagents: new Map(),
      collapsedTabGroupIds: new Set(),
      isRichTabRows: () => false,
      _applyTabEntrances: noop,
      cancelHideSubagentDropdown: noop,
      updateTabOverflowMode: noop,
      updateConnectionLines: noop,
      _scrollActiveTabIntoView: noop,
      applySidebarFilter: noop,
      _tabRailSortOrder: () => null,
      hasTabDetachOverride: () => false,
      _stopSidebarRichClock: noop,
      _projectTabGroups: () => ({
        sections: [{ id: 'one-group', name: 'Group name', refs: [ref], hidden: [], count: 1 }],
        hiddenTabGroupByRef: {},
        visibleRefs: [ref],
      }),
      buildCommandPaletteItems: () => [{ type: 'session', sessionId: 'one', title: name }],
    });
    try {
      app._projectBadgesEnabled = false;
      app._fullRenderSessionTabs();
      app.renderCommandPalette();
      expect(document.querySelectorAll('.pb-badge, .pb-slot')).toHaveLength(0);
      expect(document.querySelector('.tab-name')?.innerHTML).toBe(
        `<span class="tab-name-prefix">w10-app: </span>${topic}`
      );
      expect(document.querySelector('.tab-layout-group-name')?.textContent).toBe('Group name');
      expect(document.querySelector('.command-palette-title')?.textContent).toBe(name);

      app._projectBadgesEnabled = true;
      app._fullRenderSessionTabs();
      app.renderCommandPalette();
      expect(document.querySelector('.tab-name .pb-slot')?.textContent).toBe('w10');
      expect(document.querySelector('.tab-name .pb-topic')?.textContent).toBe(topic);
      expect(document.querySelector('.tab-layout-group-header > .pb-badge')?.textContent).toBe('APP');
      expect(document.querySelector('.command-palette-item .pb-badge')?.textContent).toBe('APP');
      expect(document.querySelector('.command-palette-title .pb-slot')?.textContent).toBe('w10');

      document.documentElement.dataset.tabOrientation = 'horizontal';
      app._fullRenderSessionTabs();
      expect(document.querySelector('.tab-name .pb-slot')).toBeNull();
    } finally {
      window.close();
    }
  });
});
