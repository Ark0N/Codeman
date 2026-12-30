/**
 * @fileoverview Persistent browser authentication sessions for one data directory.
 */

import { createHash, randomBytes, scryptSync } from 'node:crypto';
import {
  closeSync,
  fchmodSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname } from 'node:path';
import { z } from 'zod';
import { AUTH_SESSION_TTL_MS, MAX_AUTH_SESSIONS } from '../config/auth-config.js';
import { dataPath } from '../config/instance.js';
import { StaleExpirationMap } from '../utils/index.js';
import type { AuthSessionRecord } from './ports/auth-port.js';

const FILE_NAME = 'auth-sessions.json';
const FILE_MODE = 0o600;
const TOUCH_FLUSH_MS = 60_000;

export const AuthSessionIdSchema = z.string().regex(/^[a-f0-9]{12}$/i);

const EntrySchema = z.object({
  token: z.string().regex(/^[a-f0-9]{64}$/),
  createdAt: z.number().nonnegative(),
  lastAccessedAt: z.number().nonnegative(),
  record: z.object({
    ip: z.string(),
    ua: z.string(),
    createdAt: z.number().nonnegative(),
    method: z.enum(['basic', 'qr']),
    username: z.string().optional(),
    role: z.enum(['admin', 'user']).optional(),
    mustChangePassword: z.boolean().optional(),
    passwordHashDigest: z.string().optional(),
  }),
});

const FileSchema = z.object({
  version: z.literal(1),
  fingerprint: z.string(),
  sessions: z.array(EntrySchema),
});
type SessionFile = z.infer<typeof FileSchema>;
type Entry = z.infer<typeof EntrySchema>;

export function authSessionId(token: string): string {
  return createHash('sha256').update(token).digest('hex').slice(0, 12);
}

export function computeUserPasswordDigest(password: { hash: string; salt: string }): string {
  return createHash('sha256')
    .update(JSON.stringify([password.salt, password.hash]))
    .digest('hex');
}

