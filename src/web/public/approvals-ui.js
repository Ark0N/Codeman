/**
 * @fileoverview Approvals Inbox UI: cross-session queue of prompts waiting on a human.
 *
 * The bell, drawer, overview strips and inline Chat answers use the opt-in
 * `approvalsInboxEnabled` setting (synced, default OFF). Pending tab alerts
 * are seeded regardless of the setting. When on, the bell renders while items are pending
 * (count badge), opening a right-side drawer of approval cards; pending items
 * are seeded from `GET /api/approvals` on init/reconnect (so tab alerts
 * survive a reload) and answered in place via `POST /api/approvals/:id/answer`. Cards render
 * buttons from the server-parsed dialog options, an Open session link for
 * terminal-only dialogs, or a text prompt for idle items.
 * Backend: src/web/approval-inbox.ts, design: docs/approvals-inbox-plan.md.
 *
 * @mixin Extends CodemanApp.prototype via Object.assign
 * @dependency app.js (CodemanApp class, this.approvals, setPendingHook/clearPendingHooks, selectSession)
 * @dependency constants.js (escapeHtml)
 * @dependency api-client.js at runtime (this._apiJson; loads later but is only called after init)
 * @loadorder 11.6 of 17, after ultracode-panel.js, before admin-ui.js
 */

/** Map an approval kind to the pendingHooks entry that drives tab alerts. */
function approvalKindToHook(kind) {
  return kind === 'permission' ? 'permission_prompt' : kind === 'question' ? 'elicitation_dialog' : 'idle_prompt';
}

const APPROVAL_CHECKBOX = /(?:^|\s)(?:\[\s*[x\u2713\u2714]?\s*\]|[\u2610-\u2612])(?=\s|$)/gi;
const APPROVAL_EDITOR_CHOICE =
  /^(?:type something(?: else)?|chat about this|tell claude what to change(?: and auto-accept edits)?|(?:enter|type|write|provide) (?:your (?:own )?|a (?:custom )?)(?:answer|response|text)(?: here)?|free[- ](?:form|text)(?: answer| response)?|other\s*\(please specify\))(?:\s*\([^)]*\))?[.!:\u2026]*$/i;
const APPROVAL_NUMBERED_ROW = /^(\d)[.)]\s+(.+)$/;
const APPROVAL_MENU_CURSOR = /^\u276f\s*/;
const APPROVAL_DIVIDER = /^[\u2500-\u2501]{3,}$/;
const APPROVAL_PERMISSION_CHOICE = /^(yes|no)\b/i;
const APPROVAL_WIZARD_PROGRESS = /^(?:(?:question|step)\s+\d+(?:\s+of\s+\d+)?|\[?\d+\s*(?:\/|of)\s*\d+\]?)$/i;
const APPROVAL_WIZARD_SUBMIT = /^(?:submit(?: (?:your )?answers?)?|review your answers)[.!:]?$/i;
const APPROVAL_TOGGLE_FOOTER = /(?:^|\s*\u00b7\s*)space(?:bar)? to (?:toggle|select)\b/i;
const APPROVAL_PLAN_EDITOR_HINT = /^shift\+tab to approve with this feedback$/i;
const APPROVAL_QUESTION_EDITOR_HINT = /(?:^|\s*\u00b7\s*)enter to submit\s*\u00b7\s*ctrl\+g to edit\b/i;
const APPROVAL_ASK_TAB = /^ask(?:\s+\u00b7\s+|\s{2,})\S/i;
const APPROVAL_WIZARD_TAB = /^ask\s{2,}.+\s{2,}submit$/i;
const APPROVAL_WIZARD_NAV =
  /^(?:\u2190.+\u2192|(?:enter to select\s*\u00b7\s*)?tab(?:\s*\/\s*arrow keys)? to (?:navigate|switch)\b)|(?:^|\s*\u00b7\s*)\u2190\/\u2192 to switch\b/i;
const APPROVAL_NOTIFICATION_MESSAGE = /^Claude needs your permission[.!]?$/i;

