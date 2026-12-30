/**
 * @fileoverview Subagent panel (discovery, detail view, kill), subagent parent tracking,
 * agent teams (teammate badges), project insights (bash tool tracking),
 * file browser (directory tree, preview: rendered markdown with an outline,
 * reading view and word count, and the Markdown "Open in new tab" URL of the
 * file preview tab, `/file-preview`), log viewer (floating file streamers),
 * image popups (auto-popup for screenshots), mux sessions, monitor panel,
 * token statistics, toast notifications, and system stats.
 * Includes 19 SSE handlers for tasks, mux, bash tools, subagents, and images.
 *
 * @mixin Extends CodemanApp.prototype via Object.assign
 * @dependency app.js (CodemanApp class, this.subagents, this.subagentWindows, this.sessions)
 * @dependency constants.js (escapeHtml, ZINDEX_* constants, SPACED_PATH_ROOT)
 * @dependency subagent-windows.js (openSubagentWindow, closeSubagentWindow)
 * @loadorder 11 of 15 — loaded after settings-ui.js, before session-ui.js
 */

const AWAY_DIGEST_LAST_VIEWED_KEY = 'codeman-away-digest-last-viewed';
const FILE_BROWSER_SHOW_HIDDEN_KEY = 'codeman:fileBrowserShowHidden';
// What the Files panel's Upload picker offers: exactly the server's FILE_UPLOAD_EXTS (file-routes.ts),
// the prompt upload's images and documents, so a file the server would refuse is greyed out in the
// picker instead. No video and no `image/*` (that would offer svg/tiff). Pinned by
// test/upload-document-list-parity.test.ts.
const FILE_BROWSER_UPLOAD_ACCEPT =
  '.png,.jpg,.jpeg,.gif,.webp,.bmp,.heic,.heif,.pdf,.docx,.pptx,.xlsx,.zip,.txt,.md,.csv,.tsv,.json,.log,.yaml,.yml,.xml,.html,.htm';
// Bounds for the by-id text preview, mirroring what the workspace text preview
// already does server-side (500 lines). The byte cap rides a Range request, so
// a huge log is a partial read rather than a download the viewer throws away.
const TEXT_PREVIEW_MAX_BYTES = 512 * 1024;
const TEXT_PREVIEW_MAX_LINES = 500;
// A markdown document gets the route's ceiling instead of the 500-line preview
// cap: a rendered README cut mid-way reads as the whole document.
const MARKDOWN_PREVIEW_MAX_LINES = 10000;
const MARKDOWN_EXTS = new Set(['md', 'markdown']);
// File Viewer text-view prefs: per-device, in their own localStorage keys for
// the same reason as FILE_BROWSER_SHOW_HIDDEN_KEY (the app-settings object is
// rebuilt from the settings modal on save, so a key toggled from the viewer
// would be dropped on the next save).
const FILE_PREVIEW_PREF_KEYS = {
  mdRendered: 'codeman:filePreviewMdRendered',
  htmlRendered: 'codeman:filePreviewHtmlRendered',
  lineNumbers: 'codeman:filePreviewLineNumbers',
  wrap: 'codeman:filePreviewWrap',
  expanded: 'codeman:filePreviewExpanded',
  outline: 'codeman:filePreviewOutline',
  readingView: 'codeman:filePreviewReadingView',
};
const FILE_PREVIEW_PREF_DEFAULTS = {
  mdRendered: true,
  htmlRendered: true,
  lineNumbers: false,
  wrap: true,
  expanded: false,
  outline: false,
  readingView: false,
};
// Rendered-markdown outline: h1..h3 entries, at most this many (a generated
// API reference can carry thousands of headings; the list stays a list, not a
// second copy of the document). Shown from 2 entries up. The note shown past
// the cap is static text in index.html (and i18n.js): change all three together.
const FILE_PREVIEW_OUTLINE_MAX_ENTRIES = 1000;
// Scroll spy: a heading is current once its top is within this many px of the
// top of the preview body (an outline click puts it at 0).
const FILE_PREVIEW_OUTLINE_SPY_OFFSET = 8;
// Word count and reading time in the footer: prose formats only (a source file
// or a log has no reading time). 200 words a minute, a common figure for
// technical reading.
const FILE_PREVIEW_STATS_EXTS = new Set(['md', 'markdown', 'txt']);
const FILE_PREVIEW_WORDS_PER_MINUTE = 200;
// Han, Hiragana and Katakana are written without spaces: each character counts
// as one word, the way word processors count East Asian text.
const UNSPACED_SCRIPT_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu;
const HAS_LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

/**
 * Words in a text: whitespace-separated tokens holding a letter or digit (so a
 * markdown `#`, `|`, `---` or `*` bullet is not a word, and the count is the
 * same for the rendered view and the source), plus one per unspaced-script
 * character.
 */
function countPreviewWords(text) {
  const src = String(text || '');
  const unspaced = src.match(UNSPACED_SCRIPT_CHAR)?.length || 0;
  let words = 0;
  for (const token of src.replace(UNSPACED_SCRIPT_CHAR, ' ').split(/\s+/)) {
    if (token && HAS_LETTER_OR_DIGIT.test(token)) words += 1;
  }
  return words + unspaced;
}

/** Footer text for a word count: `1,234 words • 7 min read` (at least 1 minute). */
function formatPreviewReadingStats(words) {
  const minutes = Math.max(1, Math.round(words / FILE_PREVIEW_WORDS_PER_MINUTE));
  return `${words.toLocaleString('en-US')} ${words === 1 ? 'word' : 'words'} \u2022 ${minutes} min read`;
}
// Back/forward list of previews opened from one overlay session (links between documents).
const FILE_PREVIEW_HISTORY_MAX = 50;
// Shared floating & split-screen window layouts for Response Viewer and File Preview.
const VIEWER_WINDOW_LAYOUTS = new Set(['default', 'float', 'left', 'right', 'top', 'bottom']);
const VIEWER_WINDOW_SPLIT_LAYOUTS = new Set(['left', 'right', 'top', 'bottom']);
const VIEWER_WINDOW_OPPOSITE = { left: 'right', right: 'left', top: 'bottom', bottom: 'top' };
const VIEWER_WINDOW_PREF_PREFIX = 'codeman:viewerWindow:';
const VIEWER_WINDOW_MIN_W = 260;
const VIEWER_WINDOW_MIN_H = 180;
const VIEWER_WINDOW_SPLIT_MIN_RATIO = 0.25;
const VIEWER_WINDOW_SPLIT_MAX_RATIO = 0.75;
const VIEWER_WINDOW_Z_BACK = 5105;
const VIEWER_WINDOW_Z_FRONT = 5110;
const VIEWER_LAYOUT_ICONS = {
  default:
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><rect x="6" y="7" width="12" height="10" rx="1" fill="currentColor" fill-opacity="0.22"/></svg>',
  sheet:
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 12h18"/><rect x="4" y="13" width="16" height="6" rx="1" fill="currentColor" fill-opacity="0.28" stroke="none"/></svg>',
  float:
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2" stroke-opacity="0.45"/><rect x="9" y="8" width="10" height="8" rx="1.5" fill="currentColor" fill-opacity="0.24"/></svg>',
  left:
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M12 4v16"/><rect x="4" y="5" width="7" height="14" rx="1" fill="currentColor" fill-opacity="0.28" stroke="none"/></svg>',
  right:
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M12 4v16"/><rect x="13" y="5" width="7" height="14" rx="1" fill="currentColor" fill-opacity="0.28" stroke="none"/></svg>',
  top:
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 12h18"/><rect x="4" y="5" width="16" height="6" rx="1" fill="currentColor" fill-opacity="0.28" stroke="none"/></svg>',
  bottom:
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 12h18"/><rect x="4" y="13" width="16" height="6" rx="1" fill="currentColor" fill-opacity="0.28" stroke="none"/></svg>',
};
const AWAY_DIGEST_SECTIONS = [
  ['needsAttention', 'Needs Attention'],
  ['completed', 'Completed'],
  ['stillRunning', 'Still Running'],
  ['idle', 'Idle'],
  ['informational', 'Informational'],
];

Object.assign(CodemanApp.prototype, {
  _addActivityEntry(agentId, entry, maxSize = 50) {
    const activity = this.subagentActivity.get(agentId) || [];
    activity.push(entry);
    if (activity.length > maxSize) activity.shift();
    this.subagentActivity.set(agentId, activity);
  },

  // Tasks
  _onTaskCreated(data) {
    this.renderSessionTabs();
    if (data.sessionId === this.activeSessionId) {
      this.renderTaskPanel();
    }
  },

  _onTaskCompleted(data) {
    this.renderSessionTabs();
    if (data.sessionId === this.activeSessionId) {
      this.renderTaskPanel();
    }
  },

  _onTaskFailed(data) {
    this.renderSessionTabs();
    if (data.sessionId === this.activeSessionId) {
      this.renderTaskPanel();
    }
  },

  _onTaskUpdated(data) {
    if (data.sessionId === this.activeSessionId) {
      this.renderTaskPanel();
    }
  },

  // Mux (tmux)
  _onMuxCreated(data) {
    this.muxSessions.push(data);
    this.renderMuxSessions();
  },

  _onMuxKilled(data) {
    this.muxSessions = this.muxSessions.filter(s => s.sessionId !== data.sessionId);
    this.renderMuxSessions();
  },

  _onMuxDied(data) {
    this.muxSessions = this.muxSessions.filter(s => s.sessionId !== data.sessionId);
    this.renderMuxSessions();
    this.showToast('Mux session died: ' + this.getShortId(data.sessionId), 'warning');
  },

  _onMuxStatsUpdated(data) {
    this.muxSessions = data;
    if (document.getElementById('monitorPanel').classList.contains('open')) {
      this.renderMuxSessions();
    }
  },

  // Remote auto-reconnect (COD-108)
  _onRemoteSessionReconnected(data) {
    const id = this.getShortId(data.sessionId);
    this.showToast(`Remote session ${id} reconnected`, 'success');
    // A successful reattach (the wake flow's own, or the watcher's) means the host is
    // back: drop the "unreachable" banner without waiting out the poll interval.
    if (this.activeSessionId === data.sessionId) this._pollHostReachability?.(true);
  },

  _onRemoteReconnectExhausted(data) {
    const sessionId = data.sessionId;
    const id = this.getShortId(sessionId);
    // Auto-reconnect gave up after the bounded backoff. Surface a manual
    // "Reconnect" affordance that re-triggers the attach path (force-reload the
    // session, which re-runs the create/attach flow against the durable remote).
    this.showToast(`Remote session ${id} dropped — auto-reconnect gave up`, 'error', {
      duration: 15000,
      action: {
        label: 'Reconnect',
        onClick: () => {
          if (this.sessions && this.sessions.has(sessionId)) {
            this.selectSession(sessionId, { forceReload: true });
          } else {
            this.showToast('Session no longer available', 'warning');
          }
        },
      },
    });
  },


  // Wake-on-LAN from user input on a sleeping remote host (see remote-wake.ts).
  // ⚠️ The `remote:hostWaking` / `remote:hostWakeFailed` HANDLERS live in
  // `host-wake-ui.js`, which owns the banner state. They are NOT redefined here:
  // both files mix into `CodemanApp.prototype` and `host-wake-ui.js` is loaded
  // later, so a second definition would silently shadow the banner update (and the
  // toast would never fire — the exact silent no-op `sse-dispatch-table.test.ts`
  // exists to prevent, which cannot see shadowing). The toasts are shown from the
  // host-wake-ui handlers instead.


  // Bash tools
  _onBashToolStart(data) {
    this.handleBashToolStart(data.sessionId, data.tool);
  },

  _onBashToolEnd(data) {
    this.handleBashToolEnd(data.sessionId, data.tool);
  },

  _onBashToolsUpdate(data) {
    this.handleBashToolsUpdate(data.sessionId, data.tools);
  },


  // Subagents (Claude Code background agents)
  _onSubagentDiscovered(data) {
    // Clear all old data for this agentId (in case of ID reuse)
    this.subagents.set(data.agentId, data);
    this.subagentActivity.set(data.agentId, []);
    this.subagentToolResults.delete(data.agentId);
    // Close any existing window for this agentId (will be reopened fresh)
    if (this.subagentWindows.has(data.agentId)) {
      this.forceCloseSubagentWindow(data.agentId);
    }
    this.renderSubagentPanel();

    // Find which Codeman session owns this subagent (direct claudeSessionId match only)
    this.findParentSessionForSubagent(data.agentId);

    // Subagent windows are no longer auto-opened on discovery.
    // Users open them from the subagents panel.

    // Ensure connection lines are updated after window is created and DOM settles
    requestAnimationFrame(() => {
      this.updateConnectionLines();
    });

    // Notify about new subagent discovery
    const parentId = this.subagentParentMap.get(data.agentId);
    this._notifySession(parentId || data.sessionId, 'info', 'subagent-spawn', 'Subagent Spawned', data.description || 'New background agent started');
  },

  _onSubagentUpdated(data) {
    const existing = this.subagents.get(data.agentId);
    if (existing) {
      // Merge updated fields (especially description)
      Object.assign(existing, data);
      this.subagents.set(data.agentId, existing);
    } else {
      this.subagents.set(data.agentId, data);
    }
    this.renderSubagentPanel();
    // Update floating window if open (content + header/title)
    if (this.subagentWindows.has(data.agentId)) {
      this.renderSubagentWindowContent(data.agentId);
      this.updateSubagentWindowHeader(data.agentId);
    }
  },

  _onSubagentToolCall(data) {
    this._addActivityEntry(data.agentId, { type: 'tool', ...data });
    if (this.activeSubagentId === data.agentId) {
      this.renderSubagentDetail();
    }
    this.renderSubagentPanel();
    // Update floating window (debounced — tool_call events fire rapidly)
    if (this.subagentWindows.has(data.agentId)) {
      this.scheduleSubagentWindowRender(data.agentId);
    }
  },

  _onSubagentProgress(data) {
    this._addActivityEntry(data.agentId, { type: 'progress', ...data });
    if (this.activeSubagentId === data.agentId) {
      this.renderSubagentDetail();
    }
    // Update floating window (debounced)
    if (this.subagentWindows.has(data.agentId)) {
      this.scheduleSubagentWindowRender(data.agentId);
    }
  },

  _onSubagentMessage(data) {
    this._addActivityEntry(data.agentId, { type: 'message', ...data });
    if (this.activeSubagentId === data.agentId) {
      this.renderSubagentDetail();
    }
    // Update floating window (debounced)
    if (this.subagentWindows.has(data.agentId)) {
      this.scheduleSubagentWindowRender(data.agentId);
    }
  },

  _onSubagentToolResult(data) {
    // Store tool result by toolUseId for later lookup (cap at 50 per agent)
    if (!this.subagentToolResults.has(data.agentId)) {
      this.subagentToolResults.set(data.agentId, new Map());
    }
    const resultsMap = this.subagentToolResults.get(data.agentId);
    resultsMap.set(data.toolUseId, data);
    if (resultsMap.size > 50) {
      const oldest = resultsMap.keys().next().value;
      resultsMap.delete(oldest);
    }

    // Add to activity stream
    this._addActivityEntry(data.agentId, { type: 'tool_result', ...data });

    if (this.activeSubagentId === data.agentId) {
      this.renderSubagentDetail();
    }
    // Update floating window (debounced)
    if (this.subagentWindows.has(data.agentId)) {
      this.scheduleSubagentWindowRender(data.agentId);
    }
  },

  async _onSubagentCompleted(data) {
    const existing = this.subagents.get(data.agentId);
    if (existing) {
      existing.status = 'completed';
      this.subagents.set(data.agentId, existing);
    }
    this.renderSubagentPanel();
    this.updateSubagentWindows();

    // Auto-minimize completed subagent windows
    if (this.subagentWindows.has(data.agentId)) {
      const windowData = this.subagentWindows.get(data.agentId);
      if (windowData && !windowData.minimized) {
        await this.closeSubagentWindow(data.agentId); // This minimizes to tab
        this.saveSubagentWindowStates(); // Persist the minimized state
      }
    }

    // Notify about subagent completion
    const parentId = this.subagentParentMap.get(data.agentId);
    this._notifySession(parentId || existing?.sessionId || data.sessionId, 'info', 'subagent-complete', 'Subagent Completed', existing?.description || data.description || 'Background agent finished');

    // Clean up activity/tool data for completed agents after 5 minutes
    // This prevents memory leaks from long-running sessions with many subagents
    setTimeout(() => {
      const agent = this.subagents.get(data.agentId);
      // Only clean up if agent is still completed (not restarted)
      if (agent?.status === 'completed') {
        this.subagentActivity.delete(data.agentId);
        this.subagentToolResults.delete(data.agentId);
      }
    }, 5 * 60 * 1000); // 5 minutes

    // Prune stale completed agents from main maps after 30 minutes
    // Keeps subagents/subagentParentMap from growing unbounded in 24h sessions
    setTimeout(() => {
      const agent = this.subagents.get(data.agentId);
      if (agent?.status === 'completed' && !this.subagentWindows.has(data.agentId)) {
        this.subagents.delete(data.agentId);
        this.subagentParentMap.delete(data.agentId);
      }
    }, 30 * 60 * 1000); // 30 minutes
  },

  // Images
  _onImageDetected(data) {
    console.log('[Image Detected]', data);
    this.openImagePopup(data);
  },

  // ═══════════════════════════════════════════════════════════════
  // Command Palette (COD-153)
  // Fast Cmd/Ctrl+K switcher for currently open sessions, plus launch-new.
  // ═══════════════════════════════════════════════════════════════

  shouldOpenCommandPaletteFromShortcut(e) {
    if (!e) return false;
    // Every palette chord requires Ctrl/Cmd/Alt (capture enforces the same for
    // rebinds), so plain typing exits before any registry work — this runs on
    // the document AND xterm keydown hot paths.
    if (!e.ctrlKey && !e.metaKey && !e.altKey) return false;

    // Registry-aware chord check (COD-157): honors a rebound or disabled
    // palette shortcut. Falls back to the default Ctrl/Cmd/Alt+K chord when the
    // registry isn't available (isolated test harnesses).
    const registryAvailable =
      typeof this.getShortcutRegistry === 'function' && typeof this.matchesShortcutEvent === 'function';
    const palette = registryAvailable
      ? this.getShortcutRegistry().find((s) => s.id === 'command-palette')
      : null;
    if (palette) {
      if (palette.disabled || !this.matchesShortcutEvent(e, palette)) return false;
    } else {
      const key = (e.key || '').toLowerCase();
      if (key !== 'k' && e.code !== 'KeyK') return false;
      // Don't hijack chords with extra modifiers (Ctrl+Shift+K is the Firefox
      // devtools console; matchesShortcutEvent applies the same rule above).
      if (e.shiftKey) return false;
    }

    const target = e.target;
    if (!target) return true;
    const tagName = (target.tagName || '').toUpperCase();
    const className = typeof target.className === 'string' ? target.className : '';
    const isXtermHelper =
      target.classList?.contains?.('xterm-helper-textarea') || className.includes('xterm-helper-textarea');
    if (isXtermHelper) return true;
    if (tagName === 'INPUT' || tagName === 'TEXTAREA' || tagName === 'SELECT') return false;
    if (target.isContentEditable) return false;
    if (typeof target.closest === 'function' && target.closest('[contenteditable="true"]')) return false;
    return true;
  },

  /**
   * Save what had focus before a search-first overlay takes it.
   *
   * The Command Palette and the Session Manager both call `search.focus()` on
   * open, and both used to close by removing the `active` class and nothing
   * else. Hiding the focused input does not hand focus back to anyone — the
   * browser drops it on `<body>` — so after Escape closed the overlay every
   * keystroke went nowhere and the user had to click the terminal to type
   * again (measured: `document.activeElement` is BODY afterwards and the
   * terminal emits no onData at all). Every close path has the same hole, so
   * the restore lives in the close functions, not in the global Escape chain.
   *
   * ⚠️ Deliberately only the save/restore half of {@link FocusTrap}, not the
   * whole thing. `FocusTrap.activate()` moves focus to the first focusable
   * element, which in both of these overlays is not the search box — adopting
   * it wholesale would fix the focus loss by breaking the thing Cmd+K exists
   * for, typing a filter the moment it opens.
   */
  _rememberOverlayFocus(key) {
    if (typeof document === 'undefined') {
      this[key] = null;
      return;
    }
    // The same answer a FocusTrap dialog saves (keyboard-accessory.js): an overlay
    // opened by a mouse press goes back to the field the user was typing in, not
    // to the pressed button.
    this[key] = (typeof FocusTrap === 'function' ? FocusTrap.focusToReturn() : document.activeElement) || null;
  },

  /**
   * Hand focus back to whatever {@link _rememberOverlayFocus} saved.
   *
   * ⚠️ The terminal fallback is gated on there being an active session: an
   * overlay opened from the welcome screen has no terminal to return to, and
   * focusing one on a phone summons the on-screen keyboard over a screen that
   * has no input on it.
   *
   * ⚠️ A focus that already left the overlay is kept, not overridden. The
   * Session Manager's row menu ("Switch to session", "Open folder") calls
   * selectSession(), which focuses the terminal, BEFORE closeSessionManager();
   * restoring there would pull focus back to the header button that opened the
   * modal. Only a focus still inside `modal`, or one dropped on `<body>`, is
   * the overlay's to hand back.
   */
  _restoreOverlayFocus(key, modal) {
    const prev = this[key];
    this[key] = null;
    const body = typeof document !== 'undefined' ? document.body : null;
    const current = typeof document !== 'undefined' ? document.activeElement : null;
    if (current && current !== body && modal?.contains?.(current) === false) return;
    // `isConnected === false` means the element was removed while the overlay
    // was open (a re-render of the tab strip, say); anything else — including
    // a stub with no such property — is treated as still focusable.
    if (prev && prev !== body && prev.isConnected !== false && typeof prev.focus === 'function') {
      prev.focus();
      return;
    }
    // ⚠️ `activeSessionId` alone only covers the welcome screen. On a touch device
    // with the keyboard down, focus sits on `<body>`, so focusing the terminal here
    // would summon the on-screen keyboard — `selectSession()` deliberately skips the
    // focus for exactly that reason, and this would override it. The app's own
    // predicate already encodes the rule (true on desktop, on touch only while the
    // keyboard is open); the optional call keeps the vm test harness working.
    if (this.activeSessionId && this._shouldFocusTerminalForTabSwitch?.() !== false) {
      this.terminal?.focus?.();
    }
  },

  openCommandPalette() {
    const modal = document.getElementById('commandPaletteModal');
    const search = document.getElementById('commandPaletteSearch');
    if (!modal || !search) return;

    this.commandPaletteActiveIndex = 0;
    this._resetCommandPaletteAgent();
    search.value = '';
    modal.classList.add('active');

    this._wireCommandPalette();
    this.renderCommandPalette();

    // BEFORE the steal, not after: `search.focus()` below is what loses the
    // caller's focus, so the read has to happen while it is still there.
    this._rememberOverlayFocus('_commandPalettePrevFocus');
    search.focus();
    search.select?.();
  },

  closeCommandPalette() {
    const modal = document.getElementById('commandPaletteModal');
    // ⚠️ Bail out when it was not open. The global Escape handler calls this on
    // EVERY Escape (app.js), in the CAPTURE phase, so an unconditional restore
    // runs before the focused element's own Escape handler and steals focus into
    // the terminal: keys typed after Escape in split Pane B land in Pane A, keys
    // typed in any text field land in the terminal, and the inline tab rename's
    // Escape fires the input's blur (which commits) before its own handler
    // (which cancels), turning a cancel into a rename.
    if (!modal?.classList?.contains('active')) return;
    modal.classList.remove('active');
    this._restoreOverlayFocus('_commandPalettePrevFocus', modal);
  },

  _wireCommandPalette() {
    if (this._commandPaletteWired) return;
    this._commandPaletteWired = true;

    const modal = document.getElementById('commandPaletteModal');
    const search = document.getElementById('commandPaletteSearch');
    const list = document.getElementById('commandPaletteList');

    search?.addEventListener('input', () => {
      this.commandPaletteActiveIndex = 0;
      this.renderCommandPalette();
    });

    search?.addEventListener('keydown', async (e) => {
      if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && this._commandPaletteArrowCyclesAgent(e)) {
        e.preventDefault();
        this._cycleCommandPaletteAgent(e.key === 'ArrowRight' ? 1 : -1);
        return;
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        this.moveCommandPaletteSelection(1);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        this.moveCommandPaletteSelection(-1);
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        await this.activateCommandPaletteItem();
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        this.closeCommandPalette();
      }
    });

    modal?.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        this.closeCommandPalette();
      }
    });

    // Clicking an agent arrow must leave focus in the search box, or the
    // Left/Right/Enter keys stop reaching the palette after the first click.
    list?.addEventListener?.('mousedown', (e) => {
      if (e.target?.closest?.('[data-palette-agent-cycle]')) e.preventDefault?.();
    });

    list?.addEventListener?.('click', (e) => {
      // The agent arrows sit inside the new-session row: they change the agent
      // and must not also activate (launch) the row they are drawn in.
      const cycle = e.target?.closest?.('[data-palette-agent-cycle]');
      if (cycle) {
        e.preventDefault?.();
        e.stopPropagation?.();
        this._cycleCommandPaletteAgent(cycle.dataset.paletteAgentCycle === 'prev' ? -1 : 1);
        return;
      }
      const row = e.target?.closest?.('[data-command-index]');
      if (!row) return;
      this.commandPaletteActiveIndex = Number(row.dataset.commandIndex) || 0;
      void this.activateCommandPaletteItem();
    });
  },

  buildCommandPaletteItems(query = '') {
    const needle = query.trim().toLowerCase();
    const orderedIds = [
      ...(Array.isArray(this.sessionOrder) ? this.sessionOrder : []),
      ...Array.from(this.sessions?.keys?.() || []).filter((id) => !this.sessionOrder?.includes?.(id)),
    ];
    const seen = new Set();
    const sessionItems = [];

    for (const sessionId of orderedIds) {
      if (seen.has(sessionId)) continue;
      seen.add(sessionId);
      const session = this.sessions?.get?.(sessionId);
      if (!session) continue;
      const title = this.getSessionName?.(session) || session.name || session.title || sessionId.slice(0, 8);
      const subtitleParts = [session.workingDir, session.mode, session.status].filter(Boolean);
      const haystack = [title, session.workingDir, session.mode, session.status, sessionId].filter(Boolean).join(' ').toLowerCase();
      if (needle && !haystack.includes(needle)) continue;
      sessionItems.push({
        id: `session:${sessionId}`,
        type: 'session',
        sessionId,
        title,
        subtitle: subtitleParts.join(' · '),
      });
    }

    sessionItems.push(this._buildCommandPaletteNewSessionItem(query));
    sessionItems.push({ id: 'browse-sessions', type: 'browse-sessions', title: 'Browse all sessions…', subtitle: 'Open Session Manager' });
    return sessionItems;
  },

  _buildCommandPaletteNewSessionItem(query = '') {
    const caseName = this._commandPaletteCaseName(query);
    const agent = this._commandPaletteAgent(caseName);
    const mode = agent?.id || this.runMode || this._runMode || 'claude';
    const labels = { claude: 'Claude', opencode: 'OpenCode', codex: 'Codex', gemini: 'Gemini', antigravity: 'Antigravity', pi: 'Pi', grok: 'Grok', deepseek: 'DeepSeek', omp: 'OMP', copilot: 'Copilot', jcode: 'jcode' };
    return {
      id: 'new-session',
      type: 'new-session',
      caseName,
      mode,
      title: 'New session',
      subtitle: `Run ${agent?.label || labels[mode] || mode} in ${caseName}`,
    };
  },

  /** The case a new session from the palette starts in: the case the query names, else the Run button's case. */
  _commandPaletteCaseName(query = '') {
    return this._findCommandPaletteCaseMatch(query) || document.getElementById('quickStartCase')?.value || 'testcase';
  },

  /** The case of the new-session row on screen (the palette's last render), for the agent switch. */
  _commandPaletteRowCase() {
    const row = (this.commandPaletteItems || []).find((item) => item?.type === 'new-session');
    return row ? row.caseName : this._commandPaletteCaseName(document.getElementById('commandPaletteSearch')?.value || '');
  },

  /**
   * The agents the new-session row can start in `caseName`: the server-injected
   * CLI catalog's enabled entries that the toolbar Run menu offers for that case,
   * in catalog order. An agent entry goes through the Run menu's own rule,
   * _runModeAvailableForCase (session-ui.js): the host's CLIs for a local or
   * remote case, the container's for a Docker case. A non-agent entry (Shell) is
   * never gated, as in the Run menu. The vm test harness may load this file
   * without session-ui.js, and then the host's isCliAvailable() decides. The ids
   * are DATA from the registry, never a list kept here. Empty on a page rendered
   * without the catalog; that and a single entry both leave the row on the Run
   * button's mode (see _commandPaletteAgent).
   */
  _commandPaletteAgentChoices(caseName = this._commandPaletteRowCase()) {
    const catalog = typeof window !== 'undefined' && Array.isArray(window.__codemanCliCatalog) ? window.__codemanCliCatalog : [];
    const offered = (id) =>
      typeof this._runModeAvailableForCase === 'function'
        ? this._runModeAvailableForCase(id, caseName)
        : (this.isCliAvailable?.(id) ?? true);
    return catalog
      .filter((cli) => cli && typeof cli.id === 'string' && cli.enabled && (cli.kind !== 'agent' || offered(cli.id)))
      .map((cli) => ({ id: cli.id, label: (typeof cli.label === 'string' && cli.label.trim()) || cli.id }));
  },

  /**
   * The agent the new-session row will start in `caseName`: the one picked with
   * the switch since the palette opened, else the Run button's mode, else the
   * first offered. Null when fewer than two are offered: with one entry there is
   * nothing to pick, so the row keeps the Run button's mode as it did before the
   * switch existed, and a Run mode the case cannot start fails the way the Run
   * button would, instead of the palette quietly starting the one entry offered
   * (often Shell).
   */
  _commandPaletteAgent(caseName = this._commandPaletteRowCase()) {
    const choices = this._commandPaletteAgentChoices(caseName);
    if (choices.length < 2) return null;
    const runMode = this.runMode || this._runMode;
    return (
      choices.find((c) => c.id === this._commandPaletteAgentId) || choices.find((c) => c.id === runMode) || choices[0]
    );
  },

  /**
   * Each time the palette opens it forgets the last pick, so the row starts on
   * the Run button's mode (see _commandPaletteAgent). That default is resolved
   * per render, not here: the query can move the row to another case, which may
   * offer the Run button's mode when the first case did not.
   */
  _resetCommandPaletteAgent() {
    this._commandPaletteAgentId = null;
  },

  _cycleCommandPaletteAgent(delta) {
    const caseName = this._commandPaletteRowCase();
    const choices = this._commandPaletteAgentChoices(caseName);
    if (choices.length < 2) return;
    const at = Math.max(0, choices.findIndex((c) => c.id === this._commandPaletteAgent(caseName)?.id));
    this._commandPaletteAgentId = choices[(((at + delta) % choices.length) + choices.length) % choices.length].id;
    this.renderCommandPalette();
  },

  /**
   * Left/Right change the agent only while the new-session row is highlighted,
   * and the caret is at either query boundary, with no selection. Both arrows
   * stay in picker navigation after typing a case name; inside the query they
   * still edit text, as do modified arrows and selection changes.
   */
  _commandPaletteArrowCyclesAgent(e) {
    const active = (this.commandPaletteItems || [])[this.commandPaletteActiveIndex || 0];
    if (active?.type !== 'new-session') return false;
    if (this._commandPaletteAgentChoices(active.caseName).length < 2) return false;
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return false;
    const input = e.target;
    const value = typeof input?.value === 'string' ? input.value : '';
    const start = Number.isFinite(input?.selectionStart) ? input.selectionStart : value.length;
    const end = Number.isFinite(input?.selectionEnd) ? input.selectionEnd : start;
    if (start !== end) return false;
    return start <= 0 || end >= value.length;
  },

  _findCommandPaletteCaseMatch(query = '') {
    const needle = query.trim().toLowerCase();
    if (!needle || !Array.isArray(this.cases)) return null;

    const scoreCase = (caseItem) => {
      const name = String(caseItem?.name || '').trim();
      if (!name) return 0;
      const haystack = [
        name,
        caseItem?.path,
        caseItem?.casePath,
        caseItem?.workingDir,
        caseItem?.remote?.path,
        caseItem?.remote?.hostId,
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      const lowerName = name.toLowerCase();
      if (lowerName === needle) return 100;
      if (lowerName.startsWith(needle)) return 90;
      if (lowerName.includes(needle)) return 80;
      if (haystack.includes(needle)) return 60;
      return 0;
    };

    let best = null;
    let bestScore = 0;
    for (const caseItem of this.cases) {
      const score = scoreCase(caseItem);
      if (score > bestScore) {
        best = caseItem;
        bestScore = score;
      }
    }
    return best?.name || null;
  },

  renderCommandPalette() {
    const search = document.getElementById('commandPaletteSearch');
    const list = document.getElementById('commandPaletteList');
    if (!list) return;

    const query = search?.value || '';
    const items = this.buildCommandPaletteItems(query);
    this.commandPaletteItems = items;
    this.commandPaletteActiveIndex = Math.max(0, Math.min(this.commandPaletteActiveIndex || 0, items.length - 1));

    list.innerHTML = items
      .map((item, index) => {
        const active = index === this.commandPaletteActiveIndex ? ' active' : '';
        const icon = item.type === 'new-session' ? '+' : item.type === 'browse-sessions' ? '≡' : '›';
        const browse = item.type === 'browse-sessions' ? ' command-palette-item--browse' : '';
        const agent = item.type === 'new-session' ? this._renderCommandPaletteAgentPicker(item.mode, item.caseName) : '';
        return `
          <button class="command-palette-item${active}${browse}${agent ? ' command-palette-item--agent' : ''}" type="button" data-command-index="${index}">
            <span class="command-palette-icon" aria-hidden="true">${icon}</span>
            <span class="command-palette-text">
              <span class="command-palette-title">${escapeHtml(item.title)}</span>
              <span class="command-palette-subtitle">${escapeHtml(item.subtitle || '')}</span>
            </span>${agent}
          </button>
        `;
      })
      .join('');
  },

  /**
   * The new-session row's agent switch: arrows either side of the agent's logo
   * and name. Spans, not buttons: the row itself is a <button>. The switch is
   * aria-hidden (no nested buttons; the row's subtitle already names the agent),
   * and its arrows work by click through data-palette-agent-cycle. Nothing is
   * drawn when there is nothing to choose between.
   */
  _renderCommandPaletteAgentPicker(mode, caseName) {
    const choices = this._commandPaletteAgentChoices(caseName);
    if (choices.length < 2) return '';
    const agent = choices.find((c) => c.id === mode) || choices[0];
    return `
            <span class="command-palette-agent" aria-hidden="true" title="Agent for the new session (Left/Right to change)">
              <span class="command-palette-agent-arrow" data-palette-agent-cycle="prev">&lsaquo;</span>
              <span class="run-mode-dot ${escapeHtml(agent.id)}" aria-hidden="true"></span>
              <span class="command-palette-agent-label">${escapeHtml(agent.label)}</span>
              <span class="command-palette-agent-arrow" data-palette-agent-cycle="next">&rsaquo;</span>
            </span>`;
  },

  moveCommandPaletteSelection(delta) {
    const items = this.commandPaletteItems || this.buildCommandPaletteItems(document.getElementById('commandPaletteSearch')?.value || '');
    if (!items.length) return;
    this.commandPaletteActiveIndex = (this.commandPaletteActiveIndex + delta + items.length) % items.length;
    this.renderCommandPalette();
  },

  async activateCommandPaletteItem(index = this.commandPaletteActiveIndex || 0) {
    const item = (this.commandPaletteItems || [])[index];
    if (!item) return;

    this.closeCommandPalette();
    if (item.type === 'session' && item.sessionId) {
      await this.selectSession(item.sessionId);
      return;
    }
    if (item.type === 'browse-sessions') {
      this.openSessionManager();
      return;
    }
    if (item.type === 'new-session') {
      const caseSelect = document.getElementById('quickStartCase');
      if (caseSelect && item.caseName) {
        if (
          caseSelect.tagName === 'SELECT' &&
          typeof caseSelect.appendChild === 'function' &&
          !Array.from(caseSelect.options || []).some((option) => option.value === item.caseName)
        ) {
          const option = document.createElement('option');
          option.value = item.caseName;
          option.textContent = item.caseName;
          caseSelect.appendChild(option);
        }
        // selectQuickStartCase keeps the searchable combobox, dir display, and
        // persisted last-used case in sync with the palette's pick (COD-151);
        // fall back to a bare value set when the picker mixin isn't loaded.
        if (typeof this.selectQuickStartCase === 'function') {
          this.selectQuickStartCase(item.caseName);
        } else {
          caseSelect.value = item.caseName;
        }
      }
      // A one-shot launch of the picked agent: the same temporary _runMode swap
      // the custom-model entries and worktree launches use, so run() keeps its
      // launch lock and per-mode paths and the Run button's mode is untouched.
      const previousRunMode = this._runMode;
      if (item.mode) this._runMode = item.mode;
      try {
        await this.run();
      } finally {
        this._runMode = previousRunMode;
      }
    }
  },

  // ═══════════════════════════════════════════════════════════════
  // Session Manager Modal (COD-121)
  // Unified session list (GET /api/sessions/unified) reachable mid-session,
  // with a server-side search box. Reuses the history item renderer; clicking
  // a live row switches to it, a history row resumes the conversation.
  // ═══════════════════════════════════════════════════════════════

  async openSessionManager() {
    const modal = document.getElementById('sessionManagerModal');
    if (modal) {
      modal.classList.add('active');
      // Escape closes the modal even while focus is in the search input. A
      // modal-scoped listener is robust regardless of the global Escape chain
      // (which runs other close handlers first and can short-circuit). Wire once.
      if (!this._sessionManagerEscWired) {
        this._sessionManagerEscWired = true;
        modal.addEventListener('keydown', (e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            this.closeSessionManager();
          }
        });
      }
    }

    // Ensure cases are loaded so item subtitles can show "#caseName" labels.
    // Mirror loadHistorySessions(): prefer already-loaded this.cases.
    if (!Array.isArray(this.cases) || this.cases.length === 0) {
      try {
        const r = await fetch('/api/cases');
        const d = r.ok ? await r.json() : null;
        this.cases = d?.data || [];
      } catch {
        this.cases = this.cases || [];
      }
    }

    const search = document.getElementById('sessionManagerSearch');
    if (search) {
      // Wire the debounced search input once (lazy — the element exists by
      // the time the modal is first opened, and mixin methods are bound).
      if (!this._sessionManagerSearchWired) {
        this._sessionManagerSearchWired = true;
        search.addEventListener('input', () => {
          const value = search.value.trim();
          this._debouncedCall('sessionManagerSearch', () => this._loadSessionManagerList(value), 200);
        });
      }
      search.value = '';
      this._rememberOverlayFocus('_sessionManagerPrevFocus');
      search.focus();
    }
    await this._loadSessionManagerList('');
  },

  closeSessionManager() {
    const modal = document.getElementById('sessionManagerModal');
    // Same guard as closeCommandPalette — see the note there.
    if (!modal?.classList?.contains('active')) return;
    modal.classList.remove('active');
    this._restoreOverlayFocus('_sessionManagerPrevFocus', modal);
  },

  /** Replace the Session Manager list body with a single status line. */
  _setSessionManagerMessage(list, message) {
    list.replaceChildren();
    const line = document.createElement('p');
    line.className = 'empty-message';
    line.textContent = message;
    list.appendChild(line);
  },

  async _loadSessionManagerList(q = '') {
    this._sessionManagerQuery = q;
    const list = document.getElementById('sessionManagerList');
    if (!list) return;
    try {
      const url = '/api/sessions/unified?limit=200' + (q ? '&q=' + encodeURIComponent(q) : '');
      const res = await fetch(url);
      const data = await res.json().catch(() => null);
      // ApiResponse envelope: { success: true, data: { sessions, total } }.
      // Surface failures instead of rendering them as an empty result set.
      if (!res.ok || !data || data.success === false || !data.data) {
        this._setSessionManagerMessage(list, data?.error || `Failed to load sessions (HTTP ${res.status})`);
        return;
      }
      const sessions = data.data.sessions || [];
      list.replaceChildren();
      if (sessions.length === 0) {
        this._setSessionManagerMessage(list, q ? 'No sessions match your search' : 'No sessions found');
        return;
      }
      for (const s of sessions) {
        // Adapt UnifiedSessionItem (lastActivityAt epoch-ms, optional fields) to
        // the history-record shape _buildHistoryItem renders (lastModified date
        // string, sizeBytes, firstPrompt).
        const record = {
          sessionId: s.sessionId,
          workingDir: s.workingDir || '',
          sizeBytes: s.sizeBytes ?? 0,
          lastModified: new Date(s.lastActivityAt ?? s.createdAt ?? Date.now()).toISOString(),
          firstPrompt: s.firstPrompt || s.name || '',
          // Must be carried explicitly: this record is a re-projection, so any
          // field omitted here silently vanishes from the Cmd+K list (#266).
          gitBranch: s.gitBranch,
          worktreeName: s.worktreeName,
          worktreeRepo: s.worktreeRepo,
          mode: s.mode,
          claudeSessionId: s.claudeSessionId,
          resumeId: s.resumeId,
        };
        const isLive = !!this.sessions?.has?.(s.sessionId);
        const item = this._buildHistoryItem(record, this.cases, {
          showViewAll: false,
          onActivate: () => {
            this.closeSessionManager();
            if (isLive) {
              void this.selectSession(s.sessionId);
            } else if (record.workingDir) {
              // History rows are keyed by the Claude conversation UUID; resumed
              // sessions carry theirs separately as claudeSessionId.
              void this.resumeHistorySession(
                s.claudeSessionId || s.sessionId,
                record.workingDir,
                undefined,
                s.mode,
                s.resumeId,
                s.sessionId
              );
            }
          },
        });
        list.appendChild(item);
      }
    } catch (err) {
      console.error('[_loadSessionManagerList]', err);
      this._setSessionManagerMessage(list, 'Failed to load sessions');
    }
  },

  // ═══════════════════════════════════════════════════════════════
  // Away Digest Modal
  // ═══════════════════════════════════════════════════════════════

  async openAwayDigest(range = 'since-last-visit') {
    this.awayDigestRange = range;
    this._awayDigestLoadedSuccessfully = false;
    this._awayDigestSinceLastVisitGeneratedAt = undefined;
    const modal = document.getElementById('awayDigestModal');
    if (modal) modal.classList.add('active');
    this.updateAwayDigestRangeControls();
    await this.loadAwayDigest();
  },

  closeAwayDigest() {
    const modal = document.getElementById('awayDigestModal');
    const generatedAt = this._awayDigestSinceLastVisitGeneratedAt;
    if (Number.isFinite(generatedAt)) {
      try {
        localStorage.setItem(AWAY_DIGEST_LAST_VIEWED_KEY, String(generatedAt));
      } catch (err) {
        console.warn('Failed to save away digest last-viewed marker:', err);
      }
    }
    if (modal) modal.classList.remove('active');
  },

  /**
   * COD-121: live-refresh the unified session list when sessions change
   * (created/updated/deleted via SSE). Only touches surfaces that are currently
   * showing — the open Session Manager modal and/or the visible welcome list —
   * and is debounced so an event burst collapses into one re-fetch. The current
   * search query is preserved.
   */
  _onSessionListMaybeChanged() {
    const modal = document.getElementById('sessionManagerModal');
    if (modal && modal.classList.contains('active')) {
      this._debouncedCall(
        'sessionManagerRefresh',
        () => this._loadSessionManagerList(this._sessionManagerQuery || ''),
        400
      );
    }
    const welcome = document.getElementById('welcomeOverlay');
    if (welcome && welcome.classList.contains('visible')) {
      this._debouncedCall('welcomeHistoryRefresh', () => this.loadHistorySessions(), 600);
    }
  },

  setAwayDigestRange(range) {
    this.awayDigestRange = range;
    this._awayDigestLoadedSuccessfully = false;
    this.updateAwayDigestRangeControls();
    this.loadAwayDigest();
  },

  updateAwayDigestRangeControls() {
    const range = this.awayDigestRange || 'since-last-visit';
    document.querySelectorAll('[data-away-range]').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.awayRange === range);
    });
    const customRange = document.getElementById('awayDigestCustomRange');
    if (customRange) customRange.classList.toggle('active', range === 'custom');
    if (range === 'custom') this.ensureAwayDigestCustomDefaults();
  },

  ensureAwayDigestCustomDefaults() {
    const sinceInput = document.getElementById('awayDigestCustomSince');
    const untilInput = document.getElementById('awayDigestCustomUntil');
    if (!sinceInput || !untilInput) return;

    const now = new Date();
    if (!untilInput.value) untilInput.value = this.formatAwayDigestDateTimeLocal(now);
    if (!sinceInput.value) {
      const since = new Date(now.getTime() - 60 * 60 * 1000);
      sinceInput.value = this.formatAwayDigestDateTimeLocal(since);
    }
  },

  formatAwayDigestDateTimeLocal(date) {
    const pad = value => String(value).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
  },

  async loadAwayDigest() {
    const summaryEl = document.getElementById('awayDigestSummary');
    const freshnessEl = document.getElementById('awayDigestFreshness');
    const sectionsEl = document.getElementById('awayDigestSections');
    if (summaryEl) summaryEl.innerHTML = '<div class="away-digest-loading">Loading digest...</div>';
    if (freshnessEl) freshnessEl.textContent = '';
    if (sectionsEl) sectionsEl.innerHTML = '';

    try {
      const range = this.awayDigestRange || 'since-last-visit';
      const params = new URLSearchParams({ range });

      if (range === 'since-last-visit') {
        const lastViewed = this.readAwayDigestLastViewed();
        if (Number.isFinite(lastViewed)) params.set('lastViewed', String(lastViewed));
      }

      if (range === 'custom') {
        this.ensureAwayDigestCustomDefaults();
        const since = this.readAwayDigestDateTimeInput('awayDigestCustomSince');
        const until = this.readAwayDigestDateTimeInput('awayDigestCustomUntil');
        if (!Number.isFinite(since)) {
          throw new Error('Choose a custom start time');
        }
        params.set('since', String(since));
        if (Number.isFinite(until)) params.set('until', String(until));
      }

      const response = await fetch(`/api/away-digest?${params.toString()}`);
      const data = await response.json();
      if (!response.ok || !data.success) {
        throw new Error(data.error || 'Failed to load away digest');
      }

      this._awayDigestLoadedSuccessfully = true;
      this._awayDigestGeneratedAt = data.digest.generatedAt;
      if (range === 'since-last-visit') {
        this._awayDigestSinceLastVisitGeneratedAt = data.digest.generatedAt;
      }
      this.renderAwayDigest(data.digest);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to load away digest';
      console.error('Failed to fetch away digest:', err);
      if (summaryEl) summaryEl.innerHTML = '<div class="away-digest-load-error">Failed to load away digest</div>';
      if (sectionsEl) {
        sectionsEl.innerHTML = `<div class="empty-message">${escapeHtml(message)}</div>`;
      }
      this.showToast(message, 'error');
    }
  },

  readAwayDigestLastViewed() {
    try {
      const value = localStorage.getItem(AWAY_DIGEST_LAST_VIEWED_KEY);
      const parsed = Number(value);
      return Number.isFinite(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  },

  readAwayDigestDateTimeInput(id) {
    const input = document.getElementById(id);
    if (!input || !input.value) return undefined;
    const parsed = Date.parse(input.value);
    return Number.isFinite(parsed) ? parsed : undefined;
  },

  renderAwayDigest(digest) {
    const summaryEl = document.getElementById('awayDigestSummary');
    const freshnessEl = document.getElementById('awayDigestFreshness');
    const sectionsEl = document.getElementById('awayDigestSections');
    if (!summaryEl || !freshnessEl || !sectionsEl) return;

    const inputTokens = digest.totals.inputTokens || 0;
    const outputTokens = digest.totals.outputTokens || 0;
    const estimatedCost = digest.totals.estimatedCost || 0;
    summaryEl.innerHTML = `
      <div class="away-digest-card">
        <span class="away-digest-card-label">Needs Attention</span>
        <span class="away-digest-card-value">${digest.totals.needsAttention}</span>
      </div>
      <div class="away-digest-card">
        <span class="away-digest-card-label">Completed</span>
        <span class="away-digest-card-value">${digest.totals.completed}</span>
      </div>
      <div class="away-digest-card">
        <span class="away-digest-card-label">Active Sessions</span>
        <span class="away-digest-card-value">${digest.totals.activeSessions}</span>
      </div>
      <div class="away-digest-card">
        <span class="away-digest-card-label">Tokens</span>
        <span class="away-digest-card-value">${this.formatTokens(inputTokens + outputTokens)}</span>
        <span class="away-digest-card-cost">~$${estimatedCost.toFixed(2)}</span>
      </div>
    `;

    const freshnessNotes = [];
    if (digest.dataFreshness.runSummariesLiveOnly || digest.dataFreshness.subagentsLiveOnly) {
      freshnessNotes.push('Run summaries and subagent completions use recent live state; lifecycle and token stats are persisted.');
    }
    if (digest.totals.tokenWindowPrecision === 'day') {
      freshnessNotes.push('Token totals are aggregated at day precision.');
    }
    freshnessEl.textContent = freshnessNotes.join(' ');

    sectionsEl.innerHTML = AWAY_DIGEST_SECTIONS
      .map(([key, title]) => this.renderAwayDigestSection(title, digest.sections[key] || []))
      .join('');
    this.attachAwayDigestActions();
  },

  renderAwayDigestSection(title, items) {
    const count = items.length;
    const body = count
      ? items.map(item => this.renderAwayDigestItem(item)).join('')
      : '<div class="away-digest-empty">No items</div>';
    return `
      <section class="away-digest-section">
        <div class="away-digest-section-title">
          <h4>${escapeHtml(title)}</h4>
          <span>${count}</span>
        </div>
        ${body}
      </section>
    `;
  },

  renderAwayDigestItem(item) {
    const sourceLabel = this.formatAwayDigestSource(item.source);
    const sessionLabel = item.sessionName || item.sessionId || '';
    const detail = item.detail ? `<div class="away-digest-item-detail">${escapeHtml(item.detail)}</div>` : '';
    const action = item.link ? `
      <button class="away-digest-action"
              data-away-link-type="${escapeHtml(item.link.type)}"
              data-away-session-id="${escapeHtml(item.link.sessionId || '')}">
        Open
      </button>
    ` : '';
    return `
      <article class="away-digest-item away-digest-${escapeHtml(item.severity)}">
        <div class="away-digest-item-main">
          <div class="away-digest-item-meta">
            <span>${escapeHtml(this.formatAwayDigestTimestamp(item.timestamp))}</span>
            <span>${escapeHtml(sourceLabel)}</span>
            ${sessionLabel ? `<span>${escapeHtml(sessionLabel)}</span>` : ''}
          </div>
          <div class="away-digest-item-title">${escapeHtml(item.title)}</div>
          ${detail}
        </div>
        ${action}
      </article>
    `;
  },

  attachAwayDigestActions() {
    const sectionsEl = document.getElementById('awayDigestSections');
    if (!sectionsEl) return;
    sectionsEl.querySelectorAll('[data-away-link-type]').forEach(button => {
      button.addEventListener('click', () => {
        this.openAwayDigestItem(button.dataset.awayLinkType, button.dataset.awaySessionId || undefined);
      });
    });
  },

  async openAwayDigestItem(type, sessionId) {
    if (type === 'session' && sessionId) {
      await this.selectSession(sessionId);
      this.closeAwayDigest();
      return;
    }
    if (type === 'run_summary' && sessionId) {
      await this.openRunSummary(sessionId);
      this.closeAwayDigest();
      return;
    }
    if (type === 'lifecycle') {
      this.openLifecycleLog();
      this.closeAwayDigest();
    }
  },

  formatAwayDigestTimestamp(timestamp) {
    if (!Number.isFinite(timestamp)) return '';
    return new Date(timestamp).toLocaleString([], {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
  },

  formatAwayDigestSource(source) {
    const labels = {
      lifecycle: 'Lifecycle',
      run_summary: 'Run Summary',
      status: 'Status',
      token_stats: 'Token Stats',
      subagent: 'Subagent',
    };
    return labels[source] || source;
  },

  // ═══════════════════════════════════════════════════════════════
  // Token Statistics Modal
  // ═══════════════════════════════════════════════════════════════

  async openTokenStats() {
    try {
      const response = await fetch('/api/token-stats');
      const data = await response.json();
      if (data.success) {
        this.renderTokenStats(data.data);
        document.getElementById('tokenStatsModal').classList.add('active');
      } else {
        this.showToast('Failed to load token stats', 'error');
      }
    } catch (err) {
      console.error('Failed to fetch token stats:', err);
      this.showToast('Failed to load token stats', 'error');
    }
  },

  renderTokenStats(data) {
    const { daily, totals } = data;

    // Calculate period totals
    const today = new Date().toISOString().split('T')[0];
    const todayData = daily.find(d => d.date === today) || { inputTokens: 0, outputTokens: 0, estimatedCost: 0 };

    // Last 7 days totals (for summary card)
    const sevenDaysAgo = new Date();
    sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);
    const last7Days = daily.filter(d => new Date(d.date) >= sevenDaysAgo);
    const weekInput = last7Days.reduce((sum, d) => sum + d.inputTokens, 0);
    const weekOutput = last7Days.reduce((sum, d) => sum + d.outputTokens, 0);
    const weekCost = this.estimateCost(weekInput, weekOutput);

    // Lifetime totals (from aggregate stats)
    const lifetimeInput = totals.totalInputTokens;
    const lifetimeOutput = totals.totalOutputTokens;
    const lifetimeCost = this.estimateCost(lifetimeInput, lifetimeOutput);

    // Render summary cards
    const summaryEl = document.getElementById('statsSummary');
    summaryEl.innerHTML = `
      <div class="stat-card">
        <span class="stat-card-label">Today</span>
        <span class="stat-card-value">${this.formatTokens(todayData.inputTokens + todayData.outputTokens)}</span>
        <span class="stat-card-cost">~$${todayData.estimatedCost.toFixed(2)}</span>
      </div>
      <div class="stat-card">
        <span class="stat-card-label">7 Days</span>
        <span class="stat-card-value">${this.formatTokens(weekInput + weekOutput)}</span>
        <span class="stat-card-cost">~$${weekCost.toFixed(2)}</span>
      </div>
      <div class="stat-card">
        <span class="stat-card-label">Lifetime</span>
        <span class="stat-card-value">${this.formatTokens(lifetimeInput + lifetimeOutput)}</span>
        <span class="stat-card-cost">~$${lifetimeCost.toFixed(2)}</span>
      </div>
    `;

    // Render bar chart (last 7 days)
    const chartEl = document.getElementById('statsChart');
    const daysEl = document.getElementById('statsChartDays');

    // Get last 7 days (fill gaps with empty data)
    const chartData = [];
    for (let i = 6; i >= 0; i--) {
      const date = new Date();
      date.setDate(date.getDate() - i);
      const dateStr = date.toISOString().split('T')[0];
      const dayData = daily.find(d => d.date === dateStr);
      chartData.push({
        date: dateStr,
        dayName: date.toLocaleDateString('en-US', { weekday: 'short' }),
        tokens: dayData ? dayData.inputTokens + dayData.outputTokens : 0,
        cost: dayData ? dayData.estimatedCost : 0,
      });
    }

    // Find max for scaling
    const maxTokens = Math.max(...chartData.map(d => d.tokens), 1);

    chartEl.innerHTML = chartData.map(d => {
      const height = Math.max((d.tokens / maxTokens) * 100, 3);
      const tooltip = `${d.dayName}: ${this.formatTokens(d.tokens)} (~$${d.cost.toFixed(2)})`;
      return `<div class="bar" style="height: ${height}%" data-tooltip="${tooltip}"></div>`;
    }).join('');

    daysEl.innerHTML = chartData.map(d => `<span>${d.dayName}</span>`).join('');

    // Render table (last 14 days with data)
    const tableEl = document.getElementById('statsTable');
    const tableData = daily.slice(0, 14);

    if (tableData.length === 0) {
      tableEl.innerHTML = '<div class="stats-no-data">No usage data recorded yet</div>';
    } else {
      tableEl.innerHTML = `
        <div class="stats-table-header">
          <span>Date</span>
          <span>Input</span>
          <span>Output</span>
          <span>Cost</span>
        </div>
        ${tableData.map(d => {
          const dateObj = new Date(d.date + 'T00:00:00');
          const dateStr = dateObj.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
          return `
            <div class="stats-table-row">
              <span class="cell cell-date">${dateStr}</span>
              <span class="cell">${this.formatTokens(d.inputTokens)}</span>
              <span class="cell">${this.formatTokens(d.outputTokens)}</span>
              <span class="cell cell-cost">$${d.estimatedCost.toFixed(2)}</span>
            </div>
          `;
        }).join('')}
      `;
    }
  },

  closeTokenStats() {
    const modal = document.getElementById('tokenStatsModal');
    if (modal) {
      modal.classList.remove('active');
    }
  },


  // ═══════════════════════════════════════════════════════════════
  // Monitor Panel (combined Mux Sessions + Background Tasks)
  // ═══════════════════════════════════════════════════════════════

  async toggleMonitorPanel() {
    const panel = document.getElementById('monitorPanel');
    const toggleBtn = document.getElementById('monitorToggleBtn');
    panel.classList.toggle('open');

    if (panel.classList.contains('open')) {
      // applyMonitorVisibility() sets inline display:none when the "Show Monitor"
      // setting is off — clear it so transient opens (session-tab task badge) work
      panel.style.display = '';
      // Load screens and start stats collection
      await this.loadMuxSessions();
      await fetch('/api/mux-sessions/stats/start', { method: 'POST' });
      this.renderTaskPanel();
      if (toggleBtn) toggleBtn.innerHTML = '&#x25BC;'; // Down arrow when open
    } else {
      // Stop stats collection when panel is closed
      await fetch('/api/mux-sessions/stats/stop', { method: 'POST' });
      if (toggleBtn) toggleBtn.innerHTML = '&#x25B2;'; // Up arrow when closed
    }
  },

  // Legacy alias for task panel toggle (used by session tab badge)
  toggleTaskPanel() {
    this.toggleMonitorPanel();
  },

  // ═══════════════════════════════════════════════════════════════
  // Monitor and Subagents Panel Detach & Drag
  // ═══════════════════════════════════════════════════════════════

  toggleMonitorDetach() {
    this._togglePanelDetach('monitorPanel', 'monitorPanelHeader', 'monitorDetachBtn');
  },

  toggleSubagentsDetach() {
    this._togglePanelDetach('subagentsPanel', 'subagentsPanelHeader', 'subagentsDetachBtn');
  },

  /** Float a bottom panel as a draggable window, or dock it back. */
  _togglePanelDetach(panelId, headerId, detachBtnId) {
    const panel = document.getElementById(panelId);
    const detachBtn = document.getElementById(detachBtnId);

    if (panel.classList.contains('detached')) {
      // Re-attach to bottom
      panel.classList.remove('detached');
      panel.style.top = '';
      panel.style.left = '';
      panel.style.width = '';
      panel.style.height = '';
      if (detachBtn) {
        detachBtn.innerHTML = '&#x29C9;'; // Detach icon (two overlapping squares)
        detachBtn.title = 'Detach panel';
      }
    } else {
      // Detach as floating window
      panel.classList.add('detached');
      panel.classList.add('open'); // Ensure it's visible
      if (detachBtn) {
        detachBtn.innerHTML = '&#x229E;'; // Attach icon (squared plus - dock back)
        detachBtn.title = 'Attach panel';
      }
      this._setupPanelDrag(panelId, headerId);
    }
  },

  /** Let a detached panel be dragged by its header, kept inside the viewport. */
  _setupPanelDrag(panelId, headerId) {
    const panel = document.getElementById(panelId);
    const header = document.getElementById(headerId);

    if (!panel || !header) return;

    let isDragging = false;
    let startX, startY, startLeft, startTop;

    const onStart = (e) => {
      // Only drag from header, not from buttons
      if (e.target.closest('button')) return;
      if (!panel.classList.contains('detached')) return;

      isDragging = true;
      const coords = getEventCoords(e);
      startX = coords.clientX;
      startY = coords.clientY;
      const rect = panel.getBoundingClientRect();
      startLeft = rect.left;
      startTop = rect.top;

      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onEnd);
      document.addEventListener('touchmove', onMove, { passive: false });
      document.addEventListener('touchend', onEnd);
      e.preventDefault();
    };

    const onMove = (e) => {
      if (!isDragging) return;

      const coords = getEventCoords(e);
      const dx = coords.clientX - startX;
      const dy = coords.clientY - startY;

      let newLeft = startLeft + dx;
      let newTop = startTop + dy;

      // Keep within viewport bounds
      const rect = panel.getBoundingClientRect();
      newLeft = Math.max(0, Math.min(window.innerWidth - rect.width, newLeft));
      newTop = Math.max(0, Math.min(window.innerHeight - rect.height, newTop));

      panel.style.left = newLeft + 'px';
      panel.style.top = newTop + 'px';
    };

    const onEnd = () => {
      isDragging = false;
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onEnd);
      document.removeEventListener('touchmove', onMove);
      document.removeEventListener('touchend', onEnd);
    };

    // Remove existing listeners before adding new ones
    header.removeEventListener('mousedown', header._dragHandler);
    header.removeEventListener('touchstart', header._touchDragHandler);
    header._dragHandler = onStart;
    header._touchDragHandler = onStart;
    header.addEventListener('mousedown', onStart);
    header.addEventListener('touchstart', onStart, { passive: false });
  },

  renderTaskPanel() {
    this._debouncedCall('taskPanel', this._renderTaskPanelImmediate);
  },

  _renderTaskPanelImmediate() {
    const session = this.sessions.get(this.activeSessionId);
    const body = document.getElementById('backgroundTasksBody');
    const stats = document.getElementById('taskPanelStats');
    const section = document.getElementById('backgroundTasksSection');

    if (!session || !session.taskTree || session.taskTree.length === 0) {
      // Hide the entire section when there are no background tasks
      if (section) section.style.display = 'none';
      body.innerHTML = '';
      stats.textContent = '0 tasks';
      return;
    }

    // Show the section when there are tasks
    if (section) section.style.display = '';

    const taskStats = session.taskStats || { running: 0, completed: 0, failed: 0, total: 0 };
    stats.textContent = `${taskStats.running} running, ${taskStats.completed} done`;

    // Render task tree recursively
    const renderTask = (task, allTasks) => {
      const statusIcon = task.status === 'running' ? '' :
                        task.status === 'completed' ? '&#x2713;' : '&#x2717;';
      const duration = task.endTime
        ? `${((task.endTime - task.startTime) / 1000).toFixed(1)}s`
        : `${((Date.now() - task.startTime) / 1000).toFixed(0)}s...`;

      let childrenHtml = '';
      if (task.children && task.children.length > 0) {
        childrenHtml = '<div class="task-children">';
        for (const childId of task.children) {
          // Find child task in allTasks map
          const childTask = allTasks.find(t => t.id === childId);
          if (childTask) {
            childrenHtml += `<div class="task-node">${renderTask(childTask, allTasks)}</div>`;
          }
        }
        childrenHtml += '</div>';
      }

      return `
        <div class="task-item">
          <span class="task-status-icon ${task.status}">${statusIcon}</span>
          <div class="task-info">
            <div class="task-description">${escapeHtml(task.description)}</div>
            <div class="task-meta">
              <span class="task-type">${task.subagentType}</span>
              <span>${duration}</span>
            </div>
          </div>
        </div>
        ${childrenHtml}
      `;
    };

    // Flatten all tasks for lookup
    const allTasks = this.flattenTaskTree(session.taskTree);

    // Render only root tasks (those without parents or with null parentId)
    let html = '<div class="task-tree">';
    for (const task of session.taskTree) {
      html += `<div class="task-node">${renderTask(task, allTasks)}</div>`;
    }
    html += '</div>';

    body.innerHTML = html;
  },

  flattenTaskTree(tasks, result = []) {
    for (const task of tasks) {
      result.push(task);
      // Children are stored as IDs, not nested objects in taskTree
      // The task tree from server already has the structure we need
    }
    return result;
  },


  // ═══════════════════════════════════════════════════════════════
  // Subagent Panel (Claude Code Background Agents)
  // ═══════════════════════════════════════════════════════════════

  updateSubagentBadge() {
    const badge = this.$('subagentCountBadge');
    const activeCount = Array.from(this.subagents.values()).filter(s => s.status === 'active' || s.status === 'idle').length;

    // Update badge with active count
    if (badge) {
      badge.textContent = activeCount > 0 ? activeCount : '';
    }
  },

  renderSubagentPanel() {
    // Debounce renders at 150ms to prevent excessive DOM updates from rapid subagent events
    if (this._subagentPanelRenderTimeout) {
      clearTimeout(this._subagentPanelRenderTimeout);
    }
    this._subagentPanelRenderTimeout = setTimeout(() => {
      scheduleBackground(() => this._renderSubagentPanelImmediate());
    }, 150);
  },

  _renderSubagentPanelImmediate() {
    const list = this.$('subagentList');
    if (!list) return;

    // Always update badge count
    this.updateSubagentBadge();

    // Always update monitor panel (even if subagent panel is hidden)
    this.renderMonitorSubagents();

    // If panel is not visible, don't render content
    if (!this.subagentPanelVisible) {
      return;
    }

    // Render subagent list
    if (this.subagents.size === 0) {
      list.innerHTML = '<div class="subagent-empty">No background agents detected</div>';
      return;
    }

    const html = [];
    const sorted = Array.from(this.subagents.values()).sort((a, b) => {
      // Active first, then by last activity
      if (a.status === 'active' && b.status !== 'active') return -1;
      if (b.status === 'active' && a.status !== 'active') return 1;
      return (b.lastActivityAt || 0) - (a.lastActivityAt || 0);
    });

    for (const agent of sorted) {
      const isActive = this.activeSubagentId === agent.agentId;
      const statusClass = agent.status === 'active' ? 'active' : agent.status === 'idle' ? 'idle' : 'completed';
      const activity = this.subagentActivity.get(agent.agentId) || [];
      const lastActivity = activity[activity.length - 1];
      const lastTool = lastActivity?.type === 'tool' ? lastActivity.tool : null;
      const hasWindow = this.subagentWindows.has(agent.agentId);
      const canKill = agent.status === 'active' || agent.status === 'idle';
      const modelBadge = agent.modelShort
        ? `<span class="subagent-model-badge ${escapeHtml(agent.modelShort)}">${escapeHtml(agent.modelShort)}</span>`
        : '';

      const teammateInfo = this.getTeammateInfo(agent);
      const displayName = teammateInfo ? teammateInfo.name : (agent.description || agent.agentId.substring(0, 7));
      const teammateBadge = this.getTeammateBadgeHtml(agent);
      const agentIcon = teammateInfo ? `<span class="subagent-icon teammate-dot teammate-color-${teammateInfo.color}">●</span>` : '<span class="subagent-icon">🤖</span>';
      html.push(`
        <div class="subagent-item ${statusClass} ${isActive ? 'selected' : ''}${teammateInfo ? ' is-teammate' : ''}"
             onclick="app.selectSubagent(${escapeHtml(JSON.stringify(agent.agentId))})"
             ondblclick="app.openSubagentWindow(${escapeHtml(JSON.stringify(agent.agentId))})"
             title="Double-click to open tracking window">
          <div class="subagent-header">
            ${agentIcon}
            <span class="subagent-id" title="${escapeHtml(agent.description || agent.agentId)}">${escapeHtml(displayName.length > 40 ? displayName.substring(0, 40) + '...' : displayName)}</span>
            ${teammateBadge}
            ${modelBadge}
            <span class="subagent-status ${statusClass}">${agent.status}</span>
            ${canKill ? `<button class="subagent-kill-btn" onclick="event.stopPropagation(); app.killSubagent(${escapeHtml(JSON.stringify(agent.agentId))})" title="Kill agent">&#x2715;</button>` : ''}
            <button class="subagent-window-btn" onclick="event.stopPropagation(); app.${hasWindow ? 'closeSubagentWindow' : 'openSubagentWindow'}(${escapeHtml(JSON.stringify(agent.agentId))})" title="${hasWindow ? 'Close window' : 'Open in window'}">
              ${hasWindow ? '✕' : '⧉'}
            </button>
          </div>
          <div class="subagent-meta">
            <span class="subagent-tools">${agent.toolCallCount} tools</span>
            ${lastTool ? `<span class="subagent-last-tool">${this.getToolIcon(lastTool)} ${lastTool}</span>` : ''}
          </div>
        </div>
      `);
    }

    list.innerHTML = html.join('');
  },

  selectSubagent(agentId) {
    this.activeSubagentId = agentId;
    this.renderSubagentPanel();
    this.renderSubagentDetail();
  },

  renderSubagentDetail() {
    const detail = this.$('subagentDetail');
    if (!detail) return;

    if (!this.activeSubagentId) {
      detail.innerHTML = '<div class="subagent-empty">Select an agent to view details</div>';
      return;
    }

    const agent = this.subagents.get(this.activeSubagentId);
    const activity = this.subagentActivity.get(this.activeSubagentId) || [];

    if (!agent) {
      detail.innerHTML = '<div class="subagent-empty">Agent not found</div>';
      return;
    }

    const activityHtml = activity.slice(-30).map(a => {
      const time = new Date(a.timestamp).toLocaleTimeString('en-US', { hour12: false });
      if (a.type === 'tool') {
        const toolDetail = this.getToolDetailExpanded(a.tool, a.input, a.fullInput, a.toolUseId);
        return `<div class="subagent-activity tool" data-tool-use-id="${escapeHtml(a.toolUseId || '')}">
          <span class="time">${time}</span>
          <span class="icon">${this.getToolIcon(a.tool)}</span>
          <span class="name">${escapeHtml(a.tool)}</span>
          <span class="detail">${escapeHtml(toolDetail.primary)}</span>
          ${toolDetail.hasMore ? `<button class="tool-expand-btn" onclick="app.toggleToolParams(${escapeHtml(JSON.stringify(a.toolUseId))})">▶</button>` : ''}
          ${toolDetail.hasMore ? `<div class="tool-params-expanded" id="tool-params-${escapeHtml(a.toolUseId)}" style="display:none;"><pre>${escapeHtml(JSON.stringify(a.fullInput || a.input, null, 2))}</pre></div>` : ''}
        </div>`;
      } else if (a.type === 'tool_result') {
        const icon = a.isError ? '❌' : '📄';
        const statusClass = a.isError ? 'error' : '';
        const sizeInfo = a.contentLength > 500 ? ` (${this.formatBytes(a.contentLength)})` : '';
        const preview = a.preview.length > 80 ? a.preview.substring(0, 80) + '...' : a.preview;
        return `<div class="subagent-activity tool-result ${statusClass}">
          <span class="time">${time}</span>
          <span class="icon">${icon}</span>
          <span class="name">${escapeHtml(a.tool || 'result')}</span>
          <span class="detail">${escapeHtml(preview)}${sizeInfo}</span>
        </div>`;
      } else if (a.type === 'progress') {
        // Check for hook events
        const isHook = a.hookEvent || a.hookName;
        const icon = isHook ? '🪝' : (a.progressType === 'query_update' ? '⟳' : '✓');
        const hookClass = isHook ? ' hook' : '';
        const displayText = isHook ? (a.hookName || a.hookEvent) : (a.query || a.progressType);
        return `<div class="subagent-activity progress${hookClass}">
          <span class="time">${time}</span>
          <span class="icon">${icon}</span>
          <span class="detail">${escapeHtml(displayText)}</span>
        </div>`;
      } else if (a.type === 'message') {
        const preview = a.text.length > 100 ? a.text.substring(0, 100) + '...' : a.text;
        return `<div class="subagent-activity message">
          <span class="time">${time}</span>
          <span class="icon">💬</span>
          <span class="detail">${escapeHtml(preview)}</span>
        </div>`;
      }
      return '';
    }).join('');

    const detailTitle = agent.description || `Agent ${agent.agentId}`;
    const modelBadge = agent.modelShort
      ? `<span class="subagent-model-badge ${escapeHtml(agent.modelShort)}">${escapeHtml(agent.modelShort)}</span>`
      : '';
    const tokenStats = (agent.totalInputTokens || agent.totalOutputTokens)
      ? `<span>Tokens: ${this.formatTokenCount(agent.totalInputTokens || 0)}↓ ${this.formatTokenCount(agent.totalOutputTokens || 0)}↑</span>`
      : '';

    detail.innerHTML = `
      <div class="subagent-detail-header">
        <span class="subagent-id" title="${escapeHtml(agent.description || agent.agentId)}">${escapeHtml(detailTitle.length > 60 ? detailTitle.substring(0, 60) + '...' : detailTitle)}</span>
        ${modelBadge}
        <span class="subagent-status ${agent.status}">${agent.status}</span>
        <button class="subagent-transcript-btn" onclick="app.viewSubagentTranscript(${escapeHtml(JSON.stringify(agent.agentId))})">
          View Full Transcript
        </button>
      </div>
      <div class="subagent-detail-stats">
        <span>Tools: ${agent.toolCallCount}</span>
        <span>Entries: ${agent.entryCount}</span>
        <span>Size: ${(agent.fileSize / 1024).toFixed(1)}KB</span>
        ${tokenStats}
      </div>
      <div class="subagent-activity-log">
        ${activityHtml || '<div class="subagent-empty">No activity yet</div>'}
      </div>
    `;
  },

  toggleToolParams(toolUseId) {
    const el = document.getElementById(`tool-params-${toolUseId}`);
    if (!el) return;
    const btn = el.previousElementSibling;
    if (el.style.display === 'none') {
      el.style.display = 'block';
      if (btn) btn.textContent = '▼';
    } else {
      el.style.display = 'none';
      if (btn) btn.textContent = '▶';
    }
  },

  formatTokenCount(count) {
    if (count >= 1000000) return (count / 1000000).toFixed(1) + 'M';
    if (count >= 1000) return (count / 1000).toFixed(1) + 'k';
    return count.toString();
  },

  formatBytes(bytes) {
    if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + 'MB';
    if (bytes >= 1024) return (bytes / 1024).toFixed(1) + 'KB';
    return bytes + 'B';
  },

  getToolIcon(tool) {
    const icons = {
      WebSearch: '🔍',
      WebFetch: '🌐',
      Read: '📖',
      Write: '📝',
      Edit: '✏️',
      Bash: '💻',
      Glob: '📁',
      Grep: '🔎',
      Task: '🤖',
    };
    return icons[tool] || '🔧';
  },

  getToolDetail(tool, input) {
    if (!input) return '';
    if (tool === 'WebSearch' && input.query) return `"${input.query}"`;
    if (tool === 'WebFetch' && input.url) return input.url;
    if (tool === 'Read' && input.file_path) return input.file_path;
    if ((tool === 'Write' || tool === 'Edit') && input.file_path) return input.file_path;
    if (tool === 'Bash' && input.command) {
      const cmd = input.command;
      return cmd.length > 40 ? cmd.substring(0, 40) + '...' : cmd;
    }
    if (tool === 'Glob' && input.pattern) return input.pattern;
    if (tool === 'Grep' && input.pattern) return input.pattern;
    return '';
  },

  getToolDetailExpanded(tool, input, fullInput, toolUseId) {
    const primary = this.getToolDetail(tool, input);
    // Check if there are additional params beyond the primary one
    const primaryKeys = ['query', 'url', 'file_path', 'command', 'pattern'];
    const inputKeys = Object.keys(fullInput || input || {});
    const extraKeys = inputKeys.filter(k => !primaryKeys.includes(k));
    const hasMore = extraKeys.length > 0 || (fullInput && JSON.stringify(fullInput).length > 100);
    return { primary, hasMore, fullInput: fullInput || input };
  },

  async killSubagent(agentId) {
    try {
      const res = await this._apiDelete(`/api/subagents/${agentId}`);
      const data = await res?.json();
      if (data?.success) {
        // Update local state
        const agent = this.subagents.get(agentId);
        if (agent) {
          agent.status = 'completed';
          this.subagents.set(agentId, agent);
        }
        this.renderSubagentPanel();
        this.renderSubagentDetail();
        this.updateSubagentWindows();
        this.showToast(`Subagent ${agentId.substring(0, 7)} killed`, 'success');
      } else {
        this.showToast(data.error || 'Failed to kill subagent', 'error');
      }
    } catch (err) {
      console.error('Failed to kill subagent:', err);
      this.showToast('Failed to kill subagent: ' + err.message, 'error');
    }
  },

  async viewSubagentTranscript(agentId) {
    try {
      const res = await fetch(`/api/subagents/${agentId}/transcript?format=formatted`);
      const data = await res.json();

      if (!data.success) {
        alert('Failed to load transcript');
        return;
      }

      // Show in a modal or new window
      const content = data.data.formatted.join('\n');
      // This open runs after the fetch above, so a pop-up blocker that wants a
      // click can refuse it, and the Codeman desktop app always refuses an
      // empty window. Both return null; say so instead of throwing into the
      // catch below, whose 'Failed to load transcript' would be wrong.
      let win = null;
      try { win = window.open('', '_blank', 'width=800,height=600'); } catch {}
      if (!win) {
        this.showToast('Could not open the transcript window: pop-up windows are blocked here', 'error');
        return;
      }
      win.document.write(`
        <html>
          <head>
            <title>Subagent ${escapeHtml(agentId)} Transcript</title>
            <style>
              body { background: #1a1a2e; color: #eee; font-family: monospace; padding: 20px; }
              pre { white-space: pre-wrap; word-wrap: break-word; }
            </style>
          </head>
          <body>
            <h2>Subagent ${escapeHtml(agentId)} Transcript (${data.data.entryCount} entries)</h2>
            <pre>${escapeHtml(content)}</pre>
          </body>
        </html>
      `);
    } catch (err) {
      console.error('Failed to load transcript:', err);
      alert('Failed to load transcript: ' + err.message);
    }
  },


  // ═══════════════════════════════════════════════════════════════
  // Subagent Parent TAB Tracking
  // ═══════════════════════════════════════════════════════════════
  //
  // CRITICAL: This system tracks which TAB an agent window connects to.
  // The association is stored in `subagentParentMap` (agentId -> sessionId).
  // The sessionId IS the tab identifier (tabs have data-id="${sessionId}").
  // Once set, this association is PERMANENT and persisted across restarts.

  /**
   * Find and assign the parent TAB for a subagent.
   *
   * Matching strategy (in order):
   * 1. Use existing stored association from subagentParentMap (permanent)
   * 2. Match via claudeSessionId (agent.sessionId === session.claudeSessionId)
   * 3. FALLBACK: Use the currently active session (since that's where the user typed the command)
   *
   * Once found, the association is stored PERMANENTLY in subagentParentMap.
   */
  findParentSessionForSubagent(agentId) {
    // Check if we already have a permanent association
    if (this.subagentParentMap.has(agentId)) {
      // Already have a parent - update agent object from stored value
      const storedSessionId = this.subagentParentMap.get(agentId);
      // Verify the session still exists
      if (this.sessions.has(storedSessionId)) {
        const agent = this.subagents.get(agentId);
        if (agent && !agent.parentSessionId) {
          agent.parentSessionId = storedSessionId;
          const session = this.sessions.get(storedSessionId);
          if (session) {
            agent.parentSessionName = this.getSessionName(session);
          }
          this.subagents.set(agentId, agent);
          this.updateSubagentWindowParent(agentId);
        }
        return;
      }
      // Stored session no longer exists - clear and re-discover
      this.subagentParentMap.delete(agentId);
    }

    const agent = this.subagents.get(agentId);
    if (!agent) return;

    // Strategy 1: Match via claudeSessionId (most accurate)
    if (agent.sessionId) {
      for (const [sessionId, session] of this.sessions) {
        if (session.claudeSessionId === agent.sessionId) {
          // FOUND! Store this association PERMANENTLY
          this.setAgentParentSessionId(agentId, sessionId);
          this.updateSubagentWindowParent(agentId);
          this.updateSubagentWindowVisibility();
          this.updateConnectionLines();
          return;
        }
      }
    }

    // Strategy 2: FALLBACK - Use the currently active session
    // This works because agents spawn from where the user typed the command
    if (this.activeSessionId && this.sessions.has(this.activeSessionId)) {
      this.setAgentParentSessionId(agentId, this.activeSessionId);
      this.updateSubagentWindowParent(agentId);
      this.updateSubagentWindowVisibility();
      this.updateConnectionLines();
      return;
    }

    // Strategy 3: If no active session, use the first session
    if (this.sessions.size > 0) {
      const firstSessionId = this.sessions.keys().next().value;
      this.setAgentParentSessionId(agentId, firstSessionId);
      this.updateSubagentWindowParent(agentId);
      this.updateSubagentWindowVisibility();
      this.updateConnectionLines();
    }
  },

  /**
   * Re-check all orphan subagents (those without a parent TAB) when a session updates.
   * Called when session:updated fires with claudeSessionId.
   *
   * Also re-validates existing associations when claudeSessionId becomes available,
   * in case the fallback association was wrong.
   */
  recheckOrphanSubagents() {
    let anyChanged = false;
    for (const [agentId, agent] of this.subagents) {
      // Check if this agent has no parent in the persistent map
      if (!this.subagentParentMap.has(agentId)) {
        this.findParentSessionForSubagent(agentId);
        if (this.subagentParentMap.has(agentId)) {
          anyChanged = true;
        }
      } else if (agent.sessionId) {
        // Agent has a stored parent, but check if we can now do a proper claudeSessionId match
        // This handles the case where fallback was used but now the real parent is known
        const storedParent = this.subagentParentMap.get(agentId);
        const storedSession = this.sessions.get(storedParent);

        // If the stored session doesn't have a matching claudeSessionId, try to find the real match
        if (storedSession && storedSession.claudeSessionId !== agent.sessionId) {
          for (const [sessionId, session] of this.sessions) {
            if (session.claudeSessionId === agent.sessionId) {
              // Found the real parent - update the association
              this.subagentParentMap.set(agentId, sessionId);
              agent.parentSessionId = sessionId;
              agent.parentSessionName = this.getSessionName(session);
              this.subagents.set(agentId, agent);
              this.updateSubagentWindowParent(agentId);
              anyChanged = true;
              break;
            }
          }
        }
      }
    }
    if (anyChanged) {
      this.saveSubagentParentMap();
      this.updateConnectionLines();
    }
  },

  /**
   * Update parentSessionName for all subagents belonging to a TAB.
   * Called when a session is renamed to keep cached names fresh.
   */
  updateSubagentParentNames(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) return;

    const newName = this.getSessionName(session);

    // Skip iteration if name hasn't changed (avoids O(n) loop on every session:updated)
    const cachedName = this._parentNameCache?.get(sessionId);
    if (cachedName === newName) return;
    if (!this._parentNameCache) this._parentNameCache = new Map();
    this._parentNameCache.set(sessionId, newName);

    for (const [agentId, storedSessionId] of this.subagentParentMap) {
      if (storedSessionId === sessionId) {
        const agent = this.subagents.get(agentId);
        if (agent) {
          agent.parentSessionName = newName;
          this.subagents.set(agentId, agent);

          // Update the window header if open
          const windowData = this.subagentWindows.get(agentId);
          if (windowData) {
            const parentNameEl = windowData.element.querySelector('.subagent-window-parent .parent-name');
            if (parentNameEl) {
              parentNameEl.textContent = newName;
            }
          }
        }
      }
    }
  },

  /**
   * Add parent header to an agent window, showing which TAB it belongs to.
   */
  updateSubagentWindowParent(agentId) {
    const windowData = this.subagentWindows.get(agentId);
    if (!windowData) return;

    // Get parent from persistent map (THE source of truth)
    const parentSessionId = this.subagentParentMap.get(agentId);
    if (!parentSessionId) return;

    const session = this.sessions.get(parentSessionId);
    const parentName = session ? this.getSessionName(session) : 'Unknown';

    // Check if parent header already exists
    const win = windowData.element;
    const existingParent = win.querySelector('.subagent-window-parent');
    if (existingParent) {
      // Update existing
      existingParent.dataset.parentSession = parentSessionId;
      const nameEl = existingParent.querySelector('.parent-name');
      if (nameEl) {
        nameEl.textContent = parentName;
        nameEl.onclick = () => this.selectSession(parentSessionId);
      }
      return;
    }

    // Insert new parent header after the main header
    const header = win.querySelector('.subagent-window-header');
    if (header) {
      const parentDiv = document.createElement('div');
      parentDiv.className = 'subagent-window-parent';
      parentDiv.dataset.parentSession = parentSessionId;
      parentDiv.innerHTML = `
        <span class="parent-label">from</span>
        <span class="parent-name" onclick="app.selectSession(${escapeHtml(JSON.stringify(parentSessionId))})">${escapeHtml(parentName)}</span>
      `;
      header.insertAdjacentElement('afterend', parentDiv);
    }
  },


  /**
   * Show/hide subagent windows based on active session.
   * Behavior controlled by "Subagents for Active Tab Only" setting.
   * Uses the PERSISTENT subagentParentMap for accurate tab-based visibility.
   */
  updateSubagentWindowVisibility() {
    const settings = this.loadAppSettingsFromStorage();
    const activeTabOnly = settings.subagentActiveTabOnly ?? true;

    for (const [agentId, windowInfo] of this.subagentWindows) {
      // Get parent from PERSISTENT map (THE source of truth)
      const storedParent = this.subagentParentMap.get(agentId);
      const agent = this.subagents.get(agentId);
      const parentSessionId = storedParent || agent?.parentSessionId;

      // Determine visibility based on setting
      let shouldShow;
      if (activeTabOnly) {
        // Show if: no parent known yet, or parent matches active session
        const hasKnownParent = !!parentSessionId;
        shouldShow = !hasKnownParent || parentSessionId === this.activeSessionId;
      } else {
        // Show all windows (original behavior)
        shouldShow = true;
      }

      if (shouldShow) {
        // Show window (unless it was minimized by user)
        if (!windowInfo.minimized) {
          windowInfo.element.style.display = 'flex';
        }
        windowInfo.hidden = false;
      } else {
        // Hide window (but don't close it)
        windowInfo.element.style.display = 'none';
        windowInfo.hidden = true;
      }
    }
    // Update connection lines after visibility changes
    this.updateConnectionLines();
    // Restack mobile windows after visibility changes
    this.relayoutMobileSubagentWindows();
  },


  // Close all subagent windows for a session (fully removes them, not minimize)
  // If cleanupData is true, also remove activity and toolResults data to prevent memory leaks
  closeSessionSubagentWindows(sessionId, cleanupData = false) {
    const toClose = [];
    for (const agentId of this.subagentWindows.keys()) {
      const agent = this.subagents.get(agentId);
      // Check both subagent parentSessionId and subagentParentMap
      // (standalone pane windows use subagentParentMap, not subagents map)
      const parentFromMap = this.subagentParentMap.get(agentId);
      if (agent?.parentSessionId === sessionId || parentFromMap === sessionId) {
        toClose.push(agentId);
      }
    }
    for (const agentId of toClose) {
      this.forceCloseSubagentWindow(agentId);
      // Clean up activity and tool results data if requested (prevents memory leaks)
      if (cleanupData) {
        this.subagents.delete(agentId);
        this.subagentActivity.delete(agentId);
        this.subagentToolResults.delete(agentId);
        this.subagentParentMap.delete(agentId);
      }
    }
    // Also clean up minimized agents for this session
    this.minimizedSubagents.delete(sessionId);
    this.renderSessionTabs();
  },

  // Fully close a subagent window (removes from DOM, not minimize)
  forceCloseSubagentWindow(agentId) {
    const windowData = this.subagentWindows.get(agentId);
    if (windowData) {
      // Clean up resize observer
      if (windowData.resizeObserver) {
        windowData.resizeObserver.disconnect();
      }
      // Clean up drag event listeners (both document-level and handle-level)
      if (windowData.dragListeners) {
        document.removeEventListener('mousemove', windowData.dragListeners.move);
        document.removeEventListener('mouseup', windowData.dragListeners.up);
        if (windowData.dragListeners.touchMove) {
          document.removeEventListener('touchmove', windowData.dragListeners.touchMove);
          document.removeEventListener('touchend', windowData.dragListeners.up);
          document.removeEventListener('touchcancel', windowData.dragListeners.up);
        }
        // Remove handle-level listeners before DOM removal
        if (windowData.dragListeners.handle) {
          windowData.dragListeners.handle.removeEventListener('mousedown', windowData.dragListeners.handleMouseDown);
          windowData.dragListeners.handle.removeEventListener('touchstart', windowData.dragListeners.handleTouchStart);
        }
      }
      windowData.element.remove();
      this.subagentWindows.delete(agentId);
    }
  },

  // Debounced wrapper — coalesces rapid subagent events (tool_call, progress,
  // message) into a single DOM update per 100ms per agent window.
  scheduleSubagentWindowRender(agentId) {
    // Skip DOM updates for minimized windows
    const windowData = this.subagentWindows.get(agentId);
    if (windowData?.minimized) return;

    if (!this._subagentWindowRenderTimeouts) this._subagentWindowRenderTimeouts = new Map();
    if (this._subagentWindowRenderTimeouts.has(agentId)) {
      clearTimeout(this._subagentWindowRenderTimeouts.get(agentId));
    }
    this._subagentWindowRenderTimeouts.set(agentId, setTimeout(() => {
      this._subagentWindowRenderTimeouts.delete(agentId);
      scheduleBackground(() => this.renderSubagentWindowContent(agentId));
    }, 100));
  },

  renderSubagentWindowContent(agentId) {
    const body = document.getElementById(`subagent-window-body-${agentId}`);
    if (!body) return;

    const activity = this.subagentActivity.get(agentId) || [];

    if (activity.length === 0) {
      body.innerHTML = '<div class="subagent-empty">No activity yet</div>';
      return;
    }

    // Incremental rendering: track how many items are already rendered
    const renderedCount = body.dataset.renderedCount ? parseInt(body.dataset.renderedCount, 10) : 0;
    const maxItems = 100;
    const visibleActivity = activity.slice(-maxItems);

    // If activity was trimmed or this is a fresh render, do full rebuild
    if (renderedCount === 0 || renderedCount > visibleActivity.length || body.children.length === 0 ||
        (body.children.length === 1 && body.querySelector('.subagent-empty'))) {
      // Full rebuild
      const html = visibleActivity.map(a => this._renderActivityItem(a)).join('');
      body.innerHTML = html;
      body.dataset.renderedCount = String(visibleActivity.length);
    } else {
      // Incremental: only append new items
      const newItems = visibleActivity.slice(renderedCount);
      if (newItems.length > 0) {
        const newHtml = newItems.map(a => this._renderActivityItem(a)).join('');
        body.insertAdjacentHTML('beforeend', newHtml);
        body.dataset.renderedCount = String(visibleActivity.length);

        // Trim excess children from the front if over maxItems
        while (body.children.length > maxItems) {
          body.removeChild(body.firstChild);
        }
      }
    }

    body.scrollTop = body.scrollHeight;
  },

  _renderActivityItem(a) {
    const time = new Date(a.timestamp).toLocaleTimeString('en-US', { hour12: false });
    if (a.type === 'tool') {
      return `<div class="activity-line">
        <span class="time">${time}</span>
        <span class="tool-icon">${this.getToolIcon(a.tool)}</span>
        <span class="tool-name">${escapeHtml(a.tool)}</span>
        <span class="tool-detail">${escapeHtml(this.getToolDetail(a.tool, a.input))}</span>
      </div>`;
    } else if (a.type === 'tool_result') {
      const icon = a.isError ? '❌' : '📄';
      const statusClass = a.isError ? ' error' : '';
      const sizeInfo = a.contentLength > 500 ? ` (${this.formatBytes(a.contentLength)})` : '';
      const preview = a.preview.length > 60 ? a.preview.substring(0, 60) + '...' : a.preview;
      return `<div class="activity-line result-line${statusClass}">
        <span class="time">${time}</span>
        <span class="tool-icon">${icon}</span>
        <span class="tool-name">${escapeHtml(a.tool || '→')}</span>
        <span class="tool-detail">${escapeHtml(preview)}${sizeInfo}</span>
      </div>`;
    } else if (a.type === 'progress') {
      const isHook = a.hookEvent || a.hookName;
      const icon = isHook ? '🪝' : (a.progressType === 'query_update' ? '⟳' : '✓');
      const displayText = isHook ? (a.hookName || a.hookEvent) : (a.query || a.progressType);
      return `<div class="activity-line progress-line${isHook ? ' hook-line' : ''}">
        <span class="time">${time}</span>
        <span class="tool-icon">${icon}</span>
        <span class="tool-detail">${escapeHtml(displayText)}</span>
      </div>`;
    } else if (a.type === 'message') {
      const preview = a.text.length > 150 ? a.text.substring(0, 150) + '...' : a.text;
      return `<div class="message-line">
        <span class="time">${time}</span> 💬 ${escapeHtml(preview)}
      </div>`;
    }
    return '';
  },

  // Update all open subagent windows
  updateSubagentWindows() {
    for (const agentId of this.subagentWindows.keys()) {
      this.renderSubagentWindowContent(agentId);
      this.updateSubagentWindowHeader(agentId);
    }
  },

  // Update subagent window header (title and status)
  updateSubagentWindowHeader(agentId) {
    const agent = this.subagents.get(agentId);
    if (!agent) return;

    const win = document.getElementById(`subagent-window-${agentId}`);
    if (!win) return;

    // Update title/id element with description if available
    const idEl = win.querySelector('.subagent-window-title .id');
    if (idEl) {
      const teammateInfo = this.getTeammateInfo(agent);
      const windowTitle = teammateInfo ? teammateInfo.name : (agent.description || agentId.substring(0, 7));
      const truncatedTitle = windowTitle.length > 50 ? windowTitle.substring(0, 50) + '...' : windowTitle;
      idEl.textContent = truncatedTitle;
    }

    // Add or update teammate badge
    let tmBadge = win.querySelector('.teammate-badge');
    const teammateInfo = this.getTeammateInfo(agent);
    if (teammateInfo && !tmBadge) {
      const titleContainer = win.querySelector('.subagent-window-title');
      if (titleContainer) {
        const badge = document.createElement('span');
        badge.className = `teammate-badge teammate-color-${teammateInfo.color}`;
        badge.title = `Team: ${teammateInfo.teamName}`;
        badge.textContent = `@${teammateInfo.name}`;
        const statusEl = titleContainer.querySelector('.status');
        if (statusEl) statusEl.insertAdjacentElement('beforebegin', badge);
      }
    }

    // Update full tooltip
    const titleContainer = win.querySelector('.subagent-window-title');
    if (titleContainer) {
      titleContainer.title = agent.description || agentId;
    }

    // Update or add model badge
    let modelBadge = win.querySelector('.subagent-window-title .subagent-model-badge');
    if (agent.modelShort) {
      if (!modelBadge) {
        modelBadge = document.createElement('span');
        modelBadge.className = `subagent-model-badge ${agent.modelShort}`;
        const statusEl = win.querySelector('.subagent-window-title .status');
        if (statusEl) {
          statusEl.insertAdjacentElement('beforebegin', modelBadge);
        }
      }
      modelBadge.className = `subagent-model-badge ${agent.modelShort}`;
      modelBadge.textContent = agent.modelShort;
    }

    // Update status
    const statusEl = win.querySelector('.subagent-window-title .status');
    if (statusEl) {
      statusEl.className = `status ${agent.status}`;
      statusEl.textContent = agent.status;
    }
  },


  // ═══════════════════════════════════════════════════════════════
  // Agent Teams
  // ═══════════════════════════════════════════════════════════════

  /** Check if a subagent is a teammate and return its info */
  getTeammateInfo(agent) {
    if (!agent?.description) return null;
    // Teammate descriptions start with <teammate-message teammate_id=
    const match = agent.description.match(/<teammate-message\s+teammate_id="?([^">\s]+)/);
    if (!match) return null;
    const teammateId = match[1];
    // Extract name from teammate_id (format: name@teamName)
    const name = teammateId.split('@')[0];
    return { name, color: 'blue', teamName: 'unknown' };
  },

  /** Get teammate badge HTML for a subagent */
  getTeammateBadgeHtml(agent) {
    const info = this.getTeammateInfo(agent);
    if (!info) return '';
    return `<span class="teammate-badge teammate-color-${info.color}" title="Team: ${escapeHtml(info.teamName)}">@${escapeHtml(info.name)}</span>`;
  },


  // ═══════════════════════════════════════════════════════════════
  // Project Insights Panel (Bash Tools with Clickable File Paths)
  // ═══════════════════════════════════════════════════════════════

  /**
   * Normalize a file path to its canonical form for comparison.
   * - Expands ~ to home directory approximation
   * - Resolves relative paths against working directory (case folder)
   * - Normalizes . and .. components
   */
  normalizeFilePath(path, workingDir) {
    if (!path) return '';

    let normalized = path.trim();
    const homeDir = '/home/' + (window.USER || 'user'); // Approximation

    // Expand ~ to home directory
    if (normalized.startsWith('~/')) {
      normalized = homeDir + normalized.slice(1);
    } else if (normalized === '~') {
      normalized = homeDir;
    }

    // If not absolute, resolve against working directory (case folder)
    if (!normalized.startsWith('/') && workingDir) {
      normalized = workingDir + '/' + normalized;
    }

    // Normalize path components (resolve . and ..)
    const parts = normalized.split('/');
    const stack = [];

    for (const part of parts) {
      if (part === '' || part === '.') {
        continue;
      } else if (part === '..') {
        if (stack.length > 1) {
          stack.pop();
        }
      } else {
        stack.push(part);
      }
    }

    return '/' + stack.join('/');
  },

  /**
   * Extract just the filename from a path.
   */
  getFilename(path) {
    const parts = path.split('/');
    return parts[parts.length - 1] || '';
  },

  /**
   * Check if a path is a "shallow root path" - an absolute path with only one
   * component after root (e.g., /test.txt, /file.log).
   * These are often typos where the user meant a relative path in the case folder.
   */
  isShallowRootPath(path) {
    if (!path.startsWith('/')) return false;
    const parts = path.split('/').filter(p => p !== '');
    return parts.length === 1;
  },

  /**
   * Check if a path is inside (or is) the working directory (case folder).
   */
  isPathInWorkingDir(path, workingDir) {
    if (!workingDir) return false;
    const normalized = this.normalizeFilePath(path, workingDir);
    return normalized.startsWith(workingDir + '/') || normalized === workingDir;
  },

  /**
   * Smart path equivalence check.
   * Two paths are considered equivalent if:
   * 1. They normalize to the same path (standard case)
   * 2. One is a "shallow root path" (e.g., /test.txt) and the other is the
   *    same filename inside the case folder - the shallow root path
   *    is likely a typo and they probably meant the same file.
   */
  pathsAreEquivalent(path1, path2, workingDir) {
    const norm1 = this.normalizeFilePath(path1, workingDir);
    const norm2 = this.normalizeFilePath(path2, workingDir);

    // Standard check: exact normalized match
    if (norm1 === norm2) return true;

    // Smart check: shallow root path vs case folder path with same filename
    const file1 = this.getFilename(norm1);
    const file2 = this.getFilename(norm2);

    if (file1 !== file2) return false; // Different filenames, can't be equivalent

    const shallow1 = this.isShallowRootPath(path1);
    const shallow2 = this.isShallowRootPath(path2);
    const inWorkDir1 = this.isPathInWorkingDir(norm1, workingDir);
    const inWorkDir2 = this.isPathInWorkingDir(norm2, workingDir);

    // If one is shallow root (e.g., /test.txt) and other is in case folder
    // with same filename, treat as equivalent (user likely made a typo)
    if (shallow1 && inWorkDir2) return true;
    if (shallow2 && inWorkDir1) return true;

    return false;
  },

  /**
   * Deduplicate file paths across all tools, keeping the "best" version.
   * Uses smart equivalence checking:
   * - Standard normalization for relative vs absolute paths
   * - Detects likely typos (e.g., /file.txt when caseFolder/file.txt exists)
   * - Prefers paths inside the case folder (working directory)
   * - Prefers longer, more explicit paths
   * Returns a Map of normalized path -> best raw path.
   */
  deduplicateProjectInsightPaths(tools, workingDir) {
    // Collect all paths with their tool IDs
    const allPaths = [];
    for (const tool of tools) {
      for (const rawPath of tool.filePaths) {
        allPaths.push({ rawPath, toolId: tool.id });
      }
    }

    if (allPaths.length <= 1) {
      const pathMap = new Map();
      for (const p of allPaths) {
        pathMap.set(this.normalizeFilePath(p.rawPath, workingDir), p);
      }
      return pathMap;
    }

    // Sort paths: prefer paths in case folder first, then by length (longer first)
    allPaths.sort((a, b) => {
      const aInWorkDir = this.isPathInWorkingDir(a.rawPath, workingDir);
      const bInWorkDir = this.isPathInWorkingDir(b.rawPath, workingDir);
      if (aInWorkDir && !bInWorkDir) return -1;
      if (bInWorkDir && !aInWorkDir) return 1;
      return b.rawPath.length - a.rawPath.length; // Longer paths first
    });

    const result = new Map(); // normalized -> { rawPath, toolId }
    const seenNormalized = new Set();

    for (const { rawPath, toolId } of allPaths) {
      const normalized = this.normalizeFilePath(rawPath, workingDir);

      // Check if we've already seen an equivalent path
      let isDuplicate = false;
      for (const [, existing] of result) {
        if (this.pathsAreEquivalent(rawPath, existing.rawPath, workingDir)) {
          isDuplicate = true;
          break;
        }
      }

      if (!isDuplicate && !seenNormalized.has(normalized)) {
        result.set(normalized, { rawPath, toolId });
        seenNormalized.add(normalized);
      }
    }

    return result;
  },

  handleBashToolStart(sessionId, tool) {
    let tools = this.projectInsights.get(sessionId) || [];
    // Add new tool
    tools = tools.filter(t => t.id !== tool.id);
    tools.push(tool);
    this.projectInsights.set(sessionId, tools);
    this.renderProjectInsightsPanel();
  },

  handleBashToolEnd(sessionId, tool) {
    const tools = this.projectInsights.get(sessionId) || [];
    const existing = tools.find(t => t.id === tool.id);
    if (existing) {
      existing.status = 'completed';
    }
    this.renderProjectInsightsPanel();
    // Remove after a short delay
    setTimeout(() => {
      const current = this.projectInsights.get(sessionId) || [];
      this.projectInsights.set(sessionId, current.filter(t => t.id !== tool.id));
      this.renderProjectInsightsPanel();
    }, 2000);
  },

  handleBashToolsUpdate(sessionId, tools) {
    this.projectInsights.set(sessionId, tools);
    this.renderProjectInsightsPanel();
  },

  renderProjectInsightsPanel() {
    const panel = this.$('projectInsightsPanel');
    const list = this.$('projectInsightsList');
    if (!panel || !list) return;

    // Check if panel is enabled in settings
    const settings = this.loadAppSettingsFromStorage();
    const showProjectInsights = settings.showProjectInsights ?? false;
    if (!showProjectInsights) {
      panel.classList.remove('visible');
      this.projectInsightsPanelVisible = false;
      return;
    }

    // Get tools for active session only
    const tools = this.projectInsights.get(this.activeSessionId) || [];
    const runningTools = tools.filter(t => t.status === 'running');

    if (runningTools.length === 0) {
      panel.classList.remove('visible');
      this.projectInsightsPanelVisible = false;
      return;
    }

    panel.classList.add('visible');
    this.projectInsightsPanelVisible = true;

    // Get working directory for path normalization
    const session = this.sessions.get(this.activeSessionId);
    const workingDir = session?.workingDir || this.currentSessionWorkingDir;

    // Smart deduplication: collect all unique paths across all tools
    // Paths that resolve to the same file are deduplicated, keeping the most complete version
    const deduplicatedPaths = this.deduplicateProjectInsightPaths(runningTools, workingDir);

    // Build a set of paths to show (only the best version of each unique file)
    const pathsToShow = new Set(Array.from(deduplicatedPaths.values()).map(p => p.rawPath));

    const html = [];
    for (const tool of runningTools) {
      // Filter this tool's paths to only include those that weren't deduplicated away
      const filteredPaths = tool.filePaths.filter(p => pathsToShow.has(p));

      // Skip tools with no paths to show (all were duplicates of better paths elsewhere)
      if (filteredPaths.length === 0) continue;

      const cmdDisplay = tool.command.length > 50
        ? tool.command.substring(0, 50) + '...'
        : tool.command;

      html.push(`
        <div class="project-insight-item" data-tool-id="${tool.id}">
          <div class="project-insight-command">
            <span class="icon">💻</span>
            <span class="cmd" title="${escapeHtml(tool.command)}">${escapeHtml(cmdDisplay)}</span>
            <span class="project-insight-status ${tool.status}">${tool.status}</span>
            ${tool.timeout ? `<span class="project-insight-timeout">${escapeHtml(tool.timeout)}</span>` : ''}
          </div>
          <div class="project-insight-paths">
      `);

      for (const path of filteredPaths) {
        const fileName = path.split('/').pop();
        html.push(`
            <span class="project-insight-filepath"
                  onclick="app.openLogViewerWindow(${escapeHtml(JSON.stringify(path))}, ${escapeHtml(JSON.stringify(tool.sessionId))})"
                  title="${escapeHtml(path)}">${escapeHtml(fileName)}</span>
        `);
      }

      html.push(`
          </div>
        </div>
      `);
    }

    list.innerHTML = html.join('');
  },

  closeProjectInsightsPanel() {
    const panel = this.$('projectInsightsPanel');
    if (panel) {
      panel.classList.remove('visible');
      this.projectInsightsPanelVisible = false;
    }
  },


  // ═══════════════════════════════════════════════════════════════
  // File Browser Panel
  // ═══════════════════════════════════════════════════════════════

  // Hidden files/folders (dot-prefixed) are filtered SERVER-side by
  // GET /api/sessions/:id/files, so the toggle re-fetches rather than
  // re-rendering the cached tree (issue #221). The flag is per-device and lives
  // in its own localStorage key instead of the app-settings object: that object
  // is rebuilt from the settings-modal DOM on every save, so a key toggled from
  // outside the modal would be dropped the next time settings are saved.
  _loadFileBrowserShowHidden() {
    try {
      return localStorage.getItem(FILE_BROWSER_SHOW_HIDDEN_KEY) === '1';
    } catch {
      return false;
    }
  },

  _syncFileBrowserHiddenBtn() {
    const btn = this.$('fileBrowserHiddenBtn');
    if (!btn) return;
    const on = this.fileBrowserShowHidden === true;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-pressed', String(on));
    const label = on ? 'Hide hidden files and folders' : 'Show hidden files and folders';
    btn.setAttribute('title', label);
    btn.setAttribute('aria-label', label);
  },

  _ensureFileBrowserState() {
    if (!this._fileBrowserState) {
      const ownerSessionId = this.activeSessionId || null;
      const showHidden = this.fileBrowserShowHidden === true;
      this._fileBrowserState = {
        treeEpoch: 0,
        searchEpoch: 0,
        ownerSessionId,
        view: 'normal',
        workspaceSearch: false,
        normalState: this.fileBrowserData
          ? { sessionId: ownerSessionId, showHidden, treeEpoch: 0, phase: 'ready', data: this.fileBrowserData }
          : null,
        treeInFlight: null,
        inFlight: null,
        matches: [],
        deferredDirectoryTarget: null,
        filter: typeof this.fileBrowserFilter === 'string' ? this.fileBrowserFilter : '',
        // The person asked for the session folder while the agent is in a worktree (#765).
        sessionRootPinned: false,
        // The worktree on screen when the pin was set: a pinned listing omits an outside worktree.
        pinnedWorktree: null,
      };
    }
    return this._fileBrowserState;
  },

  _activateFileBrowserSession(sessionId) {
    if (!sessionId) return;

    const state = this._ensureFileBrowserState();
    if (state.inFlight?.timer !== undefined && state.inFlight?.timer !== null) {
      clearTimeout(state.inFlight.timer);
    }
    state.searchEpoch++;
    state.treeEpoch++;
    state.ownerSessionId = sessionId;
    state.treeInFlight = null;
    state.inFlight = null;
    state.normalState = null;
    state.matches = [];
    state.deferredDirectoryTarget = null;
    state.filter = '';
    state.view = 'normal';
    state.workspaceSearch = false;
    state.sessionRootPinned = false;
    state.pinnedWorktree = null;
    this.fileBrowserData = null;
    this.fileBrowserFilter = '';
    this.fileBrowserExpandedDirs?.clear?.();
    this.fileBrowserAllExpanded = false;

    const searchInput = this.$?.('fileBrowserSearch');
    if (searchInput) searchInput.value = '';
    this._syncFileBrowserExpandBtn();
    const expandBtn = this.$?.('fileBrowserExpandBtn');
    if (expandBtn) expandBtn.innerHTML = '\u229E';
    this._renderFileBrowserRoot(null);

    const panel = this.$?.('fileBrowserPanel');
    const treeEl = this.$?.('fileBrowserTree');
    const statusEl = this.$?.('fileBrowserStatus');
    const visible = panel?.classList.contains('visible') === true;
    if (treeEl) {
      treeEl.innerHTML = visible
        ? `<div class="file-browser-loading">${escapeHtml('Loading files...')}</div>`
        : '';
    }
    if (statusEl) statusEl.textContent = visible ? 'Loading files...' : '';

    if (visible) {
      const load = this.loadFileBrowser?.(sessionId);
      load?.catch?.(() => {});
    }
  },

  _resetFileBrowserForHide() {
    const state = this._ensureFileBrowserState();
    if (state.inFlight?.timer !== undefined && state.inFlight?.timer !== null) {
      clearTimeout(state.inFlight.timer);
    }
    state.searchEpoch++;
    state.treeEpoch++;
    state.treeInFlight = null;
    state.inFlight = null;
    state.normalState = null;
    state.matches = [];
    state.deferredDirectoryTarget = null;
    state.filter = '';
    state.view = 'normal';
    state.workspaceSearch = false;
    state.sessionRootPinned = false;
    state.pinnedWorktree = null;
    this.fileBrowserData = null;
    this.fileBrowserFilter = '';
    this.fileBrowserExpandedDirs?.clear?.();
    this.fileBrowserAllExpanded = false;

    const searchInput = this.$?.('fileBrowserSearch');
    if (searchInput) searchInput.value = '';
    this._syncFileBrowserExpandBtn();
    const expandBtn = this.$?.('fileBrowserExpandBtn');
    if (expandBtn) expandBtn.innerHTML = '\u229E';
    this._renderFileBrowserRoot(null);
    const treeEl = this.$?.('fileBrowserTree');
    if (treeEl) treeEl.innerHTML = '';
    const statusEl = this.$?.('fileBrowserStatus');
    if (statusEl) statusEl.textContent = '';
  },

  _setFileBrowserExpandDisabled(disabled) {
    const btn = this.$('fileBrowserExpandBtn');
    if (btn) btn.disabled = disabled;
  },

  _hasFileBrowserQuery() {
    const state = this._ensureFileBrowserState();
    const input = this.$?.('fileBrowserSearch');
    const inputValue = typeof input?.value === 'string' ? input.value : '';
    const filterValue = typeof state.filter === 'string' ? state.filter : '';
    return inputValue.trim() !== '' || filterValue.trim() !== '';
  },

  _syncFileBrowserExpandBtn() {
    this._setFileBrowserExpandDisabled(this._hasFileBrowserQuery());
  },

  _renderFileBrowserNormalStatus(data, showHidden) {
    const statusEl = this.$('fileBrowserStatus');
    if (!statusEl || !data) return;
    if (this._ensureFileBrowserState().filter.trim()) {
      const localCount = this._fileBrowserLocalMatchCount || 0;
      statusEl.textContent = `${localCount} ${localCount === 1 ? 'match' : 'matches'} in loaded folders · Enter to search workspace`;
      return;
    }
    let { totalFiles, totalDirectories, truncated } = data;
    if (data.lazy === true) {
      totalFiles = 0;
      totalDirectories = 0;
      const count = nodes => nodes.forEach(node => {
        if (node.type === 'directory') { totalDirectories++; count(node.children || []); }
        else totalFiles++;
      });
      count(data.tree);
    }
    statusEl.textContent = `${totalFiles} files, ${totalDirectories} dirs${data.lazy ? ' · loaded folders' : truncated ? ' (truncated)' : ''}${showHidden ? ' · hidden shown' : ''}`;
  },

  _isFileBrowserNormalCompatible(candidate, sessionId, showHidden, treeEpoch) {
    return (
      candidate?.sessionId === sessionId &&
      candidate.showHidden === showHidden &&
      candidate.treeEpoch === treeEpoch
    );
  },

  _isFileBrowserTreeContextCurrent(request, requireCurrentRecord = false) {
    const state = this._ensureFileBrowserState();
    return (
      (!requireCurrentRecord || state.treeInFlight === request) &&
      state.ownerSessionId === request.sessionId &&
      state.treeEpoch === request.treeEpoch &&
      (this.fileBrowserShowHidden === true) === request.showHidden
    );
  },

  _canRenderFileBrowserNormal(normalState) {
    const state = this._ensureFileBrowserState();
    return (
      state.view === 'normal' &&
      this.activeSessionId === normalState?.sessionId &&
      this._isFileBrowserNormalCompatible(
        normalState,
        state.ownerSessionId,
        this.fileBrowserShowHidden === true,
        state.treeEpoch,
      ) &&
      this.$('fileBrowserPanel')?.classList.contains('visible') === true
    );
  },

  _renderFileBrowserNormalState(normalState) {
    if (!normalState || !this._canRenderFileBrowserNormal(normalState)) return;
    const treeEl = this.$('fileBrowserTree');
    const statusEl = this.$('fileBrowserStatus');
    if (!treeEl) return;

    if (normalState.phase === 'loading') {
      this.fileBrowserData = null;
      treeEl.innerHTML = `<div class="file-browser-loading">${escapeHtml('Loading files...')}</div>`;
      if (statusEl) statusEl.textContent = 'Loading files...';
      return;
    }

    if (normalState.phase === 'error') {
      this.fileBrowserData = null;
      const detail = normalState.error && normalState.error !== 'Failed to load files'
        ? `: ${normalState.error}`
        : '';
      const message = `Failed to load files${detail}`;
      treeEl.innerHTML = `<div class="file-browser-empty">${escapeHtml(message)}</div>`;
      if (statusEl) statusEl.textContent = message;
      return;
    }

    if (normalState.phase !== 'ready') return;
    this.fileBrowserData = normalState.data;
    this._syncFileBrowserExpandBtn();
    this.renderFileBrowserTree(normalState.sessionId);
    this._renderFileBrowserNormalStatus(normalState.data, normalState.showHidden);
    this._renderFileBrowserRoot(normalState.data);
  },

  // The strip under the panel header, present only while the session's pane is in a linked
  // worktree (#765): it says which of the two folders is listed and switches between them.
  // Everything here comes from GET .../files, so the strip describes the tree on screen rather
  // than the session's state a moment later.
  _renderFileBrowserRoot(data) {
    const strip = this.$?.('fileBrowserRoot');
    if (!strip) return;
    const worktree =
      data?.worktree ?? (this._fileBrowserState?.sessionRootPinned ? this._fileBrowserState.pinnedWorktree : null);
    if (typeof worktree?.path !== 'string' || typeof worktree?.name !== 'string') {
      strip.hidden = true;
      return;
    }
    const inWorktree = data?.root === worktree.path;
    const label = this.$?.('fileBrowserRootLabel');
    const name = this.$?.('fileBrowserRootName');
    const button = this.$?.('fileBrowserRootSwitch');
    if (label) label.textContent = inWorktree ? 'Worktree' : 'Session folder';
    if (name) name.textContent = inWorktree ? worktree.name : '';
    if (button) button.textContent = inWorktree ? 'Session folder' : 'Back to worktree';
    strip.title = typeof data?.root === 'string' ? data.root : '';
    strip.hidden = false;
  },

  // The `root` parameter of a listing or search. The server ignores it while the pane is not in
  // a worktree, so the panel always asks unless the person chose the session folder.
  _fileBrowserRootParam() {
    return this._ensureFileBrowserState().sessionRootPinned ? '' : '&root=live-any';
  },

  toggleFileBrowserRoot() {
    const state = this._ensureFileBrowserState();
    state.sessionRootPinned = !state.sessionRootPinned;
    const shown = this.fileBrowserData?.worktree;
    state.pinnedWorktree =
      state.sessionRootPinned && typeof shown?.path === 'string' && typeof shown?.name === 'string'
        ? { name: shown.name, path: shown.path }
        : null;
    return this._reloadFileBrowserKeepingQuery();
  },

  // Called on every session update of the active session. Compares with what the listing on
  // screen reported rather than with the previous update, so a load already in flight when the
  // pane moved is corrected by the next update, and an answer that matches ends it. A listing
  // reports the session's worktree whichever folder it walked, except that a listing without
  // root=live-any omits an outside worktree. While the person has pinned the session folder, the
  // panel compares with the worktree it pinned away from, so this cannot loop.
  _followFileBrowserWorktree(session) {
    const state = this._fileBrowserState;
    if (!state || state.ownerSessionId !== session.id) return;
    if (this.$?.('fileBrowserPanel')?.classList.contains('visible') !== true) return;
    const normal = state.normalState;
    if (normal?.phase !== 'ready' || normal.sessionId !== session.id) return;
    const live = (session.liveWorktree ?? session.outsideWorktree)?.path ?? null;
    const listed = (normal.data?.worktree ?? (state.sessionRootPinned ? state.pinnedWorktree : null))?.path ?? null;
    if (live === listed) return;
    // The pin was about the worktree the agent has just left.
    state.sessionRootPinned = false;
    state.pinnedWorktree = null;
    this._reloadFileBrowserKeepingQuery();
  },

  _validateFileBrowserTreeEnvelope(result) {
    if (!result || typeof result !== 'object' || result.success !== true) return null;
    const data = result.data;
    if (!data || typeof data !== 'object' || !Array.isArray(data.tree)) return null;
    if (data.mode === 'search') return null;
    if (
      typeof data.totalFiles !== 'number' ||
      !Number.isFinite(data.totalFiles) ||
      data.totalFiles < 0 ||
      typeof data.totalDirectories !== 'number' ||
      !Number.isFinite(data.totalDirectories) ||
      data.totalDirectories < 0 ||
      typeof data.truncated !== 'boolean'
    ) {
      return null;
    }

    const validNodes = nodes => nodes.every(node => {
      if (!node || typeof node !== 'object') return false;
      if (typeof node.name !== 'string' || typeof node.path !== 'string') return false;
      if (node.type !== 'file' && node.type !== 'directory') return false;
      if (node.size !== undefined && (typeof node.size !== 'number' || !Number.isFinite(node.size))) return false;
      if (node.extension !== undefined && typeof node.extension !== 'string') return false;
      if (node.children !== undefined && (!Array.isArray(node.children) || !validNodes(node.children))) return false;
      return true;
    });

    return validNodes(data.tree) ? data : null;
  },

  _normalizeFileBrowserTreeError(error) {
    return typeof error?.message === 'string' && error.message ? error.message : 'Failed to load files';
  },

  _validateFileBrowserSearchEnvelope(result) {
    if (!result || typeof result !== 'object' || result.success !== true) return null;
    const data = result.data;
    if (!data || typeof data !== 'object' || data.mode !== 'search' || !Array.isArray(data.matches)) return null;
    if (typeof data.truncated !== 'boolean') return null;
    if (
      data.matchCount !== undefined &&
      (typeof data.matchCount !== 'number' || !Number.isFinite(data.matchCount) || data.matchCount < 0)
    ) {
      return null;
    }
    for (const match of data.matches) {
      if (!match || typeof match !== 'object') return null;
      if (typeof match.name !== 'string' || typeof match.path !== 'string') return null;
      if (match.type !== 'file' && match.type !== 'directory') return null;
      if (match.size !== undefined && (typeof match.size !== 'number' || !Number.isFinite(match.size))) return null;
      if (match.extension !== undefined && typeof match.extension !== 'string') return null;
    }
    return data;
  },

  _canRenderFileBrowserSearch(request) {
    const state = this._ensureFileBrowserState();
    const panel = this.$('fileBrowserPanel');
    return (
      state.searchEpoch === request.epoch &&
      state.ownerSessionId === request.ownerSessionId &&
      this.activeSessionId === request.ownerSessionId &&
      (this.fileBrowserShowHidden === true) === request.showHidden &&
      state.filter === request.rawInput &&
      panel?.classList.contains('visible') === true
    );
  },

  _renderFileBrowserSearchError() {
    const treeEl = this.$('fileBrowserTree');
    const statusEl = this.$('fileBrowserStatus');
    const message = 'Search failed';
    if (treeEl) treeEl.innerHTML = `<div class="file-browser-empty">${escapeHtml(message)}</div>`;
    if (statusEl) statusEl.textContent = message;
  },

  _canContinueFileBrowserHiddenReload(continuation, normalState) {
    const state = this._ensureFileBrowserState();
    const input = this.$?.('fileBrowserSearch');
    const currentInput = typeof input?.value === 'string' ? input.value : state.filter;
    return (
      state.view === 'normal' &&
      state.searchEpoch === continuation.searchEpoch &&
      state.treeEpoch === continuation.treeEpoch &&
      state.ownerSessionId === continuation.ownerSessionId &&
      this.activeSessionId === continuation.ownerSessionId &&
      (this.fileBrowserShowHidden === true) === continuation.showHidden &&
      state.filter === continuation.rawInput &&
      currentInput === continuation.rawInput &&
      currentInput.trim() === continuation.query &&
      this.$?.('fileBrowserPanel')?.classList.contains('visible') === true &&
      normalState?.phase === 'ready' &&
      this._isFileBrowserNormalCompatible(
        normalState,
        continuation.ownerSessionId,
        continuation.showHidden,
        continuation.treeEpoch,
      )
    );
  },

  async toggleFileBrowserHidden() {
    this.fileBrowserShowHidden = !this.fileBrowserShowHidden;
    try {
      localStorage.setItem(FILE_BROWSER_SHOW_HIDDEN_KEY, this.fileBrowserShowHidden ? '1' : '0');
    } catch {}
    this._syncFileBrowserHiddenBtn();
    return this._reloadFileBrowserKeepingQuery();
  },

  // Re-fetch the tree after something the server filters on changed (hidden files, the listing's
  // root), then re-run the search in the box against the new tree.
  async _reloadFileBrowserKeepingQuery() {
    const state = this._ensureFileBrowserState();
    const rawInput = typeof state.filter === 'string' ? state.filter : '';
    const query = rawInput.trim();
    const workspaceSearch = state.workspaceSearch === true;

    if (state.inFlight?.timer !== undefined && state.inFlight?.timer !== null) {
      clearTimeout(state.inFlight.timer);
    }
    state.searchEpoch++;
    state.inFlight = null;
    state.matches = [];
    state.deferredDirectoryTarget = null;
    state.normalState = null;
    this.fileBrowserData = null;
    if (query.length <= 256) state.view = 'normal';
    this._syncFileBrowserExpandBtn();

    // Expanded-directory state is deliberately preserved so toggling does not
    // collapse the tree the user just navigated.
    const ownerSessionId = state.ownerSessionId || this.activeSessionId;
    if (!ownerSessionId || this.activeSessionId !== ownerSessionId) return;

    const searchEpoch = state.searchEpoch;
    const showHidden = this.fileBrowserShowHidden === true;
    const load = this.loadFileBrowser(ownerSessionId, { force: true });
    const treeEpoch = state.treeEpoch;
    if (!load?.then) return;
    await load;

    if (!query || query.length > 256) return;
    const continuation = { ownerSessionId, showHidden, treeEpoch, searchEpoch, rawInput, query };
    if (this._canContinueFileBrowserHiddenReload(continuation, state.normalState)) {
      if (workspaceSearch) this.searchFileBrowser(rawInput);
      else this.filterFileBrowser(rawInput);
    }
  },

  loadFileBrowser(sessionId, { force = false } = {}) {
    if (!sessionId) return undefined;

    const state = this._ensureFileBrowserState();
    const treeEl = this.$('fileBrowserTree');
    this._syncFileBrowserHiddenBtn();
    if (!treeEl) return undefined;
    if (!state.ownerSessionId) state.ownerSessionId = sessionId;
    if (state.ownerSessionId !== sessionId) return undefined;

    if (force) state.treeEpoch++;
    const showHidden = this.fileBrowserShowHidden === true;
    const treeEpoch = state.treeEpoch;
    const inFlight = state.treeInFlight;
    if (
      !force &&
      this._isFileBrowserNormalCompatible(inFlight, sessionId, showHidden, treeEpoch)
    ) {
      return inFlight.promise;
    }

    const settled = state.normalState;
    if (
      !force &&
      this._isFileBrowserNormalCompatible(settled, sessionId, showHidden, treeEpoch) &&
      (settled.phase === 'ready' || settled.phase === 'error')
    ) {
      if (settled.phase === 'ready') this.fileBrowserData = settled.data;
      this._renderFileBrowserNormalState(settled);
      return Promise.resolve(settled);
    }

    const loadingState = { sessionId, showHidden, treeEpoch, phase: 'loading' };
    state.normalState = loadingState;
    this.fileBrowserData = null;
    this._renderFileBrowserNormalState(loadingState);

    const record = { sessionId, showHidden, treeEpoch, promise: null };
    const request = (async () => {
      try {
        const res = await fetch(
          `/api/sessions/${encodeURIComponent(sessionId)}/files?lazy=1&showHidden=${showHidden}${this._fileBrowserRootParam()}`,
        );
        if (!res.ok) throw new Error('Failed to load files');
        const result = await res.json();
        const data = this._validateFileBrowserTreeEnvelope(result);
        if (!data) {
          const detail = result && typeof result === 'object' && typeof result.error === 'string'
            ? result.error
            : 'Failed to load files';
          throw new Error(detail);
        }
        if (!this._isFileBrowserTreeContextCurrent(record, true)) return;

        const nextNormalState = { sessionId, showHidden, treeEpoch, phase: 'ready', data };
        state.normalState = nextNormalState;
        this.fileBrowserData = data;
        const deferredRendered = this._completeDeferredFileBrowserDirectory?.(nextNormalState) === true;
        if (!deferredRendered) this._renderFileBrowserNormalState(nextNormalState);
        if (data.lazy === true && !deferredRendered) {
          await this._restoreFileBrowserExpandedDirs(nextNormalState);
        }
      } catch (error) {
        if (!this._isFileBrowserTreeContextCurrent(record, true)) return;
        const nextNormalState = {
          sessionId,
          showHidden,
          treeEpoch,
          phase: 'error',
          error: this._normalizeFileBrowserTreeError(error),
        };
        state.normalState = nextNormalState;
        this.fileBrowserData = null;
        this._completeDeferredFileBrowserDirectory?.(nextNormalState);
        console.error('Failed to load file browser:', error);
        this._renderFileBrowserNormalState(nextNormalState);
      }
    })();
    record.promise = request.finally(() => {
      if (state.treeInFlight === record) state.treeInFlight = null;
    });
    state.treeInFlight = record;
    return record.promise;
  },

  _isFileBrowserDirectoryRequestCurrent(request) {
    return this._isFileBrowserTreeContextCurrent(request) &&
      this.activeSessionId === request.sessionId &&
      this._ensureFileBrowserState().normalState?.data === request.data &&
      this._fileBrowserRootParam() === request.rootParam &&
      this.$('fileBrowserPanel')?.classList.contains('visible') === true;
  },

  // A page belongs to one tree epoch. Refresh, visibility, root and owner changes can never
  // append an old response to a replacement tree, even if the same folder is expanded again.
  _loadFileBrowserDirectory(path, { more = false } = {}) {
    const state = this._ensureFileBrowserState();
    const normal = state.normalState;
    const data = normal?.data;
    if (normal?.phase !== 'ready' || data?.lazy !== true) return Promise.resolve();
    const container = path ? this._findFileBrowserDirectory(data.tree, path)?.target : data;
    if (!container) return Promise.resolve();
    const listing = container._listing ||= { nextCursor: container.nextCursor || null };
    if (listing.promise) return listing.promise;
    if (more ? !listing.nextCursor : path && Array.isArray(container.children)) return Promise.resolve();
    const cursor = more ? listing.nextCursor : null;
    const request = {
      sessionId: normal.sessionId, showHidden: normal.showHidden, treeEpoch: normal.treeEpoch,
      data, rootParam: this._fileBrowserRootParam(),
    };
    if (!this._isFileBrowserDirectoryRequestCurrent(request)) return Promise.resolve();
    listing.loading = true;
    listing.error = null;
    listing.failedMore = more;
    const work = (async () => {
      try {
        const res = await fetch(`/api/sessions/${encodeURIComponent(request.sessionId)}/files?lazy=1&showHidden=${request.showHidden}${request.rootParam}${path ? `&path=${encodeURIComponent(path)}` : ''}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
        const result = await res.json();
        const page = this._validateFileBrowserTreeEnvelope(result);
        if (!res.ok || !page || page.lazy !== true) throw new Error(result?.error || 'Folder unavailable');
        if (page.root !== data.root) throw new Error('Workspace changed; refresh files');
        if (!this._isFileBrowserDirectoryRequestCurrent(request)) return;
        const key = path ? 'children' : 'tree';
        const previous = more ? container[key] || [] : [];
        const known = new Set(previous.map(node => node.path));
        container[key] = [...previous, ...page.tree.filter(node => !known.has(node.path))];
        listing.nextCursor = page.nextCursor || null;
        if (!path) {
          data.nextCursor = listing.nextCursor;
          data.truncated = Boolean(listing.nextCursor);
        }
      } catch (error) {
        if (this._isFileBrowserDirectoryRequestCurrent(request)) {
          listing.error = this._normalizeFileBrowserTreeError(error);
        }
      } finally {
        listing.loading = false;
        listing.promise = null;
        if (this._isFileBrowserDirectoryRequestCurrent(request)) this._renderFileBrowserNormalState(normal);
      }
    })();
    listing.promise = work;
    this._renderFileBrowserNormalState(normal);
    return work;
  },

  // Follow only the ancestor chain of the named folder. Continuation is explicit for ordinary
  // browsing; revealing a search hit/restoring an expansion reads the pages needed to reach it.
  async _revealFileBrowserDirectory(target, normal, current, expandedOnly = false) {
    const data = normal.data;
    let container = data;
    const paths = [];
    while (current()) {
      const nodes = container === data ? container.tree : container.children || [];
      let found = nodes.find(node => node.type === 'directory' &&
        (node.path === target || target.startsWith(node.path + '/') || target.startsWith(node.path + '\\')));
      if (!found) {
        // Automatic restoration must not bypass a failed page's explicit Retry action.
        if (expandedOnly && container._listing?.error) return null;
        const cursor = container._listing?.nextCursor ?? container.nextCursor;
        // The server lists a folder's directories before its files, across every page. So once
        // a loaded page holds a file, no later page can hold the folder that is looked for.
        if (!cursor || nodes.some(node => node.type === 'file')) {
          // A restore that cannot find its folder holds an expansion for a folder that is gone
          // (deleted or renamed). Forget it, or every Refresh looks for it again.
          if (expandedOnly) this.fileBrowserExpandedDirs.delete(target);
          return null;
        }
        await this._loadFileBrowserDirectory(container === data ? '' : container.path, { more: true });
        if (!current() || container._listing?.error) return null;
        continue;
      }
      if (expandedOnly && !this.fileBrowserExpandedDirs.has(found.path)) return null;
      if (expandedOnly && found._listing?.error) return null;
      paths.push(found.path);
      await this._loadFileBrowserDirectory(found.path);
      if (!current() || found._listing?.error) return null;
      if (found.path === target) return paths;
      container = found;
    }
    return null;
  },

  async _restoreFileBrowserExpandedDirs(normal) {
    if (normal?.data?.lazy !== true) return;
    const request = { ...normal, rootParam: this._fileBrowserRootParam() };
    const current = () => this._isFileBrowserDirectoryRequestCurrent(request);
    // Root rows are immediate children, so their common path prefix is the listing root in
    // returned-path terms. Dot segments in an inside worktree's prefix do not make its entries
    // hidden. Skip inapplicable expansions before searching any continuation pages for them.
    const first = normal.data.tree[0];
    const rootPrefix = first?.name ? first.path.slice(0, -first.name.length) : null;
    const separator = normal.data.root?.startsWith('/') ? '/' : '\\';
    for (const path of [...this.fileBrowserExpandedDirs]) {
      if (!current()) return;
      if (rootPrefix === null || !path.startsWith(rootPrefix)) continue;
      if (!normal.showHidden && path.slice(rootPrefix.length).split(separator).some(part => part.startsWith('.'))) continue;
      await this._revealFileBrowserDirectory(path, normal, current, true);
    }
  },

  _restoreFileBrowserAfterLoad(path, normal) {
    if (normal?.data?.lazy !== true || this._ensureFileBrowserState().normalState !== normal) return;
    const container = path ? this._findFileBrowserDirectory(normal.data.tree, path)?.target : normal.data;
    if (container && !container._listing?.error && (!path || Array.isArray(container.children))) {
      return this._restoreFileBrowserExpandedDirs(normal);
    }
  },

  _fileBrowserListingControls(container, path, depth) {
    const listing = container._listing;
    const cursor = listing?.nextCursor ?? container.nextCursor;
    let content = '';
    if (listing?.loading) content = escapeHtml('Loading folder...');
    else if (listing?.error) {
      // Separate elements: the translator replaces a text node only when its WHOLE text is an
      // entry, so the error and the label joined into one node were never translated.
      content = `<span>${escapeHtml(listing.error)}</span> · <span>${escapeHtml('Incomplete folder')}</span> <button type="button" data-file-browser-load="${listing.failedMore ? 'more' : 'retry'}" data-path="${escapeHtml(path)}">${escapeHtml('Retry loading')}</button>`;
    } else if (path && !Array.isArray(container.children)) {
      // Drawn open before its own request started (it waits its turn in the restore after a
      // Refresh): an unfinished load is never shown as an empty folder.
      content = escapeHtml('Loading folder...');
    } else if (cursor) {
      content = `<button type="button" data-file-browser-load="more" data-path="${escapeHtml(path)}">${escapeHtml('Load more')}</button>`;
    } else if (path && Array.isArray(container.children) && !container.children.length) {
      content = escapeHtml('No files in this folder');
    }
    return content ? `<div class="file-tree-incomplete file-tree-listing-state" data-depth="${depth}"${this._fileBrowserDepthStyle(depth)}>${content}</div>` : '';
  },

  // Legacy CSS covers depths 0–9; lazy browsing can reach deeper folders.
  _fileBrowserDepthStyle(depth) {
    return depth > 9 ? ` style="padding-inline-start: ${0.5 + depth * 0.75}rem"` : '';
  },

  // Ordered, case-insensitive substring pieces; no user-supplied regular expression.
  _filterFileBrowserLoadedTree(nodes, query) {
    const pieces = query.toLowerCase().split('*').filter(Boolean);
    let count = 0;
    const filter = entries => entries.flatMap(node => {
      const text = (query.includes('/') ? node.path : node.name).toLowerCase();
      let offset = 0;
      const matches = pieces.every(piece => {
        const next = text.indexOf(piece, offset);
        if (next < 0) return false;
        offset = next + piece.length;
        return true;
      });
      if (matches) count++;
      const children = filter(node.children || []);
      return matches || children.length ? [{ ...node, ...(node.children && { children }) }] : [];
    });
    const tree = filter(nodes);
    return { tree, count };
  },

  renderFileBrowserTree(ownerSessionId) {
    const treeEl = this.$('fileBrowserTree');
    if (!treeEl || !this.fileBrowserData) return;

    const state = this._ensureFileBrowserState();
    const owner = ownerSessionId || state.normalState?.sessionId || state.ownerSessionId || this.activeSessionId;
    if (!owner) return;

    const query = state.view === 'normal' ? state.filter.trim() : '';
    const filtered = query ? this._filterFileBrowserLoadedTree(this.fileBrowserData.tree, query) : null;
    const tree = filtered ? filtered.tree : this.fileBrowserData.tree;
    this._fileBrowserLocalMatchCount = filtered?.count || 0;
    if (!tree || tree.length === 0) {
      treeEl.innerHTML = `<div class="file-browser-empty">${escapeHtml(query ? 'No matches in loaded folders · Enter to search workspace' : 'No files found')}</div>`;
      return;
    }

    const html = [];
    const canDelete = this._fileBrowserCanDelete(owner);
    this._syncFileBrowserUploadButton();

    const renderNode = (node, depth) => {
      const isDir = node.type === 'directory';
      const isExpanded = query ? !!node.children?.length : this.fileBrowserExpandedDirs.has(node.path);

      const icon = isDir
        ? (isExpanded ? '\uD83D\uDCC2' : '\uD83D\uDCC1')
        : this.getFileIcon(node.extension);

      const expandIcon = isDir
        ? `<span class="file-tree-expand${isExpanded ? ' expanded' : ''}">\u25B6</span>`
        : '<span class="file-tree-expand"></span>';

      const sizeStr = !isDir && node.size !== undefined
        ? `<span class="file-tree-size">${this.formatFileSize(node.size)}</span>`
        : '';

      const nameClass = isDir ? 'file-tree-name directory' : 'file-tree-name';

      const downloadBtn = !isDir
        ? `<a class="file-tree-download" href="${escapeHtml(CodemanBase.url(`/api/sessions/${encodeURIComponent(owner)}/file-raw?path=${encodeURIComponent(node.path)}&download=true`))}" title="Download" onclick="event.stopPropagation()">&#x2B07;</a>`
        : '';
      // No inline handler: the path is a workspace file name, which an agent or a cloned repo
      // chose, and `encodeURIComponent` leaves `'` alone, so a quoted string in an onclick ran
      // whatever a file name like `x'-alert(1)-'.txt` held (#529's review). The click is bound
      // below from the row's already-escaped `data-path`.
      const deleteBtn = !isDir && canDelete
        ? `<button type="button" class="file-tree-delete" title="Delete" aria-label="Delete ${escapeHtml(node.name)}">&times;</button>`
        : '';

      html.push(`
        <div class="file-tree-item" data-path="${escapeHtml(node.path)}" data-type="${escapeHtml(node.type)}" data-depth="${depth}"${this._fileBrowserDepthStyle(depth)}>
          ${expandIcon}
          <span class="file-tree-icon">${icon}</span>
          <span class="${nameClass}">${escapeHtml(node.name)}</span>
          ${sizeStr}
          ${downloadBtn}
          ${this._fileBrowserWriteButtons(node, canDelete)}
          ${deleteBtn}
        </div>
      `);

      // Render children if directory is expanded
      if (isDir && isExpanded && node.children) {
        for (const child of node.children) {
          renderNode(child, depth + 1);
        }
      }

      // The scan stopped at a limit or the folder did not answer, so what is listed above is not all
      // of it. Not a .file-tree-item: the click wiring below would try to open it as a file.
      if (isDir && isExpanded && this.fileBrowserData.lazy === true && !query) {
        html.push(this._fileBrowserListingControls(node, node.path, depth + 1));
      } else if (isDir && isExpanded && node.incomplete === true) {
        html.push(`<div class="file-tree-incomplete" data-depth="${depth + 1}">${escapeHtml('Not fully scanned')}</div>`);
      }
    };

    for (const node of tree) {
      renderNode(node, 0);
    }
    if (this.fileBrowserData.lazy === true && !query) html.push(this._fileBrowserListingControls(this.fileBrowserData, '', 0));

    treeEl.innerHTML = html.join('');

    treeEl.querySelectorAll('[data-file-browser-load]').forEach(button => {
      button.addEventListener('click', () => {
        const normal = this._ensureFileBrowserState().normalState;
        this._loadFileBrowserDirectory(button.dataset.path, { more: button.dataset.fileBrowserLoad === 'more' })
          .then(() => this._restoreFileBrowserAfterLoad(button.dataset.path, normal));
      });
    });

    // Add click handlers
    treeEl.querySelectorAll('.file-tree-item').forEach(item => {
      item.addEventListener('click', () => {
        const path = item.dataset.path;
        const type = item.dataset.type;

        if (type === 'directory') {
          this.toggleFileBrowserFolder(path);
        } else {
          this.openFilePreview(path, owner);
        }
      });
      item.querySelector('.file-tree-delete')?.addEventListener('click', (e) => {
        e.stopPropagation();
        this.deleteFileFromBrowser(owner, item.dataset.path);
      });
      this._bindFileBrowserWriteButtons(item, owner);
    });
  },

  // The delete button is offered only where the route can act: never for a remote (SSH) session,
  // whose files live on another host, nor for an adopted one, whose folder is not a workspace of
  // ours (`session.remote` is undefined on an adopted session, so both are tested).
  _fileBrowserCanDelete(sessionId) {
    const session = this.sessions?.get?.(sessionId);
    return !session?.remote && !session?.adopt;
  },

  toggleFileBrowserFolder(path) {
    if (this.fileBrowserExpandedDirs.has(path)) {
      this.fileBrowserExpandedDirs.delete(path);
    } else {
      this.fileBrowserExpandedDirs.add(path);
      const normal = this._ensureFileBrowserState().normalState;
      this._loadFileBrowserDirectory(path).then(() => this._restoreFileBrowserAfterLoad(path, normal));
    }
    this.renderFileBrowserTree();
  },

  filterFileBrowser(value) {
    const state = this._ensureFileBrowserState();
    if (state.inFlight?.timer != null) clearTimeout(state.inFlight.timer);
    state.searchEpoch++;
    state.inFlight = null;
    state.matches = [];
    state.deferredDirectoryTarget = null;
    state.filter = this.fileBrowserFilter = String(value ?? '');
    state.view = 'normal';
    state.workspaceSearch = false;
    this._syncFileBrowserExpandBtn();
    if (state.filter.trim().length > 256) {
      const message = 'Search queries are limited to 256 characters';
      state.view = 'query-error';
      const treeEl = this.$('fileBrowserTree');
      if (treeEl) treeEl.innerHTML = `<div class="file-browser-empty">${escapeHtml(message)}</div>`;
      const statusEl = this.$('fileBrowserStatus');
      if (statusEl) statusEl.textContent = message;
      return;
    }
    this._renderFileBrowserNormalState(state.normalState);
  },

  searchFileBrowser(value = this.fileBrowserFilter) {
    const state = this._ensureFileBrowserState();
    const rawInput = String(value ?? '');
    const query = rawInput.trim();
    state.workspaceSearch = query.length > 0 && query.length <= 256;
    state.searchEpoch++;
    state.filter = rawInput;
    state.deferredDirectoryTarget = null;
    this.fileBrowserFilter = rawInput;
    this._syncFileBrowserExpandBtn();

    if (state.inFlight?.timer !== undefined && state.inFlight?.timer !== null) {
      clearTimeout(state.inFlight.timer);
    }
    state.inFlight = null;

    if (!state.ownerSessionId && this.activeSessionId) state.ownerSessionId = this.activeSessionId;
    const ownerSessionId = state.ownerSessionId || null;
    if (!this.activeSessionId || !ownerSessionId || this.activeSessionId !== ownerSessionId) return;
    if (!query) {
      state.view = 'normal';
      state.matches = [];
      this._syncFileBrowserExpandBtn();
      const normal = state.normalState;
      if (
        ownerSessionId &&
        this._isFileBrowserNormalCompatible(
          normal,
          ownerSessionId,
          this.fileBrowserShowHidden === true,
          state.treeEpoch,
        )
      ) {
        this._renderFileBrowserNormalState(normal);
      }
      return;
    }

    if (query.length > 256) {
      const message = 'Search queries are limited to 256 characters';
      state.view = 'query-error';
      state.matches = [];
      this._syncFileBrowserExpandBtn();
      const treeEl = this.$('fileBrowserTree');
      const statusEl = this.$('fileBrowserStatus');
      if (treeEl) treeEl.innerHTML = `<div class="file-browser-empty">${escapeHtml(message)}</div>`;
      if (statusEl) statusEl.textContent = message;
      return;
    }

    const panel = this.$('fileBrowserPanel');
    const treeEl = this.$('fileBrowserTree');
    if (!ownerSessionId || !panel || !treeEl) return;

    const request = {
      epoch: state.searchEpoch,
      treeEpoch: state.treeEpoch,
      ownerSessionId,
      showHidden: this.fileBrowserShowHidden === true,
      rawInput,
      query,
      rootParam: this._fileBrowserRootParam(),
      timer: null,
    };
    state.view = 'search-pending';
    state.matches = [];
    state.inFlight = request;
    this._syncFileBrowserExpandBtn();
    treeEl.innerHTML = `<div class="file-browser-loading">${escapeHtml('Searching...')}</div>`;
    const statusEl = this.$('fileBrowserStatus');
    if (statusEl) statusEl.textContent = 'Searching...';

    request.timer = setTimeout(async () => {
      request.timer = null;
      try {
        const res = await fetch(
          `/api/sessions/${encodeURIComponent(ownerSessionId)}/files?depth=5&showHidden=${request.showHidden}&q=${encodeURIComponent(query)}${request.rootParam}`,
        );
        if (!res.ok) throw new Error('Search failed');
        const result = await res.json();
        const data = this._validateFileBrowserSearchEnvelope(result);
        if (!data) throw new Error('Search failed');
        const canRender = this._canRenderFileBrowserSearch(request);
        if (state.inFlight === request) state.inFlight = null;
        if (!canRender) return;
        state.view = 'search-results';
        state.matches = data.matches;
        this._renderFileBrowserSearchResults(data.matches, ownerSessionId, data);
      } catch (err) {
        const canRender = this._canRenderFileBrowserSearch(request);
        if (state.inFlight === request) state.inFlight = null;
        if (!canRender) return;
        console.error('Failed to search file browser:', err);
        state.view = 'search-error';
        state.matches = [];
        this._renderFileBrowserSearchError();
      }
    }, 250);
  },

  _renderFileBrowserSearchResults(matches, ownerSessionId, data) {
    const treeEl = this.$('fileBrowserTree');
    if (!treeEl || !ownerSessionId) return;
    const state = this._ensureFileBrowserState();
    const searchContext = {
      ownerSessionId,
      showHidden: this.fileBrowserShowHidden === true,
      treeEpoch: state.treeEpoch,
      searchEpoch: state.searchEpoch,
      rawInput: state.filter,
      query: state.filter.trim(),
      view: state.view,
    };
    if (matches.length === 0) {
      treeEl.innerHTML = `<div class="file-browser-empty">${escapeHtml(data.truncated ? 'Search incomplete; no matches in scanned files' : 'No matches')}</div>`;
    } else {
      const ownerPath = encodeURIComponent(ownerSessionId);
      const canDelete = this._fileBrowserCanDelete(ownerSessionId);
      this._syncFileBrowserUploadButton();
      treeEl.innerHTML = matches
        .map(match => {
          const isDir = match.type === 'directory';
          const icon = isDir ? '📁' : this.getFileIcon(match.extension || '');
          const sizeStr = !isDir && match.size !== undefined
            ? `<span class="file-tree-size">${this.formatFileSize(match.size)}</span>`
            : '';
          const nameClass = isDir ? 'file-tree-name directory' : 'file-tree-name';
          const downloadBtn = !isDir
            ? `<a class="file-tree-download" href="${escapeHtml(CodemanBase.url(`/api/sessions/${ownerPath}/file-raw?path=${encodeURIComponent(match.path)}&download=true`))}" title="Download" onclick="event.stopPropagation()">&#x2B07;</a>`
            : '';
          // Bound below from `data-path`, never an inline handler (see renderFileBrowserTree).
          const deleteBtn = !isDir && canDelete
            ? `<button type="button" class="file-tree-delete" title="Delete" aria-label="Delete ${escapeHtml(match.name)}">&times;</button>`
            : '';
          return `
            <div class="file-tree-item" data-path="${escapeHtml(match.path)}" data-type="${escapeHtml(match.type)}" data-owner="${escapeHtml(ownerSessionId)}">
              <span class="file-tree-expand"></span>
              <span class="file-tree-icon">${icon}</span>
              <span class="${nameClass}">${escapeHtml(match.name)}</span>
              ${sizeStr}
              ${downloadBtn}
              ${this._fileBrowserWriteButtons(match, canDelete)}
              ${deleteBtn}
            </div>
          `;
        })
        .join('');
    }

    treeEl.querySelectorAll('.file-tree-item').forEach(item => {
      item.addEventListener('click', () => {
        const path = item.dataset.path;
        if (item.dataset.type === 'directory') {
          this._openFileBrowserSearchDirectory({ ...searchContext, path });
        } else {
          this.openFilePreview(path, ownerSessionId);
        }
      });
      item.querySelector('.file-tree-delete')?.addEventListener('click', (e) => {
        e.stopPropagation();
        this.deleteFileFromBrowser(ownerSessionId, item.dataset.path);
      });
      this._bindFileBrowserWriteButtons(item, ownerSessionId);
    });

    const statusEl = this.$('fileBrowserStatus');
    if (statusEl) {
      const count = data.matchCount === undefined ? matches.length : data.matchCount;
      statusEl.textContent = `${count} ${count === 1 ? 'match' : 'matches'}${data.truncated ? ' (truncated)' : ''}`;
    }
  },

  // The Files panel's delete button (DELETE .../files?path=): asks first, in the same native
  // dialog the panel's other destructive actions use, then reloads the listing. With a search in
  // the box the reload re-runs it, so the deleted row leaves the results too; a plain reload
  // would refresh the tree behind them and leave the row on screen.
  async deleteFileFromBrowser(sessionId, filePath) {
    if (!sessionId || !filePath) return;
    if (!confirm(`Delete the file ${filePath}? This cannot be undone.`)) return;
    let result = null;
    try {
      const response = await fetch(
        `/api/sessions/${encodeURIComponent(sessionId)}/files?path=${encodeURIComponent(filePath)}`,
        { method: 'DELETE' },
      );
      result = await response.json().catch(() => null);
      if (!response.ok || result?.success !== true) {
        throw new Error(result?.error || `HTTP ${response.status}`);
      }
    } catch (error) {
      console.error('File browser delete failed:', error);
      this.showToast(`Delete failed: ${error?.message || 'network error'}`, 'error');
      return;
    }
    this.showToast(`File deleted: ${filePath}`, 'success');
    const state = this._ensureFileBrowserState();
    if (state.ownerSessionId === sessionId) await this._reloadFileBrowserKeepingQuery();
  },

  // The rename and new-folder buttons of a row (POST .../files/rename, .../files/mkdir). Like the
  // delete button, they carry no inline handler: `_bindFileBrowserWriteButtons()` binds them from
  // the row's escaped `data-path`, since a workspace name is someone else's text. Offered where
  // delete is (never for a remote or adopted session); rename on files and folders, new folder on
  // folders only.
  // Upload is drawn only while the synced `filesPanelUploadEnabled` is on (default OFF; the route
  // refuses it while off whatever the page draws). The pencil and the + follow
  // `filesPanelManageEnabled` the same way, default ON.
  _fileBrowserWriteButtons(node, canWrite) {
    if (!canWrite) return '';
    const name = escapeHtml(node.name);
    const uploadBtn = this._fileBrowserUploadEnabled()
      ? `<button type="button" class="file-tree-upload" title="Upload files" aria-label="Upload files to ${name}">&#x2191;</button>`
      : '';
    const folderUploadBtn = node.type === 'directory' ? uploadBtn : '';
    if (!this._fileBrowserManageEnabled()) return folderUploadBtn;
    const mkdirBtn = node.type === 'directory'
      ? `<button type="button" class="file-tree-mkdir" title="New folder" aria-label="New folder in ${name}">+</button>`
      : '';
    return `${folderUploadBtn}${mkdirBtn}<button type="button" class="file-tree-rename" title="Rename" aria-label="Rename ${name}">&#x270E;</button>`;
  },

  _bindFileBrowserWriteButtons(item, sessionId) {
    item.querySelector('.file-tree-rename')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.renameFileInBrowser(sessionId, item.dataset.path);
    });
    item.querySelector('.file-tree-mkdir')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.createFolderInFileBrowser(sessionId, item.dataset.path);
    });
    item.querySelector('.file-tree-upload')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.uploadFilesInFileBrowser(sessionId, item.dataset.path);
    });
  },

  // The folder the panel's header "New folder" creates in: the listing's root, as the other file
  // routes spell it (empty for the session folder, relative for a worktree inside it, absolute for
  // a worktree outside it, which the listing walks with absolute paths).
  _fileBrowserRootFolderPath(sessionId) {
    const root = this.fileBrowserData?.root;
    const workingDir = this.sessions?.get?.(sessionId)?.workingDir;
    if (typeof root !== 'string' || !root || typeof workingDir !== 'string' || root === workingDir) return '';
    return root.startsWith(`${workingDir}/`) ? root.slice(workingDir.length + 1) : root;
  },

  async _postFileBrowserWrite(sessionId, verb, body) {
    const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/files/${verb}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const result = await response.json().catch(() => null);
    if (!response.ok || result?.success !== true) {
      throw new Error(result?.error || `HTTP ${response.status}`);
    }
    return result.data;
  },

  // Rename: one new name in the same folder, asked with the native prompt (the panel's other
  // actions use the native confirm). The server refuses an existing name; nothing is replaced.
  async renameFileInBrowser(sessionId, filePath) {
    if (!sessionId || !filePath) return;
    if (!this._fileBrowserManageEnabled()) {
      this.showToast('Rename and new folder are off. Turn them on in Settings, under Files panel.', 'error');
      return;
    }
    const current = filePath.replace(/\/+$/, '').split('/').pop() || filePath;
    const answer = prompt(`Rename ${filePath} to:`, current);
    if (answer === null || answer === current) return;
    let data;
    try {
      data = await this._postFileBrowserWrite(sessionId, 'rename', { path: filePath, name: answer });
    } catch (error) {
      console.error('File browser rename failed:', error);
      this.showToast(`Rename failed: ${error?.message || 'network error'}`, 'error');
      return;
    }
    const newPath = typeof data?.path === 'string' ? data.path : answer;
    // An expanded folder stays expanded under its new name.
    const expanded = this.fileBrowserExpandedDirs;
    if (expanded?.has?.(filePath)) {
      for (const dir of [...expanded]) {
        if (dir === filePath || dir.startsWith(`${filePath}/`)) {
          expanded.delete(dir);
          expanded.add(newPath + dir.slice(filePath.length));
        }
      }
    }
    this.showToast(`Renamed to ${newPath}`, 'success');
    const state = this._ensureFileBrowserState();
    if (state.ownerSessionId === sessionId) await this._reloadFileBrowserKeepingQuery();
  },

  // New folder: one folder directly inside `parentPath` (the listing's root when omitted). The
  // server creates no parents on the way and refuses a name that exists.
  async createFolderInFileBrowser(sessionId, parentPath) {
    const owner = sessionId || this._ensureFileBrowserState().ownerSessionId || this.activeSessionId;
    if (!owner) return;
    if (!this._fileBrowserCanDelete(owner)) {
      this.showToast('Folders cannot be created here for this session', 'error');
      return;
    }
    if (!this._fileBrowserManageEnabled()) {
      this.showToast('Rename and new folder are off. Turn them on in Settings, under Files panel.', 'error');
      return;
    }
    const parent = typeof parentPath === 'string' ? parentPath : this._fileBrowserRootFolderPath(owner);
    const answer = prompt(parent ? `New folder in ${parent}:` : 'New folder name:', '');
    if (answer === null || answer === '') return;
    let data;
    try {
      data = await this._postFileBrowserWrite(owner, 'mkdir', { path: parent, name: answer });
    } catch (error) {
      console.error('File browser mkdir failed:', error);
      this.showToast(`New folder failed: ${error?.message || 'network error'}`, 'error');
      return;
    }
    if (parent) this.fileBrowserExpandedDirs?.add?.(parent);
    this.showToast(`Folder created: ${typeof data?.path === 'string' ? data.path : answer}`, 'success');
    const state = this._ensureFileBrowserState();
    if (state.ownerSessionId === owner) await this._reloadFileBrowserKeepingQuery();
  },

  // The synced opt-in for the Files panel upload, read from the merged settings like
  // approvalsInboxEnabled. Only an explicit true turns it on.
  _fileBrowserUploadEnabled() {
    return this.loadAppSettingsFromStorage?.()?.filesPanelUploadEnabled === true;
  },

  // Rename and new folder: default ON, so an absent key means on (as on the server).
  _fileBrowserManageEnabled() {
    return this.loadAppSettingsFromStorage?.()?.filesPanelManageEnabled !== false;
  },

  // The header's upload and new-folder buttons follow their settings too: hidden while off. Called on
  // each render of the listing and from applyHeaderVisibilitySettings() (boot and every settings save).
  _syncFileBrowserUploadButton() {
    const btn = this.$?.('fileBrowserUploadBtn');
    if (btn) btn.hidden = !this._fileBrowserUploadEnabled();
    const mkdirBtn = this.$?.('fileBrowserMkdirBtn');
    if (mkdirBtn) mkdirBtn.hidden = !this._fileBrowserManageEnabled();
  },

  // Upload: pick files and send each to POST .../files/upload (one file per request, the server
  // takes one), into `parentPath` or the listing's root. The server keeps each file's own name,
  // refuses an existing one, and takes only images and documents; each refusal is reported by name.
  uploadFilesInFileBrowser(sessionId, parentPath) {
    const owner = sessionId || this._ensureFileBrowserState().ownerSessionId || this.activeSessionId;
    if (!owner) return undefined;
    if (!this._fileBrowserUploadEnabled()) {
      this.showToast('Upload is off. Turn it on in Settings, under Files panel.', 'error');
      return undefined;
    }
    if (!this._fileBrowserCanDelete(owner)) {
      this.showToast('Files cannot be uploaded here for this session', 'error');
      return undefined;
    }
    const parent = typeof parentPath === 'string' ? parentPath : this._fileBrowserRootFolderPath(owner);
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = FILE_BROWSER_UPLOAD_ACCEPT;
    input.multiple = true;
    input.hidden = true;
    document.body.appendChild(input);
    return new Promise((resolveDone) => {
      input.addEventListener('change', async () => {
        const files = [...(input.files || [])];
        input.remove();
        resolveDone(await this._uploadFilesToFileBrowser(owner, parent, files));
      }, { once: true });
      input.addEventListener('cancel', () => {
        input.remove();
        resolveDone(undefined);
      }, { once: true });
      input.click();
    });
  },

  async _uploadFilesToFileBrowser(sessionId, parent, files) {
    if (!files.length) return undefined;
    const query = parent ? `?path=${encodeURIComponent(parent)}` : '';
    const url = `/api/sessions/${encodeURIComponent(sessionId)}/files/upload${query}`;
    let saved = 0;
    for (const [index, file] of files.entries()) {
      const form = new FormData();
      form.append('file', file, file.name);
      try {
        const response = await fetch(url, { method: 'POST', body: form });
        const result = await response.json().catch(() => null);
        // The shared 30-a-minute bucket is spent: the rest would each get the same 429, so stop
        // here and report once how many were not sent (this one included).
        if (response.status === 429) {
          const left = files.length - index;
          this.showToast(left === 1
            ? 'Too many file operations; 1 file was not sent. Wait a minute and try again.'
            : `Too many file operations; ${left} files were not sent. Wait a minute and try again.`, 'error');
          break;
        }
        if (!response.ok || result?.success !== true) throw new Error(result?.error || `HTTP ${response.status}`);
        saved++;
      } catch (error) {
        console.error('File browser upload failed:', error);
        this.showToast(`Upload failed: ${file.name}: ${error?.message || 'network error'}`, 'error');
      }
    }
    if (saved) {
      if (parent) this.fileBrowserExpandedDirs?.add?.(parent);
      this.showToast(saved === 1 ? 'Uploaded 1 file' : `Uploaded ${saved} files`, 'success');
      const state = this._ensureFileBrowserState();
      if (state.ownerSessionId === sessionId) await this._reloadFileBrowserKeepingQuery();
    }
    return saved;
  },

  _findFileBrowserDirectory(nodes, targetPath, ancestors = []) {
    if (!Array.isArray(nodes)) return null;
    for (const node of nodes) {
      if (!node || typeof node !== 'object') continue;
      if (node.type === 'directory' && node.path === targetPath) {
        return { target: node, ancestors: [...ancestors] };
      }
      if (node.type !== 'directory' || !Array.isArray(node.children)) continue;
      const found = this._findFileBrowserDirectory(node.children, targetPath, [...ancestors, node.path]);
      if (found) return found;
    }
    return null;
  },

  _isFileBrowserDirectoryContextCurrent(target) {
    const state = this._ensureFileBrowserState();
    const input = this.$?.('fileBrowserSearch');
    const currentInput = typeof input?.value === 'string' ? input.value : state.filter;
    return (
      target &&
      state.ownerSessionId === target.ownerSessionId &&
      this.activeSessionId === target.ownerSessionId &&
      state.treeEpoch === target.treeEpoch &&
      state.searchEpoch === target.searchEpoch &&
      (this.fileBrowserShowHidden === true) === target.showHidden &&
      state.filter === target.rawInput &&
      currentInput === target.rawInput &&
      currentInput.trim() === target.query &&
      state.view === target.view &&
      this.$?.('fileBrowserPanel')?.classList.contains('visible') === true
    );
  },

  _promptFileBrowserDirectoryReload() {
    this.showToast?.('Reload files before opening this folder', 'info');
  },

  _openFileBrowserSearchDirectory(target) {
    if (!this._isFileBrowserDirectoryContextCurrent(target)) return;
    const state = this._ensureFileBrowserState();
    const normalState = state.normalState;
    if (
      !this._isFileBrowserNormalCompatible(
        normalState,
        target.ownerSessionId,
        target.showHidden,
        target.treeEpoch,
      )
    ) {
      state.deferredDirectoryTarget = null;
      this._promptFileBrowserDirectoryReload();
      return;
    }

    if (normalState.phase === 'loading') {
      state.deferredDirectoryTarget = { ...target };
      return;
    }

    state.deferredDirectoryTarget = null;
    if (normalState.phase !== 'ready') {
      this._promptFileBrowserDirectoryReload();
      return;
    }

    if (normalState.data.lazy === true) {
      return this._revealFileBrowserSearchDirectory(target, normalState);
    }

    const found = this._findFileBrowserDirectory(normalState.data?.tree, target.path);
    if (!found) {
      this._promptFileBrowserDirectoryReload();
      return;
    }
    this._leaveFileBrowserSearchForDirectory([...found.ancestors, found.target.path], normalState);
  },

  _completeDeferredFileBrowserDirectory(normalState) {
    const state = this._ensureFileBrowserState();
    const target = state.deferredDirectoryTarget;
    if (!target) return false;
    if (!this._isFileBrowserDirectoryContextCurrent(target)) {
      if (state.deferredDirectoryTarget === target) state.deferredDirectoryTarget = null;
      return false;
    }
    if (
      !this._isFileBrowserNormalCompatible(
        normalState,
        target.ownerSessionId,
        target.showHidden,
        target.treeEpoch,
      ) ||
      (normalState.phase !== 'ready' && normalState.phase !== 'error')
    ) {
      return false;
    }

    state.deferredDirectoryTarget = null;
    if (normalState.phase === 'error') {
      this._promptFileBrowserDirectoryReload();
      return false;
    }

    if (normalState.data.lazy === true) {
      this._revealFileBrowserSearchDirectory(target, normalState);
      return true;
    }

    const found = this._findFileBrowserDirectory(normalState.data?.tree, target.path);
    if (!found) {
      this._promptFileBrowserDirectoryReload();
      return false;
    }
    this._leaveFileBrowserSearchForDirectory([...found.ancestors, found.target.path], normalState);
    return true;
  },

  async _revealFileBrowserSearchDirectory(target, normalState) {
    const current = () => this._isFileBrowserDirectoryContextCurrent(target) &&
      this._ensureFileBrowserState().normalState === normalState;
    const paths = await this._revealFileBrowserDirectory(target.path, normalState, current);
    if (!current()) return;
    if (!paths) { this._promptFileBrowserDirectoryReload(); return; }
    this._leaveFileBrowserSearchForDirectory(paths, normalState);
    // The tree is drawn again with every folder that was expanded before. A reveal that was
    // waiting for the tree to load ran in place of the restore, so load those folders now.
    await this._restoreFileBrowserExpandedDirs(normalState);
  },

  _leaveFileBrowserSearchForDirectory(paths, normalState) {
    const state = this._ensureFileBrowserState();
    if (state.inFlight?.timer !== undefined && state.inFlight?.timer !== null) {
      clearTimeout(state.inFlight.timer);
    }
    state.searchEpoch++;
    state.inFlight = null;
    state.filter = '';
    state.matches = [];
    state.deferredDirectoryTarget = null;
    state.view = 'normal';
    this.fileBrowserFilter = '';
    state.workspaceSearch = false;

    const input = this.$?.('fileBrowserSearch');
    if (input) input.value = '';
    this._syncFileBrowserExpandBtn();
    for (const path of paths) {
      if (typeof path === 'string') this.fileBrowserExpandedDirs?.add?.(path);
    }
    this.fileBrowserData = normalState.data;
    this._renderFileBrowserNormalState(normalState);
  },

  expandAllDirectories(nodes) {
    for (const node of nodes) {
      if (node.type === 'directory' && Array.isArray(node.children)) {
        this.fileBrowserExpandedDirs.add(node.path);
        if (node.children) {
          this.expandAllDirectories(node.children);
        }
      }
    }
  },

  collapseAllDirectories() {
    this.fileBrowserExpandedDirs.clear();
  },

  toggleFileBrowserExpand() {
    if (this._hasFileBrowserQuery()) {
      this._syncFileBrowserExpandBtn();
      return;
    }
    this.fileBrowserAllExpanded = !this.fileBrowserAllExpanded;
    const btn = this.$('fileBrowserExpandBtn');

    if (this.fileBrowserAllExpanded) {
      this.expandAllDirectories(this.fileBrowserData?.tree || []);
      if (btn) btn.innerHTML = '\u229F'; // Collapse icon
    } else {
      this.collapseAllDirectories();
      if (btn) btn.innerHTML = '\u229E'; // Expand icon
    }
    this.renderFileBrowserTree();
  },

  refreshFileBrowser() {
    const state = this._ensureFileBrowserState();
    if (state.inFlight?.timer !== undefined && state.inFlight?.timer !== null) {
      clearTimeout(state.inFlight.timer);
    }
    state.inFlight = null;
    state.searchEpoch++;
    state.filter = '';
    state.matches = [];
    state.deferredDirectoryTarget = null;
    state.view = 'normal';
    state.workspaceSearch = false;
    this.fileBrowserFilter = '';
    const expandBtn = this.$('fileBrowserExpandBtn');
    if (expandBtn) expandBtn.innerHTML = this.fileBrowserAllExpanded ? '\u229F' : '\u229E';
    const searchInput = this.$('fileBrowserSearch');
    if (searchInput) searchInput.value = '';
    this._syncFileBrowserExpandBtn();

    const ownerSessionId = state.ownerSessionId || this.activeSessionId;
    if (!ownerSessionId || this.activeSessionId !== ownerSessionId) return undefined;
    return this.loadFileBrowser(ownerSessionId, { force: true });
  },

  // Header "File Viewer" button (opt-in via App Settings → Header Displays →
  // File Viewer). Toggles the file browser panel open/closed without a trip
  // through settings. Persists via the same `showFileBrowser` flag the Panels
  // section + the panel's own close (X) use, so the three stay in sync.
  toggleFileBrowserButton() {
    const panel = this.$('fileBrowserPanel');
    const isOpen = panel?.classList.contains('visible');
    const btn = document.querySelector('.btn-file-viewer');
    if (isOpen) {
      this.closeFileBrowserPanel();
      if (btn) btn.setAttribute('aria-expanded', 'false');
      return;
    }
    if (!this.activeSessionId) {
      this.showToast('Open a session to browse its files', 'info');
      return;
    }
    const settings = this.loadAppSettingsFromStorage();
    settings.showFileBrowser = true;
    this.saveAppSettingsToStorage(settings);
    const checkbox = document.getElementById('appSettingsShowFileBrowser');
    if (checkbox) checkbox.checked = true;
    this.applyMonitorVisibility();
    if (btn) btn.setAttribute('aria-expanded', 'true');
  },

  closeFileBrowserPanel() {
    const panel = this.$('fileBrowserPanel');
    this._resetFileBrowserForHide();
    if (panel) {
      panel.classList.remove('visible');
      // Reset position so it reopens at default location
      panel.style.left = '';
      panel.style.top = '';
      panel.style.bottom = '';
      panel.style.right = '';
    }
    // Clean up drag listeners
    if (this.fileBrowserDragListeners) {
      const dl = this.fileBrowserDragListeners;
      document.removeEventListener('mousemove', dl.move);
      document.removeEventListener('mouseup', dl.up);
      document.removeEventListener('touchmove', dl.touchMove);
      document.removeEventListener('touchend', dl.up);
      document.removeEventListener('touchcancel', dl.up);
      if (dl.handle) {
        dl.handle.removeEventListener('mousedown', dl.handleMouseDown);
        dl.handle.removeEventListener('touchstart', dl.handleTouchStart);
        if (dl._onFirstDrag) {
          dl.handle.removeEventListener('mousedown', dl._onFirstDrag);
          dl.handle.removeEventListener('touchstart', dl._onFirstDrag);
        }
      }
      this.fileBrowserDragListeners = null;
    }
    // Save setting
    const settings = this.loadAppSettingsFromStorage();
    settings.showFileBrowser = false;
    this.saveAppSettingsToStorage(settings);
    const checkbox = document.getElementById('appSettingsShowFileBrowser');
    if (checkbox) checkbox.checked = false;
    const headerBtn = document.querySelector('.btn-file-viewer');
    if (headerBtn) headerBtn.setAttribute('aria-expanded', 'false');
  },

  _setFilePreviewDocked(dock) {
    const overlay = this.$('filePreviewOverlay');
    if (!overlay) return;
    const terminalWrap = this.$('terminalContainer')?.closest('.terminal-wrap');
    // Docking is one of the Codex files extras (_codexFilePreviewsEnabled, app.js): with the
    // setting off a preview only ever floats. Undocking is always allowed.
    dock = Boolean(
      dock &&
        this._codexFilePreviewsEnabled?.() &&
        terminalWrap?.parentElement?.matches('.main:not(.tiles-active, .webview-active)') &&
        window.matchMedia?.('(min-width: 1180px)').matches
    );
    if (dock === overlay.classList.contains('is-docked')) return;
    if (dock) {
      if (!overlay.parentElement) return;
      if (this._isViewerWindowDetached?.('filePreview')) {
        this.setViewerWindowLayout('filePreview', 'default', { persist: false, autoPair: false });
      }
      this._filePreviewOverlayHome = overlay.parentElement;
      terminalWrap.after(overlay);
    } else {
      this._filePreviewOverlayHome?.append(overlay);
      this._filePreviewOverlayHome = null;
    }
    overlay.classList.toggle('is-docked', dock);
    this.$('filePreviewDockBtn')?.setAttribute('aria-pressed', String(dock));
    // Docking shrinks the container into the overlay layout: close an open
    // side outline so it does not cover most of the docked pane.
    if (dock && this._isFilePreviewOutlineOverlay() && !this.$('filePreviewOutline')?.hidden) {
      this._showFilePreviewOutline(false);
    }
  },

  _isFilePreviewDocked() {
    const overlay = this.$('filePreviewOverlay');
    return (
      overlay?.classList.contains('is-docked') &&
      overlay.parentElement?.matches('.main:not(.tiles-active, .webview-active)') &&
      window.matchMedia?.('(min-width: 1180px)').matches
    );
  },

  toggleFilePreviewDock() {
    const overlay = this.$('filePreviewOverlay');
    if (!overlay?.classList.contains('visible')) return;
    this._setFilePreviewDocked(!overlay.classList.contains('is-docked'));
  },

  _maybeCloseDockedFilePreviewOnEscape(event) {
    const layoutMenu = this.$('viewerLayoutMenu');
    if (layoutMenu && !layoutMenu.hidden) {
      event.preventDefault();
      event.stopPropagation();
      this.closeViewerLayoutMenu();
      return true;
    }
    const overlay = this.$('filePreviewOverlay');
    if (
      (this._isFilePreviewDocked() || this._isViewerWindowDetached?.('filePreview')) &&
      overlay?.classList.contains('visible') &&
      overlay.contains(event.target)
    ) {
      event.preventDefault();
      event.stopPropagation();
      this.closeFilePreview();
      if (!overlay.classList.contains('visible')) this.terminal?.focus();
      return true;
    }
    const viewer = this.$('responseViewer');
    if (this._isViewerWindowDetached?.('responseViewer') && viewer?.classList.contains('visible') && viewer.contains(event.target)) {
      event.preventDefault();
      event.stopPropagation();
      this.closeResponseViewer?.();
      if (!viewer.classList.contains('visible')) this.terminal?.focus();
      return true;
    }
    return false;
  },

  /**
   * Whether a path is absolute and provably OUTSIDE this session's workspace.
   *
   * `file-content` / `file-raw` serve paths inside `workingDir` and, as a second
   * root, an absolute path inside a followed worktree outside it
   * (`outsideWorktree`). They refuse every other path that escapes
   * `workingDir`, so an absolute path elsewhere on the host (an agent's `/tmp`
   * scratchpad capture, a screenshot, another checkout) can only ever 404 there
   * — it has to go through the attachment routes instead.
   *
   * A string compare is enough for ROUTING; the real containment decision stays
   * server-side (realpath + guard) on whichever route the request lands on. An
   * unknown workingDir answers false, leaving the historical path untouched.
   */
  _isExternalPreviewPath(filePath, sessionId) {
    // `~/…` (a terminal or response-viewer link): only the server knows the home
    // of the session's host, and only the attachment route expands it.
    if (typeof filePath === 'string' && filePath.startsWith('~/')) return true;
    if (typeof filePath !== 'string' || !filePath.startsWith('/')) return false;
    const workingDir = this.sessions.get(sessionId)?.workingDir;
    if (!workingDir) return false;
    const root = workingDir.endsWith('/') ? workingDir : `${workingDir}/`;
    if (filePath === workingDir || filePath.startsWith(root)) return false;
    // A worktree outside `workingDir` that the agent is in (#765) is a second root the file
    // routes serve, so a path inside it previews (and edits) like a workspace path.
    return this._isOutsideWorktreePath(filePath, sessionId) !== true;
  },

  /**
   * Whether an absolute path lies inside the worktree OUTSIDE `workingDir` that the session's agent
   * is in (`outsideWorktree`, #765). The file routes serve it as a second root, while the log
   * viewer's `tail-file` stays confined to `workingDir`, so the terminal opens such a path in the
   * file preview.
   */
  _isOutsideWorktreePath(filePath, sessionId) {
    if (typeof filePath !== 'string' || !filePath.startsWith('/')) return false;
    const worktree = this.sessions.get(sessionId)?.outsideWorktree;
    if (worktree?.outside !== true || typeof worktree.path !== 'string' || !worktree.path) return false;
    const root = worktree.path.endsWith('/') ? worktree.path : `${worktree.path}/`;
    return filePath === worktree.path || filePath.startsWith(root);
  },

  /**
   * Register a file path as a live external attachment and return
   * its id, so the preview can render it through the by-id attachment routes.
   *
   * `notify: false` keeps this quiet: the caller is already opening the file in
   * the overlay, so the usual attachment card + unread badge would be noise on
   * top of the thing the user just asked to see. The server still enforces the
   * full attachment guard (blocked secret trees, extension allowlist, symlinks
   * resolved), so a refusal here is a policy answer worth showing verbatim.
   *
   * @returns {Promise<{attachmentId?: string, size?: number, error?: string, status?: number}>}
   */
  async _registerExternalPreview(filePath, sessionId) {
    try {
      const res = await fetch(`/api/sessions/${sessionId}/attachments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: filePath, notify: false }),
      });
      const result = await res.json().catch(() => null);
      if (res.ok && result?.success && result.data?.attachmentId) {
        return { attachmentId: result.data.attachmentId, size: result.data.size || 0 };
      }
      const reason = result?.error || `Cannot open this file (HTTP ${res.status})`;
      // The registry's type answer is a policy term, not an explanation, and the
      // user just clicked a file they can see on disk. Say what IS previewable
      // through this lookup instead, using the path's actual workspace scope.
      if (/unsupported/i.test(reason)) {
        const ext = (filePath.split('.').pop() || '').toLowerCase();
        const target = this._isExternalPreviewPath(filePath, sessionId)
          ? `.${ext} from outside the session workspace`
          : `"${filePath}" through the attachment lookup`;
        return {
          status: res.status,
          error: `Cannot preview ${target} (images, video, audio, PDF, Office documents and text files only).`,
        };
      }
      return { error: reason, status: res.status };
    } catch (err) {
      return { error: err.message || 'Cannot open this file' };
    }
  },

  /** Whether the session's file routes can serve this path (one line is read, not the file). */
  async _workspaceFileExists(filePath, sessionId) {
    try {
      const res = await fetch(`/api/sessions/${sessionId}/file-content?path=${encodeURIComponent(filePath)}&lines=1`);
      return res.ok && (await res.json())?.success === true;
    } catch {
      return false;
    }
  },

  /**
   * @param {object} [options]
   * @param {{folderId: string, name: string}} [options.folderFile] A file of a
   *   granted folder (folder grid): rendered from the folder's by-name routes, so
   *   paging through 300 renders never touches the attachment registry.
   * @param {string} [options.fallbackPath] The workspace reading of a Markdown link that names a
   *   host path (`/data/schema.md`), opened when the host has no such file.
   */
  async openFilePreview(filePath, sessionId = this.activeSessionId, attachmentId = null, options = {}) {
    if (!sessionId || !filePath) return;
    const folderFile = options.folderFile || null;
    // Prev/next only while browsing a folder grid; a preview opened from anywhere
    // else ends that browsing.
    if (!folderFile && this.folderGrid) this.folderGrid.index = null;
    this._updateFolderPreviewNav(folderFile ? null : this._previewFolderPath(filePath, sessionId, attachmentId));

    const overlay = this.$('filePreviewOverlay');
    const titleEl = this.$('filePreviewTitle');
    const bodyEl = this.$('filePreviewBody');
    const footerEl = this.$('filePreviewFooter');

    if (!overlay || !bodyEl) return;

    const dockBtn = this.$('filePreviewDockBtn');
    if (dockBtn) dockBtn.hidden = !this._codexFilePreviewsEnabled?.();
    if (options.dock) this._setFilePreviewDocked?.(true);
    this._recordFilePreviewHistory(filePath, sessionId, attachmentId, options);
    this._bindFilePreviewChrome();

    // Only the newest load may write: paging ←/→ through a folder starts the next
    // load while the previous one still awaits its fetch, and its late answer would
    // put the previous file's text under the next file's title.
    const load = (this._filePreviewLoad = (this._filePreviewLoad || 0) + 1);
    const stale = () => load !== this._filePreviewLoad;

    // Edit mode: reset any prior editor state whenever a preview (re)loads.
    this._resetFilePreviewEdit();
    // Stop whatever the previous preview was playing. Overwriting innerHTML
    // only DETACHES a <video>/<audio>; a detached media element keeps playing.
    this._stopFilePreviewMedia();
    // Disarm detach until this load has a URL of its own: an early error return
    // must not leave the button opening the PREVIOUS file in a new tab.
    this.filePreviewDetachUrl = '';
    const detachBtn = this.$('filePreviewDetachBtn');
    if (detachBtn) detachBtn.hidden = true;
    // Same for the text-view toggles: they act on the text this load has not
    // fetched yet, and an image or PDF has nothing for them to toggle.
    this.filePreviewText = null;
    this.filePreviewPage = null;
    this.filePreviewPageRefused = false;
    this._updateFilePreviewToolbar('none');

    // Show overlay with loading state
    overlay.classList.add('visible');
    this._applyFilePreviewExpanded();
    if (!overlay.classList.contains('is-docked')) {
      this._applyViewerWindowOnOpen?.('filePreview');
    }
    titleEl.textContent = filePath;
    // A file preview tab is named after its file, as a raw file tab would be.
    if (this.isFilePreviewPage) document.title = filePath.split('/').pop() || filePath;
    bodyEl.innerHTML = '<div class="binary-message">Loading...</div>';
    footerEl.textContent = '';

    const ext = (filePath.split('.').pop() || '').toLowerCase();

    // HTML renders as a page: the server mints a sandboxed /html-view URL for the
    // file's directory (html-view-routes.ts), so relative CSS, scripts and images
    // resolve, and the page runs in an opaque origin that cannot reach Codeman.
    // The Page pill switches to the source view below (with its Edit button), and
    // a refused mint (remote case, broad folder, hidden directory) falls through
    // to that source view on its own.
    if (!attachmentId && rendersAsPage(filePath) && this._filePreviewPref('htmlRendered')) {
      const pageUrl = await this._mintHtmlViewUrl(filePath, sessionId);
      if (pageUrl) {
        footerEl.textContent = 'HTML';
        this.filePreviewPage = { filePath, sessionId };
        this.filePreviewDetachUrl = pageUrl;
        if (detachBtn) detachBtn.hidden = false;
        bodyEl.innerHTML = `<iframe src="${escapeHtml(pageUrl)}" title="${escapeHtml(filePath)}" sandbox="allow-scripts allow-forms allow-popups allow-modals allow-downloads"></iframe>`;
        this._updateFilePreviewToolbar('page');
        return;
      }
      // The pill would only retry a page the server just refused.
      this.filePreviewPageRefused = true;
    }

    // Out-of-workspace path: mint an attachment id up front. Every branch below
    // talks to a workspace-confined route, so without this the image/PDF ones
    // render a broken frame and the text one reports a bare "File not found"
    // for a file that is sitting right there on disk.
    let externalError = '';
    let externalSize = 0;
    if (!attachmentId && !folderFile && this._isExternalPreviewPath(filePath, sessionId)) {
      const external = await this._registerExternalPreview(filePath, sessionId);
      if (stale()) return;
      attachmentId = external.attachmentId || null;
      externalError = external.error || '';
      externalSize = external.size || 0;
      if (external.status === 404 && options.fallbackPath) {
        const exists = await this._workspaceFileExists(options.fallbackPath, sessionId);
        if (stale()) return;
        // The entry this load recorded becomes the workspace one, so Back never returns to the
        // path that failed. No entry means the preview was closed meanwhile: do not reopen it.
        const h = this.filePreviewHistory;
        const entry = h?.entries[h.index];
        if (exists && entry) {
          h.entries[h.index] = { filePath: options.fallbackPath, sessionId, attachmentId: null, options: {} };
          return this.openFilePreview(options.fallbackPath, sessionId);
        }
      }
    }
    if (!attachmentId && externalError) {
      footerEl.textContent = '';
      bodyEl.innerHTML = `<div class="binary-message">${escapeHtml(externalError)}</div>`;
      return;
    }

    // Every branch below renders from one of these routes, so the detach button
    // can always offer the same bytes in a browser tab: docx/pptx through the
    // server-converted PDF preview, everything else through the raw route.
    // (html/htm arrive as a download there by design — file-raw serves them
    // attachment-only so widening READ never widens RUN.)
    const officeDoc = ext === 'docx' || ext === 'pptx';
    const byIdBase = attachmentId
      ? `/api/sessions/${sessionId}/attachments/${encodeURIComponent(attachmentId)}`
      : folderFile
        ? `/api/sessions/${sessionId}/folders/${encodeURIComponent(folderFile.folderId)}/files/${encodeURIComponent(folderFile.name)}`
        : null;
    // Markdown is the exception: its raw bytes are source text (or a download),
    // while the overlay shows a rendered document, so it detaches to a file
    // preview tab that renders it with this same code. Native hosts
    // (`hasHostWindows()`) keep the raw route: Codeman Desktop opens only the
    // paths its `popout_kind()` lists, and `/file-preview` is not one of them.
    this.filePreviewDetachUrl =
      MARKDOWN_EXTS.has(ext) && !this.hasHostWindows?.()
        ? this._filePreviewPageUrl(filePath, sessionId, attachmentId, folderFile)
        : CodemanBase.url(
            byIdBase
              ? `${byIdBase}/${officeDoc ? 'preview' : 'raw'}`
              : officeDoc
                ? `/api/sessions/${sessionId}/file-preview?path=${encodeURIComponent(filePath)}`
                : `/api/sessions/${sessionId}/file-raw?path=${encodeURIComponent(filePath)}`
          );
    if (detachBtn) detachBtn.hidden = false;

    // Registered attachment: render straight from its by-id routes — images and
    // PDFs inline, Office docs via the server-converted PDF preview, text fetched
    // raw. (Workspace-path previews fall through to the file-content endpoint.)
    // A folder-grid file renders the same way, from its folder's by-name routes.
    if (byIdBase) {
      const base = CodemanBase.url(byIdBase);
      const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg']);
      // VIDEO/AUDIO mirror VIDEO_ATTACHMENT_EXTENSIONS/AUDIO_ATTACHMENT_EXTENSIONS
      // (src/attachment-registry.ts, the single source); the frontend cannot import
      // it, so test/media-extension-parity.test.ts pins the copies equal.
      const VIDEO_EXTS = new Set(['mp4', 'webm', 'mov', 'm4v', 'ogv']);
      const AUDIO_EXTS = new Set(['mp3', 'wav', 'ogg', 'oga', 'm4a', 'aac', 'flac', 'opus']);
      // Size when we just registered the file ourselves, so a path opened from a
      // link reads like a workspace preview instead of a bare "PNG". History
      // cards arrive with an id and no size and keep the short form.
      if (folderFile && !externalSize) externalSize = options.size || 0;
      footerEl.textContent = externalSize ? `${this.formatFileSize(externalSize)} • ${ext}` : ext.toUpperCase();
      if (IMAGE_EXTS.has(ext)) {
        bodyEl.innerHTML = `<img src="${escapeHtml(`${base}/raw`)}" alt="${escapeHtml(filePath)}">`;
      } else if (VIDEO_EXTS.has(ext)) {
        // Same markup as the workspace branch below, including playsinline: iOS
        // otherwise hijacks playback into its own fullscreen player, which
        // leaves this overlay behind it with no way back but its close button.
        // The attachment raw route is range-aware, so the scrub bar works.
        bodyEl.innerHTML = `<video src="${escapeHtml(`${base}/raw`)}" controls autoplay playsinline preload="metadata"></video>`;
      } else if (AUDIO_EXTS.has(ext)) {
        bodyEl.innerHTML = `<audio src="${escapeHtml(`${base}/raw`)}" controls autoplay preload="metadata"></audio>`;
      } else if (ext === 'pdf') {
        bodyEl.innerHTML = `<iframe src="${escapeHtml(`${base}/raw`)}" title="${escapeHtml(filePath)}"></iframe>`;
      } else if (ext === 'docx' || ext === 'pptx') {
        bodyEl.innerHTML = `<iframe src="${escapeHtml(`${base}/preview`)}" title="${escapeHtml(filePath)}"></iframe>`;
      } else if (ext === 'xlsx') {
        this._openSpreadsheetPreview(bodyEl, `${base}/raw`, externalSize);
      } else {
        try {
          // Bounded like the workspace text preview: a Range for the first
          // chunk (the route is range-aware, so this is a real partial read,
          // not a 50MB download thrown away) and a line cap on top. An agent's
          // log can be enormous, and rendering all of it into one <pre> is how
          // you lock up the tab on the file you wanted to glance at.
          const res = await fetch(`${base}/raw`, { headers: { Range: `bytes=0-${TEXT_PREVIEW_MAX_BYTES - 1}` } });
          if (!res.ok) throw new Error('Failed to load attachment');
          const text = await res.text();
          if (stale()) return;
          // The file's own size, from `Content-Range: bytes 0-524287/<size>`: text.length counts
          // UTF-16 units, so one non-ASCII character would hide the clip.
          const fileBytes = Number(/\/(\d+)$/.exec(res.headers?.get?.('Content-Range') || '')?.[1]);
          const clippedByBytes = res.status === 206 && fileBytes > TEXT_PREVIEW_MAX_BYTES;
          const lines = text.split('\n');
          // Markdown keeps every line the Range read returned: the byte bound is
          // what protects the tab, and a rendered document cut at 500 lines
          // reads as the whole document.
          const lineCap = MARKDOWN_EXTS.has(ext) ? Infinity : TEXT_PREVIEW_MAX_LINES;
          const clippedByLines = lines.length > lineCap;
          const shown = clippedByLines ? lines.slice(0, lineCap).join('\n') : text;
          this.filePreviewContent = shown;
          // attachmentId: a card's filePath is the bare file name, so the
          // rebase pass must know there is no directory to resolve against.
          this.filePreviewText = {
            ext,
            sessionId,
            filePath,
            attachmentId: attachmentId || folderFile?.folderId,
            truncated: clippedByLines || clippedByBytes,
          };
          this._renderFilePreviewText();
          if (clippedByLines || clippedByBytes) {
            const note = clippedByLines ? `showing first ${lineCap} lines` : 'showing the start of the file';
            footerEl.textContent = `${footerEl.textContent} (${note})`;
          }
        } catch (err) {
          if (stale()) return;
          bodyEl.innerHTML = `<div class="binary-message">Error: ${escapeHtml(err.message)}</div>`;
        }
      }
      return;
    }

    // Workspace-path (auto-detected, unregistered) attachments: Office docs are
    // converted to PDF server-side via the file-preview route; PDFs stream raw.
    // Both render inline in an iframe. Without this, docx/pptx/pdf fall through
    // to file-content below, which would dump the binary bytes as mojibake.
    if (ext === 'docx' || ext === 'pptx') {
      footerEl.textContent = ext.toUpperCase();
      const previewSrc = CodemanBase.url(`/api/sessions/${sessionId}/file-preview?path=${encodeURIComponent(filePath)}`);
      bodyEl.innerHTML = `<iframe src="${escapeHtml(previewSrc)}" title="${escapeHtml(filePath)}"></iframe>`;
      return;
    }
    if (ext === 'pdf') {
      footerEl.textContent = 'PDF';
      const rawSrc = CodemanBase.url(`/api/sessions/${sessionId}/file-raw?path=${encodeURIComponent(filePath)}`);
      bodyEl.innerHTML = `<iframe src="${escapeHtml(rawSrc)}" title="${escapeHtml(filePath)}"></iframe>`;
      return;
    }
    // SVG renders as an image, but file-raw deliberately serves SVG as an
    // untrusted octet-stream attachment (XSS hardening), so a direct
    // <img src=file-raw> would break. Fetch the bytes and render via a
    // same-origin blob typed image/svg+xml — <img> never executes scripts in
    // the referenced SVG, so this is safe while still rendering the graphic.
    if (ext === 'svg') {
      footerEl.textContent = 'SVG';
      try {
        const res = await fetch(`/api/sessions/${sessionId}/file-raw?path=${encodeURIComponent(filePath)}`);
        if (!res.ok) throw new Error('Failed to load image');
        const svgText = await res.text();
        if (stale()) return;
        const blobUrl = URL.createObjectURL(new Blob([svgText], { type: 'image/svg+xml' }));
        bodyEl.innerHTML = `<img src="${blobUrl}" alt="${escapeHtml(filePath)}">`;
        const img = bodyEl.querySelector('img');
        if (img) img.onload = () => URL.revokeObjectURL(blobUrl);
      } catch (err) {
        if (stale()) return;
        bodyEl.innerHTML = `<div class="binary-message">Error: ${escapeHtml(err.message)}</div>`;
      }
      return;
    }

    // 500 lines is what keeps a huge log from locking the tab in one <pre>;
    // markdown is rendered as a document and takes the route's ceiling instead.
    const lineCap = MARKDOWN_EXTS.has(ext) ? MARKDOWN_PREVIEW_MAX_LINES : TEXT_PREVIEW_MAX_LINES;
    try {
      const res = await fetch(
        `/api/sessions/${sessionId}/file-content?path=${encodeURIComponent(filePath)}&lines=${lineCap}`
      );
      if (!res.ok) throw new Error('Failed to load file');

      const result = await res.json();
      if (stale()) return;
      if (!result.success) throw new Error(result.error || 'Failed to load file');

      const data = result.data;

      if (data.type === 'image') {
        bodyEl.innerHTML = `<img src="${escapeHtml(CodemanBase.url(data.url))}" alt="${escapeHtml(filePath)}">`;
        footerEl.textContent = `${this.formatFileSize(data.size)} \u2022 ${data.extension}`;
      } else if (data.type === 'video') {
        // playsinline: iOS otherwise hijacks playback into its fullscreen
        // player, which leaves the overlay behind it and its own close button
        // as the only way back.
        bodyEl.innerHTML = `<video src="${escapeHtml(CodemanBase.url(data.url))}" controls autoplay playsinline preload="metadata"></video>`;
        footerEl.textContent = `${this.formatFileSize(data.size)} \u2022 ${data.extension}`;
      } else if (data.type === 'audio') {
        bodyEl.innerHTML = `<audio src="${escapeHtml(CodemanBase.url(data.url))}" controls autoplay preload="metadata"></audio>`;
        footerEl.textContent = `${this.formatFileSize(data.size)} \u2022 ${data.extension}`;
      } else if (data.type === 'spreadsheet') {
        this._openSpreadsheetPreview(bodyEl, CodemanBase.url(data.url), data.size);
        footerEl.textContent = `${this.formatFileSize(data.size)} \u2022 ${data.extension}`;
      } else if (data.type === 'binary') {
        const downloadHref = CodemanBase.url(`/api/sessions/${sessionId}/file-raw?path=${encodeURIComponent(filePath)}&download=true`);
        bodyEl.innerHTML = `<div class="binary-message">Binary file (${this.formatFileSize(data.size)})<br>Cannot preview<br><a href="${escapeHtml(downloadHref)}" download>Download</a></div>`;
        footerEl.textContent = data.extension || 'binary';
      } else {
        // Text content: rendered markdown or plain text, per the viewer's toggles.
        this.filePreviewContent = data.content;
        this.filePreviewText = { ext, sessionId, filePath, truncated: !!data.truncated };
        this._renderFilePreviewText();
        const truncNote = data.truncated ? ` (showing ${lineCap}/${data.totalLines} lines)` : '';
        footerEl.textContent = `${data.totalLines} lines \u2022 ${this.formatFileSize(data.size)}${truncNote}`;
        // Edit affordance only when the server says an edit=1 re-fetch would
        // succeed (workspace text file inside the allowlist and size cap).
        if (data.editable) {
          this.filePreviewEditTarget = { sessionId, filePath };
          const editBtn = this.$('filePreviewEditBtn');
          if (editBtn) editBtn.hidden = false;
        }
      }
    } catch (err) {
      if (stale()) return;
      console.error('Failed to preview file:', err);
      bodyEl.innerHTML = `<div class="binary-message">Error: ${escapeHtml(err.message)}</div>`;
    }
  },

  // ===== Folder grid =====

  /**
   * Show every previewable file of a folder as a grid (absolute or `~/` path on the
   * session's host). The server grants the folder an id (`POST …/folders`), and the
   * grid and the previews it opens fetch files by `folderId + name` only.
   *
   * Opened from a clicked folder path: when the server finds a FILE there after all,
   * it falls back to the file preview, i.e. what a click did before folders were links.
   */
  async openFolderGrid(folderPath, sessionId = this.activeSessionId) {
    if (!sessionId || !folderPath) return;
    const overlay = this.$('folderGridOverlay');
    const body = this.$('folderGridBody');
    if (!overlay || !body) return;
    this._bindFolderGridKeys();
    // Two quick opens (a chip, then its parent): only the newer one may render.
    const load = (this._folderGridLoad = (this._folderGridLoad || 0) + 1);
    let result = null;
    let status = 0;
    try {
      const res = await fetch(`/api/sessions/${sessionId}/folders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: folderPath }),
      });
      status = res.status;
      result = await res.json().catch(() => null);
    } catch (err) {
      if (load !== this._folderGridLoad) return;
      this.showToast(`Cannot open folder: ${err.message || err}`, 'error');
      return;
    }
    if (load !== this._folderGridLoad) return;
    if (!result?.success || !result.data) {
      const reason = result?.error || `HTTP ${status}`;
      if (status === 400 && /not a folder/i.test(reason)) {
        this.openFilePreview(folderPath, sessionId);
        return;
      }
      this.showToast(`Cannot open folder ${folderPath}: ${reason}`, 'error');
      return;
    }
    this.folderGrid = { sessionId, ...result.data, index: null };
    this._renderFolderGrid();
    overlay.classList.add('visible');
    body.scrollTop = 0;
  },

  closeFolderGrid() {
    // A listing still on its way must not reopen the grid that was just closed.
    this._folderGridLoad = (this._folderGridLoad || 0) + 1;
    this.$('folderGridOverlay')?.classList.remove('visible');
    const body = this.$('folderGridBody');
    // Drop the tiles: lazy <img>s still loading would keep fetching otherwise.
    if (body) body.innerHTML = '';
    this.folderGrid = null;
    // In a file preview tab the document stays open underneath, so keep its
    // folder target and "Show folder" button after the grid closes.
    this._updateFolderPreviewNav(this.isFilePreviewPage ? undefined : null);
  },

  folderGridUp() {
    const grid = this.folderGrid;
    if (!grid || grid.path === '/') return;
    this.openFolderGrid(grid.path.slice(0, grid.path.lastIndexOf('/')) || '/', grid.sessionId);
  },

  _renderFolderGrid() {
    const grid = this.folderGrid;
    if (!grid) return;
    const title = this.$('folderGridTitle');
    const foldersEl = this.$('folderGridFolders');
    const body = this.$('folderGridBody');
    const footer = this.$('folderGridFooter');
    title.textContent = grid.path;
    title.title = grid.path;
    const upBtn = this.$('folderGridUpBtn');
    if (upBtn) upBtn.disabled = grid.path === '/';

    foldersEl.innerHTML = '';
    for (const name of grid.folders) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'folder-grid-chip';
      chip.textContent = `${name}/`;
      chip.onclick = () => this.openFolderGrid(`${grid.path === '/' ? '' : grid.path}/${name}`, grid.sessionId);
      foldersEl.appendChild(chip);
    }

    body.innerHTML = '';
    if (grid.files.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'folder-grid-empty';
      empty.textContent = 'No previewable files in this folder.';
      body.appendChild(empty);
    }
    grid.files.forEach((file, index) => {
      const tile = document.createElement('button');
      tile.type = 'button';
      tile.className = 'folder-grid-tile';
      tile.title = `${file.name} • ${this.formatFileSize(file.size)}`;
      tile.dataset.index = String(index);
      const thumb = document.createElement('div');
      thumb.className = 'folder-grid-thumb';
      const label = file.extension.toUpperCase();
      const route = this._folderFileUrl(grid, file.name, '');
      // Images load themselves (lazily — a folder can hold hundreds of renders);
      // PDF/Office show their first page where the server can render one (local
      // folders), everything else a type label.
      const src =
        file.attachmentType === 'image'
          ? `${route}/raw`
          : ['pdf', 'docx', 'pptx'].includes(file.extension)
            ? `${route}/thumbnail`
            : null;
      if (src) {
        const img = document.createElement('img');
        img.loading = 'lazy';
        img.decoding = 'async';
        img.alt = file.name;
        img.src = src;
        img.onerror = () => {
          thumb.textContent = label;
        };
        thumb.appendChild(img);
      } else {
        thumb.textContent = label;
      }
      const name = document.createElement('span');
      name.className = 'folder-grid-name';
      name.textContent = file.name;
      tile.append(thumb, name);
      tile.onclick = () => {
        // In a file preview tab the grid can lie over an open editor.
        if (this.filePreviewEdit?.dirty && !confirm('Discard unsaved changes?')) return;
        this._openFolderGridFile(index);
      };
      body.appendChild(tile);
    });

    const count = `${grid.files.length} file${grid.files.length === 1 ? '' : 's'}`;
    const subfolders = grid.folders.length ? ` • ${grid.folders.length} folder${grid.folders.length === 1 ? '' : 's'}` : '';
    footer.textContent = `${count}${subfolders}${grid.truncated ? ' (folder too large — showing the first entries)' : ''}`;
  },

  _folderFileUrl(grid, name, suffix) {
    return CodemanBase.url(
      `/api/sessions/${grid.sessionId}/folders/${encodeURIComponent(grid.folderId)}/files/${encodeURIComponent(name)}${suffix}`
    );
  },

  _openFolderGridFile(index) {
    const grid = this.folderGrid;
    const file = grid?.files[index];
    if (!file) return;
    const body = this.$('folderGridBody');
    body?.querySelectorAll('.folder-grid-tile.current').forEach((t) => t.classList.remove('current'));
    const tile = body?.querySelector(`.folder-grid-tile[data-index="${index}"]`);
    tile?.classList.add('current');
    tile?.scrollIntoView({ block: 'nearest' });
    this.openFilePreview(`${grid.path === '/' ? '' : grid.path}/${file.name}`, grid.sessionId, null, {
      folderFile: { folderId: grid.folderId, name: file.name },
      size: file.size,
    });
    // After openFilePreview: it resets the index for previews from elsewhere.
    grid.index = index;
    grid.lastIndex = index;
    this._updateFolderPreviewNav(null);
    // In a file preview tab the grid sits over the preview, so step aside for the
    // file. Hidden, not closed: the preview's prev/next still page this folder.
    if (this.isFilePreviewPage) this.$('folderGridOverlay')?.classList.remove('visible');
  },

  /** Page through the open folder from its preview (‹ › buttons, ←/→). */
  stepFolderPreview(delta) {
    const grid = this.folderGrid;
    if (!grid || grid.index === null || grid.files.length === 0) return;
    if (this.filePreviewEdit?.dirty && !confirm('Discard unsaved changes?')) return;
    const next = (grid.index + delta + grid.files.length) % grid.files.length;
    this._openFolderGridFile(next);
  },

  // ═══════════════════════════════════════════════════════════════
  // File Viewer window: back/forward between previews, expand, resize
  // ═══════════════════════════════════════════════════════════════

  /**
   * Remember a preview in the back/forward list. A navigation that came FROM the
   * list (stepFilePreviewHistory) is not recorded again, and neither is a reload
   * of the file already showing (the MD/Page toggles reopen the same file). Opening
   * something new while standing mid-list drops the forward entries, as a browser does.
   */
  _recordFilePreviewHistory(filePath, sessionId, attachmentId, options) {
    const h = (this.filePreviewHistory = this.filePreviewHistory || { entries: [], index: -1 });
    if (!this._filePreviewHistoryStepping) {
      const cur = h.entries[h.index];
      const same =
        cur && cur.filePath === filePath && cur.sessionId === sessionId && (cur.attachmentId || null) === (attachmentId || null);
      if (!same) {
        h.entries.length = h.index + 1;
        h.entries.push({ filePath, sessionId, attachmentId: attachmentId || null, options });
        if (h.entries.length > FILE_PREVIEW_HISTORY_MAX) h.entries.shift();
        h.index = h.entries.length - 1;
      }
    }
    this._updateFilePreviewHistoryNav();
  },

  /** Back (-1) / forward (+1) through the previews opened in this overlay session. */
  stepFilePreviewHistory(delta) {
    const h = this.filePreviewHistory;
    if (!h) return;
    const target = h.index + delta;
    if (target < 0 || target >= h.entries.length) return;
    if (this.filePreviewEdit?.dirty && !confirm('Discard unsaved changes?')) return;
    h.index = target;
    const e = h.entries[target];
    // openFilePreview records synchronously, before its first await, so the flag
    // only needs to cover the call itself.
    this._filePreviewHistoryStepping = true;
    try {
      // A folder-grid page goes through the grid so index, lastIndex and the highlighted
      // tile follow; otherwise the next ‹ › would continue from the newer file.
      const folderFile = e.options?.folderFile;
      if (folderFile && folderFile.folderId === this.folderGrid?.folderId) {
        const index = this.folderGrid.files.findIndex((f) => f.name === folderFile.name);
        if (index !== -1) return this._openFolderGridFile(index);
      }
      return this.openFilePreview(e.filePath, e.sessionId, e.attachmentId, e.options || {});
    } finally {
      this._filePreviewHistoryStepping = false;
    }
  },

  /** Buttons show once there is somewhere to go; each is disabled at its end of the list. */
  _updateFilePreviewHistoryNav() {
    const h = this.filePreviewHistory;
    const multi = !!h && h.entries.length > 1;
    const back = this.$('filePreviewBackBtn');
    const fwd = this.$('filePreviewForwardBtn');
    if (back) {
      back.hidden = !multi;
      back.disabled = !multi || h.index <= 0;
    }
    if (fwd) {
      fwd.hidden = !multi;
      fwd.disabled = !multi || h.index >= h.entries.length - 1;
    }
  },

  /** Expand button: fill the screen, remembered across opens. */
  toggleFilePreviewExpanded() {
    if (this._isViewerWindowDetached?.('filePreview')) {
      this.setViewerWindowLayout('filePreview', 'default');
    }
    this._setFilePreviewPref('expanded', !this._filePreviewPref('expanded'));
    this._applyFilePreviewExpanded();
  },

  _applyFilePreviewExpanded() {
    const on = this._filePreviewPref('expanded');
    const win = this.$('filePreviewOverlay')?.querySelector?.('.file-preview-window');
    win?.classList?.toggle('expanded', on);
    // The label stays "Expand" and aria-pressed carries the state, like MD, Lines and
    // Wrap, so a screen reader never announces "Restore size, pressed".
    this.$('filePreviewExpandBtn')?.setAttribute('aria-pressed', on ? 'true' : 'false');
  },

  /**
   * One-time wiring for the window chrome: Alt+←/→ for back/forward (capture phase
   * so the terminal behind the overlay never types the arrow) and the corner grip.
   */
  _bindFilePreviewChrome() {
    if (this._filePreviewChromeBound) return;
    this._filePreviewChromeBound = true;
    document.addEventListener(
      'keydown',
      (ev) => {
        if (!ev.altKey || ev.ctrlKey || ev.metaKey || ev.shiftKey) return;
        if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight') return;
        if (!this.$('filePreviewOverlay')?.classList.contains('visible')) return;
        const t = ev.target;
        if (this._isFilePreviewDocked?.() && !this.$('filePreviewOverlay')?.contains(t)) return;
        if (t && (t.isContentEditable || (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) && !t.classList?.contains('xterm-helper-textarea')))) return;
        // Swallowed even at the ends of the list: otherwise the terminal behind the overlay
        // types it as word-left/right, and on a header button the browser's own Alt+← goes Back.
        ev.preventDefault();
        ev.stopPropagation();
        const h = this.filePreviewHistory;
        const delta = ev.key === 'ArrowLeft' ? -1 : 1;
        if (!h || h.index + delta < 0 || h.index + delta >= h.entries.length) return;
        this.stepFilePreviewHistory(delta);
      },
      true
    );
    this._bindFilePreviewResize();
  },

  /** Drag the corner grip to size the window; centred in default mode (2x delta), top-left anchored when floating (1x delta). */
  _bindFilePreviewResize() {
    const grip = this.$('filePreviewResize');
    const win = grip?.parentElement;
    if (!grip || !win) return;
    grip.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0) return; // a right-click on the grip must not start a resize
      ev.preventDefault();
      const floating = this._getViewerWindowLayout?.('filePreview') === 'float';
      if (floating) this._focusViewerWindow?.('filePreview');
      const startX = ev.clientX;
      const startY = ev.clientY;
      const startW = win.offsetWidth;
      const startH = win.offsetHeight;
      const stage = floating ? this._getViewerStageRect() : null;
      const rect = floating ? this._getViewerFloatRect('filePreview', stage) : null;
      grip.setPointerCapture?.(ev.pointerId);
      if (floating) document.body?.classList?.add('codeman-window-dragging');
      let latestRect = rect;
      const move = (e) => {
        if (floating && stage && rect) {
          const maxW = Math.max(VIEWER_WINDOW_MIN_W, stage.width - rect.x);
          const maxH = Math.max(VIEWER_WINDOW_MIN_H, stage.bottom - rect.y);
          const w = Math.max(Math.min(VIEWER_WINDOW_MIN_W, maxW), Math.min(maxW, startW + (e.clientX - startX)));
          const h = Math.max(Math.min(VIEWER_WINDOW_MIN_H, maxH), Math.min(maxH, startH + (e.clientY - startY)));
          latestRect = { x: rect.x, y: rect.y, w: Math.round(w), h: Math.round(h) };
          this._applyViewerFloatVars(win, latestRect);
          return;
        }
        const w = Math.max(320, Math.min(window.innerWidth * 0.96, startW + 2 * (e.clientX - startX)));
        const h = Math.max(240, Math.min(window.innerHeight * 0.94, startH + 2 * (e.clientY - startY)));
        win.style.width = `${Math.round(w)}px`;
        win.style.height = `${Math.round(h)}px`;
      };
      const up = () => {
        grip.removeEventListener('pointermove', move);
        grip.removeEventListener('pointerup', up);
        grip.removeEventListener('pointercancel', up);
        if (floating) {
          document.body?.classList?.remove('codeman-window-dragging');
          if (latestRect) this._saveViewerWindowState('filePreview', { float: latestRect });
        }
      };
      grip.addEventListener('pointermove', move);
      grip.addEventListener('pointerup', up);
      grip.addEventListener('pointercancel', up);
    });
  },

  // ═══════════════════════════════════════════════════════════════
  // Floating & split-screen window management (Response Viewer + File Preview)
  // ═══════════════════════════════════════════════════════════════

  _getViewerWindowElements(kind) {
    if (kind === 'responseViewer') {
      const root = this.$('responseViewer');
      return {
        kind,
        root,
        win: root,
        header: root?.querySelector?.('.response-viewer-header') || null,
        resizeGrip: this.$('responseViewerResize'),
        splitHandle: this.$('responseViewerSplitHandle'),
        layoutBtn: this.$('responseViewerLayoutBtn'),
        otherKind: 'filePreview',
      };
    }
    const root = this.$('filePreviewOverlay');
    return {
      kind: 'filePreview',
      root,
      win: root?.querySelector?.('.file-preview-window') || null,
      header: root?.querySelector?.('.file-preview-header') || null,
      resizeGrip: this.$('filePreviewResize'),
      splitHandle: this.$('filePreviewSplitHandle'),
      layoutBtn: this.$('filePreviewLayoutBtn'),
      otherKind: 'responseViewer',
    };
  },

  _loadViewerWindowState(kind) {
    try {
      const raw = localStorage.getItem(`${VIEWER_WINDOW_PREF_PREFIX}${kind}`);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          return {
            layout: VIEWER_WINDOW_LAYOUTS.has(parsed.layout) ? parsed.layout : 'default',
            float: parsed.float && typeof parsed.float === 'object' ? parsed.float : null,
            splitRatio: parsed.splitRatio && typeof parsed.splitRatio === 'object' ? parsed.splitRatio : {},
          };
        }
      }
    } catch {
      /* private mode or invalid JSON */
    }
    return { layout: 'default', float: null, splitRatio: {} };
  },

  _saveViewerWindowState(kind, patch) {
    const prev = this._loadViewerWindowState(kind);
    const next = {
      layout: patch.layout !== undefined ? patch.layout : prev.layout,
      float: patch.float !== undefined ? patch.float : prev.float,
      splitRatio: patch.splitRatio ? { ...prev.splitRatio, ...patch.splitRatio } : prev.splitRatio,
    };
    try {
      localStorage.setItem(`${VIEWER_WINDOW_PREF_PREFIX}${kind}`, JSON.stringify(next));
    } catch {
      /* private mode: runtime state still applies */
    }
    return next;
  },

  _getViewerWindowLayout(kind) {
    const active = this._viewerActiveLayout?.[kind];
    if (active && VIEWER_WINDOW_LAYOUTS.has(active)) return active;
    return this._loadViewerWindowState(kind).layout;
  },

  _isViewerWindowDetached(kind) {
    return this._getViewerWindowLayout(kind) !== 'default';
  },

  _isViewerWindowVisible(kind) {
    const { root } = this._getViewerWindowElements(kind);
    if (!root?.classList?.contains('visible')) return false;
    if (kind === 'filePreview' && root.classList.contains('is-docked')) return false;
    return true;
  },

  _getViewerStageRect() {
    const vw = window.innerWidth || 1024;
    const vh = window.visualViewport?.height || window.innerHeight || 768;
    const header = document.querySelector?.('.header');
    const toolbar = document.querySelector?.('.toolbar');
    const headerBottom = header?.getBoundingClientRect ? Math.max(0, Math.round(header.getBoundingClientRect().bottom)) : 0;
    const toolbarTopRaw = toolbar?.getBoundingClientRect ? Math.round(toolbar.getBoundingClientRect().top) : vh;
    const bottom = toolbarTopRaw > headerBottom + 120 ? Math.min(vh, toolbarTopRaw) : vh;
    const top = Math.min(headerBottom, Math.max(0, bottom - 160));
    return {
      left: 0,
      top,
      bottom,
      width: vw,
      height: Math.max(160, bottom - top),
      vw,
      vh,
    };
  },

  _clampViewerFloatRect(rect, stage) {
    const maxW = Math.max(180, stage.width - 12);
    const maxH = Math.max(150, stage.height - 12);
    const minW = Math.min(VIEWER_WINDOW_MIN_W, maxW);
    const minH = Math.min(VIEWER_WINDOW_MIN_H, maxH);
    const w = Math.round(Math.max(minW, Math.min(maxW, Number(rect?.w) || minW)));
    const h = Math.round(Math.max(minH, Math.min(maxH, Number(rect?.h) || minH)));
    const maxX = Math.max(0, stage.width - w);
    const maxY = Math.max(stage.top, stage.bottom - h);
    const x = Math.round(Math.max(0, Math.min(maxX, Number.isFinite(rect?.x) ? rect.x : 12)));
    const y = Math.round(Math.max(stage.top, Math.min(maxY, Number.isFinite(rect?.y) ? rect.y : stage.top + 12)));
    return { x, y, w, h };
  },

  _defaultViewerFloatRect(kind, stage) {
    const wide = stage.width >= 720;
    const w = Math.round(wide ? Math.min(540, stage.width * 0.54) : Math.min(360, stage.width * 0.9));
    const h = Math.round(wide ? Math.min(560, stage.height * 0.72) : Math.min(440, stage.height * 0.56));
    const x = kind === 'filePreview' ? Math.max(8, stage.width - w - 16) : 16;
    const y = kind === 'filePreview' ? stage.top + 12 : Math.max(stage.top + 12, stage.bottom - h - 12);
    return this._clampViewerFloatRect({ x, y, w, h }, stage);
  },

  _getViewerFloatRect(kind, stage = this._getViewerStageRect()) {
    const saved = this._loadViewerWindowState(kind).float;
    return saved ? this._clampViewerFloatRect(saved, stage) : this._defaultViewerFloatRect(kind, stage);
  },

  _applyViewerFloatVars(win, rect) {
    if (!win?.style?.setProperty || !rect) return;
    win.style.setProperty('--vw-x', `${rect.x}px`);
    win.style.setProperty('--vw-y', `${rect.y}px`);
    win.style.setProperty('--vw-w', `${rect.w}px`);
    win.style.setProperty('--vw-h', `${rect.h}px`);
  },

  _getViewerSplitRatio(kind, layout) {
    const axis = layout === 'left' || layout === 'right' ? 'h' : 'v';
    const saved = this._loadViewerWindowState(kind).splitRatio?.[axis];
    if (Number.isFinite(saved)) {
      return Math.max(VIEWER_WINDOW_SPLIT_MIN_RATIO, Math.min(VIEWER_WINDOW_SPLIT_MAX_RATIO, saved));
    }
    return 0.5;
  },

  _computeViewerSplitSize(layout, ratio, stage) {
    const horizontal = layout === 'left' || layout === 'right';
    const total = horizontal ? stage.width : stage.height;
    const minPx = Math.min(horizontal ? 200 : 150, Math.round(total * 0.45));
    const maxPx = Math.max(minPx, total - minPx);
    return Math.round(Math.max(minPx, Math.min(maxPx, total * ratio)));
  },

  _syncViewerLayoutButton(kind) {
    const { layoutBtn } = this._getViewerWindowElements(kind);
    if (!layoutBtn) return;
    const layout = this._getViewerWindowLayout(kind);
    const iconKey = layout === 'default' && kind === 'responseViewer' ? 'sheet' : layout;
    layoutBtn.innerHTML = VIEWER_LAYOUT_ICONS[iconKey] || VIEWER_LAYOUT_ICONS.left;
    layoutBtn.setAttribute('aria-pressed', layout !== 'default' ? 'true' : 'false');
    layoutBtn.classList?.toggle?.('viewer-layout-btn--active', layout !== 'default');
  },

  _renderViewerWindowLayout(kind) {
    const { root, win } = this._getViewerWindowElements(kind);
    if (!root || !win) return;
    const layout = this._getViewerWindowLayout(kind);
    if (layout === 'default') {
      if (root.dataset) delete root.dataset.windowLayout;
      if (win.style) {
        win.style.removeProperty?.('--vw-x');
        win.style.removeProperty?.('--vw-y');
        win.style.removeProperty?.('--vw-w');
        win.style.removeProperty?.('--vw-h');
        win.style.removeProperty?.('--vw-split-size');
      }
      if (root.style) root.style.zIndex = '';
      if (kind === 'filePreview') this._applyFilePreviewExpanded();
    } else {
      if (root.dataset) root.dataset.windowLayout = layout;
      const stage = this._getViewerStageRect();
      this._syncViewerStageVars(stage);
      if (layout === 'float') {
        const rect = this._getViewerFloatRect(kind, stage);
        this._applyViewerFloatVars(win, rect);
        win.style?.removeProperty?.('--vw-split-size');
      } else {
        const ratio = this._getViewerSplitRatio(kind, layout);
        const px = this._computeViewerSplitSize(layout, ratio, stage);
        win.style?.setProperty?.('--vw-split-size', `${px}px`);
      }
    }
    this._syncViewerLayoutButton(kind);
  },

  _syncViewerStageVars(stage = this._getViewerStageRect()) {
    const rootStyle = document.documentElement?.style;
    if (!rootStyle?.setProperty) return;
    rootStyle.setProperty('--viewer-stage-top', `${stage.top}px`);
    rootStyle.setProperty('--viewer-stage-bottom', `${Math.max(0, stage.vh - stage.bottom)}px`);
  },

  _syncViewerBackdrop() {
    const backdrop = this.$('responseViewerBackdrop');
    if (!backdrop?.classList) return;
    const show = this._isViewerWindowVisible('responseViewer') && this._getViewerWindowLayout('responseViewer') === 'default';
    backdrop.classList.toggle('visible', show);
  },

  _focusViewerWindow(kind) {
    const cur = this._getViewerWindowElements(kind);
    const other = this._getViewerWindowElements(cur.otherKind);
    if (!this._isViewerWindowDetached(kind)) {
      if (kind === 'filePreview' && other.root?.style && this._isViewerWindowDetached(cur.otherKind)) {
        other.root.style.zIndex = '5095';
      }
      return;
    }
    if (cur.root?.style) cur.root.style.zIndex = String(VIEWER_WINDOW_Z_FRONT);
    if (other.root?.style && this._isViewerWindowDetached(cur.otherKind)) {
      other.root.style.zIndex = String(VIEWER_WINDOW_Z_BACK);
    }
  },

  _syncViewerSplitStageInsets(deferFit = false) {
    const rootStyle = document.documentElement?.style;
    if (!rootStyle?.setProperty) return;
    const stage = this._getViewerStageRect();
    this._syncViewerStageVars(stage);

    let left = 0;
    let right = 0;
    let top = 0;
    let bottom = 0;
    for (const kind of ['responseViewer', 'filePreview']) {
      if (!this._isViewerWindowVisible(kind)) continue;
      const layout = this._getViewerWindowLayout(kind);
      if (!VIEWER_WINDOW_SPLIT_LAYOUTS.has(layout)) continue;
      const ratio = this._getViewerSplitRatio(kind, layout);
      const px = this._computeViewerSplitSize(layout, ratio, stage);
      if (layout === 'left') left = Math.max(left, px);
      else if (layout === 'right') right = Math.max(right, px);
      else if (layout === 'top') top = Math.max(top, px);
      else if (layout === 'bottom') bottom = Math.max(bottom, px);
    }

    // If opposite halves are BOTH occupied (e.g. Response Viewer left + HTML Preview right),
    // leave .main's dimensions intact underneath so xterm never collapses to zero cols/rows.
    if (left + right > stage.width - 200) {
      left = 0;
      right = 0;
    }
    if (top + bottom > stage.height - 140) {
      top = 0;
      bottom = 0;
    }

    const prevKey = this._viewerLastInsetKey || '0,0,0,0';
    const nextKey = `${left},${right},${top},${bottom}`;
    rootStyle.setProperty('--viewer-split-inset-left', `${left}px`);
    rootStyle.setProperty('--viewer-split-inset-right', `${right}px`);
    rootStyle.setProperty('--viewer-split-inset-top', `${top}px`);
    rootStyle.setProperty('--viewer-split-inset-bottom', `${bottom}px`);

    if (prevKey !== nextKey) {
      this._viewerLastInsetKey = nextKey;
      if (!deferFit && typeof this.fitTerminal === 'function') {
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(() => this.fitTerminal?.());
        } else {
          this.fitTerminal();
        }
      }
    }
  },

  _applyViewerWindowOnOpen(kind) {
    this._bindViewerWindowChrome();
    this._viewerActiveLayout = this._viewerActiveLayout || {};
    const saved = this._loadViewerWindowState(kind);
    let targetLayout = saved.layout;

    // Smart companion pairing: if the other viewer is already snapped to one half
    // (e.g. Response Viewer on the left) and this one would open in default modal mode
    // or on the same side, place this one on the opposite half automatically.
    const { otherKind } = this._getViewerWindowElements(kind);
    if (this._isViewerWindowVisible(otherKind)) {
      const otherLayout = this._getViewerWindowLayout(otherKind);
      if (VIEWER_WINDOW_SPLIT_LAYOUTS.has(otherLayout) && (targetLayout === 'default' || targetLayout === otherLayout)) {
        targetLayout = VIEWER_WINDOW_OPPOSITE[otherLayout];
        const axis = targetLayout === 'left' || targetLayout === 'right' ? 'h' : 'v';
        const otherRatio = this._getViewerSplitRatio(otherKind, otherLayout);
        this._saveViewerWindowState(kind, { splitRatio: { [axis]: 1 - otherRatio } });
      }
    }

    this._viewerActiveLayout[kind] = targetLayout;
    this._renderViewerWindowLayout(kind);
    this._syncViewerBackdrop();
    this._syncViewerSplitStageInsets();
    this._focusViewerWindow(kind);
  },

  _onViewerWindowClose(kind) {
    if (this._viewerLayoutMenuKind === kind) this.closeViewerLayoutMenu();
    if (this._viewerActiveLayout) delete this._viewerActiveLayout[kind];
    this._syncViewerBackdrop();
    this._syncViewerSplitStageInsets();
  },

  setViewerWindowLayout(kind, layout, options = {}) {
    if (!VIEWER_WINDOW_LAYOUTS.has(layout)) return;
    this._bindViewerWindowChrome();
    this._viewerActiveLayout = this._viewerActiveLayout || {};
    if (kind === 'filePreview' && layout !== 'default') {
      this._setFilePreviewDocked?.(false);
    }
    this._viewerActiveLayout[kind] = layout;
    if (options.persist !== false) {
      this._saveViewerWindowState(kind, { layout });
    }

    // When both viewers are open and the user snaps one to a half, move the other
    // out of blocking default mode or a conflicting split axis into the opposite half
    // (leaving an intentionally floating companion untouched).
    if (options.autoPair !== false && VIEWER_WINDOW_SPLIT_LAYOUTS.has(layout)) {
      const { otherKind } = this._getViewerWindowElements(kind);
      if (this._isViewerWindowVisible(otherKind)) {
        const otherLayout = this._getViewerWindowLayout(otherKind);
        const opposite = VIEWER_WINDOW_OPPOSITE[layout];
        if (otherLayout === 'default' || (VIEWER_WINDOW_SPLIT_LAYOUTS.has(otherLayout) && otherLayout !== opposite)) {
          const axis = layout === 'left' || layout === 'right' ? 'h' : 'v';
          const myRatio = this._getViewerSplitRatio(kind, layout);
          this._saveViewerWindowState(otherKind, { splitRatio: { [axis]: 1 - myRatio } });
          this.setViewerWindowLayout(otherKind, opposite, { persist: false, autoPair: false });
        }
      }
    }

    this._renderViewerWindowLayout(kind);
    this._syncViewerBackdrop();
    this._syncViewerSplitStageInsets();
    this._focusViewerWindow(kind);
    if (options.closeMenu !== false) this.closeViewerLayoutMenu();
  },

  toggleViewerLayoutMenu(kind, event) {
    event?.stopPropagation?.();
    const menu = this.$('viewerLayoutMenu');
    const { layoutBtn } = this._getViewerWindowElements(kind);
    if (!menu || !layoutBtn) return;

    if (!menu.hidden && this._viewerLayoutMenuKind === kind) {
      this.closeViewerLayoutMenu();
      return;
    }

    this.closeViewerLayoutMenu();
    this._bindViewerWindowChrome();
    this._viewerLayoutMenuKind = kind;
    const current = this._getViewerWindowLayout(kind);
    const t = (text) => window.codemanT?.(text) || window.CodemanI18n?.t?.(text) || text;
    const defaultLabel = kind === 'responseViewer' ? 'Bottom sheet' : 'Centered';
    const defaultIcon = kind === 'responseViewer' ? 'sheet' : 'default';
    const items = [
      { id: 'default', label: defaultLabel, icon: defaultIcon },
      { id: 'float', label: 'Floating', icon: 'float' },
      { id: 'left', label: 'Split left', icon: 'left' },
      { id: 'right', label: 'Split right', icon: 'right' },
      { id: 'top', label: 'Split top', icon: 'top' },
      { id: 'bottom', label: 'Split bottom', icon: 'bottom' },
    ];

    menu.innerHTML = '';
    for (const item of items) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'viewer-layout-option';
      btn.setAttribute('role', 'menuitemradio');
      btn.setAttribute('aria-checked', current === item.id ? 'true' : 'false');
      if (current === item.id) btn.classList.add('active');
      btn.dataset.layout = item.id;
      btn.innerHTML = `${VIEWER_LAYOUT_ICONS[item.icon]}<span>${escapeHtml(t(item.label))}</span>`;
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        this.setViewerWindowLayout(kind, item.id);
      });
      menu.appendChild(btn);
    }

    menu.hidden = false;
    layoutBtn.setAttribute('aria-expanded', 'true');

    // Position the menu under the clicked button and clamp inside the viewport.
    if (layoutBtn.getBoundingClientRect && menu.getBoundingClientRect) {
      const btnRect = layoutBtn.getBoundingClientRect();
      const menuRect = menu.getBoundingClientRect();
      const vw = window.innerWidth || 1024;
      const vh = window.innerHeight || 768;
      const menuW = menuRect.width || 224;
      const menuH = menuRect.height || 148;
      let left = btnRect.right - menuW;
      left = Math.max(8, Math.min(vw - menuW - 8, left));
      let top = btnRect.bottom + 6;
      if (top + menuH > vh - 8 && btnRect.top - menuH - 6 >= 8) {
        top = btnRect.top - menuH - 6;
      }
      menu.style.left = `${Math.round(left)}px`;
      menu.style.top = `${Math.round(top)}px`;
    }
  },

  closeViewerLayoutMenu() {
    const menu = this.$('viewerLayoutMenu');
    if (menu) menu.hidden = true;
    if (this._viewerLayoutMenuKind) {
      const { layoutBtn } = this._getViewerWindowElements(this._viewerLayoutMenuKind);
      layoutBtn?.setAttribute?.('aria-expanded', 'false');
      this._viewerLayoutMenuKind = null;
    }
  },

  _refreshVisibleViewerWindows() {
    this.closeViewerLayoutMenu();
    for (const kind of ['responseViewer', 'filePreview']) {
      if (this._isViewerWindowVisible(kind) && this._isViewerWindowDetached(kind)) {
        this._renderViewerWindowLayout(kind);
      }
    }
    this._syncViewerSplitStageInsets();
  },

  _bindViewerWindowChrome() {
    if (this._viewerWindowChromeBound) return;
    this._viewerWindowChromeBound = true;

    for (const kind of ['responseViewer', 'filePreview']) {
      const { root, win, header, splitHandle } = this._getViewerWindowElements(kind);
      if (win?.addEventListener) {
        win.addEventListener('pointerdown', () => {
          if (this._isViewerWindowDetached(kind)) this._focusViewerWindow(kind);
        });
      }
      if (header?.addEventListener) this._bindViewerHeaderDrag(kind, header, win);
      if (splitHandle?.addEventListener) this._bindViewerSplitResize(kind, splitHandle);
      if (kind === 'responseViewer') this._bindResponseViewerFloatResize();
      // Keep root reference live for focus checks
      void root;
    }

    document.addEventListener?.('pointerdown', (ev) => {
      const menu = this.$('viewerLayoutMenu');
      if (!menu || menu.hidden) return;
      if (menu.contains(ev.target)) return;
      if (ev.target?.closest?.('.viewer-layout-btn')) return;
      this.closeViewerLayoutMenu();
    });

    const onViewportResize = () => this._refreshVisibleViewerWindows();
    window.addEventListener?.('resize', onViewportResize);
    window.visualViewport?.addEventListener?.('resize', onViewportResize);
  },

  _bindViewerHeaderDrag(kind, header, win) {
    if (!header || !win) return;
    header.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0) return;
      if (ev.target?.closest?.('button, a, input, select, textarea, [role="button"]')) return;
      const layout = this._getViewerWindowLayout(kind);
      if (layout === 'default') return;

      const startX = ev.clientX;
      const startY = ev.clientY;
      const isSplit = VIEWER_WINDOW_SPLIT_LAYOUTS.has(layout);
      const dragThreshold = isSplit ? 24 : 4;
      const stage = this._getViewerStageRect();
      let dragging = false;
      let originRect = isSplit ? this._getViewerFloatRect(kind, stage) : this._getViewerFloatRect(kind, stage);
      let latestRect = originRect;

      header.setPointerCapture?.(ev.pointerId);

      const move = (e) => {
        const dx = e.clientX - startX;
        const dy = e.clientY - startY;
        if (!dragging) {
          if (Math.hypot(dx, dy) < dragThreshold) return;
          dragging = true;
          this.closeViewerLayoutMenu();
          document.body?.classList?.add('codeman-window-dragging');
          if (isSplit) {
            const detached = this._clampViewerFloatRect(
              {
                x: Math.round(e.clientX - originRect.w / 2),
                y: Math.round(Math.max(stage.top, e.clientY - 20)),
                w: originRect.w,
                h: originRect.h,
              },
              stage
            );
            originRect = { x: detached.x - dx, y: detached.y - dy, w: detached.w, h: detached.h };
            this._saveViewerWindowState(kind, { float: detached });
            this.setViewerWindowLayout(kind, 'float', { autoPair: false, closeMenu: false });
          } else {
            this._focusViewerWindow(kind);
          }
        }
        latestRect = this._clampViewerFloatRect(
          {
            x: originRect.x + dx,
            y: originRect.y + dy,
            w: originRect.w,
            h: originRect.h,
          },
          stage
        );
        this._applyViewerFloatVars(win, latestRect);
      };

      const up = () => {
        header.removeEventListener('pointermove', move);
        header.removeEventListener('pointerup', up);
        header.removeEventListener('pointercancel', up);
        if (dragging) {
          document.body?.classList?.remove('codeman-window-dragging');
          this._saveViewerWindowState(kind, { float: latestRect });
        }
      };

      header.addEventListener('pointermove', move);
      header.addEventListener('pointerup', up);
      header.addEventListener('pointercancel', up);
    });
  },

  _bindResponseViewerFloatResize() {
    const grip = this.$('responseViewerResize');
    const win = this.$('responseViewer');
    if (!grip || !win) return;
    grip.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0 || this._getViewerWindowLayout('responseViewer') !== 'float') return;
      ev.preventDefault();
      this._focusViewerWindow('responseViewer');
      const startX = ev.clientX;
      const startY = ev.clientY;
      const startW = win.offsetWidth;
      const startH = win.offsetHeight;
      const stage = this._getViewerStageRect();
      const rect = this._getViewerFloatRect('responseViewer', stage);
      let latestRect = rect;
      grip.setPointerCapture?.(ev.pointerId);
      document.body?.classList?.add('codeman-window-dragging');

      const move = (e) => {
        const maxW = Math.max(VIEWER_WINDOW_MIN_W, stage.width - rect.x);
        const maxH = Math.max(VIEWER_WINDOW_MIN_H, stage.bottom - rect.y);
        const w = Math.max(Math.min(VIEWER_WINDOW_MIN_W, maxW), Math.min(maxW, startW + (e.clientX - startX)));
        const h = Math.max(Math.min(VIEWER_WINDOW_MIN_H, maxH), Math.min(maxH, startH + (e.clientY - startY)));
        latestRect = { x: rect.x, y: rect.y, w: Math.round(w), h: Math.round(h) };
        this._applyViewerFloatVars(win, latestRect);
      };

      const up = () => {
        grip.removeEventListener('pointermove', move);
        grip.removeEventListener('pointerup', up);
        grip.removeEventListener('pointercancel', up);
        document.body?.classList?.remove('codeman-window-dragging');
        this._saveViewerWindowState('responseViewer', { float: latestRect });
      };

      grip.addEventListener('pointermove', move);
      grip.addEventListener('pointerup', up);
      grip.addEventListener('pointercancel', up);
    });
  },

  _bindViewerSplitResize(kind, handle) {
    if (!handle) return;
    handle.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0) return;
      const layout = this._getViewerWindowLayout(kind);
      if (!VIEWER_WINDOW_SPLIT_LAYOUTS.has(layout)) return;
      ev.preventDefault();
      ev.stopPropagation();
      this._focusViewerWindow(kind);

      const { win, otherKind } = this._getViewerWindowElements(kind);
      const horizontal = layout === 'left' || layout === 'right';
      const axis = horizontal ? 'h' : 'v';
      const stage = this._getViewerStageRect();
      const total = horizontal ? stage.width : stage.height;
      const startPos = horizontal ? ev.clientX : ev.clientY;
      const startSize = this._computeViewerSplitSize(layout, this._getViewerSplitRatio(kind, layout), stage);
      const sign = layout === 'left' || layout === 'top' ? 1 : -1;
      const pairedOpposite =
        this._isViewerWindowVisible(otherKind) &&
        this._getViewerWindowLayout(otherKind) === VIEWER_WINDOW_OPPOSITE[layout];
      const otherWin = pairedOpposite ? this._getViewerWindowElements(otherKind).win : null;
      let latestRatio = this._getViewerSplitRatio(kind, layout);

      handle.setPointerCapture?.(ev.pointerId);
      document.body?.classList?.add('codeman-window-dragging');

      const move = (e) => {
        const curPos = horizontal ? e.clientX : e.clientY;
        const rawPx = startSize + sign * (curPos - startPos);
        const ratio = Math.max(
          VIEWER_WINDOW_SPLIT_MIN_RATIO,
          Math.min(VIEWER_WINDOW_SPLIT_MAX_RATIO, total > 0 ? rawPx / total : 0.5)
        );
        latestRatio = ratio;
        const px = this._computeViewerSplitSize(layout, ratio, stage);
        win?.style?.setProperty?.('--vw-split-size', `${px}px`);
        if (pairedOpposite && otherWin) {
          const otherPx = Math.max(0, total - px);
          otherWin.style?.setProperty?.('--vw-split-size', `${otherPx}px`);
        }
        this._saveViewerWindowState(kind, { splitRatio: { [axis]: ratio } });
        if (pairedOpposite) {
          this._saveViewerWindowState(otherKind, { splitRatio: { [axis]: 1 - ratio } });
        }
        this._syncViewerSplitStageInsets(true);
      };

      const up = () => {
        handle.removeEventListener('pointermove', move);
        handle.removeEventListener('pointerup', up);
        handle.removeEventListener('pointercancel', up);
        document.body?.classList?.remove('codeman-window-dragging');
        this._saveViewerWindowState(kind, { splitRatio: { [axis]: latestRatio } });
        if (pairedOpposite) {
          this._saveViewerWindowState(otherKind, { splitRatio: { [axis]: 1 - latestRatio } });
        }
        this._syncViewerSplitStageInsets(false);
      };

      handle.addEventListener('pointermove', move);
      handle.addEventListener('pointerup', up);
      handle.addEventListener('pointercancel', up);
    });
  },

  /** "Show folder" in the preview: the grid of the previewed file's folder. */
  openFolderOfPreview() {
    const target = this.filePreviewFolderTarget;
    if (!target) return;
    // A file preview tab keeps its preview: the grid opens over it there.
    if (!this.isFilePreviewPage) this.closeFilePreview();
    this.openFolderGrid(target.dir, target.sessionId);
  },

  /**
   * The folder a previewed file lives in, or null when that is unknown — an
   * attachment card carries only a bare file name.
   */
  _previewFolderPath(filePath, sessionId, attachmentId) {
    if (typeof filePath !== 'string' || (attachmentId && !filePath.includes('/'))) return null;
    const workingDir = this.sessions?.get?.(sessionId)?.workingDir;
    const resolved = typeof resolveLinkedFilePath === 'function' ? resolveLinkedFilePath(filePath, workingDir) : filePath;
    if (!resolved.startsWith('/') && !resolved.startsWith('~/')) return null;
    const cut = resolved.lastIndexOf('/');
    return { dir: resolved.slice(0, cut) || '/', sessionId };
  },

  /** Show prev/next while browsing a folder grid, else "Show folder" when the file's folder is known. */
  _updateFolderPreviewNav(folderTarget) {
    const browsing = !!this.folderGrid && this.folderGrid.index !== null && this.folderGrid.files.length > 1;
    const prev = this.$('filePreviewPrevBtn');
    const next = this.$('filePreviewNextBtn');
    if (prev) prev.hidden = !browsing;
    if (next) next.hidden = !browsing;
    if (folderTarget !== undefined) this.filePreviewFolderTarget = folderTarget;
    const inGrid = !!this.folderGrid && this.folderGrid.index !== null;
    const folderBtn = this.$('filePreviewFolderBtn');
    if (folderBtn) folderBtn.hidden = inGrid || !this.filePreviewFolderTarget;
  },

  /**
   * ←/→ page the folder preview, Escape steps back (preview → grid → closed).
   * Capture phase + stopPropagation: the terminal keeps keyboard focus under the
   * overlays, and an arrow key that reached xterm would be typed into the session.
   */
  _bindFolderGridKeys() {
    if (this._folderGridKeysBound) return;
    this._folderGridKeysBound = true;
    document.addEventListener(
      'keydown',
      (ev) => {
        const grid = this.folderGrid;
        if (!grid || ev.altKey || ev.ctrlKey || ev.metaKey) return;
        const previewOpen = this.$('filePreviewOverlay')?.classList.contains('visible');
        const gridOpen = this.$('folderGridOverlay')?.classList.contains('visible');
        const previewPaging = !!(this.isFilePreviewPage && previewOpen && grid.index !== null);
        if (!gridOpen && !previewPaging) return;
        const t = ev.target;
        const typing =
          t && (t.isContentEditable || (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) && !t.classList?.contains('xterm-helper-textarea')));
        // An open editor keeps its keys, except that Escape still closes the grid
        // lying over it in a file preview tab (the editor stays as it is).
        const closesGridOverEditor = this.isFilePreviewPage && gridOpen && ev.key === 'Escape';
        if ((typing || this.filePreviewEdit) && !closesGridOverEditor) return;
        let handled = true;
        if (previewOpen && grid.index !== null && (!gridOpen || !this.isFilePreviewPage) && ev.key === 'ArrowLeft')
          this.stepFolderPreview(-1);
        else if (previewOpen && grid.index !== null && (!gridOpen || !this.isFilePreviewPage) && ev.key === 'ArrowRight')
          this.stepFolderPreview(1);
        // Grid alone (or over the preview in a file preview tab): an arrow opens
        // the last viewed tile (or the first), so it pages the folder instead of
        // landing in the terminal behind the grid.
        else if (
          gridOpen &&
          (!previewOpen || this.isFilePreviewPage) &&
          (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight') &&
          grid.files.length
        )
          this._openFolderGridFile(grid.lastIndex ?? 0);
        else if (ev.key === 'Escape') {
          if (this.isFilePreviewPage) {
            if (gridOpen) this.closeFolderGrid();
            else handled = false;
          } else if (previewOpen) this.closeFilePreview();
          else this.closeFolderGrid();
        } else handled = false;
        if (handled) {
          ev.preventDefault();
          ev.stopPropagation();
        }
      },
      true
    );
  },

  closeFilePreview() {
    if (this.filePreviewEdit?.dirty && !confirm('Discard unsaved changes?')) return;
    this._resetFilePreviewEdit();
    // Back on the grid (if one is open underneath): its current tile stays marked.
    if (this.folderGrid) this.folderGrid.index = null;
    this._updateFolderPreviewNav(null);
    this.filePreviewHistory = null;
    this._updateFilePreviewHistoryNav();
    const overlay = this.$('filePreviewOverlay');
    if (overlay) {
      overlay.classList.remove('visible');
      this._setFilePreviewDocked?.(false);
    }
    this._onViewerWindowClose?.('filePreview');
    // The overlay is hidden with display:none, which stops it being PAINTED and
    // nothing else: a <video>/<audio> inside it keeps playing, keeps its audio
    // audible and keeps streaming from the server. Closing has to stop it.
    this._stopFilePreviewMedia();
    this.filePreviewContent = '';
    this.filePreviewText = null;
    this._updateFilePreviewToolbar('none');
    this.filePreviewDetachUrl = '';
    const detachBtn = this.$('filePreviewDetachBtn');
    if (detachBtn) detachBtn.hidden = true;
  },

  /**
   * URL of a file preview tab (`/file-preview`, app.js `_initFilePreviewPage()`)
   * for what the overlay is showing. It names the source the overlay already
   * resolved (a workspace path, a registered attachment id, or a folder grant
   * plus a file name), never a new one, so the tab reads exactly the bytes the
   * overlay read, through the same session-scoped routes. `path` is kept beside
   * an id because the rendered document resolves its relative refs from it.
   */
  _filePreviewPageUrl(filePath, sessionId, attachmentId, folderFile) {
    const params = { session: sessionId, path: filePath };
    if (attachmentId) params.attachment = attachmentId;
    else if (folderFile) Object.assign(params, { folder: folderFile.folderId, name: folderFile.name });
    const query = Object.entries(params)
      .map(([key, value]) => `${key}=${encodeURIComponent(value)}`)
      .join('&');
    return CodemanBase.url(`/file-preview?${query}`);
  },

  /**
   * Open the previewed file in a browser tab and close the overlay.
   *
   * window.open is called WITHOUT the 'noopener' feature string: with it the
   * call returns null even on success, which would make a blocked pop-up
   * indistinguishable from a working one. The opener link is severed by hand
   * instead, and a null return then reliably means the browser blocked it, in
   * which case the overlay stays up so the user has not lost the file.
   */
  detachFilePreview() {
    if (!this.filePreviewDetachUrl) return;
    const hosted = this.openInHostWindow?.(this.filePreviewDetachUrl) ?? null;
    if (hosted !== null) {
      if (hosted) this.closeFilePreview();
      else this.showToast('Could not open a new window for this preview', 'error');
      return;
    }
    const win = window.open(this.filePreviewDetachUrl, '_blank');
    if (!win) {
      this.showToast('Pop-up blocked: allow pop-ups for this site to detach previews', 'error');
      return;
    }
    win.opener = null;
    this.closeFilePreview();
  },

  /**
   * Pause and unload every media element in the preview body, then empty it.
   *
   * Removing the element from the DOM is NOT enough — a detached HTMLMediaElement
   * plays on until it is garbage collected, which is why the X button used to
   * leave a video audible. pause() stops playback, dropping src + load() aborts
   * the in-flight network fetch and puts the element back in NETWORK_EMPTY.
   */
  _stopFilePreviewMedia() {
    // A spreadsheet preview owns a fetch and a Web Worker; emptying the body
    // leaves both running, so tear them down with the rest of the media.
    this._disposeSpreadsheetPreview();
    const bodyEl = this.$('filePreviewBody');
    if (!bodyEl) return;
    for (const media of bodyEl.querySelectorAll('video, audio')) {
      try {
        media.pause();
        media.removeAttribute('src');
        media.load();
      } catch (err) {
        console.warn('Failed to stop preview media:', err);
      }
    }
    bodyEl.innerHTML = '';
  },

  /**
   * Render an XLSX into the preview body via spreadsheet-preview.js, which
   * parses it in a Web Worker (the ExcelJS bundle loads there, on demand, and
   * never on page load). `url` is a raw route; the renderer adds `?preview=true`
   * so the server applies its preview size cap. Superseded by the next
   * _stopFilePreviewMedia(), which runs on every open and on close.
   */
  _openSpreadsheetPreview(bodyEl, url, size) {
    this._disposeSpreadsheetPreview();
    const renderer = window.CodemanSpreadsheetPreview;
    if (!renderer?.open) {
      bodyEl.innerHTML = '<div class="binary-message">Spreadsheet preview is unavailable.</div>';
      return;
    }
    bodyEl.textContent = '';
    const token = {};
    this._spreadsheetPreviewToken = token;
    this._spreadsheetPreview = renderer.open({
      container: bodyEl,
      url,
      size,
      isCurrent: () => this._spreadsheetPreviewToken === token,
    });
  },

  _disposeSpreadsheetPreview() {
    const handle = this._spreadsheetPreview;
    this._spreadsheetPreview = null;
    this._spreadsheetPreviewToken = null;
    try {
      handle?.dispose();
    } catch (err) {
      console.warn('Failed to dispose spreadsheet preview:', err);
    }
  },

  // ═══════════════════════════════════════════════════════════════
  // File Viewer text view: rendered markdown, line numbers, wrap
  // ═══════════════════════════════════════════════════════════════

  _filePreviewPref(name) {
    try {
      const stored = localStorage.getItem(FILE_PREVIEW_PREF_KEYS[name]);
      if (stored === '1') return true;
      if (stored === '0') return false;
    } catch {
      /* private mode: fall through to the default */
    }
    return FILE_PREVIEW_PREF_DEFAULTS[name];
  },

  _setFilePreviewPref(name, on) {
    try {
      localStorage.setItem(FILE_PREVIEW_PREF_KEYS[name], on ? '1' : '0');
    } catch {
      /* private mode: the toggle still applies for this page load */
    }
  },

  /**
   * Paint the loaded text (filePreviewContent) into the preview body: a
   * rendered document for .md/.markdown while the MD toggle is on, otherwise
   * plain text with one span per line so the Lines toggle can number them.
   * The MD toggle re-runs this without a refetch.
   *
   * Markdown goes through the same pipeline as the Response Viewer
   * (`_renderMarkdown`: marked + the DOMPurify allowlist), never a second
   * parser, and is built inside a <template>: a detached div with innerHTML
   * already set starts fetching every <img src>, so the document's relative
   * image paths would hit the server as /docs/img.png 404s before
   * `_rebaseFilePreviewMarkdownRefs` rewrote them. `breaks: false` because a
   * file is not a chat message: a paragraph hard-wrapped in the source is one
   * paragraph, as on GitHub.
   */
  _renderFilePreviewText() {
    const info = this.filePreviewText;
    const bodyEl = this.$('filePreviewBody');
    if (!info || !bodyEl) return;
    const isMarkdown = MARKDOWN_EXTS.has(info.ext);
    const rendered = isMarkdown && this._filePreviewPref('mdRendered');
    // The previous render's outline and scroll spy point at nodes about to go.
    this._clearFilePreviewOutline();
    if (rendered) {
      // data-i18n-skip: the translator's MutationObserver would otherwise
      // rewrite the document's own headings and paragraphs.
      const tmpl = document.createElement('template');
      tmpl.innerHTML = `<div class="rv-text file-preview-md" data-i18n-skip>${this._renderMarkdown(this.filePreviewContent, { breaks: false })}</div>`;
      const doc = tmpl.content.firstElementChild;
      this._rebaseFilePreviewMarkdownRefs(doc, info);
      this._linkifyFilePaths(doc);
      this._applyBlockDirection(doc);
      // The linkifier's absolute paths name no session; give them the
      // preview's, like the rebased links, or they open in the active tab's.
      for (const a of doc.querySelectorAll('a.rv-path:not([data-session-id])')) a.dataset.sessionId = info.sessionId;
      bodyEl.replaceChildren(tmpl.content);
      // The Response Viewer's click delegate (path links, code-block copy
      // buttons, loopback links): container-bound and idempotent, so binding it
      // on the body once serves every preview.
      this._bindResponseViewerInteractions(bodyEl);
      this._buildFilePreviewOutline(bodyEl.querySelector(':scope > .file-preview-md'));
    } else {
      const pre = document.createElement('pre');
      pre.className = 'file-preview-text';
      pre.classList.toggle('wrap', this._filePreviewPref('wrap'));
      pre.classList.toggle('show-lines', this._filePreviewPref('lineNumbers'));
      const code = document.createElement('code');
      // One span per line joined by real newlines: empty lines survive, select
      // and copy return the exact text, and the gutter counter hangs off the
      // spans' ::before so the numbers are never part of the text.
      code.innerHTML = this.filePreviewContent
        .split('\n')
        .map((line) => `<span class="fp-line">${escapeHtml(line)}</span>`)
        .join('\n');
      pre.appendChild(code);
      bodyEl.replaceChildren(pre);
    }
    this._updateFilePreviewToolbar(rendered ? 'markdown' : 'text');
    // Remembered open, except where the outline would cover the document (a
    // phone, the docked pane, a small window): there it waits for its button.
    if (this._filePreviewOutline && this._filePreviewPref('outline') && !this._isFilePreviewOutlineOverlay()) {
      this._showFilePreviewOutline(true);
    }
    const stats = this._filePreviewStatsEl();
    if (stats) {
      if (info.truncated) {
        stats.textContent = '';
        stats.hidden = true;
      } else {
        // Counted on the source, once per load: the same figure in both views.
        if (info.words === undefined) {
          info.words = FILE_PREVIEW_STATS_EXTS.has(info.ext) ? countPreviewWords(this.filePreviewContent) : 0;
        }
        stats.textContent = info.words ? formatPreviewReadingStats(info.words) : '';
        stats.hidden = !info.words;
      }
    }
  },

  /**
   * The footer's word-count span, found by structure rather than by id: the
   * sanitizer keeps an author's `id`, and the span comes AFTER the rendered
   * document in tree order, so `getElementById('filePreviewStats')` would
   * return a heading that a document named that way.
   */
  _filePreviewStatsEl() {
    return (
      this.$('filePreviewOverlay')?.querySelector?.(
        ':scope > .file-preview-window > .file-preview-footer > .file-preview-stats'
      ) || null
    );
  },

  // ═══════════════════════════════════════════════════════════════
  // File Viewer outline and reading view (rendered markdown only)
  // ═══════════════════════════════════════════════════════════════

  /**
   * Read the outline off the rendered, sanitized document: never a second
   * markdown parse. h1..h3 with text, in document order, capped at
   * FILE_PREVIEW_OUTLINE_MAX_ENTRIES. The document is not touched: no `id`
   * (a heading named "Settings" must claim nothing in the app's DOM) and no
   * slug pass (the in-document link resolver assigns its own on a click, and
   * a render-time pass over thousands of same-named headings is quadratic).
   * Entries hold the heading nodes, so a click never looks a name up.
   */
  _buildFilePreviewOutline(doc) {
    const list = this.$('filePreviewOutlineList');
    if (!doc || !list) return;
    const entries = [];
    let total = 0;
    for (const heading of doc.querySelectorAll('h1, h2, h3')) {
      const text = (heading.textContent || '').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      total += 1;
      if (entries.length < FILE_PREVIEW_OUTLINE_MAX_ENTRIES) entries.push({ heading, level: Number(heading.tagName[1]), text });
    }
    if (entries.length < 2) return;
    // Indent relative to the shallowest level present, so a document that
    // starts at h2 does not open with an empty indent.
    const top = Math.min(...entries.map((e) => e.level));
    const items = entries.map((entry, index) => {
      const li = document.createElement('li');
      li.className = `fp-outline-item fp-outline-depth-${entry.level - top}`;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'fp-outline-link';
      btn.dataset.index = String(index);
      // Each entry reads in its own heading's direction, like the document.
      btn.dir = 'auto';
      btn.textContent = entry.text;
      btn.title = entry.text;
      li.appendChild(btn);
      return li;
    });
    list.replaceChildren(...items);
    const more = this.$('filePreviewOutlineMore');
    if (more) more.hidden = total <= entries.length;
    this._filePreviewOutline = { entries, active: -1, picked: -1 };
    this._bindFilePreviewOutline();
  },

  /** One click delegate on the outline list, bound once per page. */
  _bindFilePreviewOutline() {
    const list = this.$('filePreviewOutlineList');
    if (!list || list.dataset.fpOutlineBound === '1') return;
    list.dataset.fpOutlineBound = '1';
    list.addEventListener('click', (ev) => {
      const btn = ev.target.closest?.('button.fp-outline-link');
      const outline = this._filePreviewOutline;
      if (!btn || !outline) return;
      const index = Number(btn.dataset.index);
      const entry = outline.entries[index];
      if (!entry) return;
      this._scrollFilePreviewToHeading(entry.heading);
      outline.picked = index;
      this._setFilePreviewOutlineActive(index);
      // As an overlay it covers the document it just scrolled: get out of the way
      // and return focus to its toggle button so Escape still closes a docked preview.
      if (this._isFilePreviewOutlineOverlay()) {
        this._showFilePreviewOutline(false);
        this.$('filePreviewOutlineBtn')?.focus?.();
      }
    });
  },

  /**
   * Put a heading at the top of the preview body. Scrolls the body itself, not
   * scrollIntoView, which would also scroll every scrollable ancestor (the
   * docked pane's column, the page). Smooth only for a short hop: across a
   * long document a smooth scroll was still running more than a second later
   * (measured: 70,000 px in a 1,600-line file), with the scroll spy walking
   * the highlight through every heading on the way.
   */
  _scrollFilePreviewToHeading(heading) {
    const body = this.$('filePreviewBody');
    if (!body || !heading?.isConnected) return;
    const delta = heading.getBoundingClientRect().top - body.getBoundingClientRect().top;
    const calm = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
    const smooth = !calm && Math.abs(delta) <= 2 * body.clientHeight;
    const top = body.scrollTop + delta;
    if (typeof body.scrollTo === 'function') body.scrollTo({ top, behavior: smooth ? 'smooth' : 'auto' });
    else body.scrollTop = top;
  },

  /**
   * True while the outline is laid out over the document rather than beside it
   * (the container query in styles.css: a phone, the docked pane, a window
   * dragged small). Read from the computed style so CSS stays the one place
   * that decides the breakpoint.
   */
  _isFilePreviewOutlineOverlay() {
    const nav = this.$('filePreviewOutline');
    if (!nav || typeof getComputedStyle !== 'function') return false;
    return getComputedStyle(nav).position === 'absolute';
  },

  _showFilePreviewOutline(open) {
    const nav = this.$('filePreviewOutline');
    if (!nav) return;
    const show = !!open && !!this._filePreviewOutline;
    nav.hidden = !show;
    this.$('filePreviewOutlineBtn')?.setAttribute('aria-pressed', String(show));
    // The spy runs only while there is an outline on screen to update.
    if (show) this._startFilePreviewOutlineSpy();
    else this._stopFilePreviewOutlineSpy();
  },

  /** Outline button: open or close it, remembered per device when it sits beside the document. */
  toggleFilePreviewOutline() {
    const nav = this.$('filePreviewOutline');
    if (!nav || !this._filePreviewOutline) return;
    const open = nav.hidden;
    if (!this._isFilePreviewOutlineOverlay()) this._setFilePreviewPref('outline', open);
    this._keepFilePreviewPlace(() => this._showFilePreviewOutline(open));
  },

  /** Reading view button: a comfortable line length for the rendered document. */
  toggleFilePreviewReadingView() {
    this._setFilePreviewPref('readingView', !this._filePreviewPref('readingView'));
    this._keepFilePreviewPlace(() => this._updateFilePreviewToolbar('markdown'));
  },

  /**
   * Run a change that reflows the rendered document (its width changes) and put the first visible
   * block back where it was, so the reader keeps their place. Not left to the browser's scroll
   * anchoring, which not every browser has.
   */
  _keepFilePreviewPlace(reflow) {
    const body = this.$('filePreviewBody');
    const doc = body?.querySelector?.('.file-preview-md');
    let anchor = null;
    let offset = 0;
    if (body && doc && body.scrollTop > 0) {
      const bodyTop = body.getBoundingClientRect().top;
      const CONTAINERS = new Set([
        'UL',
        'OL',
        'LI',
        'TABLE',
        'TBODY',
        'THEAD',
        'TFOOT',
        'BLOCKQUOTE',
        'DIV',
      ]);
      let candidate = null;
      let parent = doc;
      while (parent) {
        let hit = null;
        for (const child of parent.children || []) {
          const rect = child.getBoundingClientRect();
          if (rect.bottom > bodyTop) {
            hit = { child, rect };
            break;
          }
        }
        if (!hit) break;
        candidate = hit;
        parent = CONTAINERS.has(hit.child.tagName) ? hit.child : null;
      }
      if (candidate) {
        anchor = candidate.child;
        offset = candidate.rect.top - bodyTop;
      }
    }
    reflow();
    if (anchor && anchor.isConnected) {
      const delta = anchor.getBoundingClientRect().top - body.getBoundingClientRect().top - offset;
      body.scrollTop += delta;
      if (this._filePreviewOutline && !this.$('filePreviewOutline')?.hidden) {
        this._updateFilePreviewOutlineActive();
      }
    }
  },

  /**
   * Drop the outline: stop the spy, empty the list, hide it. Runs before every
   * render and from `_updateFilePreviewToolbar` for any view that is not the
   * rendered document (a new file, folder stepping, history, edit mode, close),
   * so no scroll listener outlives the document it watched.
   */
  _clearFilePreviewOutline() {
    this._stopFilePreviewOutlineSpy();
    this._filePreviewOutline = null;
    const nav = this.$('filePreviewOutline');
    if (nav) nav.hidden = true;
    this.$('filePreviewOutlineList')?.replaceChildren();
    const more = this.$('filePreviewOutlineMore');
    if (more) more.hidden = true;
  },

  /**
   * Scroll spy: one passive scroll listener on the preview body, coalesced to
   * one update per frame. Each update is a binary search over the entries'
   * positions (document order is position order), so a 1000-entry outline
   * reads about ten rects a frame.
   */
  _startFilePreviewOutlineSpy() {
    this._stopFilePreviewOutlineSpy();
    const body = this.$('filePreviewBody');
    if (!body || !this._filePreviewOutline) return;
    const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn) => setTimeout(fn, 16);
    const cancel = typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame : clearTimeout;
    let frame = 0;
    const onScroll = () => {
      if (frame) return;
      frame = raf(() => {
        frame = 0;
        this._updateFilePreviewOutlineActive();
      });
    };
    body.addEventListener('scroll', onScroll, { passive: true });
    this._filePreviewOutlineSpy = () => {
      body.removeEventListener('scroll', onScroll);
      if (frame) cancel(frame);
      frame = 0;
    };
    this._updateFilePreviewOutlineActive();
  },

  _stopFilePreviewOutlineSpy() {
    const stop = this._filePreviewOutlineSpy;
    this._filePreviewOutlineSpy = null;
    if (stop) stop();
  },

  /** Mark the entry whose heading is the last one at or above the top of the body. */
  _updateFilePreviewOutlineActive() {
    const outline = this._filePreviewOutline;
    const body = this.$('filePreviewBody');
    if (!outline || !body) return;
    const { entries } = outline;
    const bodyRect = body.getBoundingClientRect();
    const line = bodyRect.top + FILE_PREVIEW_OUTLINE_SPY_OFFSET;
    let lo = 0;
    let hi = entries.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (entries[mid].heading.getBoundingClientRect().top <= line) {
        found = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    // At the end of the document a heading near the bottom can never reach the
    // top: the one the user picked stays current while it is on screen.
    const picked = entries[outline.picked];
    if (picked && body.scrollTop + body.clientHeight >= body.scrollHeight - 2) {
      const rect = picked.heading.getBoundingClientRect();
      if (rect.top >= bodyRect.top - 1 && rect.top < bodyRect.bottom) found = outline.picked;
    }
    this._setFilePreviewOutlineActive(found);
  },

  _setFilePreviewOutlineActive(index) {
    const outline = this._filePreviewOutline;
    const list = this.$('filePreviewOutlineList');
    if (!outline || !list || outline.active === index) return;
    outline.active = index;
    for (const btn of list.querySelectorAll('button.fp-outline-link[aria-current]')) btn.removeAttribute('aria-current');
    const btn = index >= 0 ? list.querySelector(`button.fp-outline-link[data-index="${index}"]`) : null;
    if (!btn) return;
    btn.setAttribute('aria-current', 'location');
    // Keep the current entry in view inside the outline's own scroller.
    const nav = this.$('filePreviewOutline');
    if (!nav || nav.hidden) return;
    const navRect = nav.getBoundingClientRect();
    const btnRect = btn.getBoundingClientRect();
    if (btnRect.top < navRect.top || btnRect.bottom > navRect.bottom) {
      nav.scrollTop += btnRect.top - navRect.top - (nav.clientHeight - btnRect.height) / 2;
    }
  },

  /**
   * Point a rendered document's workspace references at the file it came from.
   *
   * Images are rebased onto the workspace-confined file-raw route under the
   * document's directory, root-relative ones (`/docs/x.png`) under the
   * workspace root as on GitHub (the server refuses escapes, so `..` is safe
   * to forward). Whatever fails to load degrades to its alt text with one
   * error handler: a remote image the page CSP blocks, a 404 for a document
   * outside the workspace, an SVG that file-raw serves as a download. Links
   * take the `a.rv-path` shape the Response Viewer delegate already opens in
   * this overlay, minus the target/rel `_renderMarkdown` gave them, which
   * would otherwise open <origin>/docs/x.md in a new tab, and carry the
   * preview's own session so a document opened from another session's
   * attachment card resolves against that workspace, not the active tab's.
   *
   * A preview opened by attachment id under a bare file name (attachment
   * cards and the history drawer: the registry keeps no relative path) has no
   * directory to resolve against, and the workspace root is the wrong one for
   * docs/report.md and for a file outside the workspace alike. Its workspace
   * refs degrade instead: images to their alt text, links to their text,
   * rather than a missing image or a silently different file.
   */
  _rebaseFilePreviewMarkdownRefs(root, { sessionId, filePath, attachmentId }) {
    const dir = filePath.includes('/') ? filePath.slice(0, filePath.lastIndexOf('/') + 1) : '';
    const unresolvable = !!attachmentId && !filePath.startsWith('/');
    // A root-relative ref (`/docs/x.png`) resolves from the workspace root, as on GitHub, or from
    // the top of the worktree outside the workspace that the agent is in (#765).
    const session = this.sessions.get(sessionId);
    const workingDir = typeof session?.workingDir === 'string' ? session.workingDir.replace(/\/+$/, '') : '';
    const worktree = session?.outsideWorktree;
    const worktreePath =
      worktree?.outside === true && typeof worktree.path === 'string' ? worktree.path.replace(/\/+$/, '') : '';
    const rootPrefix =
      worktreePath && this._isOutsideWorktreePath(filePath, sessionId) ? `${worktreePath}/` : '';
    // Workspace ref = no scheme, not protocol-relative (//host), not a fragment.
    const isWorkspaceRef = (ref) =>
      !!ref && !/^[a-z][a-z0-9+.-]*:/i.test(ref) && !ref.startsWith('//') && !ref.startsWith('#');
    // GitHub-style `img.png#gh-dark-mode-only`, `doc.md#section` and
    // `img.png?raw=true`: neither fragment nor query is part of the path.
    // marked percent-encodes destinations (`my image.png` arrives as
    // `my%20image.png`), so decode before the route encodes again, or file-raw
    // looks for a file literally named `my%20image.png`; a malformed escape
    // keeps the ref as written.
    const stripAndDecode = (ref) => {
      const bare = ref.split('#')[0].split('?')[0];
      try {
        return decodeURIComponent(bare);
      } catch {
        /* malformed escape: keep the ref as written */
        return bare;
      }
    };
    // `.` and `..` segments are collapsed so the title reads `README.md`, not
    // `docs/../README.md`; a `..` that climbs past the start is kept and left
    // for the server to refuse.
    const resolveRef = (ref) => {
      const rel = stripAndDecode(ref);
      const parts = [];
      for (const seg of (rel.startsWith('/') ? rootPrefix + rel.slice(1) : dir + rel).split('/')) {
        if (seg === '.' || (seg === '' && parts.length)) continue;
        if (seg === '..' && parts.length && parts[parts.length - 1] !== '..' && parts[parts.length - 1] !== '') parts.pop();
        else parts.push(seg);
      }
      return parts.join('/');
    };
    const isUnderHostDir = (candidate, base) => !!base && base.startsWith('/') && candidate.startsWith(`${base}/`);
    const resolveHostAbsoluteRef = (ref) => {
      const decoded = stripAndDecode(ref);
      if (!decoded.startsWith('/')) return null;
      // Collapse `.`, `..` and repeated slashes before matching the root so
      // `/tmp/../../etc/passwd` cannot pose as a `/tmp/...` host path.
      const parts = [];
      for (const seg of decoded.split('/')) {
        if (seg === '.' || seg === '') continue;
        if (seg === '..') {
          if (parts.length) parts.pop();
        } else {
          parts.push(seg);
        }
      }
      const normalized = `/${parts.join('/')}`;
      if (
        SPACED_PATH_ROOT.test(normalized) ||
        isUnderHostDir(normalized, workingDir) ||
        isUnderHostDir(normalized, worktreePath)
      ) {
        return normalized;
      }
      return null;
    };
    for (const img of root.querySelectorAll('img[src]')) {
      const src = img.getAttribute('src') || '';
      if (unresolvable && isWorkspaceRef(src)) {
        img.replaceWith(img.getAttribute('alt') || src);
        continue;
      }
      if (isWorkspaceRef(src)) {
        const path = resolveRef(src);
        img.setAttribute('src', CodemanBase.url(`/api/sessions/${sessionId}/file-raw?path=${encodeURIComponent(path)}`));
      }
      img.addEventListener('error', () => img.replaceWith(img.getAttribute('alt') || src), { once: true });
    }
    for (const a of root.querySelectorAll('a[href]')) {
      const href = a.getAttribute('href') || '';
      if (!isWorkspaceRef(href)) continue;
      if (unresolvable) {
        a.replaceWith(...a.childNodes);
        continue;
      }
      a.className = 'rv-path';
      // A Markdown destination such as `/docs/guide.md` follows GitHub's
      // workspace-root convention. A host path such as `/mnt/c/.../clip.wav`
      // (or a path under this session's workspace or followed worktree) keeps
      // its leading slash so openFilePreview routes it through workspace reads
      // or the guarded external attachment flow.
      const hostPath = resolveHostAbsoluteRef(href);
      const workspacePath = resolveRef(href);
      a.dataset.path = hostPath || workspacePath;
      // `/data/schema.md` may just as well be the repository's own `data/` folder: keep that
      // reading for openFilePreview to try when the host has no such file.
      if (hostPath && this._isExternalPreviewPath(hostPath, sessionId)) a.dataset.fallbackPath = workspacePath;
      a.dataset.sessionId = sessionId;
      a.setAttribute('href', '#');
      a.removeAttribute('target');
      a.removeAttribute('rel');
    }
  },

  /**
   * Show the toggles that apply to the current view: MD for a markdown file in
   * either view, Page for an HTML file in either view (`'page'` = rendered),
   * Lines/Wrap for the plain-text view only, Outline (2+ headings) and Reading
   * view for the rendered markdown view only; `'none'` (loading, image, media,
   * PDF, edit mode) hides them all.
   */
  _updateFilePreviewToolbar(view) {
    const set = (id, shown, pressed) => {
      const btn = this.$(id);
      if (!btn) return;
      btn.hidden = !shown;
      if (shown) btn.setAttribute('aria-pressed', String(pressed));
    };
    const isMarkdown = view !== 'none' && MARKDOWN_EXTS.has(this.filePreviewText?.ext || '');
    set('filePreviewMdBtn', isMarkdown, view === 'markdown');
    // Page: shown on a rendered HTML page, and on its source view when that view
    // can be re-rendered (a bare attachment-card name has no path to mint from).
    const text = this.filePreviewText;
    const htmlSource =
      view === 'text' &&
      !this.filePreviewPageRefused &&
      rendersAsPage(text?.filePath) &&
      (!text.attachmentId || text.filePath.startsWith('/'));
    set('filePreviewPageBtn', view === 'page' || htmlSource, view === 'page');
    set('filePreviewLinesBtn', view === 'text', this._filePreviewPref('lineNumbers'));
    set('filePreviewWrapBtn', view === 'text', this._filePreviewPref('wrap'));
    // Outline and Reading view belong to the rendered document. Any other view
    // (source, a new load, edit mode, close) drops the outline and its spy.
    const markdown = view === 'markdown';
    if (!markdown) this._clearFilePreviewOutline();
    set('filePreviewOutlineBtn', markdown && !!this._filePreviewOutline, !this.$('filePreviewOutline')?.hidden);
    const reading = this._filePreviewPref('readingView');
    set('filePreviewReadingBtn', markdown, reading);
    const bodyClasses = this.$('filePreviewBody')?.classList;
    if (markdown && reading) bodyClasses?.add('fp-reading');
    else bodyClasses?.remove('fp-reading');
    // Word count: hidden while nothing textual is on screen (loading, edit mode,
    // an image, a rendered HTML page); `_renderFilePreviewText` fills it.
    if (view === 'none' || view === 'page') {
      const stats = this._filePreviewStatsEl();
      if (stats) stats.hidden = true;
    }
  },

  /** Mint the sandboxed page URL for an HTML file; null when the server refuses. */
  async _mintHtmlViewUrl(filePath, sessionId) {
    try {
      const res = await fetch(`/api/sessions/${sessionId}/html-view`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: filePath }),
      });
      const result = await res.json().catch(() => ({}));
      return res.ok && result.success ? CodemanBase.url(result.data.url) : null;
    } catch {
      return null;
    }
  },

  /** Page pill: flip between the rendered page and the source view of an HTML file. */
  toggleFilePreviewPage() {
    const target = this.filePreviewPage || this.filePreviewText;
    if (!target) return;
    this._setFilePreviewPref('htmlRendered', !this._filePreviewPref('htmlRendered'));
    return this.openFilePreview(target.filePath, target.sessionId);
  },

  toggleFilePreviewMd() {
    this._setFilePreviewPref('mdRendered', !this._filePreviewPref('mdRendered'));
    this._renderFilePreviewText();
  },

  toggleFilePreviewLines() {
    this._toggleFilePreviewTextClass('lineNumbers', 'show-lines');
  },

  toggleFilePreviewWrap() {
    this._toggleFilePreviewTextClass('wrap', 'wrap');
  },

  /** Lines and Wrap are pure class flips on the <pre>; no re-render needed. */
  _toggleFilePreviewTextClass(pref, className) {
    const on = !this._filePreviewPref(pref);
    this._setFilePreviewPref(pref, on);
    const pre = this.$('filePreviewBody')?.querySelector(':scope > pre.file-preview-text');
    if (pre) pre.classList.toggle(className, on);
    this._updateFilePreviewToolbar('text');
  },

  // ═══════════════════════════════════════════════════════════════
  // File Viewer edit mode (issue #212 — docs/file-viewer-edit-plan.md)
  // ═══════════════════════════════════════════════════════════════

  _resetFilePreviewEdit() {
    this.filePreviewEdit = null;
    this.filePreviewEditTarget = null;
    const editBtn = this.$('filePreviewEditBtn');
    if (editBtn) editBtn.hidden = true;
    const editBar = this.$('filePreviewEditBar');
    if (editBar) editBar.hidden = true;
    const dirtyEl = this.$('filePreviewDirty');
    if (dirtyEl) dirtyEl.hidden = true;
    const saveBtn = this.$('filePreviewSaveBtn');
    if (saveBtn) {
      saveBtn.disabled = true;
      saveBtn.textContent = 'Save';
    }
  },

  async enterFilePreviewEdit() {
    const target = this.filePreviewEditTarget;
    if (!target || this.filePreviewEdit) return;
    const bodyEl = this.$('filePreviewBody');
    const footerEl = this.$('filePreviewFooter');
    if (!bodyEl) return;

    // Always re-fetch with edit=1: the preview buffer may be line-truncated and
    // a truncated buffer must never become an edit buffer. Parse the envelope
    // even on non-ok responses so the specific refusal ("too large to edit
    // here") reaches the toast instead of a generic failure.
    let data;
    try {
      const res = await fetch(
        `/api/sessions/${target.sessionId}/file-content?path=${encodeURIComponent(target.filePath)}&edit=1`
      );
      const result = await res.json().catch(() => null);
      if (!result || result.success !== true) {
        throw new Error(result?.error || `Failed to load file for editing (HTTP ${res.status})`);
      }
      data = result.data;
    } catch (err) {
      this.showToast(err.message, 'error');
      return;
    }

    this.filePreviewEdit = {
      sessionId: target.sessionId,
      filePath: target.filePath,
      baseHash: data.hash,
      eol: data.eol,
      original: data.content,
      dirty: false,
      saving: false,
    };

    const textarea = document.createElement('textarea');
    textarea.className = 'file-preview-editor';
    textarea.spellcheck = false;
    textarea.setAttribute('autocapitalize', 'off');
    textarea.setAttribute('autocorrect', 'off');
    textarea.setAttribute('autocomplete', 'off');
    textarea.wrap = 'off';
    textarea.value = data.content;
    textarea.addEventListener('input', () => this._onFilePreviewEditInput());
    bodyEl.innerHTML = '';
    bodyEl.appendChild(textarea);
    // The MD/Lines/Wrap toggles act on the text view this textarea replaced.
    this._updateFilePreviewToolbar('none');
    // Deliberately no autofocus: on phones that would pop the OS keyboard
    // before the user has scrolled to the line they want to change.

    const editBtn = this.$('filePreviewEditBtn');
    if (editBtn) editBtn.hidden = true;
    const editBar = this.$('filePreviewEditBar');
    if (editBar) editBar.hidden = false;
    if (footerEl) {
      const eolNote = data.eol === 'crlf' ? ' • CRLF' : '';
      footerEl.textContent = `Editing • ${data.totalLines} lines • ${this.formatFileSize(data.size)}${eolNote}`;
    }
  },

  _onFilePreviewEditInput() {
    const edit = this.filePreviewEdit;
    if (!edit) return;
    const textarea = this.$('filePreviewBody')?.querySelector('textarea.file-preview-editor');
    if (!textarea) return;
    edit.dirty = textarea.value !== edit.original;
    const dirtyEl = this.$('filePreviewDirty');
    if (dirtyEl) dirtyEl.hidden = !edit.dirty;
    const saveBtn = this.$('filePreviewSaveBtn');
    if (saveBtn) saveBtn.disabled = !edit.dirty || edit.saving;
  },

  cancelFilePreviewEdit() {
    const edit = this.filePreviewEdit;
    if (!edit) return;
    if (edit.dirty && !confirm('Discard unsaved changes?')) return;
    const { sessionId, filePath } = edit;
    this._resetFilePreviewEdit();
    this.openFilePreview(filePath, sessionId);
  },

  async saveFilePreviewEdit(force = false) {
    const edit = this.filePreviewEdit;
    if (!edit || edit.saving) return;
    const textarea = this.$('filePreviewBody')?.querySelector('textarea.file-preview-editor');
    if (!textarea) return;

    edit.saving = true;
    const saveBtn = this.$('filePreviewSaveBtn');
    if (saveBtn) {
      saveBtn.disabled = true;
      saveBtn.textContent = 'Saving…';
    }
    const restoreSaveState = () => {
      edit.saving = false;
      if (saveBtn) saveBtn.textContent = 'Save';
      this._onFilePreviewEditInput();
    };

    let result = null;
    let status = 0;
    try {
      const res = await fetch(`/api/sessions/${edit.sessionId}/file-content`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          path: edit.filePath,
          content: textarea.value,
          baseHash: edit.baseHash,
          eol: edit.eol ?? undefined, // Zod .optional() rejects null
          force: force || undefined,
        }),
      });
      status = res.status;
      result = await res.json().catch(() => null);
    } catch (err) {
      restoreSaveState();
      this.showToast(`Save failed: ${err.message}`, 'error');
      return;
    }

    if (status === 409 || result?.errorCode === 'CONFLICT') {
      restoreSaveState();
      if (
        confirm(
          'File changed on disk since you loaded it.\nOK overwrites it with your version; Cancel keeps your draft open.'
        )
      ) {
        this.saveFilePreviewEdit(true);
      }
      return;
    }
    if (!result || result.success !== true) {
      restoreSaveState();
      this.showToast(`Save failed: ${result?.error || `HTTP ${status}`}`, 'error');
      return;
    }

    const { sessionId, filePath } = edit;
    this._resetFilePreviewEdit();
    this.showToast('Saved', 'success');
    // Re-open in read mode — re-fetching shows the truth on disk (including the
    // server-side EOL normalization) rather than trusting the local buffer.
    this.openFilePreview(filePath, sessionId);
  },

  // ═══════════════════════════════════════════════════════════════
  // Attachment Cards (detected documents/images)
  // ═══════════════════════════════════════════════════════════════

  // SSE `attachment:detected` consumer: surface a dismissible card for the file
  // and bump the per-session history unread count (refreshing the open drawer).
  _onAttachmentDetected(data) {
    console.log('[Attachment Detected]', data);
    this.addAttachmentCard(data);
    if (data.sessionId) {
      const current =
        this.attachmentHistoryCounts.get(data.sessionId) ??
        this.sessions.get(data.sessionId)?.attachmentHistory?.length ??
        0;
      this.attachmentHistoryCounts.set(data.sessionId, Math.min(current + 1, 100));
      if (data.sessionId === this.activeSessionId) {
        this.updateAttachmentHistoryBadge();
        if (this.attachmentHistoryDrawerOpen) {
          this._debouncedCall(
            'attachmentHistoryRefresh',
            () => {
              // The drawer may have closed or the active session changed during
              // the debounce window — don't refresh for a stale session.
              if (this.attachmentHistoryDrawerOpen && this.activeSessionId === data.sessionId) {
                this.loadAttachmentHistory(data.sessionId);
              }
            },
            250
          );
        }
      }
    }
  },

  // Lazily create the floating stack the cards live in (appended to <body>).
  ensureAttachmentCardStack() {
    let stack = this.attachmentCardStack || document.getElementById('attachmentCardStack');
    if (!stack) {
      stack = document.createElement('div');
      stack.id = 'attachmentCardStack';
      stack.className = 'attachment-card-stack';
      document.body.appendChild(stack);
    }
    this.attachmentCardStack = stack;
    return stack;
  },

  openAttachmentInNewTab(sessionId, filePath, attachmentId = null) {
    const url = CodemanBase.url(
      attachmentId
        ? `/api/sessions/${sessionId}/attachments/${encodeURIComponent(attachmentId)}/raw`
        : `/api/sessions/${sessionId}/file-raw?path=${encodeURIComponent(filePath)}`
    );
    window.open(url, '_blank');
  },

  addAttachmentCard(attachmentEvent) {
    const {
      sessionId,
      relativePath,
      fileName,
      timestamp,
      size,
      attachmentType,
      extension,
      attachmentId,
      rawUrl,
      previewUrl,
      thumbnailUrl,
    } = attachmentEvent;
    const filePath = relativePath || fileName;
    const cardId = attachmentId || `${sessionId}-${timestamp}-${fileName}`;

    if (this.attachmentCards.has(cardId)) {
      const existing = this.attachmentCards.get(cardId);
      existing.element.focus?.();
      return;
    }

    const MAX_ATTACHMENT_CARDS = 10;
    if (this.attachmentCards.size >= MAX_ATTACHMENT_CARDS) {
      const oldestId = this.attachmentCards.keys().next().value;
      if (oldestId) this.closeAttachmentCard(oldestId);
    }

    const stack = this.ensureAttachmentCardStack();
    const session = this.sessions.get(sessionId);
    const sessionName = session?.name || sessionId.substring(0, 8);
    const attachmentRawUrl = CodemanBase.url(
      rawUrl ||
        (attachmentId
          ? `/api/sessions/${sessionId}/attachments/${encodeURIComponent(attachmentId)}/raw`
          : `/api/sessions/${sessionId}/file-raw?path=${encodeURIComponent(filePath)}`)
    );
    const attachmentPreviewUrl = CodemanBase.url(
      previewUrl ||
        (attachmentId ? `/api/sessions/${sessionId}/attachments/${encodeURIComponent(attachmentId)}/preview` : null)
    );
    const attachmentThumbnailUrl = CodemanBase.url(
      thumbnailUrl ||
        (attachmentId
          ? `/api/sessions/${sessionId}/attachments/${encodeURIComponent(attachmentId)}/thumbnail`
          : `/api/sessions/${sessionId}/file-thumbnail?path=${encodeURIComponent(filePath)}`)
    );
    const downloadUrl = attachmentId ? `${attachmentRawUrl}?download=true` : `${attachmentRawUrl}&download=true`;
    const typeLabel = (extension || attachmentType || 'file').toUpperCase();

    const card = document.createElement('article');
    card.className = `attachment-card attachment-${escapeHtml(attachmentType || 'file')}`;
    card.tabIndex = 0;
    card.dataset.attachmentId = cardId;
    card.dataset.previewUrl = attachmentPreviewUrl || '';
    card.innerHTML = `
      <div class="attachment-thumbnail">
        ${attachmentThumbnailUrl ? `<img class="attachment-thumbnail-img" src="${escapeHtml(attachmentThumbnailUrl)}" alt="">` : ''}
        <div class="attachment-thumbnail-fallback ${attachmentThumbnailUrl ? '' : 'visible'}">${escapeHtml(typeLabel)}</div>
      </div>
      <div class="attachment-card-main">
        <div class="attachment-file-name" title="${escapeHtml(filePath)}">${escapeHtml(fileName)}</div>
        <div class="attachment-file-meta">
          <span>${escapeHtml(sessionName)}</span>
          <span>${this.formatFileSize(size || 0)}</span>
        </div>
        <div class="attachment-actions">
          <button type="button" class="attachment-preview-btn">Preview</button>
          <a href="${escapeHtml(downloadUrl)}">Download</a>
          <button type="button" class="attachment-open-btn">Open</button>
        </div>
      </div>
      <button type="button" class="attachment-close-btn" title="Dismiss">&times;</button>
    `;

    const attachmentThumbnailImg = card.querySelector('.attachment-thumbnail-img');
    if (attachmentThumbnailImg) {
      attachmentThumbnailImg.onerror = () => {
        attachmentThumbnailImg.remove();
        card.querySelector('.attachment-thumbnail-fallback')?.classList.add('visible');
      };
    }

    card.querySelector('.attachment-preview-btn')?.addEventListener('click', () => {
      this.openFilePreview(filePath, sessionId, attachmentId || null);
    });
    card.querySelector('.attachment-open-btn')?.addEventListener('click', () => {
      this.openAttachmentInNewTab(sessionId, filePath, attachmentId || null);
    });
    card.querySelector('.attachment-close-btn')?.addEventListener('click', () => {
      this.closeAttachmentCard(cardId);
    });

    stack.prepend(card);
    this.attachmentCards.set(cardId, { element: card, sessionId, filePath });
    this._refreshAttachmentClearAll();
  },

  // Centralized show/hide for the stack's "Clear all" control. Both addAttachmentCard and
  // closeAttachmentCard call this so the control appears on the 2nd card and hides at <=1.
  _refreshAttachmentClearAll() {
    const stack = this.attachmentCardStack;
    if (!stack) return;
    let control = stack.querySelector('.attachment-clear-all');
    if (this.attachmentCards.size < 2) {
      if (control) control.hidden = true;
      return;
    }
    if (!control) {
      control = document.createElement('button');
      control.type = 'button';
      control.className = 'attachment-clear-all';
      control.textContent = 'Clear all';
      control.title = 'Dismiss all attachment cards';
      control.addEventListener('click', () => this.closeAllAttachmentCards());
      stack.prepend(control);
    }
    control.hidden = false;
  },

  closeAttachmentCard(attachmentId) {
    const cardData = this.attachmentCards.get(attachmentId);
    if (!cardData) return;
    cardData.element.remove();
    this.attachmentCards.delete(attachmentId);
    if (this.attachmentCardStack && this.attachmentCards.size === 0) {
      this.attachmentCardStack.remove();
      this.attachmentCardStack = null;
    } else {
      this._refreshAttachmentClearAll();
    }
  },

  closeAllAttachmentCards() {
    for (const attachmentId of [...this.attachmentCards.keys()]) {
      this.closeAttachmentCard(attachmentId);
    }
  },

  closeSessionAttachmentCards(sessionId) {
    const toClose = [];
    for (const [attachmentId, data] of this.attachmentCards) {
      if (data.sessionId === sessionId) toClose.push(attachmentId);
    }
    for (const attachmentId of toClose) {
      this.closeAttachmentCard(attachmentId);
    }
  },

  // ═══════════════════════════════════════════════════════════════
  // Attachment History Drawer
  // ═══════════════════════════════════════════════════════════════

  updateAttachmentHistoryBadge(count = null) {
    const badge = document.getElementById('attachmentHistoryBadge');
    const button = document.getElementById('attachmentsHistoryBtn');
    const sessionId = this.activeSessionId;
    const nextCount = count ?? (sessionId ? this.attachmentHistoryCounts.get(sessionId) || 0 : 0);
    if (badge) {
      badge.textContent = nextCount > 99 ? '99+' : String(nextCount);
      badge.style.display = nextCount > 0 ? '' : 'none';
    }
    if (button) {
      button.classList.toggle('active', this.attachmentHistoryDrawerOpen);
      button.setAttribute('aria-expanded', this.attachmentHistoryDrawerOpen ? 'true' : 'false');
    }
  },

  ensureAttachmentHistoryDrawer() {
    let drawer = document.getElementById('attachmentHistoryDrawer');
    if (drawer) return drawer;

    drawer = document.createElement('aside');
    drawer.id = 'attachmentHistoryDrawer';
    drawer.className = 'attachment-history-drawer';
    drawer.setAttribute('aria-label', 'Attachment history');
    drawer.innerHTML = `
      <div class="attachment-history-header">
        <div>
          <div class="attachment-history-title">Attachments</div>
          <div class="attachment-history-subtitle" id="attachmentHistorySubtitle">0 files</div>
        </div>
        <div class="attachment-history-header-actions">
          <button type="button" class="btn-icon-sm" id="attachmentHistoryRefreshBtn" title="Refresh" aria-label="Refresh attachments">&#x21BB;</button>
          <button type="button" class="btn-icon-sm" id="attachmentHistoryCloseBtn" title="Close" aria-label="Close attachments">&times;</button>
        </div>
      </div>
      <div class="attachment-history-list" id="attachmentHistoryList"></div>
    `;
    document.body.appendChild(drawer);
    drawer.querySelector('#attachmentHistoryRefreshBtn')?.addEventListener('click', () => {
      this.loadAttachmentHistory(this.activeSessionId);
    });
    drawer.querySelector('#attachmentHistoryCloseBtn')?.addEventListener('click', () => {
      this.closeAttachmentHistory();
    });
    return drawer;
  },

  async toggleAttachmentHistory() {
    if (this.attachmentHistoryDrawerOpen) {
      this.closeAttachmentHistory();
      return;
    }
    await this.openAttachmentHistory();
  },

  async openAttachmentHistory() {
    const drawer = this.ensureAttachmentHistoryDrawer();
    this.attachmentHistoryDrawerOpen = true;
    drawer.classList.add('open');
    this.updateAttachmentHistoryBadge();
    await this.loadAttachmentHistory(this.activeSessionId);
  },

  closeAttachmentHistory() {
    const drawer = document.getElementById('attachmentHistoryDrawer');
    this.attachmentHistoryDrawerOpen = false;
    drawer?.classList.remove('open');
    // Cancel any pending debounced refresh so it can't fire against a closed drawer.
    if (this._debounceTimers?.attachmentHistoryRefresh) {
      clearTimeout(this._debounceTimers.attachmentHistoryRefresh);
      this._debounceTimers.attachmentHistoryRefresh = null;
    }
    this.updateAttachmentHistoryBadge();
  },

  async loadAttachmentHistory(sessionId = this.activeSessionId) {
    const drawer = this.ensureAttachmentHistoryDrawer();
    const list = drawer.querySelector('#attachmentHistoryList');
    const subtitle = drawer.querySelector('#attachmentHistorySubtitle');
    if (!list || !subtitle) return;

    if (!sessionId) {
      this.attachmentHistoryItems = [];
      subtitle.textContent = 'No session';
      list.innerHTML = '<div class="attachment-history-empty">No active session</div>';
      this.updateAttachmentHistoryBadge(0);
      return;
    }

    list.innerHTML = '<div class="attachment-history-empty">Loading...</div>';
    try {
      const res = await fetch(`/api/sessions/${sessionId}/attachments`);
      if (!res.ok) throw new Error('Failed to load attachments');
      const result = await res.json();
      if (!result.success) throw new Error(result.error || 'Failed to load attachments');
      const items = result.data?.items || [];
      this.attachmentHistoryItems = items;
      this.attachmentHistoryCounts.set(sessionId, items.length);
      this.updateAttachmentHistoryBadge(items.length);
      this.renderAttachmentHistory(items);
    } catch (err) {
      console.error('Failed to load attachment history:', err);
      subtitle.textContent = 'Unavailable';
      list.innerHTML = `<div class="attachment-history-empty">Error: ${escapeHtml(err.message)}</div>`;
    }
  },

  renderAttachmentHistory(items = this.attachmentHistoryItems || []) {
    const drawer = this.ensureAttachmentHistoryDrawer();
    const list = drawer.querySelector('#attachmentHistoryList');
    const subtitle = drawer.querySelector('#attachmentHistorySubtitle');
    if (!list || !subtitle) return;

    subtitle.textContent = `${items.length} ${items.length === 1 ? 'file' : 'files'}`;
    if (items.length === 0) {
      list.innerHTML = `
        <div class="attachment-history-empty">
          <div class="attachment-history-empty-title">No attachments yet</div>
          <div>Show a file here by running:</div>
          <code>codeman attach /absolute/path/to/file.pptx</code>
          <div>Supports .pptx, .docx, .xlsx, .pdf, .png, .md, and .txt.</div>
        </div>
      `;
      return;
    }

    list.innerHTML = items.map((item) => this.renderAttachmentHistoryItem(item)).join('');
    list.querySelectorAll('.attachment-history-thumb-img').forEach((img) => {
      img.onerror = () => {
        img.remove();
        const fallback = img.closest('.attachment-history-thumb')?.querySelector('.attachment-history-thumb-fallback');
        fallback?.classList.add('visible');
      };
    });
    list.querySelectorAll('[data-attachment-action]').forEach((button) => {
      button.addEventListener('click', () => {
        const id = button.getAttribute('data-history-id');
        const action = button.getAttribute('data-attachment-action');
        if (!id || !action) return;
        if (action === 'preview') this.previewAttachmentHistoryItem(id);
        if (action === 'download') this.downloadAttachmentHistoryItem(id);
        if (action === 'open') this.openAttachmentHistoryItem(id);
        if (action === 'reshow') this.reshowAttachmentCard(id);
      });
    });
  },

  renderAttachmentHistoryItem(item) {
    const typeLabel = (item.extension || item.attachmentType || 'file').toUpperCase();
    const meta = [
      item.source === 'external' ? 'published' : 'workspace',
      this.formatFileSize(item.size || 0),
      item.missing ? 'missing' : '',
    ]
      .filter(Boolean)
      .join(' • ');
    const thumb =
      item.thumbnailUrl && !item.missing
        ? `<img class="attachment-history-thumb-img" src="${escapeHtml(CodemanBase.url(item.thumbnailUrl))}" alt="">`
        : '';
    const disabled = item.missing ? 'disabled aria-disabled="true"' : '';
    return `
      <div class="attachment-history-item ${item.missing ? 'missing' : ''}" data-history-item="${escapeHtml(item.id)}">
        <div class="attachment-history-thumb">
          ${thumb}
          <div class="attachment-history-thumb-fallback ${thumb ? '' : 'visible'}">${escapeHtml(typeLabel)}</div>
        </div>
        <div class="attachment-history-item-main">
          <div class="attachment-history-file-name" title="${escapeHtml(item.fileName)}">${escapeHtml(item.fileName)}</div>
          <div class="attachment-history-meta">${escapeHtml(meta)}</div>
          <div class="attachment-history-actions">
            <button type="button" data-attachment-action="preview" data-history-id="${escapeHtml(item.id)}" ${disabled}>Preview</button>
            <button type="button" data-attachment-action="download" data-history-id="${escapeHtml(item.id)}" ${disabled}>Download</button>
            <button type="button" data-attachment-action="open" data-history-id="${escapeHtml(item.id)}" ${disabled}>Open</button>
            <button type="button" data-attachment-action="reshow" data-history-id="${escapeHtml(item.id)}" ${disabled}>Card</button>
          </div>
        </div>
      </div>
    `;
  },

  getAttachmentHistoryItem(itemId) {
    return (this.attachmentHistoryItems || []).find((item) => item.id === itemId) || null;
  },

  previewAttachmentHistoryItem(itemId) {
    const item = this.getAttachmentHistoryItem(itemId);
    if (!item || item.missing) return;
    const path = item.relativePath || item.fileName;
    this.openFilePreview(path, item.sessionId, item.attachmentId || null);
    // Close the drawer so the preview window is unobstructed.
    this.closeAttachmentHistory();
  },

  openAttachmentHistoryItem(itemId) {
    const item = this.getAttachmentHistoryItem(itemId);
    if (!item || item.missing) return;
    if (item.rawUrl || item.url) {
      window.open(CodemanBase.url(item.rawUrl || item.url), '_blank');
      return;
    }
    this.openAttachmentInNewTab(item.sessionId, item.relativePath || item.fileName, item.attachmentId || null);
  },

  downloadAttachmentHistoryItem(itemId) {
    const item = this.getAttachmentHistoryItem(itemId);
    if (!item || item.missing || !item.downloadUrl) return;
    window.open(CodemanBase.url(item.downloadUrl), '_blank');
  },

  reshowAttachmentCard(itemId) {
    const item = this.getAttachmentHistoryItem(itemId);
    if (!item || item.missing) return;
    this.addAttachmentCard({
      sessionId: item.sessionId,
      relativePath: item.relativePath,
      fileName: item.fileName,
      // Use the item's own timestamp (not Date.now()) so the derived cardId is
      // stable across clicks — re-showing focuses the existing card instead of
      // stacking a duplicate.
      timestamp: item.timestamp ?? Date.now(),
      size: item.size,
      attachmentType: item.attachmentType,
      extension: item.extension,
      attachmentId: item.attachmentId,
      rawUrl: item.rawUrl,
      previewUrl: item.previewUrl,
      thumbnailUrl: item.thumbnailUrl,
    });
  },

  copyFilePreviewContent() {
    // While editing, copy the live editor buffer (not the stale preview text).
    const editTextarea = this.filePreviewEdit
      ? this.$('filePreviewBody')?.querySelector('textarea.file-preview-editor')
      : null;
    const content = editTextarea ? editTextarea.value : this.filePreviewContent;
    if (content) {
      navigator.clipboard.writeText(content).then(() => {
        this.showToast('Copied to clipboard', 'success');
      }).catch(() => {
        this.showToast('Failed to copy', 'error');
      });
    } else {
      // Media/PDF/binary previews have no text buffer. Saying so beats the
      // dead-button silence this used to be.
      this.showToast('Nothing to copy in this preview', 'info');
    }
  },

  getFileIcon(ext) {
    if (!ext) return '\uD83D\uDCC4'; // Default file

    const icons = {
      // TypeScript/JavaScript
      'ts': '\uD83D\uDCD8', 'tsx': '\uD83D\uDCD8', 'js': '\uD83D\uDCD2', 'jsx': '\uD83D\uDCD2',
      'mjs': '\uD83D\uDCD2', 'cjs': '\uD83D\uDCD2',
      // Python
      'py': '\uD83D\uDC0D', 'pyx': '\uD83D\uDC0D', 'pyw': '\uD83D\uDC0D',
      // Rust/Go/C
      'rs': '\uD83E\uDD80', 'go': '\uD83D\uDC39', 'c': '\u2699\uFE0F', 'cpp': '\u2699\uFE0F',
      'h': '\u2699\uFE0F', 'hpp': '\u2699\uFE0F',
      // Web
      'html': '\uD83C\uDF10', 'htm': '\uD83C\uDF10', 'css': '\uD83C\uDFA8', 'scss': '\uD83C\uDFA8',
      'sass': '\uD83C\uDFA8', 'less': '\uD83C\uDFA8',
      // Data
      'json': '\uD83D\uDCCB', 'yaml': '\uD83D\uDCCB', 'yml': '\uD83D\uDCCB', 'xml': '\uD83D\uDCCB',
      'toml': '\uD83D\uDCCB', 'csv': '\uD83D\uDCCB',
      // Docs
      'md': '\uD83D\uDCDD', 'markdown': '\uD83D\uDCDD', 'txt': '\uD83D\uDCDD', 'rst': '\uD83D\uDCDD',
      // Images
      'png': '\uD83D\uDDBC\uFE0F', 'jpg': '\uD83D\uDDBC\uFE0F', 'jpeg': '\uD83D\uDDBC\uFE0F',
      'gif': '\uD83D\uDDBC\uFE0F', 'svg': '\uD83D\uDDBC\uFE0F', 'webp': '\uD83D\uDDBC\uFE0F',
      'ico': '\uD83D\uDDBC\uFE0F', 'bmp': '\uD83D\uDDBC\uFE0F',
      // Video/Audio
      'mp4': '\uD83C\uDFAC', 'webm': '\uD83C\uDFAC', 'mov': '\uD83C\uDFAC',
      'mp3': '\uD83C\uDFB5', 'wav': '\uD83C\uDFB5', 'ogg': '\uD83C\uDFB5',
      // Config/Shell
      'sh': '\uD83D\uDCBB', 'bash': '\uD83D\uDCBB', 'zsh': '\uD83D\uDCBB',
      'env': '\uD83D\uDD10', 'gitignore': '\uD83D\uDEAB', 'dockerfile': '\uD83D\uDC33',
      // Lock files
      'lock': '\uD83D\uDD12',
    };

    return icons[ext.toLowerCase()] || '\uD83D\uDCC4';
  },

  formatFileSize(bytes) {
    if (bytes === undefined || bytes === null) return '';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
  },


  // ═══════════════════════════════════════════════════════════════
  // Log Viewer Windows (Floating File Streamers)
  // ═══════════════════════════════════════════════════════════════

  openLogViewerWindow(filePath, sessionId) {
    sessionId = sessionId || this.activeSessionId;
    if (!sessionId) return;

    // Create unique window ID
    const windowId = `${sessionId}-${filePath.replace(/[^a-zA-Z0-9]/g, '_')}`;

    // If window already exists, focus it
    if (this.logViewerWindows.has(windowId)) {
      const existing = this.logViewerWindows.get(windowId);
      existing.element.style.zIndex = ++this.logViewerWindowZIndex;
      return;
    }

    // Calculate position (cascade from top-left)
    const windowCount = this.logViewerWindows.size;
    const offsetX = 100 + (windowCount % 5) * 30;
    const offsetY = 100 + (windowCount % 5) * 30;

    // Get filename for title
    const fileName = filePath.split('/').pop();

    // Create window element
    const win = document.createElement('div');
    win.className = 'log-viewer-window';
    win.id = `log-viewer-window-${windowId}`;
    win.style.left = `${offsetX}px`;
    win.style.top = `${offsetY}px`;
    win.style.zIndex = ++this.logViewerWindowZIndex;

    win.innerHTML = `
      <div class="log-viewer-window-header">
        <div class="log-viewer-window-title" title="${escapeHtml(filePath)}">
          <span class="icon">📄</span>
          <span class="filename">${escapeHtml(fileName)}</span>
          <span class="status streaming">streaming</span>
        </div>
        <div class="log-viewer-window-actions">
          <button onclick="app.closeLogViewerWindow(${escapeHtml(JSON.stringify(windowId))})" title="Close">×</button>
        </div>
      </div>
      <div class="log-viewer-window-body" id="log-viewer-body-${windowId}">
        <div class="log-info">Connecting to ${escapeHtml(filePath)}...</div>
      </div>
    `;

    document.body.appendChild(win);

    // Make draggable (returns listener refs for cleanup)
    const dragListeners = this.makeWindowDraggable(win, win.querySelector('.log-viewer-window-header'));

    // Connect to SSE stream
    const eventSource = new EventSource(
      CodemanBase.url(`/api/sessions/${sessionId}/tail-file?path=${encodeURIComponent(filePath)}&lines=50`)
    );

    let connected = false;
    eventSource.onmessage = (e) => {
      const data = JSON.parse(e.data);
      const body = document.getElementById(`log-viewer-body-${windowId}`);
      if (!body) return;

      switch (data.type) {
        case 'connected':
          connected = true;
          body.innerHTML = '';
          break;
        case 'data':
          // Append data, auto-scroll
          const wasAtBottom = body.scrollTop + body.clientHeight >= body.scrollHeight - 10;
          const content = escapeHtml(data.content);
          body.innerHTML += content;
          if (wasAtBottom) {
            body.scrollTop = body.scrollHeight;
          }
          // Trim if too large
          if (body.innerHTML.length > 500000) {
            body.innerHTML = body.innerHTML.slice(-400000);
          }
          break;
        case 'end':
          this.updateLogViewerStatus(windowId, 'disconnected', 'ended');
          break;
        case 'error':
          if (!connected) eventSource.close();
          body.innerHTML += `<div class="log-error">${escapeHtml(data.error)}</div>`;
          this.updateLogViewerStatus(windowId, 'error', 'error');
          break;
      }
    };

    eventSource.onerror = () => {
      this.updateLogViewerStatus(windowId, 'disconnected', 'connection error');
    };

    // Store reference (including drag listeners for cleanup)
    this.logViewerWindows.set(windowId, {
      element: win,
      eventSource,
      filePath,
      sessionId,
      dragListeners, // Store for cleanup to prevent memory leaks
    });
  },

  updateLogViewerStatus(windowId, statusClass, statusText) {
    const statusEl = document.querySelector(`#log-viewer-window-${windowId} .status`);
    if (statusEl) {
      statusEl.className = `status ${statusClass}`;
      statusEl.textContent = statusText;
    }
  },

  closeLogViewerWindow(windowId) {
    const windowData = this.logViewerWindows.get(windowId);
    if (!windowData) return;

    // Close SSE connection
    if (windowData.eventSource) {
      windowData.eventSource.close();
    }

    // Clean up drag event listeners (both document-level and handle-level)
    if (windowData.dragListeners) {
      document.removeEventListener('mousemove', windowData.dragListeners.move);
      document.removeEventListener('mouseup', windowData.dragListeners.up);
      if (windowData.dragListeners.handle) {
        windowData.dragListeners.handle.removeEventListener('mousedown', windowData.dragListeners.handleMouseDown);
        windowData.dragListeners.handle.removeEventListener('touchstart', windowData.dragListeners.handleTouchStart);
      }
    }

    // Remove element
    windowData.element.remove();

    // Remove from map
    this.logViewerWindows.delete(windowId);
  },

  // Close all log viewer windows for a session
  closeSessionLogViewerWindows(sessionId) {
    const toClose = [];
    for (const [windowId, data] of this.logViewerWindows) {
      if (data.sessionId === sessionId) {
        toClose.push(windowId);
      }
    }
    for (const windowId of toClose) {
      this.closeLogViewerWindow(windowId);
    }
  },


  // ═══════════════════════════════════════════════════════════════
  // Image Popup Windows (Auto-popup for Screenshots)
  // ═══════════════════════════════════════════════════════════════

  /**
   * Open a popup window to display a detected image.
   * Called automatically when image:detected SSE event is received.
   */
  openImagePopup(imageEvent) {
    const { sessionId, filePath, relativePath, fileName, timestamp, size } = imageEvent;

    // Create unique window ID
    const imageId = `${sessionId}-${timestamp}`;

    // If window already exists for this image, focus it
    if (this.imagePopups.has(imageId)) {
      const existing = this.imagePopups.get(imageId);
      existing.element.style.zIndex = ++this.imagePopupZIndex;
      return;
    }

    // Cap open popups at 20 — close oldest when at limit
    const MAX_IMAGE_POPUPS = 20;
    if (this.imagePopups.size >= MAX_IMAGE_POPUPS) {
      // Map iteration order is insertion order, so first key is oldest
      const oldestId = this.imagePopups.keys().next().value;
      if (oldestId) this.closeImagePopup(oldestId);
    }

    // Calculate position (cascade from center, with offset for multiple popups)
    const windowCount = this.imagePopups.size;
    const centerX = (window.innerWidth - 600) / 2;
    const centerY = (window.innerHeight - 500) / 2;
    const offsetX = centerX + (windowCount % 5) * 30;
    const offsetY = centerY + (windowCount % 5) * 30;

    // Get session name for display
    const session = this.sessions.get(sessionId);
    const sessionName = session?.name || sessionId.substring(0, 8);

    // Format file size
    const sizeKB = (size / 1024).toFixed(1);

    // Build image URL using the existing file-raw endpoint
    // Use relativePath (path from working dir) instead of fileName (basename) for subdirectory images
    const imageUrl = CodemanBase.url(`/api/sessions/${sessionId}/file-raw?path=${encodeURIComponent(relativePath || fileName)}`);

    // Create window element
    const win = document.createElement('div');
    win.className = 'image-popup-window';
    win.id = `image-popup-${imageId}`;
    win.style.left = `${offsetX}px`;
    win.style.top = `${offsetY}px`;
    win.style.zIndex = ++this.imagePopupZIndex;

    win.innerHTML = `
      <div class="image-popup-header">
        <div class="image-popup-title" title="${escapeHtml(filePath)}">
          <span class="icon">🖼️</span>
          <span class="filename">${escapeHtml(fileName)}</span>
          <span class="session-badge">${escapeHtml(sessionName)}</span>
          <span class="size-badge">${sizeKB} KB</span>
        </div>
        <div class="image-popup-actions">
          <button onclick="app.openImageInNewTab(${escapeHtml(JSON.stringify(imageUrl))})" title="Open in new tab">↗</button>
          <button onclick="app.closeImagePopup(${escapeHtml(JSON.stringify(imageId))})" title="Close">×</button>
        </div>
      </div>
      <div class="image-popup-body">
        <img src="${imageUrl}" alt="${escapeHtml(fileName)}"
             onerror="this.parentElement.innerHTML='<div class=\\'image-error\\'>Failed to load image</div>'"
             onclick="app.openImageInNewTab(${escapeHtml(JSON.stringify(imageUrl))})" />
      </div>
    `;

    document.body.appendChild(win);

    // Make draggable
    const dragListeners = this.makeWindowDraggable(win, win.querySelector('.image-popup-header'));

    // Focus on click
    win.addEventListener('mousedown', () => {
      win.style.zIndex = ++this.imagePopupZIndex;
    });

    // Store reference
    this.imagePopups.set(imageId, {
      element: win,
      sessionId,
      filePath,
      dragListeners,
    });
  },

  /**
   * Close an image popup window.
   */
  closeImagePopup(imageId) {
    const popupData = this.imagePopups.get(imageId);
    if (!popupData) return;

    // Clean up drag event listeners (both document-level and handle-level)
    if (popupData.dragListeners) {
      document.removeEventListener('mousemove', popupData.dragListeners.move);
      document.removeEventListener('mouseup', popupData.dragListeners.up);
      if (popupData.dragListeners.touchMove) {
        document.removeEventListener('touchmove', popupData.dragListeners.touchMove);
        document.removeEventListener('touchend', popupData.dragListeners.up);
        document.removeEventListener('touchcancel', popupData.dragListeners.up);
      }
      if (popupData.dragListeners.handle) {
        popupData.dragListeners.handle.removeEventListener('mousedown', popupData.dragListeners.handleMouseDown);
        popupData.dragListeners.handle.removeEventListener('touchstart', popupData.dragListeners.handleTouchStart);
      }
    }

    // Remove element
    popupData.element.remove();

    // Remove from map
    this.imagePopups.delete(imageId);
  },

  /**
   * Open image in a new browser tab.
   */
  openImageInNewTab(url) {
    window.open(url, '_blank');
  },

  /**
   * Close all image popups for a session.
   */
  closeSessionImagePopups(sessionId) {
    const toClose = [];
    for (const [imageId, data] of this.imagePopups) {
      if (data.sessionId === sessionId) {
        toClose.push(imageId);
      }
    }
    for (const imageId of toClose) {
      this.closeImagePopup(imageId);
    }
  },


  // ═══════════════════════════════════════════════════════════════
  // Mux Sessions (in Monitor Panel)
  // ═══════════════════════════════════════════════════════════════

  async loadMuxSessions() {
    try {
      const res = await fetch('/api/mux-sessions');
      const data = await res.json();
      this.muxSessions = data.data?.sessions || [];
      this.renderMuxSessions();
    } catch (err) {
      console.error('Failed to load mux sessions:', err);
    }
  },

  killAllMuxSessions() {
    const count = this.muxSessions?.length || 0;
    if (count === 0) {
      alert('No sessions to kill');
      return;
    }

    // Show the kill all modal
    document.getElementById('killAllCount').textContent = count;
    const modal = document.getElementById('killAllModal');
    modal.classList.add('active');

    // Activate focus trap
    this.activeFocusTrap = new FocusTrap(modal);
    this.activeFocusTrap.activate();
  },

  closeKillAllModal() {
    document.getElementById('killAllModal').classList.remove('active');

    // Deactivate focus trap and restore focus
    if (this.activeFocusTrap) {
      this.activeFocusTrap.deactivate();
      this.activeFocusTrap = null;
    }
  },

  async confirmKillAll(killMux) {
    this.closeKillAllModal();

    try {
      if (killMux) {
        // Kill everything including tmux sessions
        const res = await fetch('/api/sessions', { method: 'DELETE' });
        const data = await res.json();
        if (data.success) {
          this.sessions.clear();
          this.muxSessions = [];
          this.activeSessionId = null;
          try { localStorage.removeItem('codeman-active-session'); } catch {}
          this.renderSessionTabs();
          this.renderMuxSessions();
          // Not a replay path, so the ordering hazard does not apply here — but
          // there is one way to clear this terminal and this is it, so a future
          // caller cannot copy a clear()+reset() pair out of here into one.
          this._resetTerminalForReplay();
          this.toast('All sessions and tmux killed', 'success');
        }
      } else {
        // Just remove tabs, keep mux sessions running
        this.sessions.clear();
        this.activeSessionId = null;
        try { localStorage.removeItem('codeman-active-session'); } catch {}
        this.renderSessionTabs();
        this._resetTerminalForReplay();
        this.toast('All tabs removed, tmux still running', 'info');
      }
    } catch (err) {
      console.error('Failed to kill sessions:', err);
      this.toast('Failed to kill sessions: ' + err.message, 'error');
    }
  },


  renderMuxSessions() {
    this._debouncedCall('muxSessions', this._renderMuxSessionsImmediate);
  },

  _renderMuxSessionsImmediate() {
    const body = document.getElementById('muxSessionsBody');

    if (!this.muxSessions || this.muxSessions.length === 0) {
      body.innerHTML = '<div class="monitor-empty">No mux sessions</div>';
      return;
    }

    let html = '';
    for (const muxSession of this.muxSessions) {
      const stats = muxSession.stats || { memoryMB: 0, cpuPercent: 0, childCount: 0 };

      // Look up rich session data by sessionId
      const session = this.sessions.get(muxSession.sessionId);
      const status = session ? session.status : 'unknown';
      const isWorking = session ? session.isWorking : false;

      // Status badge
      let statusLabel, statusClass;
      if (status === 'idle' && !isWorking) {
        statusLabel = 'IDLE';
        statusClass = 'status-idle';
      } else if (status === 'busy' || isWorking) {
        statusLabel = 'WORKING';
        statusClass = 'status-working';
      } else if (status === 'stopped') {
        statusLabel = 'STOPPED';
        statusClass = 'status-stopped';
      } else {
        statusLabel = status.toUpperCase();
        statusClass = '';
      }

      // Token and cost info
      const tokens = session && session.tokens ? session.tokens : null;
      const totalCost = session ? session.totalCost : 0;
      const model = session ? (session.cliModel || '') : '';
      const modelShort = model.includes('opus') ? 'opus' : model.includes('sonnet') ? 'sonnet' : model.includes('haiku') ? 'haiku' : '';

      // Ralph/Todo progress
      const todoStats = session ? session.ralphTodoStats : null;
      let todoHtml = '';
      if (todoStats && todoStats.total > 0) {
        const pct = Math.round((todoStats.completed / todoStats.total) * 100);
        todoHtml = `<span class="process-stat todo-progress">${todoStats.completed}/${todoStats.total} (${pct}%)</span>`;
      }

      // Format tokens
      let tokenHtml = '';
      if (tokens && tokens.total > 0) {
        const totalK = (tokens.total / 1000).toFixed(1);
        tokenHtml = `<span class="process-stat tokens">${totalK}k tok</span>`;
      }

      // Format cost
      let costHtml = '';
      if (totalCost > 0) {
        costHtml = `<span class="process-stat cost">$${totalCost.toFixed(2)}</span>`;
      }

      // Model badge
      let modelHtml = '';
      if (modelShort) {
        modelHtml = `<span class="monitor-model-badge ${modelShort}">${modelShort}</span>`;
      }

      const sid = escapeHtml(JSON.stringify(muxSession.sessionId));
      html += `
        <div class="process-item process-item-clickable" onclick="app.selectSession(${sid})" title="Switch to session">
          <span class="monitor-status-badge ${statusClass}">${statusLabel}</span>
          <div class="process-info">
            <div class="process-name">${modelHtml} ${escapeHtml(muxSession.name || muxSession.muxName)}</div>
            <div class="process-meta">
              ${tokenHtml}
              ${costHtml}
              ${todoHtml}
              <span class="process-stat memory">${stats.memoryMB}MB</span>
              <span class="process-stat cpu">${stats.cpuPercent}%</span>
            </div>
          </div>
          <div class="process-actions">
            <button class="btn-toolbar btn-sm btn-danger" onclick="event.stopPropagation(); app.killMuxSession(${sid})" title="Kill session">Kill</button>
          </div>
        </div>
      `;
    }

    body.innerHTML = html;
  },

  renderMonitorSubagents() {
    const body = document.getElementById('monitorSubagentsBody');
    const stats = document.getElementById('monitorSubagentStats');
    if (!body) return;

    const subagents = Array.from(this.subagents.values());
    const activeCount = subagents.filter(s => s.status === 'active' || s.status === 'idle').length;

    if (stats) {
      stats.textContent = `${subagents.length} tracked` + (activeCount > 0 ? `, ${activeCount} active` : '');
    }

    if (subagents.length === 0) {
      body.innerHTML = '<div class="monitor-empty">No background agents</div>';
      return;
    }

    let html = '';
    for (const agent of subagents) {
      const statusClass = agent.status === 'active' ? 'active' : agent.status === 'idle' ? 'idle' : 'completed';
      const modelBadge = agent.modelShort ? `<span class="model-badge ${agent.modelShort}">${agent.modelShort}</span>` : '';
      const desc = agent.description ? escapeHtml(agent.description.substring(0, 40)) : agent.agentId;

      html += `
        <div class="process-item">
          <span class="process-mode ${statusClass}">${agent.status}</span>
          <div class="process-info">
            <div class="process-name">${modelBadge} ${desc}</div>
            <div class="process-meta">
              <span>ID: ${agent.agentId}</span>
              <span>${agent.toolCallCount || 0} tools</span>
            </div>
          </div>
          <div class="process-actions">
            ${agent.status !== 'completed' ? `<button class="btn-toolbar btn-sm btn-danger" onclick="app.killSubagent(${escapeHtml(JSON.stringify(agent.agentId))})" title="Kill agent">Kill</button>` : ''}
          </div>
        </div>
      `;
    }

    body.innerHTML = html;
  },

  async killMuxSession(sessionId) {
    if (!confirm('Kill this mux session?')) return;

    try {
      // Use closeSession to properly clean up both the session tab and tmux process
      // (closeSession handles its own toast messaging)
      await this.closeSession(sessionId, true);
    } catch (err) {
      // Fallback: kill mux directly if session cleanup fails
      try { await fetch(`/api/mux-sessions/${sessionId}`, { method: 'DELETE' }); } catch (_ignored) {}
      this.showToast('Tmux session killed', 'success');
    }
    this.muxSessions = this.muxSessions.filter(s => s.sessionId !== sessionId);
    this.renderMuxSessions();
  },

  async reconcileMuxSessions() {
    try {
      const res = await fetch('/api/mux-sessions/reconcile', { method: 'POST' });
      const data = await res.json();

      if (data.data?.dead && data.data.dead.length > 0) {
        this.showToast(`Found ${data.data.dead.length} dead mux session(s)`, 'warning');
        await this.loadMuxSessions();
      } else {
        this.showToast('All mux sessions are alive', 'success');
      }
    } catch (err) {
      this.showToast('Failed to reconcile mux sessions', 'error');
    }
  },


  // ═══════════════════════════════════════════════════════════════
  // Toast
  // ═══════════════════════════════════════════════════════════════

  toggleNotifications() {
    this.notificationManager?.toggleDrawer();
  },

  // Open a Codeman window stretched across all displays (multi-monitor mode).
  // The server spawns scripts/span-codeman.sh, which launches a fresh, spanning
  // browser --app window so in-page floating panels can cross the monitor seam.
  async launchMultiMonitor() {
    try {
      const res = await fetch('/api/system/span-displays', { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        this.showToast('Opening Codeman across all displays…', 'success');
      } else {
        this.showToast(data.error || 'Could not open spanning window', 'error');
      }
    } catch (err) {
      this.showToast('Could not open spanning window: ' + (err?.message || err), 'error');
    }
  },

  // Alias for showToast
  toast(message, type = 'info') {
    return this.showToast(message, type);
  },

  /**
   * `duration` defaults to the "Toast display time" preference (3000ms unless changed in
   * Settings → Notifications) for every toast type. A message worth
   * reading rather than glancing at (e.g. "Session started on the native
   * backend — could not apply the custom endpoint: <the actual reason>")
   * passes an explicit `opts.duration: 0` at its own call site instead of
   * widening the default: this used to default every `error` toast to
   * sticky, and with no cap on `.toast-container` and no eviction, a
   * repeatedly failing path (a flapping SSE reconnect, a poll loop) stacked
   * sticky toasts off the bottom of the viewport where they could not be
   * read or dismissed. Every toast still gets an explicit close button
   * regardless of duration.
   */
  showToast(message, type = 'info', opts = {}) {
    const { duration = this.notificationManager?.getToastDurationMs?.() ?? 3000, action } = opts;
    const toast = document.createElement('div');
    toast.className = `toast toast-${type}`;

    const msgSpan = document.createElement('span');
    msgSpan.className = 'toast-message';
    msgSpan.textContent = message;
    toast.appendChild(msgSpan);

    if (action) {
      const btn = document.createElement('button');
      btn.textContent = action.label;
      btn.style.cssText = 'margin-left:12px;padding:2px 10px;background:rgba(255,255,255,0.15);border:1px solid rgba(255,255,255,0.3);border-radius:3px;color:inherit;cursor:pointer;font-size:12px';
      btn.onclick = (e) => { e.stopPropagation(); action.onClick(); toast.remove(); };
      toast.appendChild(btn);
    }

    let dismissTimer = null;
    const dismiss = () => {
      if (dismissTimer) clearTimeout(dismissTimer);
      toast.classList.remove('show');
      setTimeout(() => toast.remove(), 200);
    };

    const closeBtn = document.createElement('button');
    closeBtn.className = 'toast-close';
    closeBtn.textContent = '×';
    closeBtn.setAttribute('aria-label', 'Dismiss');
    closeBtn.onclick = (e) => { e.stopPropagation(); dismiss(); };
    toast.appendChild(closeBtn);

    this._toastStack().appendChild(toast);

    requestAnimationFrame(() => toast.classList.add('show'));

    if (duration > 0) {
      dismissTimer = setTimeout(dismiss, duration);
    }

    // Most callers ignore this — a handle exists for a long-running toast a caller needs
    // to update or dismiss itself once its own condition resolves (e.g. a "loading model"
    // toast a poll loop dismisses once the model reports ready).
    return { dismiss, setMessage: (text) => { msgSpan.textContent = text; } };
  },

  /** The fixed toast stack (`.toast-container`), created on first use and cached. */
  _toastStack() {
    if (!this._toastContainer) {
      this._toastContainer = document.querySelector('.toast-container');
      if (!this._toastContainer) {
        this._toastContainer = document.createElement('div');
        this._toastContainer.className = 'toast-container';
        document.body.appendChild(this._toastContainer);
      }
    }
    return this._toastContainer;
  },

  /**
   * A security notice (security-notices.json) as its own card in the toast stack: shield,
   * "Security notice" eyebrow, the notice's title and message, its link as the primary
   * button, a quiet Dismiss and the ×. Same container as every toast, so it never fights
   * the z-index stack. Sticky: only the user ends it.
   *
   * The notice's own text (title, message, link label) is already in the UI language, so it
   * is set with textContent and carries `data-i18n-skip`; the card's own copy ("Security
   * notice", "Dismiss", the × label) is application text and translates as usual.
   *
   * `opts.onClose(reason)` fires ONCE, and only on a user action: `'link'`, `'dismiss'` or
   * `'close'`. Never on the handle's own `dismiss()`, which does not mean the user saw it.
   *
   * @param {{id: string, title: string, message: string, label: string, url: string}} notice
   * @param {{onClose?: (reason: string) => void}} [opts]
   */
  showSecurityNotice(notice, opts = {}) {
    const card = this._noticeCard('security-notice', opts.onClose);
    const main = this._noticeEl('div', 'security-notice-main');
    main.append(this._noticeEl('div', 'security-notice-eyebrow', 'Security notice'));
    main.append(...this._noticeTextBlock(notice));
    const actions = this._noticeEl('div', 'security-notice-actions');
    const link = this._noticeLinkButton(notice, card, () => card.close('link'));
    if (link) actions.append(link);
    actions.append(this._noticeButton('security-notice-quiet', 'Dismiss', () => card.close('dismiss')));
    main.append(actions);
    card.el.append(this._noticeIcon('shield', 'security-notice-icon'), main, card.closeButton);
    card.mount();
    return { dismiss: () => card.close(null) };
  },

  /**
   * The once-per-release update toast when security notices ride INSIDE it
   * (CodemanSecurityNotices.plan in constants.js decides that; with no notice the plain
   * showToast toast is used, unchanged). Styled as the security card: the release text as
   * before (translated by the same i18n.js pattern), one warning section per notice, then
   * each notice's link button beside "See what's new".
   *
   * Sticky, since it carries a warning. `onNoticeSeen(id)` records a notice: the × records
   * every notice in the card, a notice's link records that one and closes the card. "See
   * what's new" opens the release notes and leaves the card up, because the warning in it
   * has not been answered yet.
   *
   * @param {{text: string, releaseUrl: string, notices: Array<object>, onNoticeSeen: (id: string) => void}} opts
   */
  showUpdateNotice({ text, releaseUrl, notices, onNoticeSeen }) {
    const seen = (id) => { try { onNoticeSeen?.(id); } catch (err) { console.error('[notice] onNoticeSeen failed:', err); } };
    const card = this._noticeCard('security-notice update-notice', (reason) => {
      if (reason === 'close') for (const notice of notices) seen(notice.id);
    });
    const main = this._noticeEl('div', 'security-notice-main');
    main.append(this._noticeEl('p', 'update-notice-text', text));
    const actions = this._noticeEl('div', 'security-notice-actions');
    for (const notice of notices) {
      const section = this._noticeEl('section', 'security-notice-section');
      const head = this._noticeEl('div', 'security-notice-section-head');
      head.append(this._noticeIcon('shield'), this._noticeEl('span', 'security-notice-eyebrow', 'Security notice'));
      section.append(head, ...this._noticeTextBlock(notice));
      main.append(section);
      const link = this._noticeLinkButton(notice, card, () => { seen(notice.id); card.close('link'); });
      if (link) actions.append(link);
    }
    actions.append(
      this._noticeButton(
        'security-notice-secondary',
        "See what's new",
        card.act(() => window.open(releaseUrl, '_blank', 'noopener,noreferrer'))
      )
    );
    main.append(actions);
    card.el.append(this._noticeIcon('update', 'security-notice-icon update-notice-icon'), main, card.closeButton);
    card.mount();
    return { dismiss: () => card.close(null) };
  },

  /**
   * The shell both notice cards share: role=alert, the ×, mount and a once-only close.
   * A closing card stays in the DOM for its 200 ms fade, so close() also makes it inert, and
   * `act(fn)` wraps a button's handler to do nothing once the card is closing (a double click
   * on a link used to open it twice; the × and Dismiss go through close(), already once-only).
   */
  _noticeCard(className, onUserClose) {
    const el = this._noticeEl('div', className);
    el.setAttribute('role', 'alert');
    el.setAttribute('aria-live', 'assertive');
    let closed = false;
    const close = (reason) => {
      if (closed) return;
      closed = true;
      el.inert = true;
      el.classList.remove('show');
      setTimeout(() => el.remove(), 200);
      if (reason && typeof onUserClose === 'function') {
        try { onUserClose(reason); } catch (err) { console.error('[notice] onClose failed:', err); }
      }
    };
    const closeButton = this._noticeButton('security-notice-close', '×', () => close('close'));
    closeButton.setAttribute('aria-label', 'Close');
    const mount = () => {
      this._toastStack().appendChild(el);
      requestAnimationFrame(() => el.classList.add('show'));
    };
    const act = (fn) => () => { if (!closed) fn(); };
    return { el, closeButton, close, mount, act };
  },

  /** The notice's own title (when it has one) and message: textContent, never translated. */
  _noticeTextBlock(notice) {
    const parts = [];
    if (notice.title) parts.push(this._noticeEl('div', 'security-notice-title', notice.title, true));
    parts.push(this._noticeEl('p', 'security-notice-body', notice.message, true));
    return parts;
  },

  /**
   * The notice's link as the primary button, or null when the link is not https.
   * selectSecurityNotices() already drops such a notice; the URL is checked again here, at the
   * sink, because showSecurityNotice/showUpdateNotice take any object. Opened with noopener
   * AND noreferrer: noopener alone still sends this instance's origin (a tailnet name, a tunnel
   * URL) to the linked site as the Referer.
   */
  _noticeLinkButton(notice, card, after) {
    const url = notice.url;
    if (!window.CodemanSecurityNotices?.urlOk?.(url)) return null;
    return this._noticeButton(
      'security-notice-primary',
      notice.label,
      card.act(() => { window.open(url, '_blank', 'noopener,noreferrer'); after(); }),
      true
    );
  },

  _noticeButton(className, label, onClick, untranslated = false) {
    const btn = this._noticeEl('button', className, label, untranslated);
    btn.type = 'button';
    btn.onclick = (e) => { e.stopPropagation(); onClick(); };
    return btn;
  },

  _noticeEl(tag, className, text, untranslated = false) {
    const el = document.createElement(tag);
    el.className = className;
    if (text !== undefined) el.textContent = text;
    if (untranslated) el.setAttribute('data-i18n-skip', '');
    return el;
  },

  /** Inline SVG icons (no asset): `shield` (with an exclamation) or `update` (arrow up). */
  _noticeIcon(kind, wrapperClass) {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    for (const [k, v] of Object.entries({
      viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '2',
      'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', focusable: 'false',
    })) svg.setAttribute(k, v);
    const shapes = kind === 'shield'
      ? [['path', { d: 'M12 3 4.5 6v5.2c0 4.5 3.1 8.4 7.5 9.8 4.4-1.4 7.5-5.3 7.5-9.8V6L12 3z' }], ['path', { d: 'M12 8.5v4.5' }], ['path', { d: 'M12 16.5h.01' }]]
      : [['circle', { cx: '12', cy: '12', r: '9' }], ['path', { d: 'M12 16.5v-9' }], ['path', { d: 'm8.5 11 3.5-3.5 3.5 3.5' }]];
    for (const [tag, attrs] of shapes) {
      const shape = document.createElementNS(NS, tag);
      for (const [k, v] of Object.entries(attrs)) shape.setAttribute(k, v);
      svg.appendChild(shape);
    }
    if (!wrapperClass) return svg;
    const wrap = this._noticeEl('span', wrapperClass);
    wrap.setAttribute('aria-hidden', 'true');
    wrap.appendChild(svg);
    return wrap;
  },

  /**
   * A prominent, screen-centred status banner — for the small set of messages that are
   * genuinely worth interrupting the eye for rather than living in the corner with every
   * other toast (currently: a custom-model session's "switching backends" and "loading
   * model" states, both of which can sit on screen for well over a minute and are easy to
   * mistake for nothing happening). Non-blocking (`pointer-events: none` on the wrapper,
   * restored only on the card) — an info banner is never a gate the user has to dismiss to
   * keep working. Only one is ever shown at a time (the DOM node is created once and
   * reused), which matches every current caller: each hands off to the next rather than
   * stacking.
   *
   * `opts.type` — `'info'` (default, spinner, no close button — a caller ends it itself via
   * `dismiss()`) or `'error'` (no spinner — nothing is in progress once this shows — with a
   * close button, since a sticky error the user cannot dismiss would just sit there). The
   * DOM is rebuilt fresh each call rather than patched, since which children exist differs
   * by type; `setMessage` still only ever touches the text node afterwards.
   *
   * `opts.onCancel` — when given (any type, but in practice only 'info': an 'error' banner
   * already has its own close button), renders a "Cancel" button that calls it on click.
   * The callback owns everything that follows (dismissing the banner, stopping whatever
   * loop this was showing progress for, closing a session it was for) — this helper only
   * renders the button and wires the click, the same "caller decides what cancel means"
   * split as `_confirmModelSwap`'s promise-resolving buttons.
   */
  _showCenterStatus(message, opts = {}) {
    const { type = 'info', onCancel } = opts;
    let el = document.getElementById('customModelCenterStatus');
    if (!el) {
      el = document.createElement('div');
      el.id = 'customModelCenterStatus';
      document.body.appendChild(el);
    }
    // A pending hide from a PREVIOUS dismiss() (e.g. switchingToast.dismiss() right
    // before this same-origin call reopens the banner within its 200ms fade) must
    // never fire against the node this call is about to show — clear it before
    // reusing the shared DOM node, or the old timer hides the fresh banner ~200ms in.
    if (el._hideTimer) {
      clearTimeout(el._hideTimer);
      el._hideTimer = null;
    }
    el.className = `center-status-banner center-status-${type}`;
    el.innerHTML = '';
    const dismiss = () => {
      el.classList.remove('show');
      el._hideTimer = setTimeout(() => {
        el.hidden = true;
        el._hideTimer = null;
      }, 200);
    };
    if (type !== 'error') {
      const spinner = document.createElement('span');
      spinner.className = 'center-status-spinner';
      spinner.setAttribute('aria-hidden', 'true');
      el.appendChild(spinner);
    }
    const text = document.createElement('span');
    text.className = 'center-status-text';
    text.textContent = message;
    el.appendChild(text);
    if (type === 'error') {
      const closeBtn = document.createElement('button');
      closeBtn.className = 'center-status-close';
      closeBtn.textContent = '×';
      closeBtn.setAttribute('aria-label', 'Dismiss');
      closeBtn.onclick = (e) => {
        e.stopPropagation();
        dismiss();
      };
      el.appendChild(closeBtn);
    } else if (onCancel) {
      const cancelBtn = document.createElement('button');
      cancelBtn.className = 'center-status-cancel';
      cancelBtn.textContent = 'Cancel';
      cancelBtn.onclick = (e) => {
        e.stopPropagation();
        onCancel();
      };
      el.appendChild(cancelBtn);
    }
    el.hidden = false;
    requestAnimationFrame(() => el.classList.add('show'));
    return {
      dismiss,
      setMessage: (next) => {
        const t = el.querySelector('.center-status-text');
        if (t) t.textContent = next;
      },
    };
  },


  // ═══════════════════════════════════════════════════════════════
  // System Stats
  // ═══════════════════════════════════════════════════════════════

  startSystemStatsPolling() {
    // Clear any existing interval to prevent duplicates
    this.stopSystemStatsPolling();

    // Initial fetch
    this.fetchSystemStats();

    // Poll every 2 seconds
    this.systemStatsInterval = setInterval(() => {
      this.fetchSystemStats();
    }, 2000);
  },

  stopSystemStatsPolling() {
    if (this.systemStatsInterval) {
      clearInterval(this.systemStatsInterval);
      this.systemStatsInterval = null;
    }
  },

  async fetchSystemStats() {
    // Skip polling when system stats display is hidden
    const statsEl = document.getElementById('headerSystemStats');
    if (!statsEl || statsEl.style.display === 'none') return;
    // One request at a time: the poll fires every 2 s, and a slow answer (a cold WSL sampler, a hung
    // server) must not pile up requests behind it.
    if (this._systemStatsPending) return;
    this._systemStatsPending = true;

    try {
      // Opt-in readings are only requested while their header setting is on (default off).
      const settings = this.loadAppSettingsFromStorage?.() ?? {};
      const wanted = ['gpu', settings.showGpuStats, 'cpumhz', settings.showCpuMhz];
      const query = [];
      for (let i = 0; i < wanted.length; i += 2) if (wanted[i + 1] === true) query.push(`${wanted[i]}=1`);
      const res = await fetch('/api/system/stats' + (query.length ? '?' + query.join('&') : ''), {
        signal:
          typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
            ? AbortSignal.timeout(8000)
            : undefined,
      });
      const stats = await res.json();
      this.updateSystemStatsDisplay(stats.data);
    } catch (err) {
      // Silently fail - system stats are not critical
    } finally {
      this._systemStatsPending = false;
    }
  },

  updateSystemStatsDisplay(stats) {
    const cpuEl = this.$('statCpu');
    const cpuBar = this.$('statCpuBar');
    const memEl = this.$('statMem');
    const memBar = this.$('statMemBar');

    if (cpuEl && cpuBar) {
      cpuEl.textContent = `${stats.cpu}%`;
      cpuBar.style.width = `${Math.min(100, stats.cpu)}%`;

      // Color classes based on usage
      cpuBar.classList.remove('medium', 'high');
      cpuEl.classList.remove('high');
      if (stats.cpu > 80) {
        cpuBar.classList.add('high');
        cpuEl.classList.add('high');
      } else if (stats.cpu > 50) {
        cpuBar.classList.add('medium');
      }
    }

    // Rings for the Compact header style, kept current in every style (two
    // style writes a poll) so switching styles never shows an empty ring.
    this._setStatRing('statCpuRing', stats.cpu);
    this._setStatRing('statMemRing', stats.memory?.percent);

    if (memEl && memBar) {
      const memGB = (stats.memory.usedMB / 1024).toFixed(1);
      memEl.textContent = `${memGB}G`;
      memBar.style.width = `${Math.min(100, stats.memory.percent)}%`;

      // Color classes based on usage
      memBar.classList.remove('medium', 'high');
      memEl.classList.remove('high');
      if (stats.memory.percent > 80) {
        memBar.classList.add('high');
        memEl.classList.add('high');
      } else if (stats.memory.percent > 50) {
        memBar.classList.add('medium');
      }
    }

    // After the MEM block, so nothing in the optional readings can stop MEM updating.
    this._updateHostSensors(stats);
  },

  /**
   * The opt-in readings after CPU and MEM: GPU load, GPU memory and GPU clock (the GPU Stats setting) and the CPU clock. An item
   * shows only while its setting is on AND the host reported it, so a machine without a readable GPU just
   * has nothing extra in the header.
   */
  _updateHostSensors(stats) {
    const settings = this.loadAppSettingsFromStorage?.() ?? {};
    const show = (id, visible) => {
      const el = this.$(id);
      if (el) el.hidden = !visible;
    };
    const fill = (valueId, ringId, barId, percent, text) => {
      const value = this.$(valueId);
      if (value) {
        value.textContent = text;
        value.classList.toggle('high', percent > 80);
      }
      this._setStatRing(ringId, percent);
      const bar = this.$(barId);
      if (bar) bar.style.width = `${Math.min(100, percent)}%`;
    };
    const gpu = settings.showGpuStats === true ? stats.gpu : undefined;
    show('statGpuItem', Boolean(gpu));
    if (gpu) fill('statGpu', 'statGpuRing', 'statGpuBar', gpu.percent, `${gpu.percent}%`);
    // Graphics memory: the amount in use whenever it is known, with a ring only when the total is too (an
    // integrated GPU under WSL, where Windows reports usage but the share of RAM is a guess, may have none).
    show('statVramItem', Boolean(gpu && gpu.memUsedMB !== undefined));
    if (gpu && gpu.memUsedMB !== undefined) {
      const used = `${(gpu.memUsedMB / 1024).toFixed(1)}G`;
      const ring = this.$('statVramRing');
      // Ringless, the Compact style's rings-only step hides the whole item (styles.css) instead of an empty one.
      this.$('statVramItem')?.classList.toggle('stat-item--ringless', gpu.memPercent === undefined);
      if (gpu.memPercent !== undefined) {
        fill('statVram', 'statVramRing', 'statVramBar', gpu.memPercent, used);
        if (ring) ring.style.display = '';
      } else {
        const vram = this.$('statVram');
        if (vram) vram.textContent = used;
        if (ring) ring.style.display = 'none';
      }
    }
    // The GPU clock is a third GPU Stats item (the host may not report one: Windows has none for Intel).
    show('statGpuMhzItem', Boolean(gpu && gpu.mhz !== undefined));
    const gpuMhzEl = gpu && gpu.mhz !== undefined ? this.$('statGpuMhz') : null;
    if (gpuMhzEl) gpuMhzEl.textContent = `${gpu.mhz} MHz`;
    const cpuMhz = settings.showCpuMhz === true && stats.cpuMhz !== undefined ? stats.cpuMhz : undefined;
    show('statCpuMhzItem', cpuMhz !== undefined);
    const cpuMhzEl = cpuMhz !== undefined ? this.$('statCpuMhz') : null;
    if (cpuMhzEl) cpuMhzEl.textContent = `${cpuMhz} MHz`;
  },

  /**
   * Fill one stat ring (Compact header style) to `percent`, clamped to 0-100,
   * and flag it `high` above 80%, the same threshold at which the value next
   * to it turns red.
   */
  _setStatRing(id, percent) {
    const ring = this.$(id);
    if (!ring) return;
    const value = Number(percent);
    const fill = Number.isFinite(value) ? Math.round(Math.min(100, Math.max(0, value))) : 0;
    ring.style.setProperty('--pu', String(fill));
    ring.classList.toggle('high', fill > 80);
  },

  // ─── Clipboard ──────────────────────────────────────────────────────────────

  async _onClipboardWrite(data) {
    const text = data?.text;
    if (typeof text !== 'string') return;
    try {
      await navigator.clipboard.writeText(text);
      this.showToast(`Copied to clipboard (${text.length} chars)`, 'success');
    } catch {
      this._showClipboardFallback(text);
    }
  },

  _showClipboardFallback(text) {
    const overlay = document.createElement('div');
    overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.6);z-index:10000;display:flex;align-items:center;justify-content:center';

    const modal = document.createElement('div');
    modal.style.cssText = 'background:#1e1e2e;border:1px solid #444;border-radius:8px;padding:16px;max-width:600px;width:90%;max-height:60vh;display:flex;flex-direction:column;gap:12px';

    const header = document.createElement('div');
    header.style.cssText = 'display:flex;justify-content:space-between;align-items:center';
    const title = document.createElement('span');
    title.style.cssText = 'color:#cdd6f4;font-weight:600';
    title.textContent = 'Clipboard (browser blocked auto-copy)';
    const closeBtn = document.createElement('button');
    closeBtn.style.cssText = 'background:none;border:none;color:#cdd6f4;font-size:18px;cursor:pointer';
    closeBtn.textContent = '\u00d7';
    header.appendChild(title);
    header.appendChild(closeBtn);

    const textarea = document.createElement('textarea');
    textarea.readOnly = true;
    textarea.style.cssText = 'background:#181825;color:#cdd6f4;border:1px solid #555;border-radius:4px;padding:8px;font-family:monospace;font-size:13px;resize:none;height:200px;width:100%';
    textarea.value = text;

    const copyBtn = document.createElement('button');
    copyBtn.style.cssText = 'background:#89b4fa;color:#1e1e2e;border:none;border-radius:4px;padding:8px 16px;cursor:pointer;font-weight:600';
    copyBtn.textContent = 'Copy to Clipboard';

    modal.appendChild(header);
    modal.appendChild(textarea);
    modal.appendChild(copyBtn);
    overlay.appendChild(modal);
    document.body.appendChild(overlay);

    copyBtn.onclick = async () => {
      try {
        await navigator.clipboard.writeText(text);
        this.showToast('Copied to clipboard', 'success');
        overlay.remove();
      } catch {
        textarea.select();
        document.execCommand('copy');
        this.showToast('Copied (fallback)', 'success');
        overlay.remove();
      }
    };

    const close = () => overlay.remove();
    closeBtn.onclick = close;
    overlay.onclick = (e) => { if (e.target === overlay) close(); };
  },
});
