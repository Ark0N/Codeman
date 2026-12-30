/**
 * @fileoverview One live `codeman web` per data folder.
 *
 * A second server on the same data folder and tmux socket attaches to the first one's live
 * sessions, resizes them and overwrites its state. `web -d` and `service install` look for a
 * running server at the address they were given; this covers every start, on any port.
 *
 * The guard is a write lock on a small SQLite file, held for the life of the process. The
 * operating system drops it when the process ends, however it ends, so there is no stale lock
 * after a crash and no pid to be confused by. `server-lock.json` beside it only says who to
 * name in the refusal; it never decides anything.
 *
 * ⚠️ Never open or copy `server-lock.sqlite` with `fs` inside the server: closing any other
 * descriptor of a file drops the process's POSIX locks on it. The file routes refuse it for that
 * reason (`isServerLockFile()`, asked in `validateSessionFilePath()` and `isSensitivePath()`).
 * The check is by name after links are resolved, so a HARD link under another name passes it.
 *
 * Needs `node:sqlite`, which Node has without a flag from 22.13; an older Node 22 starts with
 * a warning and without the guard.
 *
 * @module server-lock
 */

import { chmodSync, closeSync, existsSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { dataPath, getDataDir } from './config/instance.js';
import { getErrorMessage } from './types.js';

/** Longer than a server may take to shut down (`SHUTDOWN_FORCE_EXIT_MS` in cli.ts, 10 s). */
export const SERVER_LOCK_WAIT_MS = 12_000;
const LOCK_FILE = 'server-lock.sqlite';
const RETRY_INTERVAL_MS = 250;
/** SQLite result codes for "someone else holds the lock" (BUSY, LOCKED). */
const HELD_CODES = new Set([5, 6]);
/** SQLite result codes for "this file is not a usable database" (CORRUPT, NOTADB). */
const DAMAGED_CODES = new Set([11, 26]);

export interface ServerLockHolder {
  pid: number;
  url: string;
}

export type ServerLockResult = { ok: true; warning?: string } | { ok: false; holder: ServerLockHolder | null };

/** Whether a resolved path names a lock file. By name, in any letter case and any folder. */
export function isServerLockFile(path: string): boolean {
  return basename(path).toLowerCase() === LOCK_FILE;
}

/** The same for a path that is not resolved yet: a link in its place may lead to the lock file. */
export async function leadsToServerLockFile(path: string): Promise<boolean> {
  try {
    return isServerLockFile(await realpath(path));
  } catch {
    return isServerLockFile(path);
  }
}

/** Module-level on purpose: a collected connection would close, and drop the lock with it. */
let held: DatabaseSync | null = null;

function hasSqliteCode(err: unknown, codes: ReadonlySet<number>): boolean {
  const code = (err as { errcode?: unknown } | null)?.errcode;
  return typeof code === 'number' && codes.has(code & 0xff);
}

const isHeldElsewhere = (err: unknown): boolean => hasSqliteCode(err, HELD_CODES);

/** `node:sqlite` without the "SQLite is an experimental feature" line Node 22 prints on its first load. */
async function loadSqlite(): Promise<typeof import('node:sqlite')> {
  const emitWarning = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    if (rest[0] === 'ExperimentalWarning' && String(warning).startsWith('SQLite ')) return;
    Reflect.apply(emitWarning, process, [warning, ...rest]);
  }) as typeof process.emitWarning;
  try {
    return await import('node:sqlite');
  } finally {
    process.emitWarning = emitWarning;
  }
}

function readHolder(): ServerLockHolder | null {
  try {
    const raw = JSON.parse(readFileSync(dataPath('server-lock.json'), 'utf-8')) as Partial<ServerLockHolder> | null;
    return typeof raw?.pid === 'number' && typeof raw.url === 'string' ? { pid: raw.pid, url: raw.url } : null;
  } catch {
    return null;
  }
}

