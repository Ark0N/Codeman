import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerCaseRoutes } from '../../src/web/routes/case-routes.js';
import { settingsForNonAdmin } from '../../src/web/routes/system-routes.js';
import { resolveCasesDir, SETTINGS_PATH } from '../../src/web/route-helpers.js';
import { createRouteTestHarness } from './_route-test-utils.js';

const admin = { username: 'owner', role: 'admin' } as const;
const member = { username: 'member', role: 'user' } as const;
const patch = (payload: object, name = 'alpha') => ({
  method: 'PATCH' as const,
  url: `/api/cases/${name}`,
  payload,
});

async function seed(settings: object, user = admin as typeof admin | typeof member) {
  await mkdir(dirname(SETTINGS_PATH), { recursive: true });
  await writeFile(SETTINGS_PATH, JSON.stringify(settings));
  await mkdir(join(resolveCasesDir(user), 'alpha'), { recursive: true });
}

const settings = async () => JSON.parse(await readFile(SETTINGS_PATH, 'utf8'));

afterEach(() => vi.unstubAllEnvs());

describe('PATCH /api/cases/:name project badge', () => {
  it('answers 403 naming projectBadgesEnabled when false or absent and keeps existing overrides', async () => {
    const { app } = await createRouteTestHarness(registerCaseRoutes);
    for (const flag of [{}, { projectBadgesEnabled: false }]) {
      const initial = { ...flag, caseBadges: { alpha: { code: 'OLD' } } };
      await seed(initial);
      const response = await app.inject(patch({ badge: { code: 'NEW' } }));
      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({ success: false, errorCode: 'FORBIDDEN' });
      expect(response.json().error).toContain('projectBadgesEnabled');
      expect(await settings()).toEqual(initial);
      expect((await app.inject('/api/cases')).json()[0]).not.toHaveProperty('badge');
    }
    await app.close();
  });

  it('normalizes and merges concurrent overrides, exposes them on case reads, and clears with null', async () => {
    const { app } = await createRouteTestHarness(registerCaseRoutes);
    await seed({ projectBadgesEnabled: true, caseOrder: ['alpha'] });
    await mkdir(join(resolveCasesDir(admin), 'beta'), { recursive: true });

    const [response, second] = await Promise.all([
      app.inject(patch({ badge: { code: ' a9 ', tone: 'sky' } })),
      app.inject(patch({ badge: { tone: 'rose' } }, 'beta')),
    ]);
    expect(response.statusCode).toBe(200);
    const badge = { code: 'A9', tone: 'sky' };
    expect(response.json()).toEqual({ success: true, data: { name: 'alpha', badge } });
    expect(second.statusCode).toBe(200);
    expect(await settings()).toMatchObject({
      caseOrder: ['alpha'],
      caseBadges: { alpha: badge, beta: { tone: 'rose' } },
    });
    expect((await app.inject('/api/cases')).json()[0]).toMatchObject({ name: 'alpha', badge });
    expect((await app.inject('/api/cases/alpha')).json()).toMatchObject({ name: 'alpha', badge });

    expect((await app.inject(patch({ badge: null }))).json()).toMatchObject({ data: { badge: null } });
    expect((await settings()).caseBadges).toEqual({ beta: { tone: 'rose' } });
    expect((await app.inject('/api/cases/alpha')).json()).not.toHaveProperty('badge');
    expect((await app.inject(patch({ badge: { tone: 'sky' } }, 'missing'))).statusCode).toBe(404);
    await app.close();
  });

  it('refuses a multi-user member writing a shared badge even for their own case', async () => {
    vi.stubEnv('CODEMAN_MULTIUSER', '1');
    const { app } = await createRouteTestHarness(registerCaseRoutes, { authUser: member });
    const initial = { projectBadgesEnabled: true, caseBadges: { alpha: { code: 'ADM', tone: 'violet' } } };
    await seed(initial, member);
    const response = await app.inject(patch({ badge: { code: 'USR' } }));
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ success: false, errorCode: 'FORBIDDEN' });
    expect(await settings()).toEqual(initial);
    expect((await app.inject('/api/cases')).json()[0]).not.toHaveProperty('badge');
    expect((await app.inject('/api/cases/alpha')).json()).not.toHaveProperty('badge');
    expect(settingsForNonAdmin(initial)).toEqual({ projectBadgesEnabled: true });
    await app.close();

    const owner = await createRouteTestHarness(registerCaseRoutes, { authUser: admin });
    await seed(initial);
    expect((await owner.app.inject(patch({ badge: { code: 'OWN' } }))).statusCode).toBe(200);
    expect((await settings()).caseBadges.alpha).toEqual({ code: 'OWN' });
    await owner.app.close();
  });

  it('rejects markup and arbitrary CSS colors without rewriting settings', async () => {
    const { app } = await createRouteTestHarness(registerCaseRoutes);
    const initial = { projectBadgesEnabled: true };
    await seed(initial);
    for (const badge of [{ code: '<img src=x onerror=alert(1)>' }, { tone: '#ff00aa' }, { tone: 'url(x)' }]) {
      const response = await app.inject(patch({ badge }));
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ success: false, errorCode: 'INVALID_INPUT' });
    }
    expect(await settings()).toEqual(initial);
    await app.close();
  });

  it('moves and removes existing overrides on rename and delete while the feature is off', async () => {
    const { app } = await createRouteTestHarness(registerCaseRoutes);
    const badge = { code: 'TAG' };
    await seed({ projectBadgesEnabled: false, caseBadges: { alpha: badge, other: { tone: 'sky' } } });
    const rename = await app.inject({
      method: 'POST',
      url: '/api/cases/alpha/rename',
      payload: { newName: 'renamed' },
    });
    expect(rename.statusCode).toBe(200);
    expect((await settings()).caseBadges).toEqual({ renamed: badge, other: { tone: 'sky' } });
    expect((await app.inject({ method: 'DELETE', url: '/api/cases/renamed' })).json()).toMatchObject({ success: true });
    expect((await settings()).caseBadges).toEqual({ other: { tone: 'sky' } });
    await app.close();
  });
});
