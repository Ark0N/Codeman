/**
 * @fileoverview Files the user uploaded or renamed in the Files panel, so the image watcher
 * does not announce them as something the agent made.
 *
 * An upload lands under its own name in whatever folder the user picked, so no folder name can tell
 * it from an agent's file, the way `.codeman-uploads/` does for prompt uploads. The upload and
 * rename routes note the file instead, by device and inode: several sessions can watch one folder
 * through different spellings (or differing letter case on case-insensitive volumes), and all of
 * them recognise it. The size and modification time are noted once the write is done, so a file
 * the agent rewrites before the watcher's pending `add` fires (about 700 ms), or deletes and
 * creates again, is announced, and a reused inode number is not mistaken for the upload. A later
 * in-place rewrite announces nothing, noted or not: the watcher listens only to `add`.
 *
 * In memory and bounded: a note only has to outlive the watcher's own delay (a few hundred
 * milliseconds after the last byte), so it expires, and the oldest goes first past the cap.
 *
 * @module user-file-notes
 */

import { lstatSync } from 'node:fs';
import fs, { type FileHandle } from 'node:fs/promises';

const NOTE_TTL_MS = 60_000;
const MAX_NOTES = 1000;

interface UserFileNote {
  until: number;
  /** `<size>:<mtimeNs>` once written; unset while the bytes are still going in. */
  content?: string;
}

const notes = new Map<string, UserFileNote>();

function dropExpired(now: number): void {
  for (const [key, note] of notes) {
    if (note.until <= now) notes.delete(key);
  }
}

/**
 * Note `file`. An upload is noted on its open handle, once right after it is created (`written:
 * false`, so a write that stalls half way is covered) and once when its bytes are in. A rename is
 * noted by path just before it happens, since it keeps the inode, size and modification time.
 * Never throws: a file that cannot be noted is only announced.
 */
export async function noteUserFile(file: FileHandle | string, written: boolean): Promise<void> {
  try {
    const st = await (typeof file === 'string' ? fs.lstat(file, { bigint: true }) : file.stat({ bigint: true }));
    if (st.ino === 0n) return;
    const now = Date.now();
    dropExpired(now);
    const key = `${st.dev}:${st.ino}`;
    notes.delete(key); // re-inserted last, so the cap below drops the oldest note
    notes.set(key, { until: now + NOTE_TTL_MS, ...(written ? { content: `${st.size}:${st.mtimeNs}` } : {}) });
    for (const oldest of notes.keys()) {
      if (notes.size <= MAX_NOTES) break;
      notes.delete(oldest);
    }
  } catch {
    /* announced like any other new file */
  }
}

/**
 * Forget a note for `file`, used when a failed upload unlinks a newly created handle so an
 * immediately reused inode is not suppressed by the in-progress note. Never throws.
 */
export async function forgetUserFile(file: FileHandle): Promise<void> {
  try {
    const st = await file.stat({ bigint: true });
    if (st.ino === 0n) return;
    notes.delete(`${st.dev}:${st.ino}`);
  } catch {
    /* expires on its own */
  }
}

/**
 * Whether `path` is a file {@link noteUserFile} noted a moment ago, unchanged since.
 * Uses `lstatSync` so a symlink created by the agent pointing at an uploaded file is not
 * suppressed, while a regular file seen through a symlinked workspace folder still matches.
 */
export function isUserFile(path: string): boolean {
  dropExpired(Date.now());
  if (notes.size === 0) return false;
  try {
    const st = lstatSync(path, { bigint: true });
    if (st.ino === 0n) return false;
    const note = notes.get(`${st.dev}:${st.ino}`);
    return !!note && (note.content === undefined || note.content === `${st.size}:${st.mtimeNs}`);
  } catch {
    return false;
  }
}

/** Test-only helper to clear all in-memory notes. */
export function _resetUserFileNotes(): void {
  notes.clear();
}
