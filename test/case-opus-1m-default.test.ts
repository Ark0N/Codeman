/**
 * @fileoverview The per-case "1M Opus Context" option defaults to OFF, as the Quick Start wiki says
 * ("Both are off by default"). A case with no saved options must not pin `opus[1m]` into its
 * `.claude/settings.local.json`, or App Settings' "Default (CLI setting)" model choice is overridden
 * for every case nobody opened the gear on. A case whose options were saved keeps them.
 *
 * `modelOverride: ''` is the documented "clear" value (`schemas.ts`: "Empty string clears"), so it is
 * what a create sends when nothing chose a model.
 *
 * Evaluates the real settings-ui.js + session-ui.js in a vm sandbox with a stubbed fetch and a
 * Map-backed localStorage; `getCaseSettings` is NOT stubbed, unlike the other launch harnesses.
 *
 * Port: none.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

type CaseOptions = { agentTeams: boolean; opusContext1m: boolean };

function harness(opts: { location?: string; stored?: CaseOptions; global?: Record<string, unknown> } = {}) {
  const store = new Map<string, string>();
  if (opts.stored) store.set('caseSettings_proj', JSON.stringify(opts.stored));
  const hidden = new Set(['caseSettingsPopover', 'caseSettingsPopoverMobile']);
  const popover = (id: string) => ({
    classList: {
      contains: (c: string) => c === 'hidden' && hidden.has(id),
      add: (c: string) => c === 'hidden' && void hidden.add(id),
      remove: (c: string) => c === 'hidden' && void hidden.delete(id),
    },
  });
  const elements: Record<string, any> = {
    quickStartCase: { value: 'proj' },
    tabCount: { value: '1' },
    caseAgentTeams: { checked: true },
    caseOpusContext1m: { checked: true },
    caseAgentTeamsMobile: { checked: true },
    caseOpusContext1mMobile: { checked: true },
    caseSettingsPopover: popover('caseSettingsPopover'),
    caseSettingsPopoverMobile: popover('caseSettingsPopoverMobile'),
  };
  const caseData = { name: 'proj', path: '/tmp/proj', ...(opts.location ? { location: opts.location } : {}) };
  const requests: Array<{ url: string; body?: any }> = [];
  let counter = 0;
  const CodemanApp = function CodemanApp(this: any) {};
  const context = vm.createContext({
    CodemanApp,
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
    },
    document: {
      getElementById: (id: string) => elements[id] ?? null,
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    setTimeout: () => 0,
    fetch: async (url: string, init?: { body?: string }) => {
      const body = init?.body ? JSON.parse(init.body) : undefined;
      requests.push({ url, body });
      const json = (value: unknown) => ({ json: async () => value });
      if (url.startsWith('/api/cases/')) return json({ success: true, data: caseData });
      if (url === '/api/sessions' || url === '/api/quick-start') {
        const id = `sess-${++counter}`;
        return json({ success: true, data: { sessionId: id, session: { id, name: body.name } } });
      }
      return json({ success: true, data: {} });
    },
    console,
  });
  for (const file of ['settings-ui.js', 'session-ui.js']) {
    vm.runInContext(readFileSync(resolve(import.meta.dirname, '../src/web/public', file), 'utf8'), context, {
      filename: file,
    });
  }
  const app = new (CodemanApp as any)();
  app._runMinLockMs = 0;
  app._runMode = 'claude';
  app.terminal = { clear: () => {}, writeln: () => {}, focus: () => {}, cols: 80, rows: 24 };
  app.sessions = new Map();
  app.cases = [{ name: 'proj', location: opts.location }];
  app.loadAppSettingsFromStorage = () => ({ ...(opts.global ?? {}) });
  app.buildEnvOverrides = () => ({});
  app.getEffortSetting = () => undefined;
  app.isRalphTrackerEnabledByDefault = () => false;
  app.getTerminalDimensions = () => null;
  app.isCliAvailable = () => true;
  app.loadQuickStartCases = () => {};
  app._loadCaseDefaultGroup = () => {};
  app.selectSession = vi.fn(async () => {});
  app._onSessionCreated = (session: any) => app.sessions.set(session.id, session);
  app._renderSessionTabsImmediate = () => {};
  return { app, elements, requests, store };
}

const creates = (requests: Array<{ url: string; body?: any }>) =>
  requests.filter((req) => req.url === '/api/sessions' || req.url === '/api/quick-start');

const ALL_STORED: CaseOptions[] = [
  { agentTeams: false, opusContext1m: false },
  { agentTeams: false, opusContext1m: true },
  { agentTeams: true, opusContext1m: false },
  { agentTeams: true, opusContext1m: true },
];

describe('per-case options with nothing saved', () => {
  it('report both options off', () => {
    const { app } = harness();
    expect(app.getCaseSettings('proj')).toEqual({ agentTeams: false, opusContext1m: false });
  });

  it('show both checkboxes unticked in the desktop and phone popovers', () => {
    const { app, elements } = harness();
    app.toggleCaseSettings();
    app.toggleCaseSettingsMobile();
    expect({
      desktop: [elements.caseAgentTeams.checked, elements.caseOpusContext1m.checked],
      mobile: [elements.caseAgentTeamsMobile.checked, elements.caseOpusContext1mMobile.checked],
    }).toEqual({ desktop: [false, false], mobile: [false, false] });
  });

  it('do not write anything to localStorage just by being read', () => {
    const { app, store } = harness();
    app.getCaseSettings('proj');
    app.toggleCaseSettings();
    expect([...store.keys()]).toEqual([]);
  });
});

describe('saved per-case options are kept', () => {
  it.each(ALL_STORED)('%o reads back unchanged', (stored) => {
    const { app } = harness({ stored });
    expect(app.getCaseSettings('proj')).toEqual(stored);
  });
});

// The model a new Claude session is pinned to, by where the case lives (local → POST /api/sessions,
// docker → POST /api/quick-start; both write the case's settings.local.json from `modelOverride`).
describe.each([
  ['local', undefined, '/api/sessions'],
  ['docker', 'docker', '/api/quick-start'],
])('a new Claude session in a %s case', (_label, location, url) => {
  const launch = async (opts: { stored?: CaseOptions; global?: Record<string, unknown> }) => {
    const { app, requests } = harness({ location, ...opts });
    await app.run();
    const made = creates(requests);
    expect(made.map((r) => r.url)).toEqual([url]);
    return made[0].body.modelOverride;
  };

  it('with nothing saved and App Settings left to the CLI, clears the model instead of pinning opus[1m]', async () => {
    expect(await launch({})).toBe('');
  });

  it('keeps a saved opus[1m] choice for that case', async () => {
    expect(await launch({ stored: { agentTeams: false, opusContext1m: true } })).toBe('opus[1m]');
  });

  it('keeps a saved off choice for that case', async () => {
    expect(await launch({ stored: { agentTeams: true, opusContext1m: false } })).toBe('');
  });

  it("still follows App Settings' 1M switch for a case with nothing saved", async () => {
    expect(await launch({ global: { opusContext1mEnabled: true } })).toBe('opus[1m]');
  });

  it("lets App Settings' Claude Model win over a saved case choice", async () => {
    expect(
      await launch({ stored: { agentTeams: false, opusContext1m: true }, global: { claudeModel: 'claude-opus-5-5' } })
    ).toBe('claude-opus-5-5');
  });
});
