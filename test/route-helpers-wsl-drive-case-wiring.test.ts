// Port: none (pure function, node:fs mocked).
//
// The WSL drive-case fallback is reached from validateSessionFilePath() only on a real
// /mnt/<letter>/ mount, so the tests that exercise it end to end are skipped off WSL. This
// file drives the same wiring on any machine: realpathSync keeps the casing it is given, as
// WSL's does, and lstatSync answers for the two spellings from a table. Without the fallback
// wired into validateSessionFilePath() the accepting test fails.
import { afterEach, describe, expect, it, vi } from 'vitest';

const fsState = vi.hoisted(() => ({
  stats: new Map<string, { isDirectory(): boolean; ino: bigint; dev: bigint }>(),
  links: new Map<string, string>(),
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const fake = (path: string) => path.startsWith('/mnt/c/');
  const realpathSync = ((path: string, ...rest: unknown[]) => {
    if (!fake(String(path))) return (actual.realpathSync as (...a: unknown[]) => string)(path, ...rest);
    for (const [from, to] of fsState.links) {
      if (path === from || path.startsWith(`${from}/`)) return to + path.slice(from.length);
    }
    return path;
  }) as typeof actual.realpathSync;
  const lstatSync = ((path: string, ...rest: unknown[]) => {
    if (!fake(String(path))) return (actual.lstatSync as (...a: unknown[]) => unknown)(path, ...rest);
    const hit = fsState.stats.get(path);
    if (!hit) throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
    return hit;
  }) as typeof actual.lstatSync;
  return { ...actual, default: { ...actual, realpathSync, lstatSync }, realpathSync, lstatSync };
});

const { validateSessionFilePath } = await import('../src/web/route-helpers.js');

const ws = '/mnt/c/Users/Me/app';
const alias = '/mnt/c/users/me/app';
const dir = (ino: bigint, dev = 70n) => ({ isDirectory: () => true, ino, dev });

afterEach(() => {
  fsState.stats.clear();
  fsState.links.clear();
});

describe('validateSessionFilePath reaches the WSL drive-case fallback', () => {
  it('accepts a case variant that is the same directory, in the workspace spelling', () => {
    fsState.stats.set(ws, dir(2814749768149897n));
    fsState.stats.set(alias, dir(2814749768149897n));
    expect(validateSessionFilePath(ws, `${alias}/shot.png`)).toEqual({
      resolvedPath: `${ws}/shot.png`,
      relativePath: 'shot.png',
    });
  });

  it('refuses a case variant that is another directory', () => {
    fsState.stats.set(ws, dir(1n));
    fsState.stats.set(alias, dir(2n));
    expect(validateSessionFilePath(ws, `${alias}/shot.png`)).toBeNull();
  });

  it('refuses when the re-spelled path resolves outside the workspace', () => {
    fsState.stats.set(ws, dir(5n));
    fsState.stats.set(alias, dir(5n));
    fsState.links.set(`${ws}/link`, '/mnt/c/outside');
    expect(validateSessionFilePath(ws, `${alias}/link/secret.txt`)).toBeNull();
  });
});
