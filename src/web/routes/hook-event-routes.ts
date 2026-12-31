/**
 * @fileoverview Hook event route.
 * Receives Claude Code hook events and broadcasts to SSE clients.
 * This endpoint bypasses auth (Claude Code hooks curl from localhost).
 * Prompt events (permission_prompt / elicitation_dialog / idle_prompt) also
 * open Approvals Inbox items; stop and the elicitation-closed events clear
 * them (see web/approval-inbox.ts and docs/approvals-inbox-plan.md).
 */

import { FastifyInstance } from 'fastify';
import { ApiErrorCode, createErrorResponse } from '../../types.js';
import { HookEventSchema } from '../schemas.js';
import { sanitizeHookData, parseBody } from '../route-helpers.js';
import { noteClaudeConversationReport, takeConversationMove } from '../claude-conversation-report.js';
import {
  sessionWaits,
  hooksAvailableForMode,
  approvalHookAvailableForMode,
  sessionHookOptions,
} from '../session-wait-registry.js';
import { getCli } from '../../config/cli-registry/registry.js';
import { approvalInbox, type ApprovalKind } from '../approval-inbox.js';
import {
  cancelScreenIdlePrompt,
  scheduleScreenIdlePrompt,
  screenTurnCompleteMessage,
} from '../screen-turn-complete.js';
import type { SessionPort, EventPort, RespawnPort, ConfigPort, InfraPort } from '../ports/index.js';

/**
 * The only events an approval-only hook module (`capabilities.approvalHookFile`, omp)
 * sends: a dialog opened, and a dialog closed. Anything else claimed for such a session
 * (`stop`, `idle_prompt`) is a signal it can never legitimately emit, so it is dropped
 * like any other mode-gated forgery.
 */
const APPROVAL_HOOK_EVENTS = new Set(['permission_prompt', 'elicitation_complete']);

/** Hook events that open an Approvals Inbox item. */
const APPROVAL_KIND_BY_EVENT: Record<string, ApprovalKind> = {
  permission_prompt: 'permission',
  elicitation_dialog: 'question',
  idle_prompt: 'idle',
};

/**
 * Hook events that close a session's pending item without an inbox answer.
 *
 * `agent_working` is here because it is the DeepSeek status bridge's report that
 * a turn STARTED, and a harness turn cannot be running while one of its own
 * modal approvals is on screen — so the agent moving means the dialog was
 * answered, in the terminal, by the user. That is the same conclusion the claude
 * path reaches through pane capture, which cannot help here because its frame
 * parser is Claude-dialog-shaped.
 */
const APPROVAL_RESOLVING_EVENTS = new Set(['stop', 'elicitation_complete', 'elicitation_response', 'agent_working']);

/**
 * Last DeepSeek status-bridge sequence number seen per session.
 *
 * The Herdr contract the dsh TUI speaks stamps every report with `--seq <n>`
 * and RETRIES failed deliveries with backoff — so a stale report can land
 * AFTER a newer one, and applying it in arrival order resolves an approval
 * with a retried `working` while the harness sits blocked, or releases a wait
 * with a retried `idle` mid-turn. A report whose seq is not newer than the
 * last accepted one is dropped, but only inside a short window: the TUI's
 * retry backoff is seconds, so a LOWER seq arriving after the window is a
 * restarted TUI's fresh numbering (same pane, new generation), not a stale
 * retry, and must be accepted. Insertion-order eviction bounds the map.
 */
const dshSeqBySession = new Map<string, { seq: number; at: number }>();
const DSH_SEQ_STALE_WINDOW_MS = 60_000;
const DSH_SEQ_MAX_SESSIONS = 500;
/** Sessions where a supervised-hook CLI (dsh) reported `agent_working`, distinguishing a real turn end from launch idle. */
const supervisedWorkedSessions = new Set<string>();

