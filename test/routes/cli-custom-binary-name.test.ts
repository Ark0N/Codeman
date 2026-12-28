import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registryFilePath, reloadCliRegistry } from '../../src/config/cli-registry/registry.js';
import type { CliEntry } from '../../src/config/cli-registry/types.js';
import { invalidateCliResolverCache } from '../../src/utils/cli-resolver.js';
import { SETTINGS_PATH } from '../../src/web/route-helpers.js';
import { registerCliRegistryRoutes, type CliListItem } from '../../src/web/routes/cli-registry-routes.js';
import { assertSandboxedHome, isUnderTestHome } from '../mocks/index.js';
import { createRouteTestHarness, type RouteTestHarness } from './_route-test-utils.js';

const id = 'probe-cli';
const path = '/opt/bin/mycli';
const payload = { id, label: 'Probe', shortBadge: 'PR', binaries: ['mycli'], argv: ['mycli'] };
const invalidName = {
  success: false,
  error:
    'Binary must be a command name such as my-cli, not a path. ' +
    'For a folder outside PATH, set discovery.searchDirs in clis.json and restart Codeman',
  errorCode: 'INVALID_INPUT',
};
let app: RouteTestHarness['app'];

beforeEach(async () => {
  assertSandboxedHome();
  vi.stubEnv('CODEMAN_MULTIUSER', undefined);
  mkdirSync(dirname(SETTINGS_PATH), { recursive: true });
  writeFileSync(SETTINGS_PATH, JSON.stringify({ cliManagementEnabled: true }));
  app = (await createRouteTestHarness(registerCliRegistryRoutes)).app;
});

afterEach(async () => {
  await app?.close();
  for (const file of [registryFilePath(), SETTINGS_PATH]) {
    if (isUnderTestHome(file)) rmSync(file, { force: true });
  }
  reloadCliRegistry();
  invalidateCliResolverCache(id);
  vi.unstubAllEnvs();
});

function readRegistry() {
  return JSON.parse(readFileSync(registryFilePath(), 'utf8')) as { clis: Record<string, CliEntry> };
}

async function create(entry = payload) {
  const res = await app.inject({ method: 'POST', url: '/api/clis', payload: entry });
  expect(res.statusCode).toBe(200);
}

function registryBytes() {
  return existsSync(registryFilePath()) ? readFileSync(registryFilePath()) : null;
}

describe.each(['POST', 'PUT'] as const)('%s custom CLI', (method) => {
  const url = method === 'POST' ? '/api/clis' : `/api/clis/custom/${id}`;

  beforeEach(async () => {
    assertSandboxedHome();
    if (method === 'PUT') {
      await create({ ...payload, binaries: ['old-probe'], argv: ['old-probe'] });
      writeFileSync(registryFilePath(), JSON.stringify(readRegistry()) + '\n\n');
    }
  });

  it.each([
    { name: 'absolute path', binaries: [path] },
    { name: 'current directory', binaries: ['./mycli'] },
    { name: 'relative path', binaries: ['bin/mycli'] },
    { name: 'parent directory', binaries: ['../mycli'] },
    { name: 'leading dash', binaries: ['-mycli'] },
    { name: 'leading dot', binaries: ['.mycli'] },
    { name: 'leading underscore', binaries: ['_mycli'] },
    { name: 'plus', binaries: ['my+cli'] },
    { name: 'at sign', binaries: ['my@cli'] },
    { name: 'colon', binaries: ['my:cli'] },
    { name: 'equals', binaries: ['my=cli'] },
    { name: 'comma', binaries: ['my,cli'] },
    { name: 'backslash', binaries: ['bin\\mycli'] },
    { name: 'space', binaries: ['my cli'] },
    { name: 'trailing newline', binaries: ['mycli\n'] },
    { name: 'non-ASCII letter', binaries: ['myclí'] },
    { name: 'empty name', binaries: [''] },
    { name: '257 characters', binaries: ['a'.repeat(257)] },
    { name: 'non-string', binaries: [7] },
    { name: 'invalid first name with a valid alternative', binaries: [path, 'mycli'] },
    { name: 'invalid second name', binaries: ['mycli', path] },
    { name: 'invalid third name', binaries: ['mycli', 'my-cli', path, '7zz'] },
    { name: 'invalid fourth name', binaries: ['mycli', 'my-cli', '7zz', path] },
  ])('rejects $name without touching clis.json', async ({ binaries }) => {
    const before = registryBytes();
    const res = await app.inject({ method, url, payload: { ...payload, binaries } });
    expect.soft(res.statusCode).toBe(400);
    expect.soft(res.json()).toStrictEqual(invalidName);
    expect(registryBytes()).toStrictEqual(before);
  });

  it.each([{ binaries: [] }, { binaries: ['one', 'two', 'three', 'four', 'five'] }])(
    'rejects an out-of-range count for $binaries without touching clis.json',
    async ({ binaries }) => {
      const before = registryBytes();
      const res = await app.inject({ method, url, payload: { ...payload, binaries } });
      expect.soft(res.statusCode).toBe(400);
      expect(registryBytes()).toStrictEqual(before);
    }
  );

  it.each([
    { name: 'plain', binaries: ['mycli'] },
    { name: 'dash', binaries: ['my-cli'] },
    { name: 'underscore and digit', binaries: ['my_cli2'] },
    { name: 'dot', binaries: ['python3.12'] },
    { name: 'mixed case', binaries: ['MyCLI'] },
    { name: 'leading digit', binaries: ['7zz'] },
    { name: 'one character', binaries: ['0'] },
    { name: '256 characters', binaries: ['a'.repeat(256)] },
    { name: 'trailing punctuation', binaries: ['a.', 'a_', 'a-'] },
    { name: 'four names in order', binaries: ['mycli', 'MyCLI', '7zz', 'python3.12'], enabled: false },
    { name: 'two enabled alternatives', binaries: ['mycli', 'my-cli'], enabled: true },
    { name: 'path in argv', binaries: ['mycli'], argv: [path] },
  ])('saves $name', async ({ binaries, argv = payload.argv, enabled }) => {
    const res = await app.inject({ method, url, payload: { ...payload, binaries, argv, enabled } });
    expect(res.statusCode).toBe(200);
    const { clis } = readRegistry();
    expect(Object.keys(clis)).toStrictEqual([id]);
    const entry = clis[id];
    expect({
      label: entry.label,
      shortBadge: entry.shortBadge,
      enabled: entry.enabled,
      binaries: entry.discovery.binaries,
      args: entry.launch.variants.map((v) => v.args),
    }).toStrictEqual({
      label: payload.label,
      shortBadge: payload.shortBadge,
      enabled: enabled ?? true,
      binaries,
      args: [argv.map((lit) => ({ lit }))],
    });
  });
});

