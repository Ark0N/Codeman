import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UiPriorityRegistry, parseUiTabId, uiPriorityUserKey } from '../src/web/ui-priority.js';
import { Session } from '../src/session.js';
import { TmuxManager } from '../src/tmux-manager.js';
import { RemoteWakeRegistry, type WakeableSession } from '../src/remote-wake.js';

const A = { tabId: 'tab-aaaa', label: 'Computer', viewport: 'desktop' as const };
const B = { tabId: 'tab-bbbb', label: 'Phone', viewport: 'mobile' as const };

describe('UI priority registry', () => {
  let registry: UiPriorityRegistry;
  const onChange = vi.fn();
  beforeEach(() => {
    vi.useFakeTimers();
    onChange.mockClear();
    registry = new UiPriorityRegistry({ onChange, graceMs: 100 });
  });
  afterEach(() => {
    registry.dispose();
    vi.useRealTimers();
  });

  it('validates cooperative identities and defaults single-user routing', () => {
    expect(parseUiTabId(A.tabId)).toBe(A.tabId);
    for (const raw of [null, [], 'tiny', 'x'.repeat(65), 'a.bbbbbbb']) expect(parseUiTabId(raw)).toBeUndefined();
    expect(uiPriorityUserKey(undefined)).toBe('admin');
    expect(uiPriorityUserKey({ username: 'alice' })).toBe('alice');
  });

  it('passes every tab through the legacy untagged path and refuses claims while disabled', () => {
    registry.dispose();
    registry = new UiPriorityRegistry({ enabled: false, onChange });
    const initial = registry.state('alice');
    expect(initial).toMatchObject({ enabled: false, holder: null });
    for (const user of ['alice', 'bob']) {
      for (const tab of [A.tabId, B.tabId, undefined]) {
        const pass = registry.gate(user, tab)!;
        expect(pass.tagged).toBe(false);
        expect(pass.valid()).toBe(true);
      }
      expect(registry.claim(user, A)).toEqual({ claimed: false, state: initial });
    }
    expect(onChange).not.toHaveBeenCalled();
  });

  it('clears every holder and timer, retains connections, and broadcasts one neutral transition', () => {
    registry.dispose();
    const onEnabledChange = vi.fn();
    registry = new UiPriorityRegistry({ onChange, onEnabledChange, graceMs: 100 });
    const releaseA = registry.attach('alice', A.tabId);
    const releaseB = registry.attach('alice', A.tabId);
    registry.claim('alice', A);
    const previous = registry.claim('bob', B).state;
    onChange.mockClear();
    registry.setEnabled(false);
    const state = registry.state('alice');
    expect(state).toEqual({ bootId: previous.bootId, rev: previous.rev + 1, holder: null, enabled: false });
    expect(registry.state('bob')).toEqual(state);
    expect(onEnabledChange).toHaveBeenCalledExactlyOnceWith(state);
    vi.advanceTimersByTime(200);
    expect(onChange).not.toHaveBeenCalled();
    expect(onEnabledChange).toHaveBeenCalledTimes(1);
    registry.setEnabled(true);
    expect(onEnabledChange).toHaveBeenLastCalledWith({ ...state, rev: state.rev + 1, enabled: true });
    expect(registry.state('alice').holder).toBeNull();
    registry.claim('alice', A);
    releaseA();
    expect(registry.state('alice').holder!.live).toBe(true);
    releaseB();
    expect(registry.state('alice').holder!.live).toBe(false);
  });

  it('counts connections attached while disabled and keeps unchanged toggles a no-op', () => {
    registry.dispose();
    const onEnabledChange = vi.fn();
    registry = new UiPriorityRegistry({ enabled: false, onChange, onEnabledChange });
    const release = registry.attach('alice', A.tabId);
    const initial = registry.state('alice');
    registry.setEnabled(false);
    expect(registry.state('alice')).toEqual(initial);
    expect(onEnabledChange).not.toHaveBeenCalled();
    registry.setEnabled(true);
    const claimed = registry.claim('alice', A).state;
    expect(claimed.holder!.live).toBe(true);
    registry.setEnabled(true);
    expect(registry.state('alice')).toEqual(claimed);
    expect(onEnabledChange).toHaveBeenCalledTimes(1);
    release();
  });

  it('lets an enabled in-flight pass finish while disabled but never revives its old revision on re-enable', () => {
    registry.claim('alice', A);
    const pass = registry.gate('alice', A.tabId)!;
    registry.setEnabled(false);
    expect(pass.tagged).toBe(true);
    expect(pass.valid()).toBe(true);
    registry.setEnabled(true);
    registry.claim('alice', A);
    expect(pass.valid()).toBe(false);
  });

  it('finishes an in-flight mux paste and Enter when switched off between the two steps', async () => {
    registry.claim('admin', A);
    const pass = registry.gate('admin', A.tabId)!;
    const commands: string[] = [];
    const pasted = Promise.withResolvers<void>();
    class RecordingMux extends TmuxManager {
      protected override inputRunner() {
        return async (command: string) => {
          commands.push(command);
          if (command.includes('paste-buffer')) pasted.resolve();
          return '';
        };
      }
    }
    const mux = new RecordingMux();
    const muxInternals = mux as unknown as { sessions: Map<string, unknown> };
    const session = new Session({ workingDir: '/tmp', mode: 'shell' });
    Object.assign(session, { _mux: mux, _muxSession: { muxName: 'codeman-12345678' } });
    muxInternals.sessions.set(session.id, { muxName: 'codeman-12345678' });
    const result = session.writeViaMux('draft\r', { valid: pass.valid });
    await pasted.promise;
    registry.setEnabled(false);
    await vi.advanceTimersByTimeAsync(50);
    expect(await result).toBe(true);
    expect(commands.filter((command) => command.includes('paste-buffer'))).toHaveLength(1);
    expect(commands.filter((command) => /send-keys.* Enter$/.test(command))).toHaveLength(1);
  });

  it('gates a free lease, isolates users, and always permits untagged calls', () => {
    expect(registry.gate('alice', A.tabId)).toBeNull();
    registry.claim('alice', A);
    expect(registry.gate('bob', A.tabId)).toBeNull();
    expect(registry.gate('alice', B.tabId)).toBeNull();
    expect(registry.gate('alice', undefined)).toMatchObject({ tagged: false });
    expect(registry.gate('alice', undefined)!.valid()).toBe(true);
  });

  it('changes holder revision only on takeover and invalidates stale passes even after take-back', () => {
    const first = registry.claim('alice', A).state;
    const pass = registry.gate('alice', A.tabId)!;
    const updated = registry.claim('alice', { ...A, label: 'Updated' }).state;
    expect(updated.rev).toBe(first.rev);
    expect(updated.holder!.since).toBe(first.holder!.since);
    expect(pass.valid()).toBe(true);
    expect(registry.claim('alice', { ...B, ifFree: true }).claimed).toBe(false);
    registry.claim('alice', B);
    registry.claim('alice', A);
    expect(pass.valid()).toBe(false);
  });

  it('retains a lease across reload grace, then frees it after the last attachment', () => {
    const release = registry.attach('alice', A.tabId);
    registry.claim('alice', A);
    release();
    release();
    expect(registry.state('alice').holder!.live).toBe(false);
    vi.advanceTimersByTime(99);
    const reloaded = registry.attach('alice', A.tabId);
    vi.advanceTimersByTime(200);
    expect(registry.state('alice').holder!.live).toBe(true);
    reloaded();
    vi.advanceTimersByTime(100);
    expect(registry.state('alice').holder).toBeNull();
  });

  it('HTTP gate touches extend unattached grace without making the holder live', () => {
    registry.claim('alice', A);
    vi.advanceTimersByTime(80);
    expect(registry.gate('alice', A.tabId)!.valid()).toBe(true);
    vi.advanceTimersByTime(99);
    expect(registry.state('alice').holder).toMatchObject({ live: false });
    vi.advanceTimersByTime(1);
    expect(registry.state('alice').holder).toBeNull();
  });

  it('orders snapshots across empty entry deletion and across users', () => {
    const first = registry.claim('alice', A).state;
    vi.advanceTimersByTime(100);
    const freed = registry.state('alice');
    const other = registry.claim('bob', B).state;
    const next = registry.claim('alice', A).state;
    expect(freed.rev).toBeGreaterThan(first.rev);
    expect(other.rev).toBeGreaterThan(freed.rev);
    expect(next.rev).toBeGreaterThan(other.rev);
    expect(next.bootId).toBe(first.bootId);
  });

  it('cancels a mux call queued behind the guarded lease without writing', async () => {
    registry.claim('admin', A);
    const pass = registry.gate('admin', A.tabId)!;
    const session = new Session({ workingDir: '/tmp', mode: 'shell' });
    const pty = { write: vi.fn() };
    const internals = session as unknown as {
      ptyProcess: typeof pty;
      _guardedSubmitInFlight: boolean;
      _guardedHeld: { run(): Promise<unknown> }[];
    };
    internals.ptyProcess = pty;
    internals._guardedSubmitInFlight = true;
    const result = session.writeViaMux('draft\r', { valid: pass.valid });
    registry.claim('admin', B);
    internals._guardedSubmitInFlight = false;
    await internals._guardedHeld.shift()!.run();
    expect(await result).toBe('cancelled');
    expect(pty.write).not.toHaveBeenCalled();
  });

  it('reports a partial dispatch after paste and never sends Enter after a takeover', async () => {
    registry.claim('admin', A);
    const pass = registry.gate('admin', A.tabId)!;
    const commands: string[] = [];
    const pasted = Promise.withResolvers<void>();
    class RecordingMux extends TmuxManager {
      protected override inputRunner() {
        return async (command: string) => {
          commands.push(command);
          if (command.includes('paste-buffer')) pasted.resolve();
          return '';
        };
      }
    }
    const mux = new RecordingMux();
    // The test owns this in-memory mux registry instead of creating a real pane.
    const muxInternals = mux as unknown as { sessions: Map<string, unknown> };
    const session = new Session({ workingDir: '/tmp', mode: 'shell' });
    Object.assign(session, { _mux: mux, _muxSession: { muxName: 'codeman-12345678' } });
    muxInternals.sessions.set(session.id, { muxName: 'codeman-12345678' });
    const result = session.writeViaMux('draft\r', { valid: pass.valid });
    await pasted.promise;
    registry.claim('admin', B);
    await vi.advanceTimersByTimeAsync(50);
    expect(await result).toBe('partial');
    expect(commands.some((command) => command.includes('paste-buffer'))).toBe(true);
    expect(commands.some((command) => /send-keys.* Enter$/.test(command))).toBe(false);
  });

  it('drops wake input invalidated during a deferred probe', async () => {
    registry.claim('admin', A);
    const pass = registry.gate('admin', A.tabId)!;
    const probe = Promise.withResolvers<boolean>();
    const wake = new RemoteWakeRegistry({
      probe: () => probe.promise,
      wake: vi.fn(async () => true),
      waitUntilReady: vi.fn(async () => true),
      delay: vi.fn(async () => {}),
    });
    const write = vi.fn(async () => true);
    const session: WakeableSession = {
      id: 'remote',
      remote: { hostId: 'host', host: '10.0.0.1', label: 'Host', wakeCommand: 'wake' },
      reattachRemote: vi.fn(async () => true),
      writeViaMux: write,
    };
    const result = wake.handleInput(session, 'draft\r', pass.valid);
    await Promise.resolve();
    registry.claim('admin', B);
    probe.resolve(true);
    expect(await result).toBe('cancelled');
    expect(write).not.toHaveBeenCalled();
    wake.stop();
  });

  it('discards buffered chunks whose priority expired while the remote pane reattached', async () => {
    registry.claim('admin', A);
    const pass = registry.gate('admin', A.tabId)!;
    const settling = Promise.withResolvers<void>();
    const resumed = Promise.withResolvers<void>();
    const wake = new RemoteWakeRegistry({
      probe: vi.fn(async () => false),
      wake: vi.fn(async () => true),
      waitUntilReady: vi.fn(async () => true),
      delay: async () => {
        settling.resolve();
        await resumed.promise;
      },
    });
    const write = vi.fn(async () => true);
    const session: WakeableSession = {
      id: 'buffered',
      remote: { hostId: 'host', host: '10.0.0.1', label: 'Host', wakeCommand: 'wake' },
      reattachRemote: vi.fn(async () => true),
      writeViaMux: write,
    };
    expect(await wake.handleInput(session, 'old\r', pass.valid)).toBe('buffered');
    await settling.promise;
    registry.claim('admin', B);
    resumed.resolve();
    expect(await wake.wake(session)).toBe(true);
    expect(write).not.toHaveBeenCalled();
    wake.stop();
  });
});
