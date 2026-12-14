// Port: none (pure functions; `node:fs` is mocked, nothing touches a real /mnt/c).
//
// The WSL drive-case fallback in validateSessionFilePath, exercised on any OS. The real-drive
// tests in route-helpers-wsl-drive-case.test.ts only run on a WSL machine, so on Linux CI nothing
// else proves validateSessionFilePath actually reaches confineToCaseAlias. Here `node:fs` answers
// for a made-up drive: realpathSync keeps the casing it is given (as WSL's does) and lstatSync
// reports one directory for both spellings of the workspace, or two when a test says so.
import { afterEach, describe, expect, it, vi } from 'vitest';

const WS = '/mnt/c/Users/Me/app';
const ALIAS = '/mnt/c/users/me/app';

const fake = vi.hoisted(() => ({ aliasIno: 42n }));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const onDrive = (path: unknown): path is string =>
    typeof path === 'string' && (path.startsWith('/mnt/c/Users/Me/app') || path.startsWith('/mnt/c/users/me/app'));
  const dirStat = (ino: bigint) => ({ isDirectory: () => true, ino, dev: 70n });
  const realpathSync = ((path: unknown, ...rest: unknown[]) =>
    onDrive(path)
      ? path
      : (actual.realpathSync as (...a: unknown[]) => unknown)(path, ...rest)) as typeof actual.realpathSync;
  const lstatSync = ((path: unknown, ...rest: unknown[]) => {
    if (path === '/mnt/c/Users/Me/app') return dirStat(42n);
    if (path === '/mnt/c/users/me/app') return dirStat(fake.aliasIno);
    return (actual.lstatSync as (...a: unknown[]) => unknown)(path, ...rest);
  }) as typeof actual.lstatSync;
  const patched = { ...actual, realpathSync, lstatSync };
  return { ...patched, default: patched };
});

const { validateSessionFilePath } = await import('../src/web/route-helpers.js');

afterEach(() => {
  fake.aliasIno = 42n;
});

describe('validateSessionFilePath reaches the WSL drive-case fallback', () => {
  it('accepts a lowercase spelling the filesystem reports as the workspace, answering in its spelling', () => {
    expect(validateSessionFilePath(WS, `${ALIAS}/shot.png`)).toEqual({
      resolvedPath: `${WS}/shot.png`,
      relativePath: 'shot.png',
    });
  });

  it('refuses the same spelling when the two directories are different ones', () => {
    fake.aliasIno = 43n;
    expect(validateSessionFilePath(WS, `${ALIAS}/shot.png`)).toBeNull();
  });
});
