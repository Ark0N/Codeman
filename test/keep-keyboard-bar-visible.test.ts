// test/keep-keyboard-bar-visible.test.ts
// Port: none (vm + static analysis + JSDOM, runs in CI, no browser/server).
//
// Keep Keyboard Bar Visible (`keepKeyboardBarVisible`, per-device, default OFF):
// KeyboardAccessoryBar.setPinned() keeps the accessory bar on screen with no
// on-screen keyboard open, for a tablet typed on with a hardware keyboard (the
// visual viewport never shrinks, so KeyboardHandler never calls show(), and
// Android often takes the hardware Esc as Back). The bar is a `const` singleton
// in a non-module script, so it is loaded with `vm` against a small fake DOM,
// as in test/mobile-shell-keyboard.test.ts. Covered: when the pin holds (768px
// and wider, re-checked on resize), that hide() leaves a pinned bar but still
// disarms Ctrl, the per-device wiring, the in-flow CSS rule, and the zh-CN row.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { afterAll, describe, expect, it, vi } from 'vitest';

const PUBLIC = resolve(import.meta.dirname, '../src/web/public');
const read = (file: string) => readFileSync(resolve(PUBLIC, file), 'utf8');
const keyboardSource = read('keyboard-accessory.js');

function classSet() {
  const has = new Set<string>();
  return {
    has,
    add: (name: string) => has.add(name),
    remove: (name: string) => has.delete(name),
    contains: (name: string) => has.has(name),
    toggle: (name: string, force?: boolean) => {
      const on = force === undefined ? !has.has(name) : force;
      if (on) has.add(name);
      else has.delete(name);
      return on;
    },
  };
}

type Bar = {
  init(): void;
  setPinned(on: unknown): void;
  show(): void;
  hide(): void;
  toggleCtrl(): void;
  isCtrlArmed(): boolean;
};

function loadBar({ deviceType = 'desktop', keyboardVisible = false } = {}) {
  const device = { type: deviceType };
  const resizeListeners: Array<() => void> = [];
  const barClasses = classSet();
  const bodyClasses = classSet();
  const barElement = {
    className: '',
    classList: barClasses,
    innerHTML: '',
    querySelector: () => null,
    addEventListener: vi.fn(),
  };
  const keyboardHandler = { keyboardVisible };
  const context = vm.createContext({
    app: { activeSessionId: null, sessions: new Map(), terminal: { focus: vi.fn() } },
    MobileDetection: { isTouchDevice: () => true, getDeviceType: () => device.type },
    KeyboardHandler: keyboardHandler,
    URLSearchParams,
    fetch: vi.fn(),
    window: {
      addEventListener: (type: string, fn: () => void) => {
        if (type === 'resize') resizeListeners.push(fn);
      },
    },
    document: {
      body: { classList: bodyClasses },
      createElement: () => barElement,
      querySelector: () => ({ parentNode: { insertBefore: vi.fn() } }),
    },
    setTimeout: (fn: () => void) => {
      fn();
      return 1;
    },
    clearTimeout: vi.fn(),
  });
  vm.runInContext(`${keyboardSource}\nglobalThis.__bar = KeyboardAccessoryBar;`, context, {
    filename: 'keyboard-accessory.js',
  });
  const bar = (context as unknown as { __bar: Bar }).__bar;
  bar.init();
  const resize = (type: string) => {
    device.type = type;
    for (const fn of resizeListeners) fn();
  };
  return {
    bar,
    visible: () => barClasses.contains('visible'),
    pinnedClass: () => bodyClasses.contains('keyboard-bar-pinned'),
    resize,
    resizeListeners,
    keyboardHandler,
  };
}

describe('setPinned: the bar stays without the on-screen keyboard', () => {
  it('is off by default: the bar follows the keyboard as before', () => {
    const t = loadBar();
    expect(t.visible()).toBe(false);
    t.bar.show();
    t.bar.hide();
    expect(t.visible()).toBe(false);
    expect(t.pinnedClass()).toBe(false);
    expect(t.resizeListeners).toHaveLength(0);
  });

  it('shows the bar and marks the body at 768px and wider', () => {
    const t = loadBar({ deviceType: 'desktop' });
    t.bar.setPinned(true);
    expect(t.visible()).toBe(true);
    expect(t.pinnedClass()).toBe(true);
  });

  it('hide() leaves a pinned bar on screen but still disarms Ctrl', () => {
    const t = loadBar();
    t.bar.setPinned(true);
    t.bar.toggleCtrl();
    expect(t.bar.isCtrlArmed()).toBe(true);
    t.bar.hide();
    expect(t.visible()).toBe(true);
    expect(t.bar.isCtrlArmed()).toBe(false);
  });

  it.each(['tablet', 'mobile'])('does not pin below 768px (%s layout)', (deviceType) => {
    const t = loadBar({ deviceType });
    t.bar.setPinned(true);
    expect(t.visible()).toBe(false);
    expect(t.pinnedClass()).toBe(false);
    t.bar.show();
    t.bar.hide();
    expect(t.visible()).toBe(false);
  });

  it('follows a resize across 768px, binding one listener however often it is set', () => {
    const t = loadBar();
    t.bar.setPinned(true);
    t.bar.setPinned(true);
    expect(t.resizeListeners).toHaveLength(1);
    t.resize('tablet');
    expect([t.visible(), t.pinnedClass()]).toEqual([false, false]);
    t.resize('desktop');
    expect([t.visible(), t.pinnedClass()]).toEqual([true, true]);
  });

  it('unpinning with the on-screen keyboard up leaves the bar to the keyboard', () => {
    const t = loadBar({ keyboardVisible: true });
    t.bar.setPinned(true);
    t.bar.setPinned(false);
    expect(t.pinnedClass()).toBe(false);
    expect(t.visible()).toBe(true);
    t.keyboardHandler.keyboardVisible = false;
    t.bar.hide();
    expect(t.visible()).toBe(false);
  });

  it('turning it off hides the bar when no keyboard is up', () => {
    const t = loadBar();
    t.bar.setPinned(true);
    t.bar.setPinned(false);
    expect([t.visible(), t.pinnedClass()]).toEqual([false, false]);
  });
});

