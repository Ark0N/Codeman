/**
 * @fileoverview Unit tests for src/user-file-notes.ts.
 *
 * Uses a real temp directory so device/inode, size, mtimeNs, symlinked parent
 * directories, symlink targets, and FileHandle stat paths behave as in production.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _resetUserFileNotes, forgetUserFile, isUserFile, noteUserFile } from '../src/user-file-notes.js';

describe('user-file-notes', () => {
  let base: string;
  let dir: string;

  beforeEach(() => {
    _resetUserFileNotes();
    base = realpathSync(mkdtempSync(join(tmpdir(), 'codeman-ufn-')));
    dir = join(base, 'ws');
    mkdirSync(dir);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    _resetUserFileNotes();
    rmSync(base, { recursive: true, force: true });
  });

  it('returns false immediately when no notes are recorded', () => {
    expect(isUserFile(join(dir, 'anything.png'))).toBe(false);
  });

  it('matches a noted FileHandle while written: false even as bytes change', async () => {
    const filePath = join(dir, 'upload.png');
    const fh = await fsp.open(filePath, fsp.constants.O_WRONLY | fsp.constants.O_CREAT | fsp.constants.O_EXCL, 0o644);
    try {
      await noteUserFile(fh, false);
      expect(isUserFile(filePath)).toBe(true);
      await fh.writeFile(Buffer.from('partial bytes'));
      expect(isUserFile(filePath)).toBe(true);
    } finally {
      await fh.close();
    }
  });

  it('matches a noted file once written: true, and stops matching when size or mtime changes', async () => {
    const filePath = join(dir, 'chart.png');
    const fh = await fsp.open(filePath, fsp.constants.O_WRONLY | fsp.constants.O_CREAT | fsp.constants.O_EXCL, 0o644);
    try {
      await noteUserFile(fh, false);
      await fh.writeFile(Buffer.from('v1-content'));
      await noteUserFile(fh, true);
    } finally {
      await fh.close();
    }

    expect(isUserFile(filePath)).toBe(true);

    // Same inode, different content (size changes)
    writeFileSync(filePath, 'v2-different-length-content');
    expect(isUserFile(filePath)).toBe(false);

    // Re-note by path, then keep exact same length but bump mtime
    await noteUserFile(filePath, true);
    expect(isUserFile(filePath)).toBe(true);
    const future = new Date(Date.now() + 5_000);
    utimesSync(filePath, future, future);
    expect(isUserFile(filePath)).toBe(false);
  });

  it('keeps matching across a rename and through a symlinked workspace folder', async () => {
    const orig = join(dir, 'old.png');
    const renamed = join(dir, 'new.png');
    writeFileSync(orig, 'same bytes');
    await noteUserFile(orig, true);
    renameSync(orig, renamed);

    const alias = join(base, 'alias');
    symlinkSync(dir, alias);

    expect(isUserFile(renamed)).toBe(true);
    expect(isUserFile(join(alias, 'new.png'))).toBe(true);
  });

  it('does not suppress a symlink pointing at a user-noted file', async () => {
    const orig = join(dir, 'mine.png');
    const link = join(dir, 'agent-link.png');
    writeFileSync(orig, 'bytes');
    await noteUserFile(orig, true);
    symlinkSync(orig, link);

    expect(isUserFile(orig)).toBe(true);
    expect(isUserFile(link)).toBe(false);
  });

  it('does not match a different file replaced atomically at the same path', async () => {
    const target = join(dir, 'chart.png');
    const replacement = join(dir, 'replacement.png');
    writeFileSync(target, 'same');
    await noteUserFile(target, true);

    writeFileSync(replacement, 'same');
    renameSync(replacement, target);

    expect(isUserFile(target)).toBe(false);
  });

  it('expires notes after 60 seconds', async () => {
    vi.useFakeTimers();
    const filePath = join(dir, 'temp.png');
    writeFileSync(filePath, 'bytes');
    await noteUserFile(filePath, true);
    expect(isUserFile(filePath)).toBe(true);

    vi.advanceTimersByTime(59_999);
    expect(isUserFile(filePath)).toBe(true);

    vi.advanceTimersByTime(1);
    expect(isUserFile(filePath)).toBe(false);
  });

  it('evicts the oldest note past 1000 entries and refreshes order on re-note', async () => {
    const files: string[] = [];
    for (let i = 0; i < 1000; i++) {
      const p = join(dir, `f${i}.png`);
      writeFileSync(p, String(i));
      files.push(p);
      await noteUserFile(p, true);
    }
    expect(isUserFile(files[0])).toBe(true);

    // Refresh f0 so f1 becomes the oldest.
    await noteUserFile(files[0], true);

    const extra = join(dir, 'f1000.png');
    writeFileSync(extra, '1000');
    await noteUserFile(extra, true);

    expect(isUserFile(files[1])).toBe(false);
    expect(isUserFile(files[0])).toBe(true);
    expect(isUserFile(extra)).toBe(true);
  });

  it('forgets an in-progress note when forgetUserFile is called on its handle', async () => {
    const filePath = join(dir, 'failed.png');
    const fh = await fsp.open(filePath, fsp.constants.O_WRONLY | fsp.constants.O_CREAT | fsp.constants.O_EXCL, 0o644);
    try {
      await noteUserFile(fh, false);
      expect(isUserFile(filePath)).toBe(true);
      await forgetUserFile(fh);
      expect(isUserFile(filePath)).toBe(false);
    } finally {
      await fh.close();
    }
  });

  it('ignores synthetic inode 0 and never throws on missing paths or closed handles', async () => {
    const zeroStat = { dev: 1n, ino: 0n, size: 10n, mtimeNs: 100n };
    vi.spyOn(fsp, 'lstat').mockResolvedValueOnce(zeroStat as never);
    await expect(noteUserFile('/virtual/zero.png', true)).resolves.toBeUndefined();
    expect(isUserFile('/virtual/zero.png')).toBe(false);

    await expect(noteUserFile(join(dir, 'does-not-exist.png'), true)).resolves.toBeUndefined();
    expect(isUserFile(join(dir, 'does-not-exist.png'))).toBe(false);

    const filePath = join(dir, 'closed.png');
    const fh = await fsp.open(filePath, fsp.constants.O_WRONLY | fsp.constants.O_CREAT | fsp.constants.O_EXCL, 0o644);
    await fh.close();
    await expect(noteUserFile(fh, false)).resolves.toBeUndefined();
    await expect(forgetUserFile(fh)).resolves.toBeUndefined();
  });
});