it('rejects a path on create without rewriting an existing registry', async () => {
  await create({ ...payload, id: 'other-cli' });
  const before = registryBytes();
  const res = await app.inject({ method: 'POST', url: '/api/clis', payload: { ...payload, binaries: [path] } });
  expect.soft(res.statusCode).toBe(400);
  expect.soft(res.json()).toStrictEqual(invalidName);
  expect(registryBytes()).toStrictEqual(before);
});

async function saveLegacyEntry() {
  await create();
  const registry = readRegistry();
  registry.clis[id].discovery.binaries = [path];
  writeFileSync(registryFilePath(), JSON.stringify(registry));
  reloadCliRegistry();
  invalidateCliResolverCache(id);
  return registry;
}

describe('custom CLI listing and recovery', () => {
  it.each(['missing command', 'saved path'])(
    'lists a %s as uninstalled and preserves the other items and file',
    async (scenario) => {
      await create({ ...payload, id: 'other-cli' });
      const baseline = await app.inject({ method: 'GET', url: '/api/clis' });
      expect(baseline.statusCode).toBe(200);
      if (scenario === 'saved path') await saveLegacyEntry();
      else await create();
      const registry = readRegistry();
      const before = registryBytes();
      const res = await app.inject({ method: 'GET', url: '/api/clis' });
      expect.soft(registryBytes()).toStrictEqual(before);
      expect(res.statusCode).toBe(200);
      const body = res.json<{ success: boolean; data: CliListItem[] }>();
      expect({ ...body, data: body.data.filter((item) => item.id !== id) }).toStrictEqual(baseline.json());
      expect(body.data.filter((item) => item.id === id)).toStrictEqual([
        {
          id,
          label: payload.label,
          shortBadge: payload.shortBadge,
          order: registry.clis[id].order,
          kind: 'agent',
          enabled: true,
          stock: false,
          installed: false,
        },
      ]);
    }
  );

  it('repairs the saved name through PUT', async () => {
    const expected = await saveLegacyEntry();
    expected.clis[id].discovery.binaries = ['mycli'];
    const res = await app.inject({ method: 'PUT', url: `/api/clis/custom/${id}`, payload });
    expect(res.statusCode).toBe(200);
    expect(readRegistry()).toStrictEqual(expected);
  });

  it('removes only the affected entry through DELETE', async () => {
    await create({ ...payload, id: 'other-cli' });
    const expected = await saveLegacyEntry();
    delete expected.clis[id];
    const res = await app.inject({ method: 'DELETE', url: `/api/clis/${id}` });
    expect(res.statusCode).toBe(200);
    expect(readRegistry()).toStrictEqual(expected);
  });
});
