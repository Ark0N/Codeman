/**
 * @fileoverview The reboot-restore banner in Chinese (zh-CN): the shipping renderer draws it over
 * the real index.html in JSDOM and the real translator reads it. Every skip reason the renderer
 * words is covered, so a new one without a dictionary entry fails here. Session names and paths
 * stay as they are.
 *
 * Port: N/A.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { afterAll, describe, expect, it } from 'vitest';

const PUBLIC = resolve(import.meta.dirname, '../src/web/public');
const read = (name: string) => readFileSync(resolve(PUBLIC, name), 'utf8');
const UI = read('reboot-restore-ui.js');
const REASONS = [...UI.matchAll(/case '([a-z-]+)':/g)].map((m) => m[1]);

const dom = new JSDOM(read('index.html'), { runScripts: 'outside-only', url: 'http://localhost/' });
const context = dom.getInternalVMContext();
vm.runInContext(
  'var CodemanApp = function () {}; CodemanApp.prototype.$ = (id) => document.getElementById(id);',
  context
);
vm.runInContext(UI, context, { filename: 'reboot-restore-ui.js' });
vm.runInContext(read('i18n.js'), context, { filename: 'i18n.js' });
vm.runInContext("CodemanI18n.start(); CodemanI18n.configure({ language: 'zh-CN' });", context);

/** Draws the banner, lets the translator's observer run, and reads what is on screen. */
async function draw(sessions: unknown[], skipped: unknown[]) {
  const data = JSON.stringify({ sessions, skipped });
  vm.runInContext(
    `var a = new CodemanApp(), d = ${data}; a._rebootRestoreSessions = d.sessions; a._rebootRestoreSkipped = d.skipped; a.renderRebootRestoreBanner();`,
    context
  );
  await new Promise((r) => setTimeout(r, 0));
  const banner = dom.window.document.getElementById('rebootRestoreBanner')!;
  const text = (selector: string) => banner.querySelector(selector)!.textContent!.trim();
  return {
    title: text('.reboot-restore-banner-text'),
    note: text('.reboot-restore-banner-note'),
    rows: [...banner.querySelectorAll('.reboot-restore-skipped-item')].map((row) => row.textContent!),
  };
}

afterAll(() => dom.window.close());

describe('the reboot-restore banner in zh-CN', () => {
  it('finds the skip reasons (the check is not vacuous)', () => {
    expect(REASONS.length).toBeGreaterThanOrEqual(9);
  });

  it('translates the title and every skip reason, and keeps names and paths', async () => {
    const drawn = await draw(
      [],
      REASONS.map((reason, i) => ({ id: `id-${i}`, name: 'w1-app: x', workingDir: '/srv/my app', reason }))
    );
    expect(drawn.title).toBe('部分会话无法恢复');
    expect(drawn.rows).toHaveLength(REASONS.length);
    for (const row of drawn.rows) expect(row).toMatch(/^w1-app: x：[^A-Za-z]+ - \/srv\/my app$/);
  });

  it('translates a row without a folder', async () => {
    const { rows } = await draw([], [{ id: 'id-1', name: 'one', reason: 'no-working-dir' }]);
    expect(rows).toEqual(['one：没有工作目录']);
  });

  it('translates the offer itself', async () => {
    const drawn = await draw([{ id: 'id-1', name: 'one', workingDir: '/srv/one' }], []);
    expect(drawn.title).toBe('恢复重启前的 1 个会话');
    expect(drawn.note).not.toMatch(/[A-Za-z]/);
  });
});
