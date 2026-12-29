/**
 * @fileoverview The synced `filesPanelUploadEnabled` setting (default OFF) that gates the
 * Files panel upload: the strict settings schema admits it, App Settings loads and saves it
 * under the same control id, the panel header's button follows it from
 * applyHeaderVisibilitySettings(), and its row reads in Chinese (zh-CN) with no English left.
 * The route gate is pinned in test/routes/file-upload-routes.test.ts and the buttons in
 * test/file-rename-mkdir-ui.test.ts.
 *
 * Port: N/A.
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
const ID = 'appSettingsFilesPanelUpload';

type Api = { configure(o: Record<string, string>): void; start(): void };

/** Nothing may stay Latin in this row. */
const leftover = (text: string) => text.match(/[A-Za-z]+/g) ?? [];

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
const api = (dom.window as unknown as { CodemanI18n: Api }).CodemanI18n;
api.start();
api.configure({ language: 'zh-CN' });
const chinese = rowStrings(dom.window.document);

afterAll(() => {
  source.window.close();
  dom.window.close();
});

describe('filesPanelUploadEnabled', () => {
  it('is a boolean the strict settings schema accepts, and nothing else', () => {
    expect(SettingsUpdateSchema.safeParse({ filesPanelUploadEnabled: true }).success).toBe(true);
    expect(SettingsUpdateSchema.safeParse({ filesPanelUploadEnabled: false }).success).toBe(true);
    expect(SettingsUpdateSchema.safeParse({ filesPanelUploadEnabled: 'yes' }).success).toBe(false);
  });

  it('has one checkbox in App Settings, loaded only from an explicit true and saved by id', () => {
    expect(INDEX.split(`id="${ID}"`)).toHaveLength(2);
    expect(source.window.document.getElementById(ID)!.getAttribute('type')).toBe('checkbox');
    expect(SETTINGS_UI).toContain(
      `document.getElementById('${ID}').checked = settings.filesPanelUploadEnabled === true;`
    );
    expect(SETTINGS_UI).toContain(`filesPanelUploadEnabled: document.getElementById('${ID}').checked,`);
  });

  it('sits in its own synced Files panel group', () => {
    const group = source.window.document.getElementById(ID)!.closest('.set-group')!;
    expect(group.querySelector('.set-group-head h4')!.textContent).toBe('Files panel');
    expect(group.querySelector('.set-group-head .set-scope')!.textContent).toBe('synced');
  });

  it('finds the row (the translation check is not vacuous)', () => {
    expect(english.label).toBe('Upload in the Files panel');
    expect(english.description).toMatch(/^Adds an upload button to the Files panel header/);
  });

  it('translates the label and the description, with no English left', () => {
    for (const key of ['label', 'description'] as const) {
      expect(chinese[key]).not.toBe(english[key]);
      expect(leftover(chinese[key])).toEqual([]);
    }
  });

  it('the panel header button ships hidden and follows the setting on every settings apply', () => {
    const button = source.window.document.getElementById('fileBrowserUploadBtn')!;
    expect(button.hasAttribute('hidden')).toBe(true);
    const apply = SETTINGS_UI.slice(SETTINGS_UI.indexOf('  applyHeaderVisibilitySettings() {'));
    expect(apply.slice(0, 400)).toContain('this._syncFileBrowserUploadButton?.();');
  });

  it('has a sibling switch for rename and new folder that reads an absent key as ON', () => {
    const id = 'appSettingsFilesPanelManage';
    const box = source.window.document.getElementById(id)!;
    expect(box.closest('.set-group')).toBe(source.window.document.getElementById(ID)!.closest('.set-group'));
    expect(SETTINGS_UI).toContain(
      `document.getElementById('${id}').checked = settings.filesPanelManageEnabled !== false;`
    );
    expect(SETTINGS_UI).toContain(`filesPanelManageEnabled: document.getElementById('${id}').checked,`);
    expect(SettingsUpdateSchema.safeParse({ filesPanelManageEnabled: false }).success).toBe(true);
    expect(SettingsUpdateSchema.safeParse({ filesPanelManageEnabled: 'no' }).success).toBe(false);
    const row = dom.window.document.getElementById(id)!.closest('.set-row')!;
    expect(leftover(row.querySelector('.set-row-text')!.textContent!)).toEqual([]);
  });

  it('adds each key to the dictionary once', () => {
    for (const text of [english.label, english.description]) {
      expect(I18N.split(`'${text}'`).length + I18N.split(`"${text}"`).length - 2).toBe(1);
    }
  });
});