export function isAuthSessionFile(path: string): boolean {
  const name = basename(path).toLowerCase();
  return name === FILE_NAME || name.startsWith(FILE_NAME + '.');
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function diskSignature(path: string): string | null {
  try {
    const stat = statSync(path, { bigint: true });
    return `${stat.dev}:${stat.ino}:${stat.ctimeNs}:${stat.mtimeNs}:${stat.size}`;
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
}

function readSessions(path: string): SessionFile | null {
  let contents: string;
  try {
    contents = readFileSync(path, 'utf8');
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
  try {
    const parsed = FileSchema.safeParse(JSON.parse(contents));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Server and CLI both hold this lock for the entire read/update/rename operation. */
function withWriteLock<T>(path: string, update: () => T): T {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const lockPath = path + '.lock';
  const deadline = performance.now() + 250;
  const wait = new Int32Array(new SharedArrayBuffer(4));
  let lock: number;
  for (;;) {
    try {
      lock = openSync(lockPath, 'wx', 0o600);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (performance.now() >= deadline) throw new Error('Auth session file is locked by another write.');
      Atomics.wait(wait, 0, 0, 5);
    }
  }
  try {
    return update();
  } finally {
    closeSync(lock);
    unlinkSync(lockPath);
  }
}

function writeSessions(path: string, contents: SessionFile): void {
  const temp = `${path}.${randomBytes(8).toString('hex')}.tmp`;
  const file = openSync(temp, 'wx', FILE_MODE);
  try {
    try {
      fchmodSync(file, FILE_MODE);
      writeFileSync(file, JSON.stringify(contents));
    } finally {
      closeSync(file);
    }
    renameSync(temp, path);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      // Keep the original write error.
    }
    throw error;
  }
}

function active(entry: Entry): boolean {
  return Date.now() - entry.lastAccessedAt < AUTH_SESSION_TTL_MS;
}

type Credentials = { username: string; password: string } | null;

function fingerprint(credentials: Credentials, salt: string): string {
  if (!credentials) return 'multi';
  const secret = JSON.stringify([credentials.username, credentials.password]);
  return salt + ':' + scryptSync(secret, salt, 32).toString('hex');
}

export class PersistentAuthSessionStore extends StaleExpirationMap<string, AuthSessionRecord> {
  private readonly path = dataPath(FILE_NAME);
  private readonly fingerprint: string;
  private signature: string | null = null;
  private touchTimer: NodeJS.Timeout | undefined;

  constructor(credentials: Credentials) {
    super({ ttlMs: AUTH_SESSION_TTL_MS });
    try {
      const initial = readSessions(this.path);
      const salt = initial?.fingerprint.split(':')[0];
      this.fingerprint = fingerprint(
        credentials,
        salt && /^[a-f0-9]{32}$/.test(salt) ? salt : randomBytes(16).toString('hex')
      );
      this.reload();
      if (initial && initial.fingerprint !== this.fingerprint) {
        this.update((entries) => entries);
      }
    } catch (error) {
      super.dispose();
      throw error;
    }
  }

  private apply(entries: Entry[]): void {
    super.clear();
    for (const { token, record, createdAt, lastAccessedAt } of entries) {
      this.restore(token, { value: record, createdAt, lastAccessedAt });
    }
  }

  private snapshot(): Entry[] {
    return Array.from(this.timedEntries(), ([token, { value, createdAt, lastAccessedAt }]) => ({
      token,
      record: value,
      createdAt,
      lastAccessedAt,
    }));
  }

  private reload(): void {
    if (this.isDisposed) return;
    const signature = diskSignature(this.path);
    if (signature === this.signature) return;
    const file = signature === null ? null : readSessions(this.path);
    const touched = new Map(this.timedEntries());
    const entries =
      file?.fingerprint === this.fingerprint
        ? file.sessions
            .map((entry) => ({
              ...entry,
              lastAccessedAt: Math.max(entry.lastAccessedAt, touched.get(entry.token)?.lastAccessedAt ?? 0),
            }))
            .filter(active)
            .slice(-MAX_AUTH_SESSIONS)
        : [];
    this.apply(entries);
    this.signature = signature;
  }

  private update(change: (entries: Entry[]) => Entry[] | undefined): void {
    if (this.isDisposed) return;
    withWriteLock(this.path, () => {
      this.reload();
      const sessions = change(this.snapshot());
      if (!sessions) return;
      writeSessions(this.path, { version: 1, fingerprint: this.fingerprint, sessions });
      this.signature = diskSignature(this.path);
      this.apply(sessions);
      clearTimeout(this.touchTimer);
      this.touchTimer = undefined;
    });
  }

  private flushTouches(): void {
    try {
      this.update((entries) => entries);
    } catch {
      // A later request retries the TTL flush. The last saved expiry still applies on disk.
    }
  }

  override get size(): number {
    this.reload();
    super.cleanup();
    return super.size;
  }

  override get(token: string): AuthSessionRecord | undefined {
    this.reload();
    const record = super.get(token);
    if (record) this.scheduleFlush();
    return record;
  }

  override peek(token: string): AuthSessionRecord | undefined {
    this.reload();
    return super.peek(token);
  }

  override has(token: string): boolean {
    this.reload();
    return super.has(token);
  }

  override touch(token: string): boolean {
    this.reload();
    const touched = super.touch(token);
    if (touched) this.scheduleFlush();
    return touched;
  }

  private scheduleFlush(): void {
    if (this.touchTimer) return;
    this.touchTimer = setTimeout(() => {
      this.touchTimer = undefined;
      this.flushTouches();
    }, TOUCH_FLUSH_MS);
    this.touchTimer.unref();
  }

  override set(token: string, record: AuthSessionRecord): this {
    const now = Date.now();
    this.update((entries) => [
      ...entries.filter((entry) => entry.token !== token).slice(1 - MAX_AUTH_SESSIONS),
      { token, record, createdAt: now, lastAccessedAt: now },
    ]);
    return this;
  }

  /** Rebind the caller's cookie and remove the account's other sign-ins together. */
  updatePassword(username: string, currentToken: string, passwordHashDigest: string): void {
    this.update((entries) =>
      entries
        .filter(({ token, record }) => record.username !== username || token === currentToken)
        .map((entry) =>
          entry.token !== currentToken || entry.record.username !== username
            ? entry
            : { ...entry, record: { ...entry.record, passwordHashDigest, mustChangePassword: false } }
        )
    );
  }

  override delete(token: string): boolean {
    return this.revoke((key) => key === token) !== 0;
  }

  override clear(): void {
    this.revoke(() => true);
  }

  revoke(matches: (token: string, record: AuthSessionRecord) => boolean): number {
    let revoked = 0;
    this.update((entries) => {
      const remaining = entries.filter(({ token, record }) => !matches(token, record));
      revoked = entries.length - remaining.length;
      return revoked ? remaining : undefined;
    });
    return revoked;
  }

  override *[Symbol.iterator](): IterableIterator<[string, AuthSessionRecord]> {
    this.reload();
    yield* super[Symbol.iterator]();
  }

  override *keys(): IterableIterator<string> {
    for (const [token] of this) yield token;
  }

  override *values(): IterableIterator<AuthSessionRecord> {
    for (const [, record] of this) yield record;
  }

  override dispose(): void {
    if (this.touchTimer) this.flushTouches();
    clearTimeout(this.touchTimer);
    this.touchTimer = undefined;
    super.dispose();
  }
}

/** Return display metadata only. Cookie tokens and credential bindings stay private. */
export function readPersistedAuthSessions() {
  return (readSessions(dataPath(FILE_NAME))?.sessions ?? [])
    .filter(active)
    .map(({ token, record, createdAt, lastAccessedAt }) => ({
      id: authSessionId(token),
      method: record.method,
      ip: record.ip,
      ua: record.ua,
      ...(record.username ? { username: record.username } : {}),
      createdAt,
      lastAccessedAt,
      remainingTtlMs: Math.max(0, AUTH_SESSION_TTL_MS - (Date.now() - lastAccessedAt)),
    }))
    .sort((a, b) => b.createdAt - a.createdAt);
}

export function revokePersistedAuthSessions(filter: { sessionId?: string; username?: string }) {
  const path = dataPath(FILE_NAME);
  return withWriteLock(path, () => {
    const file = readSessions(path);
    if (!file) return { revoked: 0, remaining: 0 };
    const keep = file.sessions.filter(
      ({ token, record }) =>
        (filter.sessionId !== undefined && authSessionId(token) !== filter.sessionId) ||
        (filter.username !== undefined && record.username !== filter.username)
    );
    if (keep.length !== file.sessions.length) writeSessions(path, { ...file, sessions: keep });
    const remaining = keep.filter(active).length;
    return { revoked: file.sessions.filter(active).length - remaining, remaining };
  });
}
