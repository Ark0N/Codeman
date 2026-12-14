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
import { afterAll, describe, expect, it } from 'vitest';

import { confineToCaseAlias, isWslDriveCaseVariant, validateSessionFilePath } from '../src/web/route-helpers.js';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'codeman-drive-case-')));
afterAll(() => rmSync(root, { recursive: true, force: true }));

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
/** The made-up /mnt/c paths below exist nowhere, so the final realpath is the identity there. */
const sameRealpath = (path: string) => path;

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

  it('accepts when both spellings are the same directory, answering in the workspace spelling', () => {
    const lstat = fakeLstat({ [ws]: dir(2814749768149897n), [alias]: dir(2814749768149897n) });
    expect(confineToCaseAlias(ws, `${alias}/img/shot.png`, lstat, sameRealpath)).toEqual({
      resolvedPath: `${ws}/img/shot.png`,
      relativePath: join('img', 'shot.png'),
    });
    expect(confineToCaseAlias(ws, alias, lstat, sameRealpath)).toEqual({ resolvedPath: ws, relativePath: '' });
  });

  it('refuses two directories with different inodes', () => {
    const lstat = fakeLstat({ [ws]: dir(1n), [alias]: dir(2n) });
    expect(confineToCaseAlias(ws, `${alias}/x`, lstat, sameRealpath)).toBeNull();
  });

  it('refuses the same inode on a different device', () => {
    const lstat = fakeLstat({ [ws]: dir(1n, 70n), [alias]: dir(1n, 71n) });
    expect(confineToCaseAlias(ws, `${alias}/x`, lstat, sameRealpath)).toBeNull();
  });

  it('refuses an inode of zero (a filesystem that reports none proves nothing)', () => {
    const lstat = fakeLstat({ [ws]: dir(0n), [alias]: dir(0n) });
    expect(confineToCaseAlias(ws, `${alias}/x`, lstat, sameRealpath)).toBeNull();
  });

  it('refuses when either side is not a directory (a symlink lstat reports as a link)', () => {
    expect(confineToCaseAlias(ws, `${alias}/x`, fakeLstat({ [ws]: dir(1n), [alias]: file(1n) }))).toBeNull();
    expect(confineToCaseAlias(ws, `${alias}/x`, fakeLstat({ [ws]: file(1n), [alias]: dir(1n) }))).toBeNull();
  });

  it('refuses when a probe fails (dangling alias)', () => {
    expect(confineToCaseAlias(ws, `${alias}/x`, fakeLstat({ [ws]: dir(1n) }))).toBeNull();
  });

  it('refuses a candidate whose prefix runs on past the workspace name', () => {
    const lstat = fakeLstat({ [ws]: dir(1n), '/mnt/c/users/me/app': dir(1n) });
    expect(confineToCaseAlias(ws, '/mnt/c/users/me/appx/secret', lstat, sameRealpath)).toBeNull();
  });
});

describe('confineToCaseAlias on a case-sensitive filesystem', () => {
  // Two directories that differ only by case are two directories here. The fallback must never
  // let the lowercase one stand in for the workspace.
  const upper = join(root, 'Foo');
  const lower = join(root, 'foo');
  mkdirSync(upper);
  mkdirSync(lower);
  writeFileSync(join(upper, 'same.txt'), 'workspace\n');
  writeFileSync(join(lower, 'same.txt'), 'other\n');
  writeFileSync(join(lower, 'only-here.txt'), 'other\n');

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

  it('resolves the re-spelled path: a symlink under the workspace that leaves it is refused', () => {
    // A case-sensitive tree where `ws` and `Ws` are two directories, and a stubbed lstat that
    // (wrongly) reports them as one. `ws/link/secret.txt` is a real file, so it is its own
    // realpath; re-spelled under `Ws` it walks the symlink `Ws/link -> ../outside`. The inode
    // check alone would return `Ws/link/secret.txt`; resolving it again must refuse it.
    const tree = join(root, 'respell');
    const ws = join(tree, 'Ws');
    const alias = join(tree, 'ws');
    mkdirSync(join(tree, 'outside'), { recursive: true });
    mkdirSync(ws);
    mkdirSync(join(alias, 'link'), { recursive: true });
    writeFileSync(join(tree, 'outside', 'secret.txt'), 'secret\n');
    writeFileSync(join(alias, 'link', 'secret.txt'), 'decoy\n');
    symlinkSync('../outside', join(ws, 'link'), 'dir');
    const lstat = fakeLstat({ [ws]: dir(7n), [alias]: dir(7n) });
    expect(confineToCaseAlias(ws, join(alias, 'link', 'secret.txt'), lstat)).toBeNull();
    // The same stub with a file that stays inside once resolved is still accepted.
    writeFileSync(join(ws, 'in.txt'), 'in\n');
    writeFileSync(join(alias, 'in.txt'), 'decoy\n');
    expect(confineToCaseAlias(ws, join(alias, 'in.txt'), lstat)).toEqual({
      resolvedPath: join(ws, 'in.txt'),
      relativePath: 'in.txt',
    });
  });

  it('accepts the same directory under the same spelling through the real lstat', () => {
    // Sanity check that the default probe really compares bigint inodes of one directory.
    expect(confineToCaseAlias(upper, join(upper, 'same.txt'))).toEqual({
      resolvedPath: join(upper, 'same.txt'),
      relativePath: 'same.txt',
    });
  });
});

describe('validateSessionFilePath outside /mnt/<letter>/ is unchanged', () => {
  const ws = join(root, 'Proj');
  const other = join(root, 'proj');
  const outside = join(root, 'outside');
  mkdirSync(join(ws, 'sub'), { recursive: true });
  mkdirSync(other);
  mkdirSync(outside);
  writeFileSync(join(ws, 'in.txt'), 'in\n');
  writeFileSync(join(other, 'in.txt'), 'not the workspace\n');
  writeFileSync(join(outside, 'secret.txt'), 'secret\n');
  symlinkSync(join(outside, 'secret.txt'), join(ws, 'escape.txt'));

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
