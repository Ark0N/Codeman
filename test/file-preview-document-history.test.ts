import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';
import { wordDiff } from '../src/utils/word-diff.js';

const publicFile = (name: string) => readFileSync(resolve(import.meta.dirname, '../src/web/public', name), 'utf8');
const html = publicFile('index.html');
const scripts = ['constants.js', 'app.js', 'panels-ui.js', 'api-client.js'].map(publicFile).join('\n');
const versions = [
  { id: 'v1', seq: 1, timestamp: 1 },
  { id: 'v2', seq: 2, timestamp: 2 },
];
const attack = '<img src=x onerror=alert(1)>';
const previous = `Old: ${attack}\n`;
const current = `New: ${attack}\n`;
const response = (data: unknown) => ({ ok: true, status: 200, json: async () => ({ success: true, data }) });

function load(options: { enabled?: boolean; canRollback?: boolean } = {}) {
  const dom = new JSDOM(html, { url: 'http://localhost/', pretendToBeVisual: true });
  const { document } = dom.window;
  const listen = document.addEventListener.bind(document);
  vi.spyOn(document, 'addEventListener').mockImplementation((type, listener, options) => {
    if (type !== 'DOMContentLoaded') listen(type, listener, options);
  });
  const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id)! as T;
  const fetch = vi.fn(async (url: string, _init?: RequestInit) => {
    const parsed = new URL(url, 'http://localhost');
    if (parsed.pathname.endsWith('/file-content')) {
      return response({ content: current, totalLines: 2, size: current.length, documentHistory: options.enabled });
    }
    if (parsed.pathname.endsWith('/versions')) {
      return response({ versions, canRollback: options.canRollback === true });
    }
    if (parsed.pathname.endsWith('/diff')) {
      // The same markup is present in both sides of the document, including independently
      // removed and added copies.
      const before = previous + 'end';
      const after = 'start\n' + current;
      return response({
        ops: wordDiff(before, after).concat([
          { type: 'delete', value: attack },
          { type: 'insert', value: attack },
        ]),
      });
    }
    if (parsed.pathname.endsWith('/rollback')) return response({ versionId: 'v1' });
    throw new Error(`Unexpected request to ${url}`);
  });
  const confirm = vi.fn(() => true);
  const setInterval = vi.fn(() => 12);
  const clearInterval = vi.fn();
  const context = vm.createContext({
    console,
    document,
    window: dom.window,
    HTMLCanvasElement: class HTMLCanvasElement {},
    MobileDetection: {},
    fetch,
    confirm,
    setInterval,
    clearInterval,
    AbortController,
    URLSearchParams,
    localStorage: dom.window.localStorage,
    performance,
  });
  vm.runInContext(`${scripts}\nglobalThis.TestApp = CodemanApp;`, context);
  const app = Object.create(context.TestApp.prototype);
  Object.assign(app, { $, sessions: new Map(), showToast: vi.fn() });
  return { app, $, fetch, confirm, setInterval, clearInterval, dom };
}

describe('File Preview document history UI', () => {
  it('leaves all history controls hidden and starts no polling when history is off', async () => {
    const { app, $, fetch, setInterval, dom } = load({ enabled: false });
    try {
      await app.openFilePreview('draft.txt', 's1');
      expect($('filePreviewDocumentHistoryBtn').hidden).toBe(true);
      expect($('filePreviewDocumentHistory').hidden).toBe(true);
      expect($('filePreviewDiff').hidden).toBe(true);
      expect($('filePreviewRestoreBtn').hidden).toBe(true);
      expect(setInterval).not.toHaveBeenCalledWith(expect.any(Function), 3000);
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      dom.window.close();
    }
  });

  it('renders HTML from both versions as literal text without creating elements or attributes', async () => {
    const { app, $, clearInterval, dom } = load({ enabled: true, canRollback: true });
    try {
      await app.openFilePreview('draft.txt', 's1');
      expect($('filePreviewDocumentHistoryBtn').hidden).toBe(false);
      await app.toggleFilePreviewDocumentHistory();
      await app.compareFilePreviewVersion();
      const diff = $('filePreviewDiff');
      expect(diff.hidden).toBe(false);
      expect(diff.querySelector('img, [onerror]')).toBeNull();
      expect(diff.querySelector('del:last-of-type')?.textContent).toBe(attack);
      expect(diff.querySelector('ins:last-of-type')?.textContent).toBe(attack);
      expect($('filePreviewRestoreBtn').hidden).toBe(false);
      app.closeFilePreview();
      expect(clearInterval).toHaveBeenCalledWith(12);
      expect(diff.textContent).toBe('');
      expect($('filePreviewDocumentHistoryBtn').hidden).toBe(true);
    } finally {
      dom.window.close();
    }
  });

  it('hides Restore while writes are disabled and removes history when its setting turns off', async () => {
    const { app, $, dom } = load({ enabled: true, canRollback: false });
    try {
      await app.openFilePreview('draft.txt', 's1');
      await app.toggleFilePreviewDocumentHistory();
      expect($<HTMLButtonElement>('filePreviewDiffBtn').disabled).toBe(false);
      expect($('filePreviewRestoreBtn').hidden).toBe(true);
      app._applyFilePreviewHistorySettings({ documentHistoryEnabled: false });
      expect($('filePreviewDocumentHistoryBtn').hidden).toBe(true);
      expect($('filePreviewDocumentHistory').hidden).toBe(true);
    } finally {
      dom.window.close();
    }
  });

  it('confirms restore, sends the selected and current version IDs and reloads the preview', async () => {
    const { app, fetch, confirm, dom } = load({ enabled: true, canRollback: true });
    try {
      await app.openFilePreview('draft.txt', 's1');
      await app.toggleFilePreviewDocumentHistory();
      await app.restoreFilePreviewVersion();
      expect(confirm).toHaveBeenCalledWith('Restore this version of the file?');
      const restore = fetch.mock.calls.find(([url]) => url.endsWith('/rollback'));
      expect(restore?.[1]?.method).toBe('POST');
      expect(JSON.parse(String(restore?.[1]?.body))).toEqual({
        path: 'draft.txt',
        versionId: 'v1',
        currentVersionId: 'v2',
      });
      expect(fetch.mock.calls.filter(([url]) => url.includes('/file-content'))).toHaveLength(2);
    } finally {
      dom.window.close();
    }
  });
});
