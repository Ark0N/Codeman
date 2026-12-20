/**
 * @fileoverview Screen-detected turn completion & idle-prompt notifications for non-Claude CLIs.
 *
 * Companion to `web/screen-blocked.ts`. Claude Code natively posts `Stop` (`hook:stop`)
 * when a turn finishes and `Notification(idle_prompt)` (`hook:idle_prompt`) ~60s later
 * if the session is still waiting for user input. Every Codeman notification channel
 * (Web Push, webhooks, Discord bridge, Android SSE notifications, browser notifications,
 * tab alerts, and the Approvals Inbox) keys off those two hook events.
 *
 * Hook-less CLIs (Codex, Antigravity, Gemini, OpenCode, Pi, Grok, Copilot, jcode, OMP)
 * emit neither event — only `session:idle` — so finished turns never pushed anywhere.
 * Supervised-hook CLIs (DeepSeek Harness) emit `hook:stop` through `dsh-status-shim`,
 * but never `hook:idle_prompt` (which is what desktop browser notifications and yellow
 * tab alerts enable by default).
 *
 * This module bridges both gaps without altering hook-capable CLIs or wait semantics:
 * - `raiseScreenTurnComplete()`: for hook-less agent CLIs (`!hooksAvailableForMode()`),
 *   turns a genuine finished turn (`turnEnded === true`) into `hook:stop` broadcast +
 *   push/webhook/Discord/run-summary, suppressing alerts while `watching` background work.
 *   Does NOT resolve `sessionWaits.notifySignal(id, 'stop')`: `wait --until stop` stays
 *   strictly reserved for definitive hook-capable CLIs (matching PR #624's invariant).
 * - `scheduleScreenIdlePrompt()` / `cancelScreenIdlePrompt()`: for any non-`hooks: 'always'`
 *   agent CLI (including Codex, Antigravity, and DeepSeek Harness), schedules a 60s
 *   `hook:idle_prompt` alert after a real turn completes — cancelled immediately if the
 *   session resumes working, receives input, becomes blocked, or exits, and opened
 *   pre-acknowledged (no alert/push) if the session is `watching` background work.
 *
 * @dependencies approval-inbox, session-wait-registry, sse-events, cli-registry
 * @consumedby web/session-listener-wiring, web/routes/hook-event-routes
 * @module web/screen-turn-complete
 */

import { getCli } from '../config/cli-registry/registry.js';
import type { SessionMode } from '../types.js';
import { approvalInbox } from './approval-inbox.js';
import { hooksAvailableForMode, sessionHookOptions } from './session-wait-registry.js';
import { SseEvent } from './sse-events.js';

/** Marks a screen-inferred turn-complete or idle-prompt event. */
export const SCREEN_TURN_COMPLETE_SOURCE = 'screen';

/** Minimum gap between synthetic `hook:stop` alerts for one session (anti-flap guard). */
export const SCREEN_STOP_COOLDOWN_MS = 3_000;

/**
 * Delay after turn completion before raising `hook:idle_prompt` ("Waiting for Input"),
 * matching Claude Code's native 60-second `idle_prompt` notification cadence.
 */
export const SCREEN_IDLE_PROMPT_DELAY_MS = 60_000;

/** Structural session surface this module reads (keeps unit tests independent of `Session`). */
export interface ScreenTurnSession {
  id: string;
  name: string;
  mode: SessionMode;
  status?: string;
  watching?: string | null;
  screenBlocked?: boolean;
  keepAliveTurnActive?: boolean;
  isStopped?: boolean;
  deepSeekStatusReporting?: boolean;
  docker?: unknown;
  remote?: unknown;
  remoteHooksActive?: boolean;
}

/** Server channels used to deliver the same alert path as `hook-event-routes.ts`. */
export interface ScreenTurnDeps {
  broadcast(event: string, data: unknown): void;
  broadcastSessionStateDebounced(sessionId: string): void;
  sendPushNotifications(event: string, data: Record<string, unknown>): void;
  getRunSummaryTracker?(
    sessionId: string
  ): { recordHookEvent(event: string, data?: Record<string, unknown>): void } | undefined;
}

/** CLI-specific "finished responding" copy, built from registry data (never hardcoding Claude). */
export function screenTurnCompleteMessage(mode: SessionMode): string {
  return `${getCli(mode)?.label ?? mode} has finished responding`;
}

/** CLI-specific "idle and waiting for a prompt" copy, built from registry data. */
export function screenIdlePromptMessage(mode: SessionMode): string {
  return `${getCli(mode)?.label ?? mode} is idle and waiting for a prompt`;
}

/** Active 60s idle-prompt timers, keyed by sessionId. */
const idlePromptTimers = new Map<string, ReturnType<typeof setTimeout>>();

/** Last synthetic `hook:stop` timestamp per session, for anti-flap cooldown. */
const lastStopAtBySession = new Map<string, number>();

/** Whether this mode relies on Codeman (rather than native CLI hooks) for `idle_prompt`. */
export function needsScreenIdlePrompt(session: ScreenTurnSession): boolean {
  if (session.mode === 'shell') return false;
  // Local Claude fires its own native Notification(idle_prompt) hook.
  // Remote/Docker Claude without confirmed remote hooks still benefits from the fallback.
  if (getCli(session.mode)?.capabilities.hooks === 'always') {
    return !hooksAvailableForMode(session.mode, sessionHookOptions(session));
  }
  return true;
}

