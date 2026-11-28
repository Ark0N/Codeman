/**
 * @fileoverview Per-user UI priority lease (opt-in Device priority, synced `uiPriorityEnabled`).
 *
 * One in-memory lease per username (`admin` in single-user mode), global across sessions and
 * separate from guarded-submit input leases. While enabled, only the holder tab's tagged input
 * and resizes pass `gate()`; untagged callers (API, CLI, MCP, `codeman tui`) always pass. While
 * disabled every gate returns the untagged pass and claims refuse without mutation. A holder
 * whose last connection closes is released after `UI_PRIORITY_GRACE_MS`. Cooperative UX between
 * a user's own tabs, never a security boundary. Contract: docs/api-reference.md#ui-priority;
 * mechanisms: docs/architecture-invariants.md (Per-tab UI priority).
 *
 * Key exports:
 * - UiPriorityRegistry, the lease (`state`, `claim`, `attach`, `touch`, `gate`, `setEnabled`)
 * - UiPriorityPass, what `gate()` returns: `tagged` and a `valid()` revalidation for deferred work
 * - parseUiTabId, uiPriorityUserKey, UiPriorityLostError
 */
import { randomUUID } from 'node:crypto';
import type { UiPriorityClaim, UiPriorityHolder, UiPriorityState } from '../types/index.js';

export const UI_PRIORITY_GRACE_MS = 45_000;
export const UI_TAB_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
export const UI_PRIORITY_LABEL_MAX = 80;
export interface UiPriorityPass {
  readonly tagged: boolean;
  valid(): boolean;
}
export class UiPriorityLostError extends Error {
  constructor() {
    super('Another window has UI priority; nothing was applied.');
  }
}

export function parseUiTabId(raw: unknown): string | undefined {
  return typeof raw === 'string' && UI_TAB_ID_RE.test(raw) ? raw : undefined;
}
export function uiPriorityUserKey(identity: { username: string } | undefined): string {
  return identity?.username ?? 'admin';
}

interface Entry {
  holder: UiPriorityHolder | null;
  holderRev: number;
  lastSeenAt: number;
  connections: Map<string, number>;
  timer?: ReturnType<typeof setTimeout>;
}
let revision = 0;
const UNTAGGED: UiPriorityPass = { tagged: false, valid: () => true };

/** Cooperative per-user browser lease, independent of session input leases. */
export class UiPriorityRegistry {
  private readonly bootId = randomUUID();
  private readonly entries = new Map<string, Entry>();
  private readonly now: () => number;
  private readonly graceMs: number;
  private disposed = false;
  private enabled: boolean;

  constructor(
    private readonly opts: {
      onChange: (user: string, state: UiPriorityState) => void;
      enabled?: boolean;
      onEnabledChange?: (state: UiPriorityState) => void;
      now?: () => number;
      graceMs?: number;
    }
  ) {
    this.now = opts.now ?? Date.now;
    this.graceMs = opts.graceMs ?? UI_PRIORITY_GRACE_MS;
    this.enabled = opts.enabled ?? true;
  }

  state(user: string): UiPriorityState {
    const holder = this.entries.get(user)?.holder;
    return { bootId: this.bootId, rev: revision, holder: holder ? { ...holder } : null, enabled: this.enabled };
  }

