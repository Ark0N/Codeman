/**
 * @fileoverview Per-tab UI priority identity, lease decisions and blocking overlay.
 * @dependency app.js, api-client.js, keyboard-accessory.js
 * @loadorder After api-client.js, before DOMContentLoaded creates CodemanApp.
 */
(function (global) {
  'use strict';

  const TAB_KEY = 'codeman:uiTabId';
  const TAB_RE = /^[A-Za-z0-9_-]{8,64}$/;

  function randomTabId() {
    const bytes = new Uint8Array(20);
    global.crypto.getRandomValues(bytes);
    return 't-' + Array.from(bytes, (n) => (n % 36).toString(36)).join('');
  }

  /** Retain the primary's responder until dispose(), including across reload grace. */
  async function acquireTabId({
    storage,
    search = '',
    isSolo = false,
    random = randomTabId,
    channelFactory = () => new global.BroadcastChannel('codeman-ui-tab'),
    onReady = () => {},
  } = {}) {
    let channel;
    try {
      channel = channelFactory();
    } catch {
      /* BroadcastChannel unavailable. */
    }
    let probe = null;
    let primaryId = null;
    const listen = ({ data }) => {
      if (!data) return;
      if (probe && data.id === probe.id && data.t === probe.answer) probe.answered = true;
      if (primaryId && data.id === primaryId) {
        if (data.t === 'who') channel.postMessage({ t: 'mine', id: primaryId });
        if (data.t === 'holder?') channel.postMessage({ t: 'holder!', id: primaryId });
      }
    };
    if (channel) channel.addEventListener('message', listen);
    const dispose = () => {
      primaryId = null;
      channel?.removeEventListener('message', listen);
      channel?.close();
    };
    const ask = async (t, answer, id, ms) => {
      if (!channel) return false;
      probe = { id, answer, answered: false };
      channel.postMessage({ t, id });
      await new Promise((resolve) => setTimeout(resolve, ms));
      const answered = probe.answered;
      probe = null;
      return answered;
    };
    const holder = isSolo ? new URLSearchParams(search).get('holder') : null;
    if (holder && TAB_RE.test(holder) && (await ask('holder?', 'holder!', holder, 300))) {
      dispose();
      onReady({ id: holder, inherited: true, dispose: () => {} });
      return holder;
    }
    let id;
    let persistent = true;
    try {
      id = storage?.getItem(TAB_KEY);
    } catch {
      persistent = false;
    }
    // An unproven pop-out must never reuse the opener's copied sessionStorage.
    if (holder || !TAB_RE.test(id || '')) id = random();
    for (let retry = 0; retry < 3; retry++) {
      if (!(await ask('who', 'mine', id, 200))) break;
      id = random();
    }
    if (persistent) {
      try {
        storage?.setItem(TAB_KEY, id);
      } catch {
        /* In-memory identity remains valid. */
      }
    }
    primaryId = id;
    onReady({ id, inherited: false, dispose });
    return id;
  }

  function decide(local, state, { myId, visible }) {
    if (state.holder?.tabId === myId) return local.holder ? 'none' : 'become-holder';
    if (!state.holder) return visible ? 'claim-if-free' : 'wait-visible';
    if (local.holder) return 'lose';
    if (!local.decided) return 'prompt';
    return 'update-overlay';
  }

  function acceptsSnapshot(local, state) {
    return (
      !!state &&
      typeof state.bootId === 'string' &&
      Number.isInteger(state.rev) &&
      !(state.bootId === local.bootId && state.rev < local.rev)
    );
  }

  function describeClient(ua = '') {
    const browser = /Edg\//.test(ua)
      ? 'Edge'
      : /Firefox\//.test(ua)
        ? 'Firefox'
        : /Chrome\/|CriOS\//.test(ua)
          ? 'Chrome'
          : /Safari\//.test(ua)
            ? 'Safari'
            : 'Browser';
    const os = /Android/.test(ua)
      ? 'Android'
      : /iPhone|iPad|iPod/.test(ua)
        ? 'iOS'
        : /Windows/.test(ua)
          ? 'Windows'
          : /Macintosh|Mac OS/.test(ua)
            ? 'macOS'
            : /Linux/.test(ua)
              ? 'Linux'
              : '';
    return (os ? `${browser} on ${os}` : browser).slice(0, 80);
  }

  global.CodemanUiPriority = Object.freeze({ acquireTabId, decide, acceptsSnapshot, describeClient });

  Object.assign(CodemanApp.prototype, {
    async _initUiPriority() {
      this._uiPriority = {
        known: false,
        enabled: true,
        holder: false,
        rev: -1,
        bootId: null,
        state: null,
        decided: false,
        wasHolder: false,
      };
      await this._acquireUiIdentity();
      this._loadReliableState();
      // Bootstrap even when EventSource is unavailable or cannot connect.
      void this._refreshUiPriority();
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') void this._refreshUiPriority();
      });
      window.addEventListener('pageshow', (event) => {
        if (event.persisted) {
          this._cancelUiPriorityRetry();
          this._uiIdentityFrozen = false;
          this._uiPriority.known = false;
          this._uiPriority.holder = false;
          this._disconnectWs();
          this.eventSource?.close();
          this._uiIdentityReady = this._restoreUiIdentity();
        } else {
          void this._uiIdentityReady.then(() => this._refreshUiPriority());
        }
      });
    },

    async _acquireUiIdentity() {
      let storage;
      try {
        storage = window.sessionStorage;
      } catch {
        /* Storage getter can throw too. */
      }
      this._uiIdentity?.dispose();
      this._uiTabId = await acquireTabId({
        storage,
        search: location.search,
        isSolo: this.isSoloWindow,
        onReady: (identity) => {
          this._uiIdentity = identity;
        },
      });
      if (this.isSoloWindow && !this._uiIdentity.inherited) {
        const params = new URLSearchParams(location.search);
        if (params.has('holder')) {
          params.delete('holder');
          const search = params.toString();
          window.history.replaceState(
            window.history.state,
            '',
            location.pathname + (search ? '?' + search : '') + location.hash
          );
        }
      }
      this._uiIdentityFrozen = true;
    },

    async _restoreUiIdentity() {
      const oldId = this._uiTabId;
      await this._acquireUiIdentity();
      if (oldId !== this._uiTabId) {
        this._discardUiInput();
        this._seqCounters.clear();
        this._loadReliableState();
      }
      this.connectSSE();
      if (this.activeSessionId) this._connectWs(this.activeSessionId);
      this._forEachTile?.((tile) => tile._openSocket());
      // _api waits for _uiIdentityReady, which is this recovery promise.
      void this._refreshUiPriority();
    },

    _uiHoldsPriority() {
      return !!(
        this._uiIdentityFrozen &&
        this._uiPriority?.known &&
        (this._uiPriority.enabled === false || this._uiPriority.holder)
      );
    },

    // Resizes are allowed before the first snapshot ("not known yet" is treated like
    // "disabled"): the server refuses a non-holder anyway, and holding them dropped the
    // first resize of every page load. Input keeps the stricter _uiHoldsPriority().
    _uiMaySendResize() {
      return !!(
        this._uiIdentityFrozen &&
        (!this._uiPriority?.known || this._uiPriority.enabled === false || this._uiPriority.holder)
      );
    },

    _uiTabHeaders(base = {}) {
      if (!this._uiIdentityFrozen || !this._uiTabId) throw new Error('UI identity is not ready');
      return { ...base, 'X-Codeman-Tab': this._uiTabId };
    },

    _onUiPriorityChanged(state) {
      this._applyUiPriority(state);
    },

    _cancelUiPriorityRetry() {
      clearTimeout(this._uiRetryTimer);
      this._uiRetryTimer = null;
      this._uiRetryDelay = 1000;
    },

    _scheduleUiPriorityRetry(claim) {
      if (this._uiRetryTimer != null || !this._uiIdentityFrozen) return;
      const id = this._uiTabId;
      const delay = this._uiRetryDelay || 1000;
      this._uiRetryDelay = Math.min(delay * 2, 30000);
      this._uiRetryTimer = setTimeout(async () => {
        this._uiRetryTimer = null;
        if (!this._uiIdentityFrozen || id !== this._uiTabId) return;
        if (claim) {
          if (!this._uiPriority.state?.holder && document.visibilityState !== 'visible') return;
          const update = this._uiPriorityUpdate;
          if ((await this._claimUiPriority(claim)) === false && update === this._uiPriorityUpdate)
            this._scheduleUiPriorityRetry(claim);
        } else {
          void this._refreshUiPriority();
        }
      }, delay);
    },

    async _refreshUiPriority() {
      if (!this._uiIdentityFrozen) return;
      const id = this._uiTabId;
      const update = this._uiPriorityUpdate;
      const state = await this._apiJson('/api/ui-priority');
      if (id === this._uiTabId && this._uiIdentityFrozen) {
        if (state) this._applyUiPriority(state);
        else if (update === this._uiPriorityUpdate) this._scheduleUiPriorityRetry();
      }
      return id === this._uiTabId && this._uiIdentityFrozen ? state : null;
    },

    async _onUiPriorityDenied(sessionId, seq) {
      if (sessionId && !this._pendingDeliveries.get(sessionId)?.some((rec) => rec.seq === seq)) return;
      if (this._uiRefusalPending) return this._uiRefusalPending;
      // A late refusal is not evidence of a loss. Only an ordered snapshot is. Until one is
      // applied (a failed refetch keeps retrying), reliable input stays queued and undrained:
      // the server closes the socket after a refusal, and redelivering on reconnect against
      // stale holder state would loop refuse/close/reconnect.
      this._uiRefusalUnresolved = true;
      this._uiRefusalPending = this._refreshUiPriority();
      let state;
      try {
        state = await this._uiRefusalPending;
      } finally {
        this._uiRefusalPending = null;
      }
      if (state && this._uiHoldsPriority()) {
        for (const [id, records] of this._pendingDeliveries) {
          for (const rec of records) rec.sentAt = 0;
          this._drainSession(id);
        }
      }
    },

    async _claimUiPriority({ ifFree = false } = {}) {
      if (!this._uiIdentityFrozen || this._uiClaimPending) return;
      clearTimeout(this._uiClaimTimer);
      this._uiClaimTimer = null;
      this._uiClaimPending = true;
      const id = this._uiTabId;
      const update = this._uiPriorityUpdate;
      try {
        const body = {
          tabId: id,
          label: describeClient(navigator.userAgent),
          viewport: MobileDetection.getDeviceType(),
        };
        if (ifFree) body.ifFree = true;
        const result = await this._apiJson('/api/ui-priority/claim', { method: 'POST', body });
        if (id !== this._uiTabId || !this._uiIdentityFrozen) return;
        if (result?.state) {
          this._applyUiPriority(result.state);
          return true;
        }
        // A newer snapshot cancels recovery even if an older request fails late.
        if (update === this._uiPriorityUpdate) return false;
      } finally {
        this._uiClaimPending = false;
      }
    },

    _applyUiPriority(state) {
      const local = this._uiPriority;
      if (!this._uiIdentityFrozen || !acceptsSnapshot(local, state)) return;
      this._uiRefusalUnresolved = false;
      this._uiPriorityUpdate = (this._uiPriorityUpdate || 0) + 1;
      this._cancelUiPriorityRetry();
      clearTimeout(this._uiClaimTimer);
      this._uiClaimTimer = null;
      local.bootId = state.bootId;
      local.rev = state.rev;
      local.state = state;
      local.known = true;
      local.enabled = state.enabled !== false;
      if (!state.holder) {
        // Expiry is not a takeover. Preserve each seq for delivery after reclaim.
        for (const records of this._pendingDeliveries.values()) {
          for (const rec of records) rec.sentAt = 0;
        }
      }
      if (!local.enabled) {
        local.holder = false;
        local.prompting = false;
        local.decided = false;
        this._hideUiPriorityOverlay();
        for (const [id, fifo] of this._inputFifos || []) this._drainInputFifo(id, fifo);
        for (const id of this._pendingDeliveries.keys()) this._drainSession(id);
        return;
      }
      const action = decide(local, state, { myId: this._uiTabId, visible: document.visibilityState === 'visible' });
      local.holder = state.holder?.tabId === this._uiTabId;
      if (action === 'become-holder') {
        local.decided = true;
        local.prompting = false;
        local.wasHolder = true;
        this._hideUiPriorityOverlay();
        this._lastResizeDims = null;
        if (this.activeSessionId) this.sendResize(this.activeSessionId, { force: true })?.catch?.(() => {});
        this._forEachTile?.((tile) => {
          tile._lastSentDims = null;
          tile.fit({ force: true });
        });
        for (const [id, fifo] of this._inputFifos || []) this._drainInputFifo(id, fifo);
        for (const id of this._pendingDeliveries.keys()) this._drainSession(id);
        if (this.activeSessionId) this._startMobileResizeRetry(this.activeSessionId);
        this.terminal?.focus();
      } else if (action === 'lose') {
        local.prompting = false;
        this._discardUiInput();
        this._stopMobileResizeRetry();
        this.terminal?.blur();
        this._showUiPriorityOverlay(false);
      } else if (action === 'prompt' || action === 'update-overlay') {
        // Unknown input is retained only until the first authoritative non-holder snapshot.
        this._discardUiInput();
        if (action === 'prompt') local.prompting = true;
        this._showUiPriorityOverlay(!!local.prompting);
        local.decided = true;
      } else if (action === 'claim-if-free') {
        this._scheduleUiPriorityClaim(state);
      }
    },

    _scheduleUiPriorityClaim(state) {
      if (!state.holder && document.visibilityState !== 'visible') return;
      const delay = !state.holder && !this._uiPriority.wasHolder ? 1500 : 0;
      this._uiClaimTimer = setTimeout(async () => {
        this._uiClaimTimer = null;
        if (this._uiPriority.state !== state || this._uiHoldsPriority()) return;
        if (!state.holder && document.visibilityState !== 'visible') return;
        const claim = { ifFree: !state.holder };
        const update = this._uiPriorityUpdate;
        if ((await this._claimUiPriority(claim)) === false && update === this._uiPriorityUpdate)
          this._scheduleUiPriorityRetry(claim);
      }, delay);
    },

    _discardUiInput() {
      for (const fifo of this._inputFifos?.values() || []) clearTimeout(fifo.timer);
      this._inputFifos?.clear();
      for (const timer of this._inputFlushTimeout?.values() || []) clearTimeout(timer);
      this._inputFlushTimeout?.clear();
      this._pendingInput?.clear();
      this._pendingDeliveries.clear();
      this._persistReliableNow();
      this._localEchoOverlay?.clear();
      this._predictiveEcho?.clearPredictions();
      this._iosNativeInput?.reset?.('priority-lost');
      this._updateConnectionIndicator();
    },

    _showUiPriorityOverlay(prompt) {
      const overlay = document.getElementById('uiPriorityOverlay');
      if (!overlay) return;
      const t = global.codemanT || ((s) => s);
      const holder = this._uiPriority.state.holder;
      const lost = this._uiPriority.wasHolder;
      document.getElementById('uiPriorityTitle').textContent = t(
        prompt ? 'Codeman is open in another window' : 'Another window has priority'
      );
      document.getElementById('uiPriorityBody').textContent = t(
        prompt
          ? 'Take priority here? The other window will be paused.'
          : 'Typing and resizing in this window are paused.'
      );
      const kind = { mobile: 'Phone', tablet: 'Tablet', desktop: 'Computer' }[holder?.viewport] || 'Computer';
      document.getElementById('uiPriorityHolder').textContent = holder
        ? `${t(kind)} · ${holder.label}${holder.live ? '' : ' ' + t('(disconnected)')}`
        : '';
      const take = document.getElementById('uiPriorityTake');
      take.onclick = async () => {
        const card = overlay.firstElementChild;
        const status = document.getElementById('uiPriorityStatus');
        take.disabled = true;
        dismiss.disabled = true;
        card.setAttribute('aria-busy', 'true');
        status.textContent = t('Taking priority…');
        try {
          await this._claimUiPriority();
        } catch {
          // Network errors leave the explicit action available for another try.
        } finally {
          take.disabled = false;
          dismiss.disabled = false;
          card.removeAttribute('aria-busy');
          if (!overlay.hidden) status.textContent = t("Couldn't take priority. Try again.");
        }
      };
      take.textContent = t(lost ? 'Take back priority' : 'Take priority');
      const dismiss = document.getElementById('uiPriorityDismiss');
      dismiss.textContent = t('Not now');
      dismiss.hidden = !prompt;
      dismiss.onclick = () => {
        this._uiPriority.prompting = false;
        this._showUiPriorityOverlay(false);
        take.focus();
      };
      if (!overlay.hidden) return;
      this._uiInertChildren = new Map();
      for (const child of overlay.parentElement.children) {
        if (child === overlay) continue;
        this._uiInertChildren.set(child, child.inert);
        child.inert = true;
      }
      overlay.hidden = false;
      this._uiFocusTrap = new FocusTrap(overlay.firstElementChild);
      this._uiFocusTrap.activate();
    },

    _hideUiPriorityOverlay() {
      const overlay = document.getElementById('uiPriorityOverlay');
      if (overlay) {
        overlay.hidden = true;
        overlay.firstElementChild.removeAttribute('aria-busy');
        document.getElementById('uiPriorityStatus').textContent = '';
      }
      this._uiFocusTrap?.deactivate({ restoreFocus: false });
      this._uiFocusTrap = null;
      for (const [child, inert] of this._uiInertChildren || []) child.inert = inert;
      this._uiInertChildren = null;
    },
  });
})(window);
