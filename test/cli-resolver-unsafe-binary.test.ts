import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getCli, registryFilePath, reloadCliRegistry } from '../src/config/cli-registry/registry.js';
import type { CliEntry } from '../src/config/cli-registry/types.js';
import type { CliResolverHost } from '../src/utils/cli-executable-resolver.js';
import {
  invalidateCliResolverCache,
  isCliAvailable,
  missingCliMessage,
  resolveCliBinDir,
  resolveCliVersion,
} from '../src/utils/cli-resolver.js';
import { SETTINGS_PATH } from '../src/web/route-helpers.js';
import { registerCliRegistryRoutes } from '../src/web/routes/cli-registry-routes.js';
import { assertSandboxedHome, isUnderTestHome } from './mocks/index.js';
import { createRouteTestHarness } from './routes/_route-test-utils.js';

const host = vi.hoisted(() => {
  const commands = new Map([
    ['mycli', '/srv/app/bin/mycli'],
    ['altcli', '/srv/alt/bin/altcli'],
  ]);
  return {
    processPath: '/srv/app/bin:/srv/alt/bin',
    shellPath: '/srv/app/shell',
    shellArgs: [],
    findOnProcessPath: vi.fn((name: string) => commands.get(name) ?? null),
    exists: vi.fn((file: string) => file === '/srv/tools/mycli' || [...commands.values()].includes(file)),
    findInLoginShell: vi.fn(() => null),
  } satisfies CliResolverHost;
});

vi.mock('../src/utils/cli-executable-resolver.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/cli-executable-resolver.js')>();
  return {
    ...actual,
    createCliExecutableResolver: (options: Parameters<typeof actual.createCliExecutableResolver>[0]) =>
      actual.createCliExecutableResolver(options, host),
  };
});

const id = 'probe-cli';
const path = '/opt/bin/mycli';

beforeEach(async () => {
  assertSandboxedHome();
  vi.stubEnv('CODEMAN_MULTIUSER', undefined);
  mkdirSync(dirname(SETTINGS_PATH), { recursive: true });
  writeFileSync(SETTINGS_PATH, JSON.stringify({ cliManagementEnabled: true }));
  const { app } = await createRouteTestHarness(registerCliRegistryRoutes);
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/api/clis',
      payload: { id, label: 'Probe', shortBadge: 'PR', binaries: ['probe-bin'], argv: ['probe-launch'] },
    });
    expect(res.statusCode).toBe(200);
  } finally {
    await app.close();
  }
  host.findOnProcessPath.mockReset();
  host.exists.mockClear();
  host.findInLoginShell.mockClear();
});

afterEach(() => {
  for (const file of [registryFilePath(), SETTINGS_PATH]) {
    if (isUnderTestHome(file)) rmSync(file, { force: true });
  }
  reloadCliRegistry();
  invalidateCliResolverCache(id);
  vi.unstubAllEnvs();
});

function reloadBinaries(binaries: string[], searchDirs: string[] = []) {
  const file = registryFilePath();
  const registry = JSON.parse(readFileSync(file, 'utf8')) as { clis: Record<string, CliEntry> };
  const { discovery } = registry.clis[id];
  discovery.binaries = binaries;
  discovery.searchDirs = searchDirs;
  writeFileSync(file, JSON.stringify(registry));
  reloadCliRegistry();
  expect(getCli(id)?.discovery).toStrictEqual(discovery);
}

function loadBinaries(binaries: string[], searchDirs: string[] = []) {
  reloadBinaries(binaries, searchDirs);
  invalidateCliResolverCache(id);
}

function lookup() {
  return { available: isCliAvailable(id), dir: resolveCliBinDir(id) };
}

function expectLookups(...paths: string[]) {
  expect.soft(host.findOnProcessPath.mock.calls).toStrictEqual(paths.map((file) => [basename(file)]));
  expect.soft(host.exists.mock.calls).toStrictEqual(paths.map((file) => [file]));
  expect.soft(host.findInLoginShell.mock.calls).toStrictEqual([]);
}