  setEnabled(on: boolean): void {
    if (on === this.enabled) return;
    this.enabled = on;
    const rev = ++revision;
    for (const entry of this.entries.values()) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
      entry.holder = null;
      entry.holderRev = rev;
    }
    console.info(`[ui-priority] ${on ? 'enabled' : 'disabled'}`);
    this.opts.onEnabledChange?.({ bootId: this.bootId, rev, holder: null, enabled: on });
  }

  claim(user: string, claim: UiPriorityClaim): { claimed: boolean; state: UiPriorityState } {
    if (!this.enabled) return { claimed: false, state: this.state(user) };
    const entry = this.entry(user);
    if (claim.ifFree && entry.holder && entry.holder.tabId !== claim.tabId) {
      return { claimed: false, state: this.state(user) };
    }
    const previous = entry.holder;
    const same = previous?.tabId === claim.tabId;
    const changed = !same || previous.label !== claim.label || previous.viewport !== claim.viewport;
    entry.lastSeenAt = this.now();
    entry.holder = {
      tabId: claim.tabId,
      label: claim.label,
      viewport: claim.viewport,
      since: same ? previous.since : entry.lastSeenAt,
      live: (entry.connections.get(claim.tabId) ?? 0) > 0,
    };
    if (!same) {
      entry.holderRev = ++revision;
      console.info('[ui-priority] claimed', {
        user,
        from: previous?.tabId,
        to: claim.tabId,
        rev: revision,
        label: claim.label,
      });
    }
    this.arm(user, entry);
    if (changed) this.emit(user);
    return { claimed: true, state: this.state(user) };
  }

  attach(user: string, tabId: string): () => void {
    const entry = this.entry(user);
    entry.connections.set(tabId, (entry.connections.get(tabId) ?? 0) + 1);
    if (entry.holder?.tabId === tabId && !entry.holder.live) {
      entry.holder.live = true;
      this.touch(user, tabId);
      this.arm(user, entry);
      this.emit(user);
    }
    let released = false;
    return () => {
      if (released || this.disposed) return;
      released = true;
      const count = (entry.connections.get(tabId) ?? 1) - 1;
      if (count > 0) entry.connections.set(tabId, count);
      else entry.connections.delete(tabId);
      if (entry.holder?.tabId === tabId && count === 0) {
        entry.holder.live = false;
        entry.lastSeenAt = this.now();
        this.arm(user, entry);
        this.emit(user);
      }
      this.prune(user, entry);
    };
  }

  touch(user: string, tabId: string): void {
    const entry = this.entries.get(user);
    if (entry?.holder?.tabId === tabId) entry.lastSeenAt = this.now();
  }

  gate(user: string, tabId: string | undefined): UiPriorityPass | null {
    if (!this.enabled || !tabId) return UNTAGGED;
    const entry = this.entries.get(user);
    if (this.disposed || entry?.holder?.tabId !== tabId) return null;
    this.touch(user, tabId);
    const rev = entry.holderRev;
    return {
      tagged: true,
      valid: () =>
        !this.enabled ||
        (!this.disposed &&
          this.entries.get(user)?.holder?.tabId === tabId &&
          this.entries.get(user)?.holderRev === rev),
    };
  }

  dispose(): void {
    this.disposed = true;
    for (const entry of this.entries.values()) clearTimeout(entry.timer);
    this.entries.clear();
  }

  private entry(user: string): Entry {
    let entry = this.entries.get(user);
    if (!entry) {
      entry = { holder: null, holderRev: 0, lastSeenAt: 0, connections: new Map() };
      this.entries.set(user, entry);
    }
    return entry;
  }
  private emit(user: string): void {
    this.opts.onChange(user, this.state(user));
  }
  private prune(user: string, entry: Entry): void {
    if (!entry.holder && entry.connections.size === 0) this.entries.delete(user);
  }
  private arm(user: string, entry: Entry): void {
    clearTimeout(entry.timer);
    entry.timer = undefined;
    if (this.disposed || !entry.holder || entry.holder.live) return;
    entry.timer = setTimeout(
      () => {
        entry.timer = undefined;
        if (this.disposed || !entry.holder || entry.holder.live) return;
        if (this.now() - entry.lastSeenAt < this.graceMs) {
          this.arm(user, entry);
          return;
        }
        console.info('[ui-priority] freed', { user, tab: entry.holder.tabId, reason: 'grace' });
        entry.holder = null;
        entry.holderRev = ++revision;
        this.emit(user);
        this.prune(user, entry);
      },
      Math.max(0, this.graceMs - (this.now() - entry.lastSeenAt))
    );
    entry.timer.unref?.();
  }
}
