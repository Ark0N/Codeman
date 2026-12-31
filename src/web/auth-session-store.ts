/**
 * @fileoverview Persistent browser authentication sessions for one data directory.
 */

import { createHash, randomBytes, scryptSync } from 'node:crypto';
import {
  closeSync,
  fchmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname } from 'node:path';
import { z } from 'zod';
import { AUTH_SESSION_TTL_MS, MAX_AUTH_SESSIONS } from '../config/auth-config.js';
import { dataPath } from '../config/instance.js';
import { readUsers } from '../user-store.js';
import { getErrorMessage } from '../types.js';
import { StaleExpirationMap } from '../utils/index.js';
import type { AuthSessionRecord } from './ports/auth-port.js';

const FILE_NAME = 'auth-sessions.json';
const FILE_MODE = 0o600;
const TOUCH_FLUSH_MS = 60_000;
const CONNECTION_CHECK_MS = 1_000;
const LOCK_STALE_MS = 30_000;

export const AuthSessionIdSchema = z.string().regex(/^[a-f0-9]{12}$/i);

const EntrySchema = z.object({
  digest: z.string().regex(/^[a-f0-9]{64}$/),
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
  version: z.literal(2),
  fingerprint: z.string(),
  sessions: z.array(EntrySchema),
});
type SessionFile = z.infer<typeof FileSchema>;
type ReadSessionFile = SessionFile & { legacy?: boolean };
type Entry = z.infer<typeof EntrySchema>;

function tokenDigest(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** Iteration over the persistent store returns digests. Plain maps use raw tokens. */
export function authSessionKey(sessions: StaleExpirationMap<string, AuthSessionRecord> | null, token: string): string {
  return sessions instanceof PersistentAuthSessionStore ? tokenDigest(token) : token;
}

export function authSessionId(key: string, sessions: StaleExpirationMap<string, AuthSessionRecord> | null): string {
  return (sessions instanceof PersistentAuthSessionStore ? key : tokenDigest(key)).slice(0, 12);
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

function readSessions(path: string): ReadSessionFile | null {
  let contents: string;
  try {
    contents = readFileSync(path, 'utf8');
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
  try {
    const raw: unknown = JSON.parse(contents);
    const parsed = FileSchema.safeParse(raw);
    if (parsed.success) return parsed.data;
    // Version 1 stored bearer tokens. Discard every legacy entry, including 64-character keys.
    const legacy = z.object({ version: z.literal(1), fingerprint: z.string() }).safeParse(raw);
    return legacy.success ? { version: 2, fingerprint: legacy.data.fingerprint, sessions: [], legacy: true } : null;
  } catch {
    return null;
  }
}

function removeAbandonedLock(path: string): void {
  try {
    const lock = lstatSync(path);
    if (!lock.isDirectory()) {
      // Old releases used an empty regular file. unlink cannot remove a new directory lock.
      if (lock.isFile() && Date.now() - lock.mtimeMs > LOCK_STALE_MS) unlinkSync(path);
      return;
    }
    const [owner] = readdirSync(path);
    if (owner) {
      const pid = Number(/^owner-(\d+)-/.exec(owner)?.[1]);
      if (!Number.isSafeInteger(pid) || pid <= 0) return;
      // Read the age after the owner name, in case the directory was replaced.
      // Our synchronous writer cannot encounter its own lock unless the PID was reused.
      if (pid !== process.pid && Date.now() - lstatSync(path).mtimeMs <= LOCK_STALE_MS) {
        try {
          process.kill(pid, 0);
          return;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return;
        }
      }
      // The unique owner name prevents a second reaper from removing a replacement lock.
      unlinkSync(path + '/' + owner);
    }
    // Live locks are published already containing an owner. This only removes an empty directory.
    rmdirSync(path);
  } catch (error) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST', 'EISDIR', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) {
      throw error;
    }
  }
}

/** Server and CLI both hold this lock for the entire read/update/rename operation. */
function withWriteLock<T>(path: string, update: () => T): T {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const lockPath = path + '.lock';
  const candidate = mkdtempSync(path + '.lock-');
  const owner = '/owner-' + process.pid + '-' + basename(candidate);
  const deadline = performance.now() + 250;
  const wait = new Int32Array(new SharedArrayBuffer(4));
  try {
    writeFileSync(candidate + owner, '', { mode: FILE_MODE });
    for (;;) {
      try {
        renameSync(candidate, lockPath);
        break;
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY', 'ENOTDIR', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) {
          throw error;
        }
        if (performance.now() >= deadline) throw new Error('Auth session file is locked by another write.');
        removeAbandonedLock(lockPath);
        Atomics.wait(wait, 0, 0, 5);
      }
    }
  } finally {
    rmSync(candidate, { recursive: true, force: true });
  }
  try {
    return update();
  } finally {
    releaseWriteLock(lockPath, owner);
  }
}

