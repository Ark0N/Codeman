// Port: none (pure functions over a real temp filesystem, plus a read-only /mnt/c probe on WSL).
//
// On WSL a Windows drive is mounted at /mnt/<letter>/ and is case-insensitive, while realpath keeps
// whatever casing the caller supplied. So an agent that prints /mnt/c/users/me/app/shot.png for a
// workspace recorded as /mnt/c/Users/Me/app named a file inside it, and validateSessionFilePath used
// to refuse it. The fallback accepts such a path only when the filesystem says the differently cased
// prefix IS the workspace directory (same inode and device), and only on /mnt/<letter>/.
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { confineToCaseAlias, isWslDriveCaseVariant, validateSessionFilePath } from '../src/web/route-helpers.js';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'codeman-drive-case-')));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/**
 * Whether the temp folder tells `CaseProbe` from `caseprobe`. On a case-insensitive one (the macOS
 * default) a fixture that creates `Foo` next to `foo` throws EEXIST, and the cases that need two such
 * directories cannot be built there at all, so they are skipped.
 */
const tmpIsCaseSensitive = (() => {
  const probe = join(root, 'CaseProbe');
  mkdirSync(probe);
  try {
    return !existsSync(join(root, 'caseprobe'));
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
})();

type FakeStat = { isDirectory(): boolean; ino: bigint; dev: bigint };
const dir = (ino: bigint, dev = 70n): FakeStat => ({ isDirectory: () => true, ino, dev });
const file = (ino: bigint, dev = 70n): FakeStat => ({ isDirectory: () => false, ino, dev });
const fakeLstat =
  (table: Record<string, FakeStat>) =>
  (path: string): FakeStat => {
    const hit = table[path];
    if (!hit) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    return hit;
  };

describe('isWslDriveCaseVariant', () => {
  const ws = '/mnt/c/Users/Me/app';

  it('accepts a differently cased spelling of the workspace on the same drive', () => {
    expect(isWslDriveCaseVariant(ws, '/mnt/c/users/me/app/shot.png')).toBe(true);
    expect(isWslDriveCaseVariant(ws, '/mnt/c/USERS/ME/APP')).toBe(true);
  });

  it('refuses an identical spelling (the ordinary check already answered)', () => {
    expect(isWslDriveCaseVariant(ws, '/mnt/c/Users/Me/app/shot.png')).toBe(false);
  });

  it('refuses a workspace outside /mnt/<one letter>/', () => {
    expect(isWslDriveCaseVariant('/home/me/App', '/home/me/app/x')).toBe(false);
    expect(isWslDriveCaseVariant('/mnt/wsl/App', '/mnt/wsl/app/x')).toBe(false);
    expect(isWslDriveCaseVariant('/mnt/cd/App', '/mnt/cd/app/x')).toBe(false);
    expect(isWslDriveCaseVariant('/MNT/c/App', '/mnt/c/app/x')).toBe(false);
    expect(isWslDriveCaseVariant('/mnt/c', '/mnt/C/x')).toBe(false);
  });

  it('refuses a candidate on another drive, or the same letter in other case', () => {
    expect(isWslDriveCaseVariant(ws, '/mnt/d/users/me/app/x')).toBe(false);
    expect(isWslDriveCaseVariant(ws, '/mnt/C/Users/Me/app/x')).toBe(false);
  });

  it('refuses a prefix that matches but runs on into a sibling directory', () => {
    expect(isWslDriveCaseVariant(ws, '/mnt/c/users/me/application/x')).toBe(false);
    expect(isWslDriveCaseVariant(ws, '/mnt/c/users/me/app2')).toBe(false);
    expect(isWslDriveCaseVariant(ws, '/mnt/c/users/me')).toBe(false);
  });

  it('refuses a candidate whose prefix differs in more than case', () => {
    expect(isWslDriveCaseVariant(ws, '/mnt/c/users/you/app/x')).toBe(false);
    // Same length as the workspace, so only the case-folded compare can tell them apart.
    expect(isWslDriveCaseVariant(ws, '/mnt/c/users/my/app/x')).toBe(false);
  });
});

describe('confineToCaseAlias', () => {
  const ws = '/mnt/c/Users/Me/app';
  const alias = '/mnt/c/users/me/app';
  /** WSL's realpath: keeps the casing it was given, follows nothing on these fake paths. */
  const identity = (path: string) => path;

  it('accepts when both spellings are the same directory, answering in the workspace spelling', () => {
    const lstat = fakeLstat({ [ws]: dir(2814749768149897n), [alias]: dir(2814749768149897n) });
    expect(confineToCaseAlias(ws, `${alias}/img/shot.png`, lstat, identity)).toEqual({
      resolvedPath: `${ws}/img/shot.png`,
      relativePath: join('img', 'shot.png'),
    });
    expect(confineToCaseAlias(ws, alias, lstat, identity)).toEqual({ resolvedPath: ws, relativePath: '' });
  });

  it('resolves the re-spelled path again: a symlink in its tail cannot leave the workspace', () => {
    // A filesystem that reports one inode for two different directories, with Ws/link -> /outside.
    const lstat = fakeLstat({ [ws]: dir(5n), [alias]: dir(5n) });
    const realpath = (path: string) =>
      path.startsWith(`${ws}/link/`) ? `/outside/${path.slice(ws.length + 6)}` : path;
    expect(confineToCaseAlias(ws, `${alias}/link/secret.txt`, lstat, realpath)).toBeNull();
  });

  it('refuses when the re-spelled path does not resolve', () => {
    const lstat = fakeLstat({ [ws]: dir(5n), [alias]: dir(5n) });
    const missing = () => {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    };
    expect(confineToCaseAlias(ws, `${alias}/gone.txt`, lstat, missing)).toBeNull();
  });

  it('refuses two directories with different inodes', () => {
    const lstat = fakeLstat({ [ws]: dir(1n), [alias]: dir(2n) });
    expect(confineToCaseAlias(ws, `${alias}/x`, lstat, identity)).toBeNull();
  });

  it('refuses the same inode on a different device', () => {
    const lstat = fakeLstat({ [ws]: dir(1n, 70n), [alias]: dir(1n, 71n) });
    expect(confineToCaseAlias(ws, `${alias}/x`, lstat, identity)).toBeNull();
  });

  it('refuses an inode of zero (a filesystem that reports none proves nothing)', () => {
    const lstat = fakeLstat({ [ws]: dir(0n), [alias]: dir(0n) });
    expect(confineToCaseAlias(ws, `${alias}/x`, lstat, identity)).toBeNull();
  });

  it('refuses when either side is not a directory (a symlink lstat reports as a link)', () => {
    expect(confineToCaseAlias(ws, `${alias}/x`, fakeLstat({ [ws]: dir(1n), [alias]: file(1n) }), identity)).toBeNull();
    expect(confineToCaseAlias(ws, `${alias}/x`, fakeLstat({ [ws]: file(1n), [alias]: dir(1n) }), identity)).toBeNull();
  });

  it('refuses when a probe fails (dangling alias)', () => {
    expect(confineToCaseAlias(ws, `${alias}/x`, fakeLstat({ [ws]: dir(1n) }), identity)).toBeNull();
  });

  it('refuses a candidate whose prefix runs on past the workspace name', () => {
    const lstat = fakeLstat({ [ws]: dir(1n), '/mnt/c/users/me/app': dir(1n) });
    expect(confineToCaseAlias(ws, '/mnt/c/users/me/appx/secret', lstat, identity)).toBeNull();
  });
});

describe.skipIf(!tmpIsCaseSensitive)('confineToCaseAlias on a case-sensitive filesystem', () => {
  // Two directories that differ only by case are two directories here. The fallback must never
  // let the lowercase one stand in for the workspace. Built in beforeAll: vitest still runs the
  // body of a skipped describe, and on a case-insensitive folder the second mkdirSync would throw.
  const upper = join(root, 'Foo');
  const lower = join(root, 'foo');
  beforeAll(() => {
    mkdirSync(upper);
    mkdirSync(lower);
    writeFileSync(join(upper, 'same.txt'), 'workspace\n');
    writeFileSync(join(lower, 'same.txt'), 'other\n');
    writeFileSync(join(lower, 'only-here.txt'), 'other\n');
  });

  it('refuses a case-variant directory that is a different directory, even with a same-named file', () => {
    expect(confineToCaseAlias(upper, join(lower, 'same.txt'))).toBeNull();
    expect(confineToCaseAlias(upper, join(lower, 'only-here.txt'))).toBeNull();
  });

  it('refuses a symlink spelled as the case variant (lstat does not follow it)', () => {
    const linkRoot = join(root, 'link-case');
    mkdirSync(linkRoot);
    const ws = join(linkRoot, 'Ws');
    mkdirSync(ws);
    writeFileSync(join(ws, 'a.txt'), 'a\n');
    symlinkSync(ws, join(linkRoot, 'ws'), 'dir');
    expect(confineToCaseAlias(ws, join(linkRoot, 'ws', 'a.txt'))).toBeNull();
  });

  it('accepts the same directory under the same spelling through the real lstat', () => {
    // Sanity check that the default probe really compares bigint inodes of one directory.
    expect(confineToCaseAlias(upper, join(upper, 'same.txt'))).toEqual({
      resolvedPath: join(upper, 'same.txt'),
      relativePath: 'same.txt',
    });
  });
});

describe.skipIf(!tmpIsCaseSensitive)('validateSessionFilePath outside /mnt/<letter>/ is unchanged', () => {
  const ws = join(root, 'Proj');
  const other = join(root, 'proj');
  const outside = join(root, 'outside');
  beforeAll(() => {
    mkdirSync(join(ws, 'sub'), { recursive: true });
    mkdirSync(other);
    mkdirSync(outside);
    writeFileSync(join(ws, 'in.txt'), 'in\n');
    writeFileSync(join(other, 'in.txt'), 'not the workspace\n');
    writeFileSync(join(outside, 'secret.txt'), 'secret\n');
    symlinkSync(join(outside, 'secret.txt'), join(ws, 'escape.txt'));
  });

  it('accepts a file inside the workspace', () => {
    expect(validateSessionFilePath(ws, 'in.txt')?.relativePath).toBe('in.txt');
  });

  it('refuses a case-variant directory that is another directory', () => {
    expect(validateSessionFilePath(ws, join(other, 'in.txt'))).toBeNull();
  });

  it('refuses a symlink inside the workspace that points outside', () => {
    expect(validateSessionFilePath(ws, 'escape.txt')).toBeNull();
  });

  it('refuses .. segments that leave the workspace', () => {
    expect(validateSessionFilePath(ws, '../outside/secret.txt')).toBeNull();
    expect(validateSessionFilePath(ws, 'sub/../../outside/secret.txt')).toBeNull();
  });

  it('refuses a dangling path', () => {
    expect(validateSessionFilePath(ws, 'missing.txt')).toBeNull();
  });
});

// Read-only checks against a real Windows drive. Runs only on a WSL machine that has the folder;
// nothing is written under /mnt/c.
const WIN_WS = '/mnt/c/Windows/System32/drivers/etc';
const onWsl = existsSync(join(WIN_WS, 'hosts')) && existsSync('/mnt/c/windows/system32/drivers/etc/hosts');

describe.skipIf(!onWsl)('validateSessionFilePath on a real WSL drive mount', () => {
  it('accepts a file reached through a lowercase spelling of the workspace', () => {
    expect(validateSessionFilePath(WIN_WS, '/mnt/c/windows/system32/drivers/etc/hosts')).toEqual({
      resolvedPath: `${WIN_WS}/hosts`,
      relativePath: 'hosts',
    });
  });

  it('still refuses .. that leaves the workspace through the alias', () => {
    expect(validateSessionFilePath(WIN_WS, '/mnt/c/windows/system32/drivers/etc/../../config')).toBeNull();
  });

  it('refuses a case-variant sibling that only shares a prefix', () => {
    expect(
      validateSessionFilePath('/mnt/c/Windows/System32/drivers', '/mnt/c/windows/system32/driverstore')
    ).toBeNull();
  });

  it('refuses a path outside the workspace on the same drive', () => {
    expect(validateSessionFilePath(WIN_WS, '/mnt/c/windows/win.ini')).toBeNull();
  });

  it('refuses a dangling case-variant path', () => {
    expect(validateSessionFilePath(WIN_WS, '/mnt/c/windows/system32/drivers/etc/no-such-file')).toBeNull();
  });
});