Object.assign(CodemanApp.prototype, {
  /** Synced setting, default OFF, opt-in via App Settings → Panels. */
  approvalsInboxEnabled() {
    return this.loadAppSettingsFromStorage().approvalsInboxEnabled === true;
  },

  /** The session's dialog for approval surfaces. Idle prompts take ordinary input. */
  _approvalDialogForSession(sessionId) {
    if (!this.approvals?.size || !this.approvalsInboxEnabled()) return null;
    for (const item of this.approvals.values()) {
      if (item.sessionId === sessionId && (item.kind === 'permission' || item.kind === 'question')) return item;
    }
    return null;
  },

  /** Claude's Notification hook calls both permissions and questions permission_prompt. */
  _classifyApprovalDialog(approval) {
    const terminal = { type: 'terminal', options: [] };
    if (approval.answerInTerminal) return terminal;

    const choices = approval.options || [];
    const labels = choices.map((option) => option.label.trim());
    const genericNotice = APPROVAL_NOTIFICATION_MESSAGE.test(approval.message?.trim() || '');
    if (!choices.length && (approval.kind === 'question' || genericNotice)) return terminal;

    const rows = (approval.context || '')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    // Locate the pane menu from the server's parsed choices. Internal dividers (for
    // example before "Chat about this") are part of the menu.
    const choiceIndex = (option) =>
      option
        ? rows.findLastIndex((row) => {
            const match = row.replace(APPROVAL_MENU_CURSOR, '').match(APPROVAL_NUMBERED_ROW);
            return match && Number(match[1]) === option.n && match[2].startsWith(option.label.trim());
          })
        : -1;
    const firstChoice = choiceIndex(choices[0]);
    const lastChoice = choiceIndex(choices.at(-1));
    const beforeChoices = rows.slice(0, firstChoice < 0 ? rows.length : firstChoice);
    const divider = beforeChoices.findLastIndex((row) => APPROVAL_DIVIDER.test(row));
    const tabIndex =
      divider >= 0
        ? divider + 1
        : beforeChoices.findLastIndex((row) => row.search(APPROVAL_CHECKBOX) === 0 || APPROVAL_ASK_TAB.test(row));
    const tabHeader = beforeChoices[Math.max(tabIndex, 0)] || '';
    const afterChoices = lastChoice >= firstChoice && lastChoice >= 0 ? rows.slice(lastChoice + 1) : rows.slice(-1);
    const footerDivider = afterChoices.findIndex((row) => APPROVAL_DIVIDER.test(row));
    const footer = footerDivider < 0 ? afterChoices : afterChoices.slice(0, footerDivider);
    // The last plan choice displays the typed feedback in place of its placeholder.
    const planEditor =
      lastChoice >= 0 && footer.some((row) => APPROVAL_PLAN_EDITOR_HINT.test(row)) ? choices.at(-1) : null;
    const boxedTab = tabHeader.search(APPROVAL_CHECKBOX) === 0;
    const questionTab = boxedTab || APPROVAL_ASK_TAB.test(tabHeader);
    // Digits are typed into an editor that already has focus instead of
    // selecting a numbered choice.
    if (
      (planEditor && APPROVAL_MENU_CURSOR.test(rows[lastChoice])) ||
      (questionTab && footer.some((row) => APPROVAL_QUESTION_EDITOR_HINT.test(row)))
    ) {
      return terminal;
    }
    const options = choices.filter((option, i) => option !== planEditor && !APPROVAL_EDITOR_CHOICE.test(labels[i]));
    if (choices.length && !options.length) return terminal;

    // A single boxed tab labels an AskUserQuestion prompt, while checkbox
    // choices and toggle instructions identify a multi-select.
    if (
      labels.some((label) => label.search(APPROVAL_CHECKBOX) === 0) ||
      footer.some((row) => APPROVAL_TOGGLE_FOOTER.test(row))
    ) {
      return terminal;
    }
    const question = approval.kind === 'question' || questionTab;
    if (question && !options.length) return terminal;
    const yesNo = options.map((option) => option.label.trim().match(APPROVAL_PERMISSION_CHOICE)?.[1].toLowerCase());
    if (!question && yesNo.every(Boolean) && yesNo.includes('yes') && yesNo.includes('no')) {
      return { type: 'permission', options };
    }

    // Only the leading tab/heading, menu labels and trailing instructions can
    // identify a wizard. Plan text, command output and option descriptions can
    // contain the same words as the controls.
    if (
      (boxedTab && tabHeader.match(APPROVAL_CHECKBOX).length > 1) ||
      APPROVAL_WIZARD_PROGRESS.test(tabHeader) ||
      APPROVAL_WIZARD_NAV.test(tabHeader) ||
      APPROVAL_WIZARD_TAB.test(tabHeader) ||
      [...labels, ...footer].some(
        (row) => APPROVAL_WIZARD_PROGRESS.test(row) || APPROVAL_WIZARD_SUBMIT.test(row) || APPROVAL_WIZARD_NAV.test(row)
      )
    ) {
      return terminal;
    }

    const permissionChoices = labels.some((label) => /^(?:yes|allow|deny)\b/i.test(label));
    const type =
      question || (genericNotice && !permissionChoices && tabHeader.endsWith('?')) ? 'question' : 'permission';
    return { type, options };
  },

  _approvalAnswerInFlightForSession(sessionId) {
    if (!this._approvalAnswersInFlight || !sessionId) return false;
    for (const pendingSessionId of this._approvalAnswersInFlight.values()) {
      if (pendingSessionId === sessionId) return true;
    }
    return false;
  },

  /**
   * Seed pending approvals from the server. Called from handleInit, i.e. on
   * every page load AND SSE reconnect; this is what makes pending alerts
   * survive a reload (pre-inbox they lived only in SSE-transient memory).
   */
  async seedApprovals() {
    if (!this.approvals) this.approvals = new Map();
    this.approvals.clear();
    // ⚠ Fetch and re-arm the tab-alert state machine REGARDLESS of the inbox
    // setting. The server-side approval store runs unconditionally (only the
    // inbox SURFACES are opt-in), and the red/yellow tab alert predates the
    // inbox: gating the seed on the setting meant that with the inbox off, a
    // reload landed with every alert store empty while a permission dialog sat
    // blocking a session (owner report 2026-08-15: rail said NEEDS YOU from
    // the live SSE event, the reloaded-elsewhere tab showed a plain green
    // dot). Only populating `this.approvals` (bell/drawer/answer strips) stays
    // behind the setting.
    const data = await this._apiJson('/api/approvals');
    const inboxOn = this.approvalsInboxEnabled();
    this._approvalsSeededWhileDisabled = !inboxOn;
    for (const item of (data && data.approvals) || []) {
      if (inboxOn) this.approvals.set(item.id, item);
      // ⚠ Skip items a human already looked at (`acknowledgedAt`, set by
      // markIdleAlertSeen → POST .../viewed). Re-arming those is exactly the
      // bug this flag exists for: clicking a yellow tab cleared the alert in
      // this tab's memory only, so the next reload seeded it right back.
      if (item.acknowledgedAt) continue;
      // Re-arm the tab alert state machine (idempotent set-add).
      this.setPendingHook(item.sessionId, approvalKindToHook(item.kind));
    }
    this.renderApprovals();
  },

  // ─── SSE handlers ────────────────────────────────────────────

  _onApprovalPending(item) {
    if (!item || !item.id) return;
    if (!this.approvals) this.approvals = new Map();
    // One active item per session (server invariant): drop any stale sibling.
    for (const [id, existing] of this.approvals) {
      if (existing.sessionId === item.sessionId) this.approvals.delete(id);
    }
    this.approvals.set(item.id, item);
    this.renderApprovals();
  },

  _onApprovalUpdated(item) {
    if (!item || !item.id) return;
    // Acknowledged elsewhere (this user opened the session on another device):
    // spend the tab alert UNCONDITIONALLY, for the same reason
    // _onApprovalResolved does: with the inbox setting OFF the item was never
    // stored in `this.approvals`, yet seedApprovals armed its alert, so gating
    // this on a map hit would strand a yellow tab on every other device.
    if (item.acknowledgedAt) this.clearPendingHooks(item.sessionId, approvalKindToHook(item.kind));
    if (!this.approvals?.has(item.id)) return;
    this.approvals.set(item.id, item);
    this.renderApprovals();
  },

  _onApprovalResolved(info) {
    if (!info || !info.id) return;
    // Clear the matching tab alert UNCONDITIONALLY: the inbox resolves on more
    // signals than the hook handlers do (superseded, expired, answered from
    // another device), clearPendingHooks is a no-op when nothing is set, and
    // with the inbox setting OFF the item was never stored in `this.approvals`
    // even though seedApprovals armed the alert — gating the clear on a map hit
    // would strand that alert forever.
    this.clearPendingHooks(info.sessionId, approvalKindToHook(info.kind));
    if (this.approvals?.delete(info.id)) this.renderApprovals();
  },

  // ─── Actions ─────────────────────────────────────────────────

  /**
   * Tell the server the session's pending IDLE prompt has been looked at, so
   * the yellow tab alert stays gone: `seedApprovals()` skips acknowledged
   * items on the next reload, and the resulting `approval:updated` broadcast
   * clears the alert on the user's other devices. Called by markIdleAlertSeen
   * (app.js), which owns the local half of the clear.
   *
   * Fire-and-forget: the alert is already down locally, `_apiJson` swallows
   * failures, and the worst case of a lost POST is today's behavior (yellow
   * returns after a reload). Runs regardless of `approvalsInboxEnabled`,
   * since the tab alert predates the inbox and is not gated on it.
   */
  acknowledgeIdleApprovalOnView(sessionId) {
    if (!sessionId) return;
    this._apiJson(`/api/approvals/session/${encodeURIComponent(sessionId)}/viewed`, { method: 'POST' });
  },

  async answerApproval(id, action, option) {
    const approval = this.approvals?.get(id);
    if (approval) {
      const dialog = this._classifyApprovalDialog(approval);
      if (
        dialog.type === 'terminal' ||
        (action === 'option' && !dialog.options.some((choice) => choice.n === option))
      ) {
        return;
      }
    }
    const pending = (this._approvalAnswersInFlight ||= new Map());
    if (pending.has(id)) return;
    const sessionId = approval?.sessionId;
    pending.set(id, sessionId);
    try {
      this.onChatViewHooksChanged?.(sessionId);
      const body = option !== undefined ? { action, option } : { action };
      const data = await this._apiJson(`/api/approvals/${encodeURIComponent(id)}/answer`, { method: 'POST', body });
      if (data) {
        // The response may arrive before approval:resolved, especially after reconnect.
        const item = this.approvals?.get(id);
        if (item) this._onApprovalResolved(item);
        this.showToast(action === 'deny' ? 'Denied' : 'Answer sent', 'success');
      } else {
        // Refresh the queue after a conflict or failed write before offering another answer.
        this.showToast('Could not answer, the prompt may already be resolved', 'warning');
        await this.seedApprovals();
      }
    } finally {
      pending.delete(id);
      this.onChatViewHooksChanged?.(sessionId);
    }
  },

  /** Idle prompts: send the typed line from the card's input as a prompt. */
  async answerApprovalIdleText(id) {
    const input = document.getElementById(`approvalText-${id}`);
    const text = input ? input.value.trim() : '';
    if (!text) return;
    const data = await this._apiJson(`/api/approvals/${encodeURIComponent(id)}/answer`, {
      method: 'POST',
      body: { action: 'text', text },
    });
    if (data) this.showToast('Prompt sent', 'success');
    else {
      this.showToast('Could not send, the session may be busy', 'warning');
      this.seedApprovals();
    }
  },

  async dismissApproval(id) {
    await this._apiJson(`/api/approvals/${encodeURIComponent(id)}/dismiss`, { method: 'POST', body: {} });
    // The SSE resolved event also lands; delete now for instant feedback.
    if (this.approvals?.delete(id)) this.renderApprovals();
  },

  openApprovalSession(id) {
    const item = this.approvals?.get(id);
    if (!item) return;
    this.closeApprovalsInbox();
    if (this.sessions.has(item.sessionId)) this.selectSession(item.sessionId);
  },

  /**
   * Push-notification action relay (sw.js → settings-ui notification-click →
   * here). Falls back to opening the session when the item is unknown, or
   * when the inbox is disabled (a stale notification from before the toggle
   * flipped can still carry an action).
   */
  handleNotificationAction(action, approvalId, sessionId) {
    const approval = this.approvals?.get(approvalId);
    if (
      (action === 'approve' || action === 'deny') &&
      approval &&
      this.approvalsInboxEnabled() &&
      this._classifyApprovalDialog(approval).type !== 'terminal'
    ) {
      this.answerApproval(approvalId, action);
      return;
    }
    if (sessionId && this.sessions.has(sessionId)) this.selectSession(sessionId);
  },

  // ─── Rendering ───────────────────────────────────────────────

  toggleApprovalsInbox() {
    const drawer = document.getElementById('approvalsDrawer');
    if (!drawer) return;
    if (drawer.classList.contains('open')) this.closeApprovalsInbox();
    else {
      drawer.classList.add('open');
      document.querySelector('.btn-approvals')?.setAttribute('aria-expanded', 'true');
      this.renderApprovals();
    }
  },

  closeApprovalsInbox() {
    document.getElementById('approvalsDrawer')?.classList.remove('open');
    document.querySelector('.btn-approvals')?.setAttribute('aria-expanded', 'false');
  },

  /**
   * Items still waiting on a human. An acknowledged item (a human already looked, or the
   * session opened it acknowledged because it is watching its own background work) keeps
   * its card but arms no alert, so it must not light the bell either; this is the same
   * count `pendingApprovalCount()` gives `codeman tui`.
   */
  pendingApprovalsCount() {
    if (!this.approvals) return 0;
    let count = 0;
    for (const item of this.approvals.values()) if (!item.acknowledgedAt) count++;
    return count;
  },

  renderApprovals() {
    const inboxOn = this.approvalsInboxEnabled();
    if (inboxOn && this._approvalsSeededWhileDisabled) {
      // Enabling the inbox after a hook-only seed must load the pending choices.
      this._approvalsSeededWhileDisabled = false;
      void this.seedApprovals();
      return;
    }
    const count = this.pendingApprovalsCount();
    const btn = document.querySelector('.btn-approvals');
    if (btn) {
      // Marker-class visibility (base header rules are display !important):
      // the bell exists only while something is pending, so the header stays
      // untouched for everyone else.
      btn.classList.toggle('btn-approvals--hidden', count === 0 || !inboxOn);
      const badge = document.getElementById('approvalsBadge');
      if (badge) badge.textContent = String(count);
    }
    this.renderApprovalsDrawer();
    this.onChatViewHooksChanged?.(this.activeSessionId);
    // Phone overview NEEDS YOU rows re-render on the tab-render tail; nudge it
    // so inline approve/deny buttons appear without a state change elsewhere.
    this.renderSessionTabs?.();
  },

  renderApprovalsDrawer() {
    const drawer = document.getElementById('approvalsDrawer');
    if (!drawer || !drawer.classList.contains('open')) return;
    const list = drawer.querySelector('.approvals-list');
    if (!list) return;
    const items = this.approvals ? [...this.approvals.values()].sort((a, b) => a.createdAt - b.createdAt) : [];
    if (items.length === 0) {
      list.innerHTML = '<div class="approvals-empty">No pending approvals</div>';
      return;
    }
    list.innerHTML = items.map((item) => this._approvalCardHtml(item)).join('');
    // The quiet reason is the only pane-derived string on a card, and it is the one
    // an agent could write itself (it prints its own footer row), so it reaches the
    // DOM as text and never as markup. The card leaves an empty span for it.
    for (const item of items) {
      if (!item.acknowledgedReason) continue;
      const card = list.querySelector(`[data-approval-id="${CSS.escape(item.id)}"]`);
      const slot = card && card.querySelector('.approval-quiet');
      if (slot) slot.textContent = 'quiet, ' + item.acknowledgedReason;
    }
  },

  _approvalCardHtml(item) {
    const id = escapeHtml(item.id);
    const { type, options } = item.kind === 'idle' ? { type: 'idle' } : this._classifyApprovalDialog(item);
    const kindLabel = { idle: 'Idle', permission: 'Permission', question: 'Question', terminal: 'Terminal' }[type];
    const message = item.message || '';
    const genericNotice = type !== 'permission' && APPROVAL_NOTIFICATION_MESSAGE.test(message.trim());
    const summary = item.toolName
      ? [item.toolName, item.toolSummary].filter(Boolean).join(': ')
      : genericNotice
        ? ''
        : message;
    const age = this._approvalAge(item.createdAt);
    let actions = '';
    if (item.kind === 'idle') {
      actions =
        `<div class="approval-text-row">` +
        `<input type="text" id="approvalText-${id}" class="approval-text-input" placeholder="Send a prompt…" data-i18n-skip ` +
        `onkeydown="if(event.key==='Enter')app.answerApprovalIdleText('${id}')">` +
        `<button class="approval-btn approval-btn-primary" onclick="app.answerApprovalIdleText('${id}')">Send</button>` +
        `</div>`;
    } else if (type === 'terminal') {
      actions = `<span class="approval-terminal-hint" data-i18n-skip>Answer in the terminal</span>`;
    } else if (options.length) {
      actions = options
        .map(
          (o) =>
            `<button class="approval-btn ${o.n === 1 ? 'approval-btn-primary' : ''}" data-i18n-skip ` +
            `title="${escapeHtml(o.label)}" onclick="app.answerApproval('${id}','option',${o.n})">` +
            `${o.n}. ${escapeHtml(o.label.length > 42 ? o.label.slice(0, 42) + '…' : o.label)}</button>`
        )
        .join('');
    } else {
      actions =
        `<button class="approval-btn approval-btn-primary" onclick="app.answerApproval('${id}','approve')">Approve</button>` +
        `<button class="approval-btn approval-btn-danger" onclick="app.answerApproval('${id}','deny')">Deny (Esc)</button>`;
    }
    return (
      `<div class="approval-card approval-kind-${item.kind}" data-approval-id="${id}">` +
      `<div class="approval-card-head">` +
      `<span class="approval-kind-badge">${kindLabel}</span>` +
      `<span class="approval-session" data-i18n-skip>${escapeHtml(item.sessionName || item.sessionId.slice(0, 8))}</span>` +
      `<span class="approval-age" data-i18n-skip>${age}</span>` +
      `</div>` +
      // Filled by renderApprovalsDrawer through textContent, never here: see the note
      // there. An item a human acknowledged carries no reason and gets no line.
      (item.acknowledgedReason ? `<div class="approval-quiet" data-i18n-skip></div>` : '') +
      (summary ? `<div class="approval-summary" data-i18n-skip>${escapeHtml(summary)}</div>` : '') +
      (item.context ? `<pre class="approval-context">${escapeHtml(item.context)}</pre>` : '') +
      `<div class="approval-actions">${actions}</div>` +
      `<div class="approval-meta-actions">` +
      `<button class="approval-link" onclick="app.openApprovalSession('${id}')">Open session</button>` +
      `<button class="approval-link" onclick="app.dismissApproval('${id}')">Dismiss</button>` +
      `</div>` +
      `</div>`
    );
  },

  _approvalAge(createdAt) {
    const s = Math.max(0, Math.floor((Date.now() - createdAt) / 1000));
    if (s < 60) return `${s}s`;
    if (s < 3600) return `${Math.floor(s / 60)}m`;
    return `${Math.floor(s / 3600)}h`;
  },
});
