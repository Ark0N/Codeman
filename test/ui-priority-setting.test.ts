/**
 * @fileoverview Synced device-priority opt-in: strict schema, Settings → System
 * placement, explicit-true loading, and complete zh-CN copy. Port: N/A.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { afterAll, describe, expect, it } from 'vitest';
import { SettingsUpdateSchema } from '../src/web/schemas.js';

const PUBLIC = resolve(import.meta.dirname, '../src/web/public');
const I18N = readFileSync(resolve(PUBLIC, 'i18n.js'), 'utf8');
const INDEX = readFileSync(resolve(PUBLIC, 'index.html'), 'utf8');
const SETTINGS_UI = readFileSync(resolve(PUBLIC, 'settings-ui.js'), 'utf8');
const ID = 'appSettingsUiPriority';
const DESCRIPTION =
  'When Codeman is open in several windows or on several devices, only one of them types into and resizes the terminals, so a phone no longer shrinks the sessions open on your computer. Opening Codeman somewhere else asks whether to take priority there; the other windows pause behind a "Take priority" button. Off: every window types and resizes, as before.';

type Api = { configure(o: Record<string, string>): void; start(): void };

function rowStrings(doc: Document): { label: string; description: string } {
  const row = doc.getElementById(ID)!.closest('.set-row')!;
  return {
    label: row.querySelector('.set-row-label')!.textContent!.trim(),
    description: row.querySelector('.set-row-desc')!.textContent!.trim(),
  };
}

const source = new JSDOM(INDEX);
const english = rowStrings(source.window.document);
const dom = new JSDOM(INDEX, { runScripts: 'outside-only', url: 'http://localhost/' });
vm.runInContext(I18N, dom.getInternalVMContext(), { filename: 'i18n.js' });
// The fixture evaluates i18n.js above, which installs this API on its DOM window.
const translatedWindow = dom.window as unknown as { CodemanI18n: Api };
const api = translatedWindow.CodemanI18n;
api.start();
api.configure({ language: 'zh-CN' });
const chinese = rowStrings(dom.window.document);

afterAll(() => {
  source.window.close();
  dom.window.close();
});

describe('uiPriorityEnabled', () => {
  it('accepts booleans only and leaves an absent setting absent (default OFF)', () => {
    expect(SettingsUpdateSchema.safeParse({ uiPriorityEnabled: true }).success).toBe(true);
    expect(SettingsUpdateSchema.safeParse({ uiPriorityEnabled: false }).success).toBe(true);
    for (const value of ['true', 'false', 1, 0, null, [], {}]) {
      expect(SettingsUpdateSchema.safeParse({ uiPriorityEnabled: value }).success).toBe(false);
    }
    expect(SettingsUpdateSchema.parse({})).not.toHaveProperty('uiPriorityEnabled');
  });

  it('has one unchecked checkbox, loaded only from explicit true and saved by id', () => {
    expect(INDEX.split(`id="${ID}"`)).toHaveLength(2);
    const input = source.window.document.getElementById(ID)! as HTMLInputElement;
    expect(input.type).toBe('checkbox');
    expect(input.checked).toBe(false);
    expect(input.getAttribute('aria-label')).toBe('Device priority');
    const load = `document.getElementById('${ID}').checked = settings.uiPriorityEnabled === true;`;
    expect(SETTINGS_UI).toContain(load);
    expect(SETTINGS_UI).toContain(`uiPriorityEnabled: document.getElementById('${ID}').checked,`);
    for (const value of [undefined, null, false, 'true', 1, true]) {
      vm.runInNewContext(load, { document: source.window.document, settings: { uiPriorityEnabled: value } });
      expect(input.checked).toBe(value === true);
    }
  });

  it('sits in its own synced System group directly after Paths', () => {
    const input = source.window.document.getElementById(ID)!;
    const group = input.closest('.set-group')!;
    expect(group.closest('.set-section')!.id).toBe('settings-system');
    expect(group.querySelector('.set-group-head h4')!.textContent).toBe('Device priority');
    expect(group.querySelector('.set-group-head .set-scope')!.textContent).toBe('synced');
    expect(group.previousElementSibling!.querySelector('.set-group-head h4')!.textContent).toBe('Paths');
    expect(group.querySelectorAll('.set-row')).toHaveLength(1);
    expect(input.closest('.set-row')!.getAttribute('data-search')).toBe(
      'device priority window phone computer tablet resize typing take priority multiple devices'
    );
    expect(english).toEqual({ label: 'Device priority', description: DESCRIPTION });
  });

  it('translates the label and full description once, leaving only Codeman in English', () => {
    for (const key of ['label', 'description'] as const) {
      expect(chinese[key]).not.toBe(english[key]);
      expect(chinese[key].replace(/\bCodeman\b/g, '').match(/[A-Za-z]+/g) ?? []).toEqual([]);
      expect(I18N.split(`'${english[key]}'`).length + I18N.split(`"${english[key]}"`).length - 2).toBe(1);
    }
  });
});