export function registerHookEventRoutes(
  app: FastifyInstance,
  ctx: SessionPort & EventPort & RespawnPort & ConfigPort & InfraPort
): void {
  app.post('/api/hook-event', async (req) => {
    const { event, sessionId, data } = parseBody(HookEventSchema, req.body);
    if (!ctx.sessions.has(sessionId)) {
      return createErrorResponse(ApiErrorCode.NOT_FOUND, 'Session not found');
    }

    // DeepSeek status-bridge ordering: drop a stale retried report (see
    // dshSeqBySession above). Success rather than an error, so the shim exits 0
    // and the TUI does not keep retrying a report that will stay stale.
    if (data && data.source === 'dsh-status-shim' && typeof data.seq === 'number') {
      const last = dshSeqBySession.get(sessionId);
      const now = Date.now();
      if (last && data.seq <= last.seq && now - last.at < DSH_SEQ_STALE_WINDOW_MS) {
        return {};
      }
      if (!dshSeqBySession.has(sessionId) && dshSeqBySession.size >= DSH_SEQ_MAX_SESSIONS) {
        const oldest = dshSeqBySession.keys().next().value;
        if (oldest !== undefined) dshSeqBySession.delete(oldest);
      }
      dshSeqBySession.set(sessionId, { seq: data.seq, at: now });
    }

    // Wake anything blocked on `GET /api/sessions/:id/wait`. Hooks are the only
    // DEFINITIVE signals Codeman gets (`idle` is inferred from output stabilization
    // and can flap mid-turn), so these two are what an orchestrating agent should
    // wait on.
    //
    // Gated on the session's MODE, matching `resolveWaitSignals` on the read side.
    // Without it the guard is one-sided: a caller cannot ASK for `stop` on a shell or
    // codex session, but this endpoint would happily deliver one for it. Hook events
    // carry no identity beyond a per-instance secret shared by every case, so this is
    // also the cheap half of the forgery surface — a `stop` claimed for a session that
    // could never legitimately emit one is now dropped instead of steering another
    // agent's control flow.
    const waitSession = ctx.sessions.get(sessionId);
    // An approval-only session (omp) reports dialogs and nothing else, so it reaches the
    // `blocked` half of the gate and never the `stop` half.
    const approvalOnly =
      !!waitSession &&
      !hooksAvailableForMode(waitSession.mode, sessionHookOptions(waitSession)) &&
      approvalHookAvailableForMode(waitSession.mode, sessionHookOptions(waitSession)) &&
      APPROVAL_HOOK_EVENTS.has(event);
    if (waitSession && hooksAvailableForMode(waitSession.mode, sessionHookOptions(waitSession))) {
      if (event === 'stop') {
        sessionWaits.notifySignal(sessionId, 'stop');
      } else if (event === 'permission_prompt' || event === 'elicitation_dialog') {
        sessionWaits.notifySignal(sessionId, 'blocked');
      }
    } else if (approvalOnly && event === 'permission_prompt') {
      sessionWaits.notifySignal(sessionId, 'blocked');
    }

    // Signal the respawn controller based on hook event type
    const controller = ctx.respawnControllers.get(sessionId);
    if (controller) {
      if (event === 'elicitation_dialog') {
        // Block auto-accept for question prompts
        controller.signalElicitation();
      } else if (event === 'stop') {
        // DEFINITIVE idle signal - Claude finished responding
        controller.signalStopHook();
      } else if (event === 'idle_prompt') {
        // DEFINITIVE idle signal - Claude has been idle for 60+ seconds
        controller.signalIdlePrompt();
      }
    }

    // Follow the conversation the pane reports (transcript watcher, conversation id, persistence).
    // The statusline exporter reports the same two fields (status-telemetry-routes.ts).
    noteClaudeConversationReport(ctx, sessionId, data);
    // Whether the conversation moved since the previous prompt. The statusline can adopt a `/clear`
    // successor before this hook arrives, so this hook's own report may show no change.
    const conversationMoved = event === 'prompt_submitted' && takeConversationMove(ctx.sessions.get(sessionId));
    if (event === 'prompt_submitted' && data && typeof data.session_id === 'string' && data.session_id) {
      // Repairs `lastSubmitAt` for a pane driven straight from tmux: it was
      // bumped only by input that flowed through Codeman's own write path, so
      // it read 0 forever for those panes and every consumer of "when did this
      // pane last submit" silently degraded.
      // The prompt text tells a person's prompt from the keep-alive's (prompt-cache-keepwarm.ts).
      ctx.sessions.get(sessionId)?.markPromptSubmitted(typeof data.prompt === 'string' ? data.prompt : undefined);
    }

    // Sanitize forwarded data: only include known safe fields, limit size
    const safeData = sanitizeHookData(data);
    const session = ctx.sessions.get(sessionId);
    const sessionName = session?.name ?? sessionId.slice(0, 8);
    const isSupervisedHookCli = !!session && getCli(session.mode)?.capabilities.hooks === 'supervised';

    if (event === 'agent_working' || event === 'permission_prompt' || event === 'elicitation_dialog') {
      cancelScreenIdlePrompt(sessionId);
      if (event === 'agent_working' && isSupervisedHookCli) {
        if (!supervisedWorkedSessions.has(sessionId) && supervisedWorkedSessions.size >= DSH_SEQ_MAX_SESSIONS) {
          const oldest = supervisedWorkedSessions.values().next().value;
          if (oldest !== undefined) supervisedWorkedSessions.delete(oldest);
        }
        supervisedWorkedSessions.add(sessionId);
      }
    }

    // Supervised-hook CLIs (DeepSeek Harness) send `stop` without a message/reason string;
    // fill a CLI-accurate fallback so notifications never say "Claude has finished responding".
    if (event === 'stop' && isSupervisedHookCli && session) {
      const cliMsg = screenTurnCompleteMessage(session.mode);
      if (typeof safeData.message !== 'string' || !safeData.message) safeData.message = cliMsg;
      if (typeof safeData.reason !== 'string' || !safeData.reason) safeData.reason = cliMsg;
    }

    // Approvals Inbox: prompt events open an item, dialog-closed/stop events
    // clear it. Mode-gated like the wait signals above (hook events carry no
    // identity beyond the shared per-instance secret, so a prompt claimed for a
    // session that can never show one must not create an answerable item).
    let approvalId: string | undefined;
    // Set when the item opened ALREADY acknowledged, which today means the session is
    // watching work it started itself. It rides the broadcast so a live page declines to
    // arm the alert (a reloading page learns the same thing from `acknowledgedAt` when it
    // seeds from /api/approvals), and it suppresses the push: an alert nobody can answer
    // is worth even less on a phone than in a tab.
    let acknowledgedReason: string | undefined;
    // A turn Codeman started itself (the prompt-cache keep-alive, prompt-cache-keepwarm.ts)
    // ends with the same stop hook and idle prompt as a real one. Both open pre-acknowledged,
    // so no tab, toast or push asks a person to look at a session that wants nothing from them.
    const keepAliveReason =
      session?.keepAliveTurnActive && (event === 'stop' || event === 'idle_prompt') ? 'cache keep-alive' : undefined;
    const approvalKind = APPROVAL_KIND_BY_EVENT[event];
    // Only a human spends an idle alert, so a keep-alive turn leaves a pending idle item exactly
    // as it found it: its stop does not resolve it, and its idle prompt does not replace it (a
    // replacement would forget the item was unseen, or that a person had seen it). With no idle
    // item pending, the keep-alive's idle prompt opens a pre-acknowledged one.
    const keepsPendingIdle = keepAliveReason !== undefined && approvalInbox.getForSession(sessionId)?.kind === 'idle';
    if (session && (hooksAvailableForMode(session.mode, sessionHookOptions(session)) || approvalOnly)) {
      if (approvalKind === 'idle' && keepsPendingIdle) {
        // Left in place: no new item, and the broadcast below carries the keep-alive reason.
      } else if (approvalKind) {
        const toolInput =
          safeData.tool_input && typeof safeData.tool_input === 'object'
            ? (safeData.tool_input as Record<string, unknown>)
            : undefined;
        const toolSummary = toolInput
          ? [toolInput.command, toolInput.file_path, toolInput.description].find((v) => typeof v === 'string')
          : undefined;
        // Visible tmux frame first (it IS the dialog); raw byte-buffer tail as
        // the fallback for direct-PTY sessions and the no-op test mux.
        const readFrame = (): string | null => {
          const muxName = session.muxName;
          const frame = muxName ? (ctx.mux.capturePaneBuffer?.(muxName) ?? null) : null;
          return frame ?? session.terminalBuffer.slice(-8192) ?? null;
        };
        const item = approvalInbox.notePrompt({
          sessionId,
          sessionName,
          kind: approvalKind,
          toolName: typeof safeData.tool_name === 'string' ? safeData.tool_name : undefined,
          toolSummary: typeof toolSummary === 'string' ? toolSummary : undefined,
          message: typeof safeData.message === 'string' ? safeData.message : undefined,
          cwd: typeof safeData.cwd === 'string' ? safeData.cwd : undefined,
          // Supervised-hook CLIs (DeepSeek Harness) and approval-only hook modules (omp):
          // dialog keystrokes are unverifiable (the inbox's re-capture parses Claude's
          // numbered dialog only, and omp's composer keeps taking typing while its prompt
          // is docked, so a `1` would land there), so the item is an alert — answer in
          // the terminal. Capability-gated, not by mode id.
          answerInTerminal: getCli(session.mode)?.capabilities.hooks === 'supervised' || approvalOnly,
          // What the pane says is still running in the background. An idle prompt from a
          // session that is watching its own work opens acknowledged, so it never arms an
          // alert nobody can answer; notePrompt() carries the whole reasoning.
          watching: session.watching,
          preAcknowledged: keepAliveReason,
          // An approval-only module (omp) clears its own item with `elicitation_complete`,
          // so its frame is taken ONCE, as the card's context, and never read again, like
          // an item raised from the screen (web/screen-blocked.ts). The inbox's re-read is
          // shaped for Claude's numbered dialog: omp's has no numbered rows, but an agent's
          // plan above it does, so the list was parsed as the item's options, and once it
          // scrolled out of the frame the item was resolved as answered in the terminal
          // while omp still waited.
          ...(approvalOnly ? { context: readFrame() ?? undefined } : { capture: readFrame }),
        });
        approvalId = item.id;
        acknowledgedReason = item.acknowledgedReason;
      } else if (APPROVAL_RESOLVING_EVENTS.has(event) && !keepsPendingIdle) {
        approvalInbox.resolveForSession(sessionId, 'resolved_in_terminal');
      }
    }

    acknowledgedReason ??= keepAliveReason;
    // Never push/alert on `stop` while a hook-capable CLI (e.g. Claude) is watching its
    // own background work: only a pure-idle turn completion should alert the user.
    if (event === 'stop' && !acknowledgedReason && typeof session?.watching === 'string' && session.watching) {
      acknowledgedReason = `watching ${session.watching}`;
    }
    // The keep-alive turn's own idle prompt is the last thing it sends, so the window ends here
    // rather than on a fixed clock that a slow turn could outlast.
    if (keepAliveReason && event === 'idle_prompt') session?.endKeepAliveTurn();

    ctx.broadcast(`hook:${event}`, {
      sessionId,
      timestamp: Date.now(),
      ...safeData,
      ...(approvalId && { approvalId }),
      ...(acknowledgedReason && { acknowledgedReason }),
    });
    // Full state ride-along, same shape as the working/idle handlers: the home
    // screens rank the blocked group on lastActivityAt, and without this a
    // permission prompt raised after page load kept ranking by whatever stamp
    // the browser loaded with. Debounced, so a hook burst costs one broadcast.
    ctx.broadcastSessionStateDebounced(sessionId);

    // Send push notifications for hook events. Push Approve/Deny actions ride
    // on approvalId, and the answer route refuses keystrokes for dsh dialogs
    // (third-party TUI, unmeasured contract) — so a dsh push stays a plain
    // notification instead of offering buttons whose answer would be refused.
    // Nothing to push for a prompt that opened acknowledged: the agent is waiting for its
    // own monitor or backgrounded shell, and a phone buzzing about it is the same false
    // alarm as the tab alert, delivered where it is hardest to ignore.
    if (!acknowledgedReason) {
      ctx.sendPushNotifications(`hook:${event}`, {
        sessionId,
        sessionName,
        ...safeData,
        // Supervised-hook CLIs and approval-only modules answer in the terminal: omit
        // approvalId so push cannot offer Approve/Deny that the answer route would refuse.
        ...(approvalId &&
          session &&
          getCli(session.mode)?.capabilities.hooks !== 'supervised' &&
          !approvalOnly && { approvalId }),
      });
    }

    // Supervised-hook CLIs (DeepSeek Harness) emit `stop` when a turn ends, never `idle_prompt`.
    // Arm the same 60s `idle_prompt` countdown Claude fires natively once a real turn finishes.
    if (event === 'stop' && isSupervisedHookCli && session && !acknowledgedReason) {
      const hadRealTurn = supervisedWorkedSessions.delete(sessionId) || (session.lastSubmitAt ?? 0) > 0;
      if (hadRealTurn) {
        scheduleScreenIdlePrompt(session, ctx);
      }
    }

    // Track in run summary. `prompt_submitted` fires on EVERY prompt of every
    // Claude pane; only the ones where the conversation actually moved (a /clear
    // successor) carry information, and recording the rest would push a row into
    // the Summary timeline and /api/search per turn and evict useful rows from
    // the 1000-event FIFO (#367 merge-time fix). A keep-alive turn's stop and idle prompt are
    // left out too: the summary files a `stop` as a warning, which the Away digest lists under
    // Needs Attention, and that turn is Codeman's own, not the agent's.
    const summaryTracker = ctx.runSummaryTrackers.get(sessionId);
    if (summaryTracker && !keepAliveReason && (event !== 'prompt_submitted' || conversationMoved)) {
      summaryTracker.recordHookEvent(event, safeData);
    }

    return {};
  });
}
