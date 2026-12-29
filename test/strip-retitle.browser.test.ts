/**
 * @fileoverview Where the header strip shows a tab's "⋯" (Retitle session's way in): the active
 * tab only, only while the synced setting put `tabs-show-retitle` on <html>, only on a row that
 * carries `tab-can-retitle`, and never on a phone, whose active tab reserves room for the gear and
 * the close button alone. Shipping stylesheets in real Chromium, since the rules differ by width.
 *
 * Port: none (page.setContent, no server).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser } from 'playwright';

const publicDir = resolve(import.meta.dirname, '../src/web/public');
const read = (name: string) => readFileSync(resolve(publicDir, name), 'utf8');
const tab = (id: string, classes: string) =>
  `<div class="session-tab ${classes}" data-id="${id}"><span class="tab-name">${id}</span><span class="tab-actions">` +
  '<span class="tab-gear">g</span><span class="tab-close">x</span><button class="tab-more">m</button></span></div>';

describe('the ⋯ in the header strip', () => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
  });
  afterAll(async () => {
    await browser?.close();
  });

  const shown = async (width: number, htmlClass: string, rows: string) => {
    const page = await browser.newPage({ viewport: { width, height: 700 }, deviceScaleFactor: 1 });
    await page.setContent(
      `<!doctype html><html class="${htmlClass}"><head><style>${read('styles.css')}</style><style>${read('mobile.css')}</style></head>` +
        `<body><header class="header"><div class="session-tabs-host"><div class="session-tabs">${rows}</div></div></header></body></html>`
    );
    const ids = await page
      .locator('.tab-more:visible')
      .evaluateAll((els) => els.map((el) => (el.closest('.session-tab') as HTMLElement).dataset.id));
    await page.close();
    return ids;
  };
  const both = tab('active', 'active tab-can-retitle') + tab('other', 'tab-can-retitle');

  it('is on the active tab while the setting is on', async () => {
    expect(await shown(1280, 'tabs-show-retitle', both)).toEqual(['active']);
  });

  it('is nowhere while the setting is off, on a session that cannot be retitled, or on a phone', async () => {
    expect(await shown(1280, '', both)).toEqual([]);
    expect(await shown(1280, 'tabs-show-retitle', tab('shell', 'active'))).toEqual([]);
    expect(await shown(390, 'tabs-show-retitle', both)).toEqual([]);
  });
});