describe('a saved path as the only binary', () => {
  beforeEach(() => {
    assertSandboxedHome();
    loadBinaries([path]);
  });

  afterEach(() => {
    expect(host.findOnProcessPath.mock.calls).toStrictEqual([]);
    expect(host.exists.mock.calls).toStrictEqual([]);
    expect(host.findInLoginShell.mock.calls).toStrictEqual([]);
  });

  it('is unavailable', () => {
    expect(isCliAvailable(id)).toBe(false);
  });

  it('has no binary directory', () => {
    expect(resolveCliBinDir(id)).toBeNull();
  });

  it('has no version', () => {
    expect(resolveCliVersion(id)).toBeNull();
  });

  it('names the saved path in the missing CLI message', () => {
    const message = missingCliMessage(id);
    expect(typeof message).toBe('string');
    expect(message).toContain(path);
  });
});

describe('custom CLI lookup', () => {
  it.each([
    { name: 'a valid name alone', binaries: ['mycli'] },
    { name: 'a valid name after a path', binaries: [path, 'mycli'] },
    { name: 'a valid name before a path', binaries: ['mycli', path] },
  ])('finds $name on PATH', ({ binaries }) => {
    loadBinaries(binaries);
    expect(isCliAvailable(id)).toBe(true);
    expect(resolveCliBinDir(id)).toBe('/srv/app/bin');
    expect(host.findOnProcessPath.mock.calls).toStrictEqual([['mycli']]);
    expect(host.exists.mock.calls).toStrictEqual([['/srv/app/bin/mycli']]);
    expect(host.findInLoginShell.mock.calls).toStrictEqual([]);
  });

  it.each([
    { name: 'a valid name alone', binaries: ['mycli'] },
    { name: 'a valid name after a path', binaries: [path, 'mycli'] },
  ])('finds $name in discovery.searchDirs when absent from PATH', ({ binaries }) => {
    loadBinaries(binaries, ['/srv/tools']);
    host.findOnProcessPath.mockReturnValue(null);
    expect(resolveCliBinDir(id)).toBe('/srv/tools');
    expect(isCliAvailable(id)).toBe(true);
    expect(host.findOnProcessPath.mock.calls).toStrictEqual([['mycli']]);
    expect(host.exists.mock.calls).toStrictEqual([['/srv/tools/mycli']]);
    expect(host.findInLoginShell.mock.calls).toStrictEqual([]);
  });
});

describe('custom CLI lookup after a registry reload', () => {
  it.each([
    { name: 'a single path', binaries: [path] },
    { name: 'two unusable paths', binaries: [path, './mycli'] },
  ])('finds a replacement command after looking up $name', ({ binaries }) => {
    loadBinaries(binaries);
    expect(lookup()).toStrictEqual({ available: false, dir: null });
    expect(resolveCliVersion(id)).toBeNull();
    expect(missingCliMessage(id)).toEqual(expect.stringContaining(path));
    expectLookups();

    reloadBinaries(['mycli']);
    expect.soft(lookup()).toStrictEqual({ available: true, dir: '/srv/app/bin' });
    expectLookups('/srv/app/bin/mycli');
  });

  it.each([
    { name: 'a valid name alone', binaries: ['mycli'] },
    { name: 'a valid name after a path', binaries: [path, 'mycli'] },
  ])('remembers $name until explicit invalidation', ({ binaries }) => {
    loadBinaries(binaries);
    expect(lookup()).toStrictEqual({ available: true, dir: '/srv/app/bin' });
    expectLookups('/srv/app/bin/mycli');

    reloadBinaries(['altcli']);
    expect(lookup()).toStrictEqual({ available: true, dir: '/srv/app/bin' });
    expectLookups('/srv/app/bin/mycli');

    invalidateCliResolverCache(id);
    expect(lookup()).toStrictEqual({ available: true, dir: '/srv/alt/bin' });
    expectLookups('/srv/app/bin/mycli', '/srv/alt/bin/altcli');
  });
});
