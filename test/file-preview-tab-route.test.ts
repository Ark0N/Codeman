/**
 * @fileoverview `GET /file-preview` sits behind the same login as every other page.
 *
 * The page is the app shell in file preview mode (server.ts, app.js
 * `_initFilePreviewPage`); it carries no file data, and the file is read through
 * the session-scoped routes afterwards. Still, it must not answer without a login
 * when one is configured, exactly like `/` and `/session/:id`.
 *
 * Port: N/A (app.inject).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebServer } from '../src/web/server.js';

const USER = 'admin';
const PASS = 'file-preview-pass-123';
const basic = 'Basic ' + Buffer.from(`${USER}:${PASS}`).toString('base64');

describe('file preview tab route auth', () => {
  let server: WebServer;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let app: any;
  beforeAll(async () => {
    process.env.CODEMAN_PASSWORD = PASS;
    process.env.CODEMAN_USERNAME = USER;
    server = new WebServer(0, false, true);
    await server.start();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    app = (server as any).app;
  });
  afterAll(async () => {
    await server.stop();
    delete process.env.CODEMAN_PASSWORD;
    delete process.env.CODEMAN_USERNAME;
  });

  it('refuses the page without a login, like the dashboard and a solo window', async () => {
    for (const url of ['/file-preview?session=s1&path=README.md', '/session/s1', '/']) {
      const r = await app.inject({ method: 'GET', url });
      expect(r.statusCode, url).toBe(401);
      expect(r.body, url).not.toContain('__CODEMAN_FILE_PREVIEW__');
    }
  });

  it('serves the flagged shell with a login', async () => {
    const r = await app.inject({
      method: 'GET',
      url: '/file-preview?session=s1&path=README.md',
      headers: { authorization: basic },
    });
    expect(r.statusCode).toBe(200);
    expect(r.headers['cache-control']).toBe('no-cache');
    expect(r.body).toContain('window.__CODEMAN_FILE_PREVIEW__=true');
  });
});