describe('keepKeyboardBarVisible is a per-device setting', () => {
  const settingsUi = read('settings-ui.js');
  const app = read('app.js');
  const html = read('index.html');
  const schemas = readFileSync(resolve(import.meta.dirname, '../src/web/schemas.ts'), 'utf8');

  it('is a display key, stripped from the PUT and absent from the strict schema', () => {
    const start = settingsUi.indexOf('const displayKeys = new Set([');
    expect(settingsUi.slice(start, settingsUi.indexOf('])', start))).toContain("'keepKeyboardBarVisible'");
    expect(settingsUi).toContain('keepKeyboardBarVisible: _kkbv,');
    expect(schemas).not.toContain('keepKeyboardBarVisible');
  });

  it('defaults OFF and loads/saves by id', () => {
    expect(html).toContain('id="appSettingsKeepKeyboardBarVisible"');
    expect(settingsUi).toContain(
      "document.getElementById('appSettingsKeepKeyboardBarVisible').checked = settings.keepKeyboardBarVisible ?? false;"
    );
    expect(settingsUi).toContain(
      "keepKeyboardBarVisible: document.getElementById('appSettingsKeepKeyboardBarVisible').checked,"
    );
  });

  it('is applied at start-up and on every save', () => {
    expect(app).toContain('KeyboardAccessoryBar.setPinned(_kbSettings.keepKeyboardBarVisible);');
    expect(settingsUi).toContain('KeyboardAccessoryBar.setPinned(settings.keepKeyboardBarVisible);');
  });
});

describe('the pinned bar takes its own row only while no on-screen keyboard is up', () => {
  it('puts the bar back in flow above the toolbar under keyboard-bar-pinned:not(.keyboard-visible)', () => {
    const css = read('styles.css');
    const at = css.indexOf('body.keyboard-bar-pinned:not(.keyboard-visible) .keyboard-accessory-bar.visible {');
    expect(at).toBeGreaterThan(-1);
    const rule = css.slice(at, css.indexOf('}', at));
    expect(rule).toContain('position: relative;');
    expect(rule).toContain('transform: none;');
    expect(rule).toContain('bottom: auto;');
  });
});

describe('the Keep Keyboard Bar Visible row in zh-CN', () => {
  const INDEX = read('index.html');
  const I18N = read('i18n.js');
  const rowStrings = (doc: Document) => {
    const row = doc.getElementById('appSettingsKeepKeyboardBarVisible')!.closest('.set-row')!;
    return {
      label: row.querySelector('.set-row-label')!.textContent!.trim(),
      description: row.querySelector('.set-row-desc')!.textContent!.trim(),
    };
  };
  const source = new JSDOM(INDEX);
  const english = rowStrings(source.window.document);
  const dom = new JSDOM(INDEX, { runScripts: 'outside-only', url: 'http://localhost/' });
  vm.runInContext(I18N, dom.getInternalVMContext(), { filename: 'i18n.js' });
  const api = (dom.window as unknown as { CodemanI18n: { configure(o: Record<string, string>): void; start(): void } })
    .CodemanI18n;
  api.start();
  api.configure({ language: 'zh-CN' });
  const chinese = rowStrings(dom.window.document);

  afterAll(() => {
    source.window.close();
    dom.window.close();
  });

  it('finds the row (the check is not vacuous)', () => {
    expect(english.label).toBe('Keep Keyboard Bar Visible');
    expect(english.description).toMatch(/^Show the keyboard bar with no on-screen keyboard open/);
  });

  it('translates the label and the description, leaving only Esc and 768px', () => {
    expect(chinese.label).toBe('保持键盘栏可见');
    expect(chinese.description).toContain('屏幕键盘');
    const leftover = (text: string) => text.replace(/\bEsc\b|\b768px\b/g, '').match(/[A-Za-z]+/g) ?? [];
    for (const key of ['label', 'description'] as const) expect(leftover(chinese[key])).toEqual([]);
  });

  it('has each new key once in the dictionary', () => {
    for (const key of ["'Keep Keyboard Bar Visible':", "'Show the keyboard bar with no on-screen keyboard open,"]) {
      expect(I18N.split(key)).toHaveLength(2);
    }
  });
});
