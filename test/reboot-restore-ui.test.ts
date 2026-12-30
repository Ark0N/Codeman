// Port: none (pure frontend module in a node VM with a fake DOM - no browser, no server).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

const PUBLIC = resolve(import.meta.dirname, '../src/web/public');

type FakeEl = {
  id: string;
  className: string;
  hidden: boolean;
  disabled: boolean;
  textContent: string;
  title: string;
  children: FakeEl[];
  append(...nodes: FakeEl[]): void;
  replaceChildren(...nodes: FakeEl[]): void;
  querySelector(selector: string): FakeEl | null;
};

function makeEl(id = '', className = '', elementsById?: Map<string, FakeEl>): FakeEl {
  const el: FakeEl = {
    id,
    className,
    hidden: false,
    disabled: false,
    textContent: '',
    title: '',
    children: [],
    append(...nodes: FakeEl[]) {
      for (const node of nodes) {
        this.children.push(node);
        if (node.id && elementsById) elementsById.set(node.id, node);
      }
    },
    replaceChildren(...nodes: FakeEl[]) {
      this.children = [];
      this.append(...nodes);
    },
    querySelector(selector: string) {
      if (selector.startsWith('.')) {
        const cls = selector.slice(1);
        for (const child of this.children) {
          if (child.className.split(/\s+/).includes(cls)) return child;
          const nested = child.querySelector(selector);
          if (nested) return nested;
        }
      }
      return null;
    },
  };
  if (id && elementsById) elementsById.set(id, el);
  return el;
}

function loadBannerApp(initialPayload: Record<string, unknown> | null) {
  const elements = new Map<string, FakeEl>();
  const banner = makeEl('rebootRestoreBanner', 'reboot-restore-banner', elements);
  banner.hidden = true;
  const row = makeEl('', 'reboot-restore-banner-row', elements);
  const text = makeEl('rebootRestoreBannerText', 'reboot-restore-banner-text', elements);
  const detail = makeEl('rebootRestoreBannerDetail', 'reboot-restore-banner-detail', elements);
  const note = makeEl('', 'reboot-restore-banner-note', elements);
  const accept = makeEl('rebootRestoreBannerAccept', 'reboot-restore-banner-accept', elements);
  row.append(text, detail, note, accept);
  banner.append(row);

  const posts: Array<{ url: string; body: unknown }> = [];
  let apiPayload = initialPayload;

  const CodemanApp = function CodemanApp(this: unknown) {};
  const context = vm.createContext({
    CodemanApp,
    console,
    document: {
      createElement: () => makeEl('', '', elements),
    },
  });
  vm.runInContext(readFileSync(resolve(PUBLIC, 'reboot-restore-ui.js'), 'utf8'), context, {
    filename: 'reboot-restore-ui.js',
  });

  const app = new (CodemanApp as new () => Record<string, unknown>)();
  app.$ = (id: string) => elements.get(id) ?? null;
  app._apiJson = async () => apiPayload;
  app._apiPost = async (url: string, body: unknown) => {
    posts.push({ url, body });
    return { ok: true };
  };
  app.showToast = () => {};

  return {
    app: app as {
      initRebootRestoreBanner(): Promise<void>;
      refreshRebootRestoreBanner(): Promise<void>;
      dismissRebootRestore(): Promise<void>;
      renderRebootRestoreBanner(): void;
      _rebootRestoreSessions?: unknown[];
      _rebootRestoreSkipped?: unknown[];
    },
    elements,
    banner,
    text,
    detail,
    note,
    accept,
    posts,
    setPayload(next: Record<string, unknown> | null) {
      apiPayload = next;
    },
  };
}

describe('reboot-restore banner UI', () => {
  it('stays hidden when there are neither restorable sessions nor skipped items', async () => {
    const ui = loadBannerApp({ sessions: [], skipped: [] });
    await ui.app.initRebootRestoreBanner();
    expect(ui.banner.hidden).toBe(true);
    expect(ui.elements.get('rebootRestoreSkipped')).toBeUndefined();
  });

  it('shows skipped-only reboot items with name or folder label, reason and path, and hides restore controls', async () => {
    const ui = loadBannerApp({
      sessions: [],
      skipped: [
        {
          id: '11111111-2222-3333-4444-555555555555',
          name: 'api-worker',
          reason: 'workspace-missing',
          workingDir: '/tmp/deleted-api',
        },
        {
          id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
          reason: 'workspace-missing',
          workingDir: '/tmp/deleted-project/',
        },
      ],
    });
    await ui.app.initRebootRestoreBanner();

    expect(ui.banner.hidden).toBe(false);
    expect(ui.text.textContent).toBe('Some sessions could not be restored');
    expect(ui.detail.hidden).toBe(true);
    expect(ui.accept.hidden).toBe(true);
    expect(ui.note.hidden).toBe(true);

    const skippedList = ui.elements.get('rebootRestoreSkipped');
    expect(skippedList?.hidden).toBe(false);
    expect(skippedList?.children).toHaveLength(2);
    expect(skippedList?.children[0].children[0].textContent).toBe(
      'api-worker: workspace is missing - /tmp/deleted-api'
    );
    expect(skippedList?.children[0].children[0].title).toBe('11111111-2222-3333-4444-555555555555');
    expect(skippedList?.children[1].children[0].textContent).toBe(
      'deleted-project: workspace is missing - /tmp/deleted-project/'
    );
    expect(skippedList?.children[1].children[0].title).toBe('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
  });

  it('renders restorable sessions alongside skipped items and falls back to short id when name and workingDir are absent', async () => {
    const ui = loadBannerApp({
      sessions: [{ id: 'sess-live', name: 'my-app', workingDir: '/tmp/my-app', mode: 'claude' }],
      skipped: [{ id: 'sess-unk-full-uuid', reason: 'conversation-unknown' }],
    });
    await ui.app.initRebootRestoreBanner();

    expect(ui.banner.hidden).toBe(false);
    expect(ui.text.textContent).toBe('Restore 1 session from before the reboot');
    expect(ui.detail.hidden).toBe(false);
    expect(ui.detail.textContent).toBe('my-app');
    expect(ui.accept.hidden).toBe(false);
    expect(ui.note.hidden).toBe(false);

    const skippedList = ui.elements.get('rebootRestoreSkipped');
    expect(skippedList?.children).toHaveLength(1);
    expect(skippedList?.children[0].children[0].textContent).toBe('sess-unk: conversation could not be matched');
    expect(skippedList?.children[0].children[0].title).toBe('sess-unk-full-uuid');
  });

  it('clears skipped items on dismiss and hides stale skipped rows on refresh', async () => {
    const ui = loadBannerApp({
      sessions: [],
      skipped: [{ id: 'sess-1', reason: 'workspace-missing', workingDir: '/tmp/deleted-project' }],
    });
    await ui.app.initRebootRestoreBanner();
    expect(ui.banner.hidden).toBe(false);

    ui.setPayload({
      sessions: [{ id: 'sess-2', name: 'app-2', workingDir: '/tmp/app-2', mode: 'claude' }],
      skipped: [],
    });
    await ui.app.refreshRebootRestoreBanner();
    expect(ui.elements.get('rebootRestoreSkipped')?.hidden).toBe(true);
    expect(ui.elements.get('rebootRestoreSkipped')?.children).toEqual([]);
    expect(ui.accept.hidden).toBe(false);

    await ui.app.dismissRebootRestore();
    expect(ui.banner.hidden).toBe(true);
    expect(ui.app._rebootRestoreSkipped).toEqual([]);
    expect(ui.posts).toEqual([{ url: '/api/reboot-restore/dismiss', body: {} }]);
  });
});