/**
 * Raise `hook:stop` ("Response Complete") for a hook-less agent CLI when a real turn ends.
 *
 * @returns true when a turn-completion event was emitted (including watching-acknowledged),
 *   false when skipped (hook-capable CLI, plain shell, keep-alive, blocked, or cooldown).
 */
export function raiseScreenTurnComplete(
  session: ScreenTurnSession,
  deps: ScreenTurnDeps,
  now: number = Date.now()
): boolean {
  if (session.mode === 'shell') return false;
  // Hooks win: Claude and supervised DeepSeek Harness deliver their own `hook:stop`.
  if (hooksAvailableForMode(session.mode, sessionHookOptions(session))) return false;
  if (session.keepAliveTurnActive || session.screenBlocked || session.isStopped) return false;

  const lastAt = lastStopAtBySession.get(session.id) ?? 0;
  if (now - lastAt < SCREEN_STOP_COOLDOWN_MS) return false;
  lastStopAtBySession.set(session.id, now);

  const message = screenTurnCompleteMessage(session.mode);
  const watching = typeof session.watching === 'string' && session.watching ? session.watching : null;
  const acknowledgedReason = watching ? `watching ${watching}` : undefined;
  const data = {
    source: SCREEN_TURN_COMPLETE_SOURCE,
    reason: message,
    message,
  };

  deps.broadcast(SseEvent.HookStop, {
    sessionId: session.id,
    timestamp: now,
    ...data,
    ...(acknowledgedReason && { acknowledgedReason }),
  });

  if (!acknowledgedReason) {
    deps.sendPushNotifications(SseEvent.HookStop, {
      sessionId: session.id,
      sessionName: session.name,
      ...data,
    });
    deps.getRunSummaryTracker?.(session.id)?.recordHookEvent('stop', data);
  }
  return true;
}

/**
 * Raise `hook:idle_prompt` ("Waiting for Input") once a finished turn has sat quiet.
 * Mirrors `hook-event-routes.ts` for `idle_prompt`: opens an Approvals Inbox `idle` item
 * (pre-acknowledged when `watching` background work), broadcasts `hook:idle_prompt`, and
 * sends push/webhook/Discord notifications when not acknowledged.
 */
export function raiseScreenIdlePrompt(
  session: ScreenTurnSession,
  deps: ScreenTurnDeps,
  now: number = Date.now()
): string | null {
  if (!needsScreenIdlePrompt(session)) return null;
  if (session.isStopped || session.keepAliveTurnActive || session.screenBlocked) return null;
  if (session.status && session.status !== 'idle') return null;

  const message = screenIdlePromptMessage(session.mode);
  const watching = typeof session.watching === 'string' && session.watching ? session.watching : null;
  const item = approvalInbox.notePrompt({
    sessionId: session.id,
    sessionName: session.name,
    kind: 'idle',
    message,
    answerInTerminal: true,
    watching,
  });

  const acknowledgedReason = item.acknowledgedReason;
  const data = {
    source: SCREEN_TURN_COMPLETE_SOURCE,
    message,
  };

  deps.broadcast(SseEvent.HookIdlePrompt, {
    sessionId: session.id,
    timestamp: now,
    ...data,
    approvalId: item.id,
    ...(acknowledgedReason && { acknowledgedReason }),
  });
  deps.broadcastSessionStateDebounced(session.id);

  if (!acknowledgedReason) {
    deps.sendPushNotifications(SseEvent.HookIdlePrompt, {
      sessionId: session.id,
      sessionName: session.name,
      ...data,
    });
    deps.getRunSummaryTracker?.(session.id)?.recordHookEvent('idle_prompt', data);
  }
  return item.id;
}

/**
 * Schedule the 60-second `hook:idle_prompt` notification after a real turn finishes.
 * Safe to call repeatedly: replaces any pending timer for the same session.
 */
export function scheduleScreenIdlePrompt(
  session: ScreenTurnSession,
  deps: ScreenTurnDeps,
  delayMs: number = SCREEN_IDLE_PROMPT_DELAY_MS
): void {
  cancelScreenIdlePrompt(session.id);
  if (!needsScreenIdlePrompt(session)) return;
  if (session.isStopped || session.keepAliveTurnActive || session.screenBlocked) return;
  // Do not arm an idle-prompt countdown while the CLI is watching its own background work.
  if (typeof session.watching === 'string' && session.watching) return;

  const timer = setTimeout(() => {
    idlePromptTimers.delete(session.id);
    raiseScreenIdlePrompt(session, deps);
  }, delayMs);
  timer.unref?.();
  idlePromptTimers.set(session.id, timer);
}

/** Cancel any pending `hook:idle_prompt` timer for `sessionId`. */
export function cancelScreenIdlePrompt(sessionId: string): void {
  const existing = idlePromptTimers.get(sessionId);
  if (existing) {
    clearTimeout(existing);
    idlePromptTimers.delete(sessionId);
  }
}

/** Drop all per-session state (timer + cooldown) when a session exits or detaches. */
export function clearScreenTurnState(sessionId: string): void {
  cancelScreenIdlePrompt(sessionId);
  lastStopAtBySession.delete(sessionId);
}