/** Take the lock on `file` once. Throws what SQLite throws, including "held elsewhere". */
async function tryLock(file: string): Promise<DatabaseSync> {
  const { DatabaseSync } = await loadSqlite();
  const db = new DatabaseSync(file);
  try {
    // A new file gets its first page now, so holding the lock later writes nothing.
    const row = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
    if (!row?.user_version) db.exec('PRAGMA user_version = 1');
    db.exec('BEGIN IMMEDIATE');
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}

/**
 * SQLite also answers "busy" where the filesystem has no lock service (ENOLCK, a broken NFS
 * mount). A fresh file nobody else knows about tells the two apart. Only "busy" on that file counts:
 * any other failure (a full disk, no write permission) says nothing, and the first answer stands.
 */
async function lockingIsBroken(): Promise<boolean> {
  const probe = dataPath(`server-lock-probe-${randomUUID()}.sqlite`);
  try {
    createPrivate(probe);
    (await tryLock(probe)).close();
    return false;
  } catch (err) {
    return isHeldElsewhere(err);
  } finally {
    for (const file of [probe, `${probe}-journal`]) rmSync(file, { force: true });
  }
}

/**
 * Claim this data folder for the server that will answer at `url`. Waits up to `waitMs` for a
 * holder that is on its way out (`onWait` is called once if it has to). Where locking does not
 * work at all the server starts with a warning: a broken guard must not keep Codeman down.
 */
export async function acquireServerLock(
  url: string,
  waitMs = SERVER_LOCK_WAIT_MS,
  onWait?: () => void
): Promise<ServerLockResult> {
  const deadline = performance.now() + waitMs;
  let waited = false;
  for (;;) {
    try {
      // Before the first open, never while holding: see the note on descriptors above.
      if (!held) createPrivate(dataPath(LOCK_FILE));
      held = await tryLock(dataPath(LOCK_FILE));
      break;
    } catch (err) {
      if (!isHeldElsewhere(err)) {
        if (hasSqliteCode(err, DAMAGED_CODES)) {
          const file = dataPath(LOCK_FILE);
          return {
            ok: true,
            warning: `could not check for another server: ${file} is damaged. Stop Codeman and delete that file to repair it.`,
          };
        }
        return { ok: true, warning: `could not check for another server on ${getDataDir()}: ${getErrorMessage(err)}` };
      }
      if (!waited && (await lockingIsBroken())) {
        return { ok: true, warning: `could not check for another server: ${getDataDir()} does not support file locks` };
      }
      if (performance.now() >= deadline) return { ok: false, holder: readHolder() };
      if (!waited) onWait?.();
      waited = true;
      await new Promise((done) => setTimeout(done, RETRY_INTERVAL_MS));
    }
  }
  try {
    const record = dataPath('server-lock.json');
    writeFileSync(record, `${JSON.stringify({ pid: process.pid, url })}\n`, { mode: 0o600 });
    chmodSync(record, 0o600);
  } catch {
    /* only names the holder in a refusal */
  }
  return { ok: true };
}

function createPrivate(file: string): void {
  try {
    closeSync(openSync(file, 'wx', 0o600));
  } catch {
    /* exists already; anything else is reported by the open that follows */
  }
}

/**
 * Whether another process holds this data folder right now, without claiming it. Null means no,
 * or that it cannot be told here; the start itself decides that case.
 */
export async function findServerLockHolder(): Promise<{ holder: ServerLockHolder | null } | null> {
  if (!existsSync(dataPath(LOCK_FILE))) return null;
  try {
    (await tryLock(dataPath(LOCK_FILE))).close();
    return null;
  } catch (err) {
    return isHeldElsewhere(err) && !(await lockingIsBroken()) ? { holder: readHolder() } : null;
  }
}

/** Give the folder up early. The server never needs this: its exit does it. */
export function releaseServerLock(): void {
  held?.close();
  held = null;
}

/** What a refused start tells the user. */
export function serverLockRefusal(holder: ServerLockHolder | null): string {
  const who = holder ? ` (pid ${holder.pid}, ${holder.url})` : '';
  return [
    `Codeman is already running on ${getDataDir()}${who}.`,
    '  A second server there would take over its live sessions and overwrite its state.',
    '  For a separate one, give it its own name and port:',
    '    CODEMAN_INSTANCE=test codeman web --port 5001',
  ].join('\n');
}