function releaseWriteLock(lockPath: string, owner: string): void {
  try {
    unlinkSync(lockPath + owner);
    rmdirSync(lockPath);
  } catch (error) {
    // Another writer may have replaced the empty directory after the owner was removed.
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) {
      console.warn('[auth] Could not release the auth session lock:', getErrorMessage(error));
    }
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

type PendingEntry = { entry: Entry; localOnly: boolean } | null;

export class PersistentAuthSessionStore extends StaleExpirationMap<string, AuthSessionRecord> {
  private readonly path = dataPath(FILE_NAME);
  private readonly fingerprint: string;
  private signature: string | null | undefined;
  private diskFingerprint: string | undefined;
  private replacedFingerprint: string | undefined;
  private readonly pending = new Map<string, PendingEntry>();
  private readonly pendingPasswords = new Map<string, string>();
  private readonly connections = new Map<string, Set<() => void>>();
  private touchTimer: NodeJS.Timeout | undefined;
  private connectionTimer: NodeJS.Timeout | undefined;

  constructor(credentials: Credentials) {
    super({ ttlMs: AUTH_SESSION_TTL_MS });
    let initial: ReadSessionFile | null = null;
    try {
      initial = readSessions(this.path);
    } catch (error) {
      this.warn('read', error);
    }
    const salt = initial?.fingerprint.split(':')[0];
    this.fingerprint = fingerprint(
      credentials,
      salt && /^[a-f0-9]{32}$/.test(salt) ? salt : randomBytes(16).toString('hex')
    );
    if (initial?.fingerprint !== this.fingerprint) this.replacedFingerprint = initial?.fingerprint;
    this.refresh();
    if (initial?.legacy || this.replacedFingerprint !== undefined) this.update((entries) => entries);
  }

  private warn(operation: string, error: unknown): void {
    console.warn(`[auth] Could not ${operation} persisted browser sessions: ${getErrorMessage(error)}`);
  }

  private apply(entries: Entry[]): void {
    super.clear();
    for (const { digest, record, createdAt, lastAccessedAt } of entries) {
      this.restore(digest, { value: record, createdAt, lastAccessedAt });
    }
    for (const digest of this.connections.keys()) {
      if (!super.getRemainingTtl(digest)) this.closeConnections(digest);
    }
  }

  private snapshot(): Entry[] {
    return Array.from(this.timedEntries(), ([digest, { value, createdAt, lastAccessedAt }]) => ({
      digest,
      record: value,
      createdAt,
      lastAccessedAt,
    }));
  }

  private reload(): void {
    const signature = diskSignature(this.path);
    if (signature === this.signature) return;
    const file = signature === null ? null : readSessions(this.path);
    this.diskFingerprint = file?.fingerprint;
    const touched = new Map(this.timedEntries());
    const entries = new Map(
      (file?.fingerprint === this.fingerprint ? file.sessions : []).map((entry) => [entry.digest, entry])
    );
    for (const [digest, pending] of this.pending) {
      // An external deletion wins over a pending update to a saved entry.
      // A new login that never reached disk can only be revoked by this server.
      if (!entries.has(digest) && !pending?.localOnly) {
        this.pending.delete(digest);
      } else if (
        pending &&
        this.canSave() &&
        Date.now() - (touched.get(digest)?.lastAccessedAt ?? pending.entry.lastAccessedAt) < AUTH_SESSION_TTL_MS
      ) {
        entries.set(digest, pending.entry);
      } else {
        entries.delete(digest);
        if (pending) this.pending.delete(digest);
      }
    }
    this.signature = signature;
    const restored = [...entries.values()]
      .map((entry) => ({
        ...entry,
        lastAccessedAt: Math.max(entry.lastAccessedAt, touched.get(entry.digest)?.lastAccessedAt ?? 0),
      }))
      .filter(active)
      .sort((a, b) => a.createdAt - b.createdAt);
    let excess = restored.length - MAX_AUTH_SESSIONS;
    this.apply(
      restored.filter(({ digest }) => {
        if (excess <= 0 || this.connections.has(digest)) return true;
        excess--;
        return false;
      })
    );
    for (const [digest, pending] of this.pending) {
      if (pending?.localOnly && !super.getRemainingTtl(digest)) this.pending.delete(digest);
    }
  }

  private refresh(): void {
    if (this.isDisposed) return;
    try {
      this.reload();
    } catch (error) {
      this.warn('read', error);
    }
  }

  private canSave(): boolean {
    return (
      this.diskFingerprint === undefined ||
      this.diskFingerprint === this.fingerprint ||
      this.diskFingerprint === this.replacedFingerprint
    );
  }

  private update(change: (entries: Entry[]) => Entry[] | undefined, strict = false): void {
    if (this.isDisposed) return;
    try {
      withWriteLock(this.path, () => {
        this.reload();
        if (!this.canSave()) throw new Error('The saved auth session credential fingerprint changed.');
        const sessions = change(this.snapshot());
        if (!sessions) return;
        writeSessions(this.path, { version: 2, fingerprint: this.fingerprint, sessions });
        this.signature = diskSignature(this.path);
        this.diskFingerprint = this.fingerprint;
        this.replacedFingerprint = undefined;
        this.pending.clear();
        this.apply(sessions);
        clearTimeout(this.touchTimer);
        this.touchTimer = undefined;
      });
    } catch (error) {
      this.warn('save', error);
      this.refresh();
      const before = this.snapshot();
      const after = change(before);
      if (!after) {
        if (strict) throw error;
        return;
      }
      const previous = new Map(before.map((entry) => [entry.digest, entry]));
      for (const entry of after) {
        const old = previous.get(entry.digest);
        if (entry !== old) {
          this.pending.set(entry.digest, {
            entry,
            localOnly: !old || this.pending.get(entry.digest)?.localOnly === true,
          });
        }
        previous.delete(entry.digest);
      }
      for (const digest of previous.keys()) {
        if (this.pending.get(digest)?.localOnly) this.pending.delete(digest);
        else this.pending.set(digest, null);
      }
      this.apply(after);
      this.scheduleFlush();
      if (strict) throw error;
    }
  }

  private flushTouches(): void {
    this.update((entries) => entries);
  }

  override get size(): number {
    this.refresh();
    super.cleanup();
    return super.size;
  }

  override get(token: string): AuthSessionRecord | undefined {
    this.refresh();
    const digest = tokenDigest(token);
    const record = super.getRemainingTtl(digest) ? super.get(digest) : undefined;
    if (record) this.scheduleFlush();
    return record;
  }

  override peek(token: string): AuthSessionRecord | undefined {
    this.refresh();
    return this.peekDigest(tokenDigest(token));
  }

  private peekDigest(digest: string): AuthSessionRecord | undefined {
    return super.getRemainingTtl(digest) ? super.peek(digest) : undefined;
  }

  override has(token: string): boolean {
    return this.peek(token) !== undefined;
  }

  override getAge(token: string): number | undefined {
    this.refresh();
    return super.getAge(tokenDigest(token));
  }

  override getRemainingTtl(token: string): number | undefined {
    this.refresh();
    return this.getRemainingTtlForKey(tokenDigest(token));
  }

  /** TTL for a digest already returned by iteration. */
  getRemainingTtlForKey(digest: string): number | undefined {
    return super.getRemainingTtl(digest);
  }

  override touch(token: string): boolean {
    this.refresh();
    return this.touchDigest(tokenDigest(token));
  }

  private touchDigest(digest: string): boolean {
    if (!super.getRemainingTtl(digest)) return false;
    const touched = super.touch(digest);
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
    const digest = tokenDigest(token);
    const now = Date.now();
    this.update((entries) => {
      const existing = entries.filter((entry) => entry.digest !== digest);
      if (existing.length >= MAX_AUTH_SESSIONS) {
        const sameUser = existing.findIndex(
          (entry) => !this.connections.has(entry.digest) && entry.record.username === record.username
        );
        const index = sameUser >= 0 ? sameUser : existing.findIndex((entry) => !this.connections.has(entry.digest));
        // Keep every live sign-in when all slots are occupied by tracked connections.
        if (index < 0) return undefined;
        existing.splice(index, 1);
      }
      return [...existing, { digest, record, createdAt: now, lastAccessedAt: now }];
    });
    return this;
  }

  preparePasswordChange(token: string, newDigest: string): () => void {
    const digest = tokenDigest(token);
    this.pendingPasswords.set(digest, newDigest);
    return () => {
      if (this.pendingPasswords.get(digest) === newDigest) this.pendingPasswords.delete(digest);
    };
  }

  acceptsPassword(token: string, passwordHashDigest: string): boolean {
    return this.acceptsPasswordForKey(tokenDigest(token), passwordHashDigest);
  }

  private acceptsPasswordForKey(digest: string, passwordHashDigest: string): boolean {
    const record = this.peekDigest(digest);
    return (
      !!record &&
      (record.passwordHashDigest === passwordHashDigest || this.pendingPasswords.get(digest) === passwordHashDigest)
    );
  }

  /** Rebind the caller's cookie and remove the account's other sign-ins together. */
  updatePassword(username: string, currentToken: string, passwordHashDigest: string): void {
    const currentKey = tokenDigest(currentToken);
    this.update((entries) =>
      entries
        .filter(({ digest, record }) => record.username !== username || digest === currentKey)
        .map((entry) =>
          entry.digest !== currentKey || entry.record.username !== username
            ? entry
            : { ...entry, record: { ...entry.record, passwordHashDigest, mustChangePassword: false } }
        )
    );
  }

  trackConnection(token: string, close: () => void): () => void {
    const digest = tokenDigest(token);
    this.refresh();
    if (!this.peekDigest(digest)) {
      close();
      return () => {};
    }
    const closers = this.connections.get(digest) ?? new Set();
    this.connections.set(digest, closers);
    closers.add(close);
    this.scheduleConnectionCheck();
    return () => {
      closers.delete(close);
      if (closers.size === 0 && this.connections.get(digest) === closers) this.connections.delete(digest);
    };
  }

  private closeConnections(digest: string): void {
    const closers = this.connections.get(digest);
    this.connections.delete(digest);
    for (const close of closers ?? []) close();
  }

  private scheduleConnectionCheck(): void {
    if (this.connectionTimer || !this.connections.size || this.isDisposed) return;
    this.connectionTimer = setTimeout(() => {
      void this.checkConnections().finally(() => {
        this.connectionTimer = undefined;
        this.scheduleConnectionCheck();
      });
    }, CONNECTION_CHECK_MS);
    this.connectionTimer.unref();
  }

  private async checkConnections(): Promise<void> {
    this.refresh();
    for (const digest of this.connections.keys()) {
      if (!this.touchDigest(digest)) this.closeConnections(digest);
    }
    if (this.fingerprint !== 'multi' || !this.connections.size) return;
    try {
      const bindings = [...this.connections.keys()].map((digest) => [digest, this.peekDigest(digest)] as const);
      const users = new Map((await readUsers()).map((user) => [user.username, user]));
      for (const [digest, record] of bindings) {
        if (
          !this.connections.has(digest) ||
          record?.passwordHashDigest !== this.peekDigest(digest)?.passwordHashDigest
        ) {
          continue;
        }
        const user = record?.username ? users.get(record.username) : undefined;
        if (!user || user.disabled || !this.acceptsPasswordForKey(digest, computeUserPasswordDigest(user.password))) {
          this.closeConnections(digest);
        }
      }
    } catch (error) {
      this.warn('check accounts for', error);
    }
  }

  override delete(token: string): boolean {
    const digest = tokenDigest(token);
    return this.revoke((key) => key === digest, false) !== 0;
  }

  override clear(): void {
    this.revoke(() => true, false);
  }

  revoke(matches: (key: string, record: AuthSessionRecord) => boolean, strict = true): number {
    let revoked = 0;
    this.update((entries) => {
      const remaining = entries.filter(({ digest, record }) => !matches(digest, record));
      revoked = entries.length - remaining.length;
      return revoked ? remaining : undefined;
    }, strict);
    return revoked;
  }

  override *[Symbol.iterator](): IterableIterator<[string, AuthSessionRecord]> {
    this.refresh();
    yield* super[Symbol.iterator]();
  }

  override *keys(): IterableIterator<string> {
    for (const [digest] of this) yield digest;
  }

  override *values(): IterableIterator<AuthSessionRecord> {
    for (const [, record] of this) yield record;
  }

  override dispose(): void {
    if (this.touchTimer) this.flushTouches();
    clearTimeout(this.touchTimer);
    clearTimeout(this.connectionTimer);
    this.touchTimer = undefined;
    this.connections.clear();
    super.dispose();
  }
}

/** Return display metadata only. Cookie tokens and credential bindings stay private. */
export function readPersistedAuthSessions() {
  return (readSessions(dataPath(FILE_NAME))?.sessions ?? [])
    .filter(active)
    .map(({ digest, record, createdAt, lastAccessedAt }) => ({
      id: digest.slice(0, 12),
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
      ({ digest, record }) =>
        (filter.sessionId !== undefined && digest.slice(0, 12) !== filter.sessionId) ||
        (filter.username !== undefined && record.username !== filter.username)
    );
    if (keep.length !== file.sessions.length) writeSessions(path, { ...file, sessions: keep });
    const remaining = keep.filter(active).length;
    return { revoked: file.sessions.filter(active).length - remaining, remaining };
  });
}
