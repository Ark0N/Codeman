/**
 * Turn-completion (`hook:stop`) and waiting-for-input (`hook:idle_prompt`) notifications
 * for non-Claude CLIs (Codex, Antigravity, DeepSeek Harness, etc.): `web/screen-turn-complete.ts`
 * and its wiring in `web/session-listener-wiring.ts`.
 */
import { describe, expect, it, vi, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import {
  raiseScreenTurnComplete,
  raiseScreenIdlePrompt,
  scheduleScreenIdlePrompt,
  cancelScreenIdlePrompt,
  clearScreenTurnState,
  screenTurnCompleteMessage,
  screenIdlePromptMessage,
  SCREEN_STOP_COOLDOWN_MS,
  SCREEN_IDLE_PROMPT_DELAY_MS,
  SCREEN_TURN_COMPLETE_SOURCE,
  type ScreenTurnSession,
} from '../src/web/screen-turn-complete.js';
import {
  createSessionListeners,
  attachSessionListeners,
  detachSessionListeners,
} from '../src/web/session-listener-wiring.js';
import { approvalInbox } from '../src/web/approval-inbox.js';
import { sessionWaits } from '../src/web/session-wait-registry.js';
import { SseEvent } from '../src/web/sse-events.js';
import type { SessionMode } from '../src/types.js';

describe('screen-turn-complete', () => {
  const SESSION_ID = 'screen-turn-complete-test';

  function makeSession(overrides: Partial<ScreenTurnSession> = {}): ScreenTurnSession {
    return {
      id: SESSION_ID,
      name: 'w22-orpg',
      mode: 'codex' as SessionMode,
      status: 'idle',
      watching: null,
      screenBlocked: false,
      keepAliveTurnActive: false,
      isStopped: false,
      ...overrides,
    };
  }

  function makeDeps() {
    const recordHookEvent = vi.fn();
    return {
      broadcast: vi.fn(),
      broadcastSessionStateDebounced: vi.fn(),
      sendPushNotifications: vi.fn(),
      getRunSummaryTracker: vi.fn(() => ({ recordHookEvent })),
      recordHookEvent,
    };
  }

  afterEach(() => {
    vi.useRealTimers();
    clearScreenTurnState(SESSION_ID);
    approvalInbox.resolveForSession(SESSION_ID, 'session_ended');
    sessionWaits.cancelAll(SESSION_ID);
  });

  it('emits hook:stop broadcast + push for Codex and Antigravity without resolving wait --until stop', async () => {
    for (const [mode, label] of [
      ['codex', 'Codex'],
      ['antigravity', 'Antigravity'],
    ] as const) {
      clearScreenTurnState(SESSION_ID);
      const deps = makeDeps();
      const session = makeSession({ mode });
      const stopWait = sessionWaits.waitForSignal(SESSION_ID, { until: ['stop'], timeoutMs: 20 });

      expect(raiseScreenTurnComplete(session, deps, 10_000)).toBe(true);
      // `wait --until stop` stays strictly reserved for definitive hook-capable CLIs.
      expect((await stopWait).timedOut).toBe(true);

      expect(deps.broadcast).toHaveBeenCalledWith(
        SseEvent.HookStop,
        expect.objectContaining({
          sessionId: SESSION_ID,
          source: SCREEN_TURN_COMPLETE_SOURCE,
          reason: `${label} has finished responding`,
          message: `${label} has finished responding`,
        })
      );
      expect(deps.sendPushNotifications).toHaveBeenCalledWith(
        SseEvent.HookStop,
        expect.objectContaining({
          sessionId: SESSION_ID,
          sessionName: 'w22-orpg',
          source: SCREEN_TURN_COMPLETE_SOURCE,
          message: screenTurnCompleteMessage(mode),
        })
      );
      expect(deps.recordHookEvent).toHaveBeenCalledWith('stop', expect.objectContaining({ source: 'screen' }));
    }
  });

  it('skips Claude, supervised DeepSeek Harness, plain shell, blocked dialogs, and keep-alive turns', () => {
    for (const overrides of [
      { mode: 'claude' as SessionMode },
      { mode: 'deepseek' as SessionMode, deepSeekStatusReporting: true },
      { mode: 'shell' as SessionMode },
      { screenBlocked: true },
      { keepAliveTurnActive: true },
      { isStopped: true },
    ]) {
      clearScreenTurnState(SESSION_ID);
      const deps = makeDeps();
      expect(raiseScreenTurnComplete(makeSession(overrides), deps, 20_000)).toBe(false);
      expect(deps.broadcast).not.toHaveBeenCalled();
      expect(deps.sendPushNotifications).not.toHaveBeenCalled();
    }
  });

  it('suppresses push and marks acknowledgedReason when the CLI is watching background work', () => {
    const deps = makeDeps();
    const session = makeSession({ mode: 'antigravity', watching: 'build.py running' });

    expect(raiseScreenTurnComplete(session, deps, 30_000)).toBe(true);
    expect(deps.broadcast).toHaveBeenCalledWith(
      SseEvent.HookStop,
      expect.objectContaining({
        sessionId: SESSION_ID,
        acknowledgedReason: 'watching build.py running',
      })
    );
    expect(deps.sendPushNotifications).not.toHaveBeenCalled();
  });

  it('enforces anti-flap cooldown on rapid consecutive synthetic stops', () => {
    const deps = makeDeps();
    const session = makeSession({ mode: 'codex' });

    expect(raiseScreenTurnComplete(session, deps, 100_000)).toBe(true);
    expect(raiseScreenTurnComplete(session, deps, 100_000 + SCREEN_STOP_COOLDOWN_MS - 1)).toBe(false);
    expect(raiseScreenTurnComplete(session, deps, 100_000 + SCREEN_STOP_COOLDOWN_MS)).toBe(true);
    expect(deps.sendPushNotifications).toHaveBeenCalledTimes(2);
  });

  it('schedules a 60s hook:idle_prompt alert for Codex, Antigravity, and DeepSeek Harness, cancelled on work', () => {
    vi.useFakeTimers();
    for (const mode of ['codex', 'antigravity', 'deepseek'] as const) {
      clearScreenTurnState(SESSION_ID);
      approvalInbox.resolveForSession(SESSION_ID, 'session_ended');
      const deps = makeDeps();
      const session = makeSession({ mode });

      scheduleScreenIdlePrompt(session, deps);
      vi.advanceTimersByTime(SCREEN_IDLE_PROMPT_DELAY_MS - 1);
      expect(deps.sendPushNotifications).not.toHaveBeenCalled();

      vi.advanceTimersByTime(1);
      expect(deps.broadcast).toHaveBeenCalledWith(
        SseEvent.HookIdlePrompt,
        expect.objectContaining({
          sessionId: SESSION_ID,
          source: SCREEN_TURN_COMPLETE_SOURCE,
          message: screenIdlePromptMessage(mode),
        })
      );
      expect(deps.sendPushNotifications).toHaveBeenCalledWith(
        SseEvent.HookIdlePrompt,
        expect.objectContaining({
          sessionId: SESSION_ID,
          message: screenIdlePromptMessage(mode),
        })
      );
      expect(approvalInbox.getForSession(SESSION_ID)?.kind).toBe('idle');
    }

    // Cancelled before 60s -> nothing fires.
    clearScreenTurnState(SESSION_ID);
    const deps = makeDeps();
    scheduleScreenIdlePrompt(makeSession({ mode: 'codex' }), deps);
    cancelScreenIdlePrompt(SESSION_ID);
    vi.advanceTimersByTime(SCREEN_IDLE_PROMPT_DELAY_MS * 2);
    expect(deps.sendPushNotifications).not.toHaveBeenCalled();
  });

  it('does not raise idle_prompt for local Claude or when watching background work', () => {
    const deps = makeDeps();
    expect(raiseScreenIdlePrompt(makeSession({ mode: 'claude' }), deps)).toBeNull();
    expect(deps.sendPushNotifications).not.toHaveBeenCalled();

    const watchingDeps = makeDeps();
    const itemId = raiseScreenIdlePrompt(
      makeSession({ mode: 'codex', watching: '1 background terminal' }),
      watchingDeps
    );
    expect(itemId).not.toBeNull();
    expect(watchingDeps.broadcast).toHaveBeenCalledWith(
      SseEvent.HookIdlePrompt,
      expect.objectContaining({ acknowledgedReason: 'watching 1 background terminal' })
    );
    expect(watchingDeps.sendPushNotifications).not.toHaveBeenCalled();
  });

  it('wires idle({ turnEnded }) and watchingChanged completion through createSessionListeners', () => {
    vi.useFakeTimers();
    const emitter = Object.assign(new EventEmitter(), {
      id: SESSION_ID,
      name: 'w1-codex',
      mode: 'codex' as SessionMode,
      status: 'idle',
      watching: null as string | null,
      screenBlocked: false,
      keepAliveTurnActive: false,
      inputTokens: 0,
      outputTokens: 0,
      nameSource: 'user',
    });
    const deps = {
      broadcast: vi.fn(),
      batchTerminalData: vi.fn(),
      batchTaskUpdate: vi.fn(),
      broadcastSessionStateDebounced: vi.fn(),
      sendPushNotifications: vi.fn(),
      persistSessionState: vi.fn(),
      getSessionStateWithRespawn: vi.fn(() => ({})),
      getRunSummaryTracker: vi.fn(() => undefined),
      stopTranscriptWatcher: vi.fn(),
      cleanupSessionBatches: vi.fn(),
      cancelPersistDebounce: vi.fn(),
      removeRunSummaryTracker: vi.fn(),
      removeSessionListenerRefs: vi.fn(),
      cleanupRespawnOnExit: vi.fn(),
      getStore: vi.fn(),
      registerAttachment: vi.fn(),
      updateSessionName: vi.fn(),
      isAutoNameEnabled: vi.fn(async () => false),
    };
    const refs = createSessionListeners(emitter as never, deps as never);
    attachSessionListeners(emitter as never, refs);

    try {
      // Launch settle (`turnEnded: false`) must NOT notify.
      emitter.emit('idle', { turnEnded: false });
      expect(deps.sendPushNotifications).not.toHaveBeenCalled();

      // Turn ends while watching a background terminal -> push suppressed.
      emitter.watching = '1 background terminal';
      emitter.emit('idle', { turnEnded: true });
      expect(deps.sendPushNotifications).not.toHaveBeenCalled();

      // Background terminal finishes while still idle -> notifies once!
      vi.advanceTimersByTime(SCREEN_STOP_COOLDOWN_MS + 100);
      emitter.watching = null;
      emitter.emit('watchingChanged');
      expect(deps.sendPushNotifications).toHaveBeenCalledWith(
        SseEvent.HookStop,
        expect.objectContaining({ sessionId: SESSION_ID, message: 'Codex has finished responding' })
      );

      // 60s later while still idle -> raises Waiting for Input.
      vi.advanceTimersByTime(SCREEN_IDLE_PROMPT_DELAY_MS);
      expect(deps.sendPushNotifications).toHaveBeenCalledWith(
        SseEvent.HookIdlePrompt,
        expect.objectContaining({ sessionId: SESSION_ID, message: 'Codex is idle and waiting for a prompt' })
      );
    } finally {
      detachSessionListeners(emitter as never, refs);
    }
  });
});
