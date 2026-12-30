/**
 * @fileoverview Mobile keyboard accessory bar and modal focus trap.
 *
 * Defines three exports:
 *
 * - KeyboardAccessoryBar (singleton object) — Quick action buttons shown above the virtual
 *   keyboard on mobile: arrow up/down, /init, Tab, Compose, Esc, and dismiss (the extended
 *   bar adds /clear, /compact, Shift+Tab and more). Shift+Left/Right ship in both agent
 *   layouts but are revealed only on Codex sessions (`codex-enabled` marker class on the
 *   bar, synced on every session switch), since they are Codex bindings. Alt+M follows
 *   the same bar-level marker-class pattern (`antigravity-enabled`) for Antigravity
 *   sessions, where it triggers alternate submit (send immediately / queue). Tab flushes any locally-buffered
 *   prompt text to the PTY before sending \t, so completion applies to what was typed.
 *   Agent bars expose a Compose dialog with an autocorrect-aware multiline textarea,
 *   per-session in-memory drafts and image attach. Shell bars keep the direct Paste
 *   dialog because shell input is not an agent prompt.
 *   Destructive actions (/clear, /compact, extended bar only) require double-tap confirmation (2s amber state).
 *   Commands are sent as text + Enter separately for Ink compatibility.
 *   Only initializes on touch devices (MobileDetection.isTouchDevice guard).
 *   SHELL sessions get their own layout automatically (issue #262): Ctrl, Esc, Tab,
 *   four arrows, paste, dismiss. Ctrl is a ONE-SHOT modifier: arm it, type a
 *   character on the system keyboard, and terminal-ui.js's onData hook swaps the
 *   character for its control byte (ctrlByteFor) and disarms. That is what makes
 *   Ctrl+C/D/Z/R/L/A/E/W/U/K reachable without a button per chord. It resets on
 *   use, on a second tap, on any other accessory key, on a session switch
 *   (refreshForActiveSession) and when the keyboard is dismissed (hide).
 * - PathPicker (singleton object) — Lazy server-side file/folder browser shared
 *   by Link Existing and the extended mobile keyboard bar.
 *
 * - FocusTrap (class) — Traps Tab/Shift+Tab keyboard focus within a modal element.
 *   Saves and restores previously focused element on deactivate. Used by the modal dialogs.
 *   A dialog opened by a mouse press goes back to the field the user was typing in when
 *   the press began (FocusTrap.focusToReturn), not to the pressed control.
 *
 * @globals {object} KeyboardAccessoryBar
 * @globals {object} PathPicker
 * @globals {class} FocusTrap
 *
 * @dependency mobile-handlers.js (MobileDetection.isTouchDevice)
 * @dependency app.js (uses global `app` for _enqueueInput, _sendInputAsync, _prepareExternalInput, activeSessionId, terminal)
 * @loadorder 5 of 15 — loaded after notification-manager.js, before app.js
 */

// Codeman — Keyboard accessory bar and focus trap for modals
// Loaded after mobile-handlers.js, before app.js

// ═══════════════════════════════════════════════════════════════
// Shared Filesystem Path Picker
// ═══════════════════════════════════════════════════════════════

// Per-device, and deliberately its own key rather than a shared "show hidden"
// preference with the File Viewer: that tree is confined to one workspace, while
// the picker browses Home and every configured root, so wanting dotfiles in a
// project does not imply wanting them in ~.
const PATH_PICKER_SHOW_HIDDEN_KEY = 'codeman:pathPickerShowHidden';
// Per-device like the hidden toggle: how you scan a folder is a habit of the
// hand, not of the workspace.
const PATH_PICKER_SORT_KEY = 'codeman:pathPickerSort';
const PATH_PICKER_SORT_MODES = [
  { value: 'name-asc', label: 'Name A→Z' },
  { value: 'name-desc', label: 'Name Z→A' },
  { value: 'mtime-desc', label: 'Newest first' },
  { value: 'mtime-asc', label: 'Oldest first' },
];
const PATH_PICKER_DEFAULT_SORT = 'name-asc';

const PathPicker = {
  overlay: null,
  _options: null,
  _selectedPath: '',
  _currentPath: '',
  _entries: [],
  _truncated: false,
  _previousFocus: null,
  _keydownHandler: null,
  _loadSequence: 0,
  _previewOverlay: null,
  _previewRequestSequence: 0,
  _previewPreviousFocus: null,
  _previewImageCleanup: null,
  _previewImageZoom: null,
  _showHidden: false,
  _sortMode: PATH_PICKER_DEFAULT_SORT,

  /**
   * Open the lazy filesystem browser.
   * @param {{sessionId?: string, initialPath?: string, directoriesOnly?: boolean,
   *   allowNewFolder?: boolean, title?: string, onSelect: (path: string) => void}} options
   */
  open(options) {
    this.close(false);
    this._options = options;
    this._selectedPath = '';
    this._currentPath = '';
    this._entries = [];
    this._showHidden = this._loadShowHidden();
    this._sortMode = this._loadSortMode();
    this._previousFocus = document.activeElement;
    this._previousFocus?.blur?.();

    const overlay = document.createElement('div');
    overlay.className = 'path-picker-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', options.title || 'Select a path');
    overlay.innerHTML = `
      <div class="path-picker-dialog">
        <div class="path-picker-header">
          <strong class="path-picker-title"></strong>
          <button type="button" class="path-picker-close" aria-label="Close">&times;</button>
        </div>
        <div class="path-picker-roots-row">
          <label for="pathPickerRoot">Location</label>
          <select id="pathPickerRoot" class="path-picker-roots"></select>
        </div>
        <div class="path-picker-nav">
          <button type="button" class="path-picker-up" title="Parent folder" aria-label="Parent folder">&#x2191;</button>
          <form class="path-picker-jump" title="Current folder — edit and press Enter to jump">
            <input type="text" class="path-picker-current" aria-label="Current folder path" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" enterkeyhint="go">
            <button type="submit" class="path-picker-go" title="Go to this path" aria-label="Go to this path">Go</button>
          </form>
          <button type="button" class="path-picker-newfolder" title="New folder" aria-label="New folder" hidden>+&#x1F4C1;</button>
          <button type="button" class="path-picker-hidden" title="Show hidden files and folders" aria-label="Show hidden files and folders" aria-pressed="false">.*</button>
          <button type="button" class="path-picker-refresh" title="Refresh" aria-label="Refresh">&#x21BB;</button>
        </div>
        <form class="path-picker-newfolder-form" hidden>
          <input type="text" class="path-picker-newfolder-name" aria-label="New folder name" placeholder="New folder name" maxlength="255" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" enterkeyhint="done">
          <button type="submit" class="path-picker-newfolder-create">Create</button>
          <button type="button" class="path-picker-newfolder-cancel">Cancel</button>
        </form>
        <div class="path-picker-toolbar">
          <div class="path-picker-status" aria-live="polite">Loading...</div>
          <label class="path-picker-sort-label">Sort
            <select class="path-picker-sort" aria-label="Sort entries"></select>
          </label>
        </div>
        <div class="path-picker-list" role="listbox"></div>
        <div class="path-picker-selection">
          <span class="path-picker-selection-label">Selected</span>
          <span class="path-picker-selection-value">None</span>
        </div>
        <div class="path-picker-actions">
          <button type="button" class="path-picker-current-select">Select Current Folder</button>
          <span class="path-picker-action-spacer"></span>
          <button type="button" class="path-picker-cancel">Cancel</button>
          <button type="button" class="path-picker-confirm" disabled>Select</button>
        </div>
      </div>`;

    this.overlay = overlay;
    overlay.querySelector('.path-picker-title').textContent = options.title || 'Select a Path';
    overlay.querySelector('.path-picker-close').addEventListener('click', () => this.close(true));
    overlay.querySelector('.path-picker-cancel').addEventListener('click', () => this.close(true));
    overlay.querySelector('.path-picker-confirm').addEventListener('click', () => this.confirm());
    overlay.querySelector('.path-picker-current-select').addEventListener('click', () => {
      if (this._currentPath) this.select(this._currentPath);
    });
    overlay.querySelector('.path-picker-refresh').addEventListener('click', () => this.load(this._currentPath));
    overlay.querySelector('.path-picker-hidden').addEventListener('click', () => this.toggleHidden());
    this._syncHiddenButton();
    this._wireNewFolder(overlay, !!options.allowNewFolder);
    // Typing a path is the fast way there. The listing is loaded ONLY on Enter/Go,
    // never on each keystroke: a half-typed path is a 404 the server has to
    // answer for nothing, and jumping mid-edit would yank the field around.
    overlay.querySelector('.path-picker-jump').addEventListener('submit', (event) => {
      event.preventDefault();
      this.jumpTo(overlay.querySelector('.path-picker-current').value);
    });
    const sortSelect = overlay.querySelector('.path-picker-sort');
    for (const mode of PATH_PICKER_SORT_MODES) {
      const option = document.createElement('option');
      option.value = mode.value;
      option.textContent = mode.label;
      sortSelect.appendChild(option);
    }
    sortSelect.value = this._sortMode;
    sortSelect.addEventListener('change', (event) => this.setSortMode(event.target.value));
    overlay.querySelector('.path-picker-up').addEventListener('click', () => {
      const parent = overlay.querySelector('.path-picker-up').dataset.parent;
      if (parent) this.load(parent);
    });
    overlay.querySelector('.path-picker-roots').addEventListener('change', (event) => this.load(event.target.value));
    overlay.addEventListener('click', (event) => {
      if (event.target === overlay) this.close(true);
    });
    this._keydownHandler = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        if (this._previewOverlay) this.closePreview(true);
        else this.close(true);
      }
    };
    document.addEventListener('keydown', this._keydownHandler);
    document.body.appendChild(overlay);
    this.load(options.initialPath || '');
  },

  /**
   * "New folder": opt-in per caller (`allowNewFolder`), so a picker that browses somewhere the host
   * filesystem route cannot create in (the container-workdir picker) never shows it. The folder is made
   * inside the folder being viewed and is selected once it exists.
   */
  _wireNewFolder(overlay, enabled) {
    const button = overlay.querySelector('.path-picker-newfolder');
    const form = overlay.querySelector('.path-picker-newfolder-form');
    const input = overlay.querySelector('.path-picker-newfolder-name');
    if (!enabled) return;
    button.hidden = false;
    const close = () => {
      form.hidden = true;
      input.value = '';
    };
    button.addEventListener('click', () => {
      form.hidden = !form.hidden;
      if (!form.hidden) input.focus();
    });
    overlay.querySelector('.path-picker-newfolder-cancel').addEventListener('click', close);
    input.addEventListener('keydown', (event) => {
      // Escape closes the form first; the document handler would close the whole picker.
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      close();
    });
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const name = input.value.trim();
      if (!name || !this._currentPath) return;
      const status = overlay.querySelector('.path-picker-status');
      const create = overlay.querySelector('.path-picker-newfolder-create');
      const parent = this._currentPath;
      // One request at a time: a double tap would send a second one whose 409 shows after the first succeeded.
      create.disabled = true;
      try {
        const res = await fetch('/api/filesystem/mkdir', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            path: parent,
            name,
            sessionId: this._options?.sessionId || undefined,
            showHidden: this._showHidden ? 'true' : undefined,
          }),
        });
        const result = await res.json();
        if (!result?.success) throw new Error(result?.error || 'Could not create the folder');
        if (!this.overlay) return;
        close();
        await this.load(parent);
        // The listing may have moved on while the request ran; only select it if it is still on screen.
        if (this._currentPath === parent) this.select(result.data.path);
      } catch (error) {
        if (!this.overlay) return;
        status.textContent = error.message || 'Could not create the folder';
        status.classList.add('error');
      } finally {
        create.disabled = false;
      }
    });
  },

  _loadShowHidden() {
    try {
      return localStorage.getItem(PATH_PICKER_SHOW_HIDDEN_KEY) === '1';
    } catch {
      return false;
    }
  },

  _syncHiddenButton() {
    const btn = this.overlay?.querySelector('.path-picker-hidden');
    if (!btn) return;
    const label = this._showHidden ? 'Hide hidden files and folders' : 'Show hidden files and folders';
    btn.classList.toggle('active', this._showHidden);
    btn.setAttribute('aria-pressed', this._showHidden ? 'true' : 'false');
    btn.setAttribute('title', label);
    btn.setAttribute('aria-label', label);
  },

  toggleHidden() {
    if (!this.overlay) return;
    this._showHidden = !this._showHidden;
    try {
      localStorage.setItem(PATH_PICKER_SHOW_HIDDEN_KEY, this._showHidden ? '1' : '0');
    } catch {}
    this._syncHiddenButton();
    // Reload where we are rather than resetting to the root. Turning the toggle
    // OFF inside a hidden folder makes the current path unbrowsable again; the
    // server answers 403 and load()'s catch falls back to the default root,
    // which is the only place left to stand.
    this.load(this._currentPath || '');
  },

  _loadSortMode() {
    try {
      const stored = localStorage.getItem(PATH_PICKER_SORT_KEY);
      return PATH_PICKER_SORT_MODES.some((mode) => mode.value === stored) ? stored : PATH_PICKER_DEFAULT_SORT;
    } catch {
      return PATH_PICKER_DEFAULT_SORT;
    }
  },

  setSortMode(mode) {
    if (!PATH_PICKER_SORT_MODES.some((candidate) => candidate.value === mode)) return;
    this._sortMode = mode;
    try {
      localStorage.setItem(PATH_PICKER_SORT_KEY, mode);
    } catch {}
    const select = this.overlay?.querySelector('.path-picker-sort');
    if (select && select.value !== mode) select.value = mode;
    // Re-order what is already on screen; no round trip, no lost selection.
    if (this.overlay) this.renderEntries();
  },

  /**
   * Order entries for display. Folders always come first, whatever the mode:
   * a date sort is for finding the file you just made, and the folders are the
   * way past it, not the thing being looked for. An entry without an mtime (an
   * older server, the in-container source) sorts after every dated one and then
   * by name, so a listing never degrades into an unstable order.
   *
   * ⚠️ This re-orders the listing the SERVER returned, and the server cuts at
   * FILESYSTEM_PICKER_ENTRY_LIMIT (500) after sorting by name. So in a folder past
   * that limit, "Newest first" is the newest of the first 500 BY NAME, not the newest
   * in the folder, which is the one case this sort exists for. The status line says
   * "(first 500 by name)" rather than "(first 500)" so the cut is legible; ordering
   * before the cut would have to happen server-side, and would cost a stat on every
   * entry in the directory rather than on the 500 that are returned.
   */
  _sortEntries(entries) {
    const [key, direction] = this._sortMode.split('-');
    const sign = direction === 'desc' ? -1 : 1;
    const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
    return entries.slice().sort((a, b) => {
      if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
      if (key === 'mtime') {
        const aTime = typeof a.mtimeMs === 'number' ? a.mtimeMs : null;
        const bTime = typeof b.mtimeMs === 'number' ? b.mtimeMs : null;
        if (aTime !== null && bTime !== null && aTime !== bTime) return sign * (aTime - bTime);
        if (aTime === null && bTime !== null) return 1;
        if (aTime !== null && bTime === null) return -1;
        return byName(a, b);
      }
      return sign * byName(a, b);
    });
  },

  /** Compact modified-time label: time of day today, month-day this year, else the date. */
  _formatModified(mtimeMs) {
    if (typeof mtimeMs !== 'number' || !Number.isFinite(mtimeMs)) return '';
    const date = new Date(mtimeMs);
    if (Number.isNaN(date.getTime())) return '';
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    if (date.toDateString() === now.toDateString()) return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
    if (date.getFullYear() === now.getFullYear()) return `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  },

  /**
   * Go to a path the user typed. A file path lands in its folder with the
   * file selected, so pasting a full path from a log or a message is one Enter
   * away from Select. A path that does not resolve lands in its parent folder
   * when that exists (the closest place to stand) and otherwise keeps the
   * current listing, and says so either way — unlike a stale initialPath, a
   * typo is not a reason to throw the user back to the root.
   */
  jumpTo(rawPath) {
    const path = String(rawPath || '').trim();
    if (!path) return;
    this.load(path, { typed: true });
  },

  async load(path, options = {}) {
    if (!this.overlay || !this._options) return;
    const loadSequence = ++this._loadSequence;
    const list = this.overlay.querySelector('.path-picker-list');
    const status = this.overlay.querySelector('.path-picker-status');
    const typed = !!options.typed;
    if (!typed) list.replaceChildren();
    status.classList.remove('error');
    status.textContent = 'Loading...';

    const params = new URLSearchParams();
    if (path) params.set('path', path);
    if (this._options.sessionId) params.set('sessionId', this._options.sessionId);
    if (this._showHidden) params.set('showHidden', 'true');
    try {
      // A caller may supply its own source (the container-workdir picker browses
      // INSIDE a container, which the host filesystem endpoint cannot answer).
      // It returns the same shape, so everything below is unchanged.
      const result = this._options.fetchListing
        ? await this._options.fetchListing(path)
        : await (await fetch(`/api/filesystem/browse?${params.toString()}`)).json();
      if (!result?.success) throw new Error(result?.error || 'Failed to browse this folder');
      if (!this.overlay || loadSequence !== this._loadSequence) return;
      this.render(result.data);
      if (options.selectIfListed) {
        // Landed in the typed path's folder: select the entry if it is there
        // (a file path), otherwise say what the server said about the full
        // path — the listing is still the closest place to stand.
        if (this._entries.some((entry) => entry.path === options.selectIfListed)) {
          this.select(options.selectIfListed);
        } else {
          status.textContent = options.failMessage || 'Path not found';
          status.classList.add('error');
        }
      }
    } catch (error) {
      if (!this.overlay || loadSequence !== this._loadSequence) return;
      const message = error.message || 'Failed to browse this folder';
      if (typed) {
        // The browse endpoint answers a FILE path with "not found" (it resolves
        // folders only), so one retry lands in the parent folder and selects
        // the entry from the listing. Only one level: a typo two segments up
        // is an error, not a reason to climb to the root.
        const slash = path.lastIndexOf('/');
        if (slash > 0 && !options.selectIfListed) {
          this.load(path.slice(0, slash), { typed: true, selectIfListed: path, failMessage: message });
          return;
        }
        this.renderEntries();
        status.textContent = options.failMessage || message;
        status.classList.add('error');
        return;
      }
      if (path) {
        this.load('');
        return;
      }
      status.textContent = message;
      status.classList.add('error');
    }
  },

  render(data) {
    const rootSelect = this.overlay.querySelector('.path-picker-roots');
    rootSelect.replaceChildren();
    for (const root of data.roots) {
      const option = document.createElement('option');
      option.value = root.path;
      option.textContent = `${root.label} — ${root.path}`;
      option.selected = data.path === root.path || data.root === root.path;
      rootSelect.appendChild(option);
    }

    this._currentPath = data.path;
    this.overlay.querySelector('.path-picker-current').value = data.path;
    const up = this.overlay.querySelector('.path-picker-up');
    up.dataset.parent = data.parent || '';
    up.disabled = !data.parent;
    this._entries = Array.isArray(data.entries) ? data.entries : [];
    this._truncated = !!data.truncated;
    this.renderEntries();
  },

  /** (Re)build the list from the last listing in the current sort order. */
  renderEntries() {
    if (!this.overlay) return;
    const entries = this._sortEntries(this._entries);
    const status = this.overlay.querySelector('.path-picker-status');
    status.classList.remove('error');
    status.textContent = entries.length === 0
      ? 'This folder is empty'
      : `${entries.length} item${entries.length === 1 ? '' : 's'}${this._truncated ? ' (first 500 by name)' : ''}`;

    const list = this.overlay.querySelector('.path-picker-list');
    list.replaceChildren();
    for (const entry of entries) {
      const row = document.createElement('div');
      row.className = 'path-picker-item';
      if (entry.type === 'file' && this._options.directoriesOnly && !entry.previewKind) {
        row.classList.add('not-selectable');
      }
      row.dataset.path = entry.path;
      row.dataset.type = entry.type;
      row.setAttribute('role', 'option');

      const open = document.createElement('button');
      open.type = 'button';
      open.className = 'path-picker-item-main';
      const icon = document.createElement('span');
      icon.className = 'path-picker-item-icon';
      icon.textContent = entry.type === 'directory' ? '\uD83D\uDCC1' : '\uD83D\uDCC4';
      const name = document.createElement('span');
      name.className = 'path-picker-item-name';
      name.textContent = entry.name;
      open.append(icon, name);
      const modified = this._formatModified(entry.mtimeMs);
      if (modified) {
        const meta = document.createElement('span');
        meta.className = 'path-picker-item-meta';
        meta.textContent = modified;
        meta.title = new Date(entry.mtimeMs).toLocaleString();
        open.appendChild(meta);
      }
      if (entry.symlink) {
        const link = document.createElement('span');
        link.className = 'path-picker-item-link';
        link.textContent = '\u2197';
        open.appendChild(link);
      }
      if (entry.type === 'directory') {
        const chevron = document.createElement('span');
        chevron.className = 'path-picker-item-chevron';
        chevron.textContent = '\u203A';
        open.appendChild(chevron);
        open.addEventListener('click', () => this.load(entry.path));
      } else if (entry.previewKind) {
        const preview = document.createElement('span');
        preview.className = 'path-picker-item-preview';
        preview.textContent = '\uD83D\uDC41';
        open.appendChild(preview);
        open.title = `Preview ${entry.name}`;
        open.setAttribute('aria-label', `Preview ${entry.name}`);
        open.addEventListener('click', () => this.openPreview(entry));
      } else if (!this._options.directoriesOnly) {
        open.addEventListener('click', () => this.select(entry.path));
      } else {
        open.disabled = true;
      }
      row.appendChild(open);

      if (entry.type === 'directory' || !this._options.directoriesOnly) {
        const choose = document.createElement('button');
        choose.type = 'button';
        choose.className = 'path-picker-item-select';
        choose.textContent = 'Choose';
        choose.addEventListener('click', () => this.select(entry.path));
        row.appendChild(choose);
      }
      list.appendChild(row);
    }
  },

  select(path) {
    if (!this.overlay) return;
    this._selectedPath = path;
    this.overlay.querySelector('.path-picker-selection-value').textContent = path;
    this.overlay.querySelector('.path-picker-confirm').disabled = false;
    this.overlay.querySelectorAll('.path-picker-item').forEach((row) => {
      const selected = row.dataset.path === path;
      row.classList.toggle('selected', selected);
      row.setAttribute('aria-selected', selected ? 'true' : 'false');
    });
  },

  openPreview(entry) {
    this.closePreview(false);
    this._previewPreviousFocus = document.activeElement;
    const requestSequence = ++this._previewRequestSequence;
    const params = new URLSearchParams({ path: entry.path });
    if (this._options?.sessionId) params.set('sessionId', this._options.sessionId);
    // A hidden file is only reachable while the toggle is on, and the preview
    // endpoint re-resolves the path independently, so it needs the flag too.
    if (this._showHidden) params.set('showHidden', 'true');
    const previewUrl = (window.CodemanBase?.url || ((p) => p))(`/api/filesystem/preview?${params.toString()}`);

    const overlay = document.createElement('div');
    overlay.className = 'path-preview-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', `Preview ${entry.name}`);
    overlay.innerHTML = `
      <div class="path-preview-dialog">
        <div class="path-preview-header">
          <div class="path-preview-heading">
            <strong class="path-preview-title"></strong>
            <span class="path-preview-path"></span>
          </div>
          <div class="path-preview-zoom" hidden aria-label="Image zoom controls">
            <button type="button" data-zoom="out" aria-label="Zoom out">−</button>
            <button type="button" data-zoom="fit" aria-label="Fit image">Fit</button>
            <button type="button" data-zoom="in" aria-label="Zoom in">+</button>
          </div>
          <a class="path-preview-open" target="_blank" rel="noopener noreferrer">Open</a>
          <button type="button" class="path-preview-close" aria-label="Close preview">&times;</button>
        </div>
        <div class="path-preview-body"><div class="path-preview-loading">Loading preview...</div></div>
      </div>`;
    overlay.querySelector('.path-preview-title').textContent = entry.name;
    overlay.querySelector('.path-preview-path').textContent = entry.path;
    overlay.querySelector('.path-preview-open').href = previewUrl;
    overlay.querySelector('.path-preview-close').addEventListener('click', () => this.closePreview(true));
    overlay.addEventListener('click', (event) => {
      if (event.target === overlay) this.closePreview(true);
    });
    document.body.appendChild(overlay);
    this._previewOverlay = overlay;

    const body = overlay.querySelector('.path-preview-body');
    if (entry.previewKind === 'image') {
      const zoomControls = overlay.querySelector('.path-preview-zoom');
      body.classList.add('path-preview-image-viewport');
      const image = document.createElement('img');
      image.className = 'path-preview-image';
      image.alt = entry.name;
      image.draggable = false;
      // Both handlers check the sequence like the text branch: an image whose preview was already
      // replaced can still finish loading, and `this._previewOverlay` and the zoom state are then
      // the newer preview's. The controls show only once there is an image to zoom.
      image.addEventListener('load', () => {
        if (requestSequence !== this._previewRequestSequence) return;
        body.querySelector('.path-preview-loading')?.remove();
        zoomControls.hidden = false;
        this._setPreviewImageZoom(1);
      });
      image.addEventListener('error', () => {
        if (requestSequence !== this._previewRequestSequence) return;
        zoomControls.hidden = true;
        this._previewImageCleanup?.();
        this.showPreviewError('Image preview failed to load');
      });
      image.src = previewUrl;
      body.appendChild(image);
      this._bindPreviewImageGestures(image, body, zoomControls);
    } else if (entry.previewKind === 'text') {
      fetch(previewUrl)
        .then(async (response) => {
          const content = await response.text();
          if (!response.ok) {
            let message = 'Text preview failed to load';
            try {
              message = JSON.parse(content).error || message;
            } catch {}
            throw new Error(message);
          }
          return content;
        })
        .then((content) => {
          if (!this._previewOverlay || requestSequence !== this._previewRequestSequence) return;
          const pre = document.createElement('pre');
          pre.className = 'path-preview-text';
          pre.textContent = content;
          body.replaceChildren(pre);
        })
        .catch((error) => {
          if (requestSequence === this._previewRequestSequence) this.showPreviewError(error.message);
        });
    } else {
      const frame = document.createElement('iframe');
      frame.className = 'path-preview-frame';
      frame.title = entry.name;
      frame.addEventListener('load', () => body.querySelector('.path-preview-loading')?.remove());
      frame.src = previewUrl;
      body.appendChild(frame);
    }
    overlay.querySelector('.path-preview-close').focus();
  },

  showPreviewError(message) {
    const body = this._previewOverlay?.querySelector('.path-preview-body');
    if (!body) return;
    const error = document.createElement('div');
    error.className = 'path-preview-error';
    error.textContent = message || 'Preview failed to load';
    body.replaceChildren(error);
  },

  _setPreviewImageZoom(scale, focalPoint) {
    const state = this._previewImageZoom;
    if (!state) return;
    const nextScale = Math.max(1, Math.min(6, scale));
    if (focalPoint) {
      const rect = state.body.getBoundingClientRect();
      const qx = focalPoint.x - (rect.left + rect.width / 2);
      const qy = focalPoint.y - (rect.top + rect.height / 2);
      const ratio = nextScale / state.scale;
      state.x = qx + (state.x - qx) * ratio;
      state.y = qy + (state.y - qy) * ratio;
    }
    state.scale = nextScale;
    this._clampPreviewImagePan();
    state.image.style.transform = `translate(${state.x}px, ${state.y}px) scale(${state.scale})`;
    const fitButton = state.controls.querySelector('[data-zoom="fit"]');
    if (fitButton) fitButton.textContent = `${Math.round(state.scale * 100)}%`;
    state.image.classList.toggle('is-zoomed', state.scale > 1);
  },

  /** Size the image is drawn at before zoom: `object-fit: scale-down` in the viewport box, so never
   *  larger than its natural size. The box until the image has loaded (no natural size yet). */
  _previewImageFitSize(state, rect) {
    const naturalWidth = state.image.naturalWidth;
    const naturalHeight = state.image.naturalHeight;
    if (!naturalWidth || !naturalHeight) return { width: rect.width, height: rect.height };
    const fit = Math.min(1, rect.width / naturalWidth, rect.height / naturalHeight);
    return { width: naturalWidth * fit, height: naturalHeight * fit };
  },

  /** Keep the zoomed image covering the viewport: it may move until its edge reaches the viewport's
   *  edge, never further, and an axis on which it is still smaller than the viewport stays centred.
   *  Clamping to the image box instead let a small or letterboxed image be panned out of view. */
  _clampPreviewImagePan() {
    const state = this._previewImageZoom;
    if (!state) return;
    const rect = state.body.getBoundingClientRect();
    const fitted = this._previewImageFitSize(state, rect);
    const maxX = Math.max(0, (fitted.width * state.scale - rect.width) / 2);
    const maxY = Math.max(0, (fitted.height * state.scale - rect.height) / 2);
    state.x = Math.max(-maxX, Math.min(maxX, state.x));
    state.y = Math.max(-maxY, Math.min(maxY, state.y));
  },

  /** Zoom factor for one wheel event, proportional to `deltaY` (d3-zoom's scale: about 15% per
   *  100px mouse notch, ten times that for ctrl+wheel, which is how Chrome and Firefox deliver a
   *  trackpad pinch), so a trackpad's stream of small deltas zooms smoothly instead of 20% per
   *  event. Clamped per event so one large delta cannot jump to the maximum; no vertical delta
   *  (a sideways scroll) zooms nothing. */
  _previewWheelZoomFactor(event) {
    const deltaY = Number(event?.deltaY) || 0;
    if (!deltaY) return 1;
    const perUnit = event.deltaMode === 1 ? 0.05 : event.deltaMode ? 1 : 0.002;
    const exponent = -deltaY * perUnit * (event.ctrlKey ? 10 : 1);
    return 2 ** Math.max(-0.5, Math.min(0.5, exponent));
  },

  _bindPreviewImageGestures(image, body, controls) {
    this._previewImageZoom = { image, body, controls, scale: 1, x: 0, y: 0, pointers: new Map(), gesture: null };
    const state = this._previewImageZoom;
    const cleanups = [];
    const listen = (target, name, handler, options) => {
      target.addEventListener(name, handler, options);
      cleanups.push(() => target.removeEventListener(name, handler, options));
    };
    const pointer = (event) => ({ x: event.clientX, y: event.clientY });
    const midpoint = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
    const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
    const startGesture = () => {
      const points = Array.from(state.pointers.values());
      if (points.length > 1) {
        state.gesture = {
          kind: 'pinch',
          scale: state.scale,
          distance: Math.max(1, distance(points[0], points[1])),
          midpoint: midpoint(points[0], points[1]),
        };
      } else if (points.length === 1) {
        state.gesture = { kind: 'pan', point: points[0], x: state.x, y: state.y };
      }
    };
    listen(image, 'pointerdown', (event) => {
      event.preventDefault();
      image.setPointerCapture?.(event.pointerId);
      state.pointers.set(event.pointerId, pointer(event));
      startGesture();
    });
    listen(image, 'pointermove', (event) => {
      if (!state.pointers.has(event.pointerId) || !state.gesture) return;
      event.preventDefault();
      state.pointers.set(event.pointerId, pointer(event));
      if (state.pointers.size > 1) {
        const points = Array.from(state.pointers.values());
        this._setPreviewImageZoom(
          state.gesture.scale * distance(points[0], points[1]) / state.gesture.distance,
          state.gesture.midpoint
        );
      } else if (state.gesture.kind === 'pan' && state.scale > 1) {
        const point = state.pointers.values().next().value;
        state.x = state.gesture.x + point.x - state.gesture.point.x;
        state.y = state.gesture.y + point.y - state.gesture.point.y;
        this._setPreviewImageZoom(state.scale);
      }
    });
    const endPointer = (event) => {
      state.pointers.delete(event.pointerId);
      startGesture();
    };
    listen(image, 'pointerup', endPointer);
    listen(image, 'pointercancel', endPointer);
    listen(image, 'lostpointercapture', endPointer);
    listen(image, 'dblclick', (event) => {
      event.preventDefault();
      this._setPreviewImageZoom(state.scale > 1 ? 1 : 2, pointer(event));
    });
    listen(body, 'wheel', (event) => {
      event.preventDefault();
      const factor = this._previewWheelZoomFactor(event);
      if (factor !== 1) this._setPreviewImageZoom(state.scale * factor, pointer(event));
    }, { passive: false });
    listen(controls, 'click', (event) => {
      const button = event.target.closest('[data-zoom]');
      if (!button) return;
      if (button.dataset.zoom === 'fit') this._setPreviewImageZoom(1);
      else this._setPreviewImageZoom(state.scale * (button.dataset.zoom === 'in' ? 1.5 : 1 / 1.5));
    });
    this._previewImageCleanup = () => {
      cleanups.forEach((cleanup) => cleanup());
      this._previewImageZoom = null;
      this._previewImageCleanup = null;
    };
  },

  closePreview(restoreFocus = true) {
    this._previewRequestSequence += 1;
    this._previewImageCleanup?.();
    this._previewOverlay?.remove();
    this._previewOverlay = null;
    const previousFocus = this._previewPreviousFocus;
    this._previewPreviousFocus = null;
    if (restoreFocus) previousFocus?.focus?.();
  },

  confirm() {
    if (!this._selectedPath || !this._options) return;
    const selectedPath = this._selectedPath;
    const onSelect = this._options.onSelect;
    this.close(false);
    onSelect(selectedPath);
  },

  close(restoreFocus = true) {
    if (this._keydownHandler) document.removeEventListener('keydown', this._keydownHandler);
    this._keydownHandler = null;
    this._loadSequence += 1;
    this.closePreview(false);
    this.overlay?.remove();
    this.overlay = null;
    const previousFocus = this._previousFocus;
    this._previousFocus = null;
    this._options = null;
    this._selectedPath = '';
    this._currentPath = '';
    this._entries = [];
    if (restoreFocus) previousFocus?.focus?.();
  },
};

// ═══════════════════════════════════════════════════════════════
// Mobile Keyboard Accessory Bar
// ═══════════════════════════════════════════════════════════════

/**
 * Control byte a terminal sends for Ctrl+<char> (issue #262).
 *
 * Returns null for characters with no control equivalent (digits, most
 * punctuation): the caller then sends the character unchanged, matching a
 * hardware keyboard where Ctrl+7 just types "7".
 *
 * `code & 0x1f` covers both ranges a terminal maps: @A-Z[\]^_ (64-95 → 0-31)
 * and a-z (97-122 → 1-26). Space and ? are the two conventional extras
 * (Ctrl+Space = NUL, Ctrl+? = DEL) and can't come from the mask.
 */
function ctrlByteFor(char) {
  if (typeof char !== 'string' || char.length !== 1) return null;
  const code = char.charCodeAt(0);
  if (code === 32) return '\x00';
  if (code === 63) return '\x7f';
  if ((code >= 64 && code <= 95) || (code >= 97 && code <= 122)) {
    return String.fromCharCode(code & 0x1f);
  }
  return null;
}

/**
 * Apply an armed one-shot Ctrl to one chunk of terminal input.
 * Returns `{ data, consumed }`, where `consumed` tells the bar to disarm.
 *
 * Multi-character chunks (pastes, escape sequences, IME commits) have no
 * single key to modify, but they still spend the modifier: leaving it armed
 * would silently turn the NEXT innocent keystroke into a control byte.
 */
function applyOneShotCtrl(data) {
  if (typeof data !== 'string' || data.length === 0) return { data, consumed: false };
  if (data.length === 1) {
    const byte = ctrlByteFor(data);
    return { data: byte === null ? data : byte, consumed: true };
  }
  return { data, consumed: true };
}

// The composer's Send, and the shell Paste dialog's, goes out as ONE
// bracketed-paste frame on the WebSocket input path, and ws-routes.ts drops a
// frame longer than MAX_INPUT_LENGTH (config/terminal-limits.ts: 64 KiB,
// compared in UTF-16 code units) WITHOUT an ACK, which would wedge the durable
// input queue. So the budget is that limit minus the two markers, derived here
// once so the refusal in _sendBracketedPaste() and the toast that names the
// maximum cannot drift.
const COMPOSER_INPUT_FRAME_LIMIT = 64 * 1024;
const COMPOSER_PASTE_START = '\x1b[200~';
const COMPOSER_PASTE_END = '\x1b[201~';

// Accessory keys that act on the terminal and leave the keyboard up.
const ACCESSORY_REFOCUS_ACTIONS = new Set(['scroll-up', 'scroll-down', 'arrow-left', 'arrow-right', 'tab', 'shift-tab', 'shift-left', 'shift-right', 'alt-m', 'ctrl', 'ctrl-o', 'opt-enter', 'esc', 'effort-max', 'clear-input']);

/**
 * KeyboardAccessoryBar - Quick action buttons shown above keyboard when typing.
 */
const KeyboardAccessoryBar = {
  element: null,
  // Layout currently in the DOM: 'simple' | 'extended' | 'shell'.
  _mode: 'simple',
  // Layout the user picked for AGENT sessions ('simple' | 'extended', the
  // extendedKeyboardBar setting). Shell sessions override it with the shell
  // bar; this is what we come back to when they switch to an agent tab.
  _baseMode: 'simple',
  // One-shot Ctrl modifier (shell bar only). See handleAction('ctrl').
  _ctrlArmed: false,
  // Prompt drafts intentionally stay in memory: prompts routinely contain secrets,
  // so persistence would need the same treatment as the 0600 intent store.
  _composerDrafts: new Map(),
  _composerUploads: new Map(),
  _composerOverlay: null,
  // Longest prompt or shell paste Send accepts: the input frame limit minus both markers.
  _composerMaxLength: COMPOSER_INPUT_FRAME_LIMIT - COMPOSER_PASTE_START.length - COMPOSER_PASTE_END.length,

  /** HTML for simple mode: arrows, commands, Compose, Esc, dismiss */
  _simpleButtons: `
      <button class="accessory-btn accessory-btn-arrow" data-action="scroll-up" title="Arrow up">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
          <path d="M5 15l7-7 7 7"/>
        </svg>
      </button>
      <button class="accessory-btn accessory-btn-arrow" data-action="scroll-down" title="Arrow down">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
          <path d="M19 9l-7 7-7-7"/>
        </svg>
      </button>
      <button class="accessory-btn" data-action="init" title="/init">/init</button>
      <button class="accessory-btn" data-action="tab" title="Tab">Tab</button>
      <button class="accessory-btn accessory-btn-codex" data-action="shift-left" title="Shift+Left (Codex: edit queued message)" aria-label="Shift+Left (Codex: edit queued message)">⇧←</button>
      <button class="accessory-btn accessory-btn-codex" data-action="shift-right" title="Shift+Right (Codex: prompt stack back)" aria-label="Shift+Right (Codex: prompt stack back)">⇧→</button>
      <button class="accessory-btn accessory-btn-antigravity" data-action="alt-m" title="Alt+M (Antigravity: send immediately / queue)" aria-label="Alt+M (Antigravity: send immediately or queue)">Alt+M</button>
      <button class="accessory-btn accessory-btn-compose" data-action="compose" title="Compose prompt" aria-label="Compose prompt">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
          <path d="M12 20h9"/>
          <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/>
        </svg>
      </button>
      <button class="accessory-btn accessory-btn-rmm" data-action="readmymind" title="Read My Mind: predict your next prompt">🧠</button>
      <button class="accessory-btn" data-action="esc" title="Escape">Esc</button>
      <button class="accessory-btn accessory-btn-dismiss" data-action="dismiss" title="Dismiss keyboard">
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3">
          <path d="M19 9l-7 7-7-7"/>
        </svg>
      </button>`,

  /** HTML for shell mode (issue #262): terminal controls instead of agent
   *  commands. Ctrl is a one-shot modifier rather than one button per chord,
   *  which is what puts Ctrl+C/D/Z/R/L/A/E/W/U/K on a 9-button bar. */
  _shellButtons: `
      <button class="accessory-btn accessory-btn-ctrl" data-action="ctrl" title="Ctrl, then tap a key" aria-pressed="false">Ctrl</button>
      <button class="accessory-btn" data-action="esc" title="Escape">Esc</button>
      <button class="accessory-btn" data-action="tab" title="Tab">Tab</button>
      <button class="accessory-btn accessory-btn-arrow" data-action="scroll-up" title="Arrow up">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
          <path d="M5 15l7-7 7 7"/>
        </svg>
      </button>
      <button class="accessory-btn accessory-btn-arrow" data-action="scroll-down" title="Arrow down">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
          <path d="M19 9l-7 7-7-7"/>
        </svg>
      </button>
      <button class="accessory-btn accessory-btn-arrow" data-action="arrow-left" title="Arrow left">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
          <path d="M15 19l-7-7 7-7"/>
        </svg>
      </button>
      <button class="accessory-btn accessory-btn-arrow" data-action="arrow-right" title="Arrow right">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
          <path d="M9 5l7 7-7 7"/>
        </svg>
      </button>
      <button class="accessory-btn" data-action="paste" title="Paste from clipboard">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/>
          <rect x="8" y="2" width="8" height="4" rx="1" ry="1"/>
        </svg>
      </button>
      <button class="accessory-btn accessory-btn-dismiss" data-action="dismiss" title="Dismiss keyboard">
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3">
          <path d="M19 9l-7 7-7-7"/>
        </svg>
      </button>`,

  /** HTML for extended mode: all keys including arrows, Tab, Esc, etc. */
  _extendedButtons: `
      <button class="accessory-btn accessory-btn-arrow" data-action="scroll-up" title="Arrow up">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
          <path d="M5 15l7-7 7 7"/>
        </svg>
      </button>
      <button class="accessory-btn accessory-btn-arrow" data-action="scroll-down" title="Arrow down">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
          <path d="M19 9l-7 7-7-7"/>
        </svg>
      </button>
      <button class="accessory-btn accessory-btn-arrow" data-action="arrow-left" title="Arrow left">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
          <path d="M15 19l-7-7 7-7"/>
        </svg>
      </button>
      <button class="accessory-btn accessory-btn-arrow" data-action="arrow-right" title="Arrow right">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
          <path d="M9 5l7 7-7 7"/>
        </svg>
      </button>
      <button class="accessory-btn accessory-btn-compose" data-action="compose" title="Compose prompt" aria-label="Compose prompt">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
          <path d="M12 20h9"/>
          <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/>
        </svg>
      </button>
      <button class="accessory-btn" data-action="pick-path" title="Insert a file or folder path">&#x1F4C1; Path</button>
      <button class="accessory-btn" data-action="clear-input" title="Clear the current unsent input">&#x232B; All</button>
      <button class="accessory-btn accessory-btn-rmm" data-action="readmymind" title="Read My Mind: predict your next prompt">🧠</button>
      <button class="accessory-btn" data-action="tab" title="Tab">Tab</button>
      <button class="accessory-btn accessory-btn-codex" data-action="shift-left" title="Shift+Left (Codex: edit queued message)" aria-label="Shift+Left (Codex: edit queued message)">⇧←</button>
      <button class="accessory-btn accessory-btn-codex" data-action="shift-right" title="Shift+Right (Codex: prompt stack back)" aria-label="Shift+Right (Codex: prompt stack back)">⇧→</button>
      <button class="accessory-btn accessory-btn-antigravity" data-action="alt-m" title="Alt+M (Antigravity: send immediately / queue)" aria-label="Alt+M (Antigravity: send immediately or queue)">Alt+M</button>
      <button class="accessory-btn" data-action="shift-tab" title="Shift+Tab">⇧Tab</button>
      <button class="accessory-btn" data-action="effort-max" title="/effort max">Max</button>
      <button class="accessory-btn" data-action="ctrl-o" title="Ctrl+O">⌃O</button>
      <button class="accessory-btn" data-action="opt-enter" title="Option+Enter (newline)">⌥Enter</button>
      <button class="accessory-btn" data-action="esc" title="Escape">Esc</button>
      <button class="accessory-btn" data-action="init" title="/init">/init</button>
      <button class="accessory-btn" data-action="clear" title="/clear">/clear</button>
      <button class="accessory-btn" data-action="compact" title="/compact">/compact</button>
      <button class="accessory-btn accessory-btn-dismiss" data-action="dismiss" title="Dismiss keyboard">
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3">
          <path d="M19 9l-7 7-7-7"/>
        </svg>
      </button>`,

  /** Create and inject the accessory bar */
  init() {
    // Only on mobile
    if (!MobileDetection.isTouchDevice()) return;

    // Create accessory bar element
    this.element = document.createElement('div');
    this.element.className = 'keyboard-accessory-bar';
    this.element.innerHTML = this._simpleButtons;
    // The 🧠 key is opt-in (`readMyMindEnabled`, synced): it ships in both
    // templates but stays display:none until the bar carries the marker class.
    this.syncReadMyMind();
    // The ⇧←/⇧→ keys are Codex bindings and Alt+M is an Antigravity binding:
    // same shape, gated on the active session's mode instead of a setting.
    this.syncCodexKeys();
    this.syncAntigravityKeys();
    this._syncComposerDraftIndicator();

    // A key that keeps the keyboard up must not take focus on press at all.
    // Letting the tap blur the terminal and refocusing it in the click handler
    // (kept below as the fallback) made every such key start a keyboard
    // dismissal: a blur/focus pair per tap. Same pattern as the Attach input
    // (image-input.js). A first tap on clear/compact only arms the confirm.
    this.element.addEventListener('mousedown', (e) => {
      const btn = e.target.closest('.accessory-btn');
      if (!btn) return;
      const action = btn.dataset.action;
      if (ACCESSORY_REFOCUS_ACTIONS.has(action) ||
          ((action === 'clear' || action === 'compact') && this._confirmAction !== action)) {
        e.preventDefault();
      }
    });

    // Add click handlers — preventDefault stops event from reaching terminal
    this.element.addEventListener('click', (e) => {
      const btn = e.target.closest('.accessory-btn');
      if (!btn) return;
      e.preventDefault();
      e.stopPropagation();

      const action = btn.dataset.action;
      this.handleAction(action, btn);

      // Refocus terminal so keyboard stays open (tap blurs terminal → keyboard dismisses → toolbar shifts)
      if (ACCESSORY_REFOCUS_ACTIONS.has(action) ||
          ((action === 'clear' || action === 'compact') && this._confirmAction)) {
        if (typeof app !== 'undefined' && app.terminal) {
          app.terminal.focus();
        }
      }
    });

    // Insert before toolbar
    const toolbar = document.querySelector('.toolbar');
    if (toolbar && toolbar.parentNode) {
      toolbar.parentNode.insertBefore(this.element, toolbar);
    }
  },

  /** Pick the layout the user wants for AGENT sessions ('simple' | 'extended',
   *  the extendedKeyboardBar setting). A shell session keeps the shell bar;
   *  the preference is remembered and applied on the next agent tab. */
  setMode(mode) {
    this._baseMode = mode === 'extended' ? 'extended' : 'simple';
    this._applyLayout(this._resolveMode());
  },

  /** Re-resolve the layout after the active session changed (issue #262):
   *  shell sessions get the terminal bar, everything else the agent bar. Also
   *  disarms Ctrl, because a modifier armed on one session must never fire on
   *  the next one. */
  refreshForActiveSession() {
    this.clearCtrl();
    const activeSessionId = typeof app !== 'undefined' ? app.activeSessionId : null;
    if (this._composerOverlay && this._composerOverlay.dataset.sessionId !== activeSessionId) {
      this._composerOverlay._closeComposer?.({ restoreFocus: false });
    }
    this._applyLayout(this._resolveMode());
    this.syncCodexKeys();
    this.syncAntigravityKeys();
    this._syncComposerDraftIndicator();
  },

  /** Which layout the current state calls for. */
  _resolveMode() {
    return this._isShellSession() ? 'shell' : this._baseMode;
  },

  _isShellSession() {
    if (typeof app === 'undefined' || !app.activeSessionId) return false;
    return app.sessions?.get(app.activeSessionId)?.mode === 'shell';
  },

  _isCodexSession() {
    if (typeof app === 'undefined' || !app.activeSessionId) return false;
    return app.sessions?.get(app.activeSessionId)?.mode === 'codex';
  },

  _isAntigravitySession() {
    if (typeof app === 'undefined' || !app.activeSessionId) return false;
    return app.sessions?.get(app.activeSessionId)?.mode === 'antigravity';
  },

  /** Swap the button set in the DOM. */
  _applyLayout(mode) {
    if (!this.element || mode === this._mode) return;
    this._mode = mode;
    this.clearConfirm();
    // Reset before the rewrite: _setCtrl() styles the button it can find, and
    // the one holding the armed class is about to be replaced.
    this.clearCtrl();
    this.element.innerHTML =
      mode === 'shell' ? this._shellButtons : mode === 'extended' ? this._extendedButtons : this._simpleButtons;
    this._syncComposerDraftIndicator();
  },

  /** Show when the active session has a prompt parked in memory. The marker
   *  keeps non-Send closes visible without copying the draft back into the PTY
   *  and creating a second source of truth. */
  _syncComposerDraftIndicator() {
    const button = this.element?.querySelector('[data-action="compose"]');
    if (!button) return;
    const sessionId = typeof app !== 'undefined' ? app.activeSessionId : null;
    const hasDraft = !!(sessionId && this._composerDrafts.get(sessionId));
    button.classList.toggle('has-draft', hasDraft);
    button.title = hasDraft ? 'Resume saved prompt draft' : 'Compose prompt';
    button.setAttribute('aria-label', hasDraft ? 'Compose prompt, draft saved' : 'Compose prompt');
  },

  // ── One-shot Ctrl modifier (shell bar) ──────────────────────────────────
  // Tap Ctrl, then type a character on the system keyboard: the character is
  // replaced by its control byte and Ctrl disarms. Tapping Ctrl again cancels.
  // The interception lives in the terminal onData handler (terminal-ui.js),
  // which is where system-keyboard input arrives on a phone. A keydown hook
  // would miss it, since virtual keyboards report no usable key events.

  /** Is the one-shot Ctrl waiting for a key? */
  isCtrlArmed() {
    return this._ctrlArmed === true;
  },

  /** Arm/cancel the one-shot Ctrl (the Ctrl button toggles). */
  toggleCtrl() {
    this._setCtrl(!this._ctrlArmed);
  },

  /** Disarm: used by session switch, keyboard dismissal and every other key. */
  clearCtrl() {
    if (this._ctrlArmed) this._setCtrl(false);
  },

  _setCtrl(on) {
    this._ctrlArmed = !!on;
    const btn = this.element?.querySelector('[data-action="ctrl"]');
    if (btn) {
      btn.classList.toggle('armed', this._ctrlArmed);
      btn.setAttribute('aria-pressed', this._ctrlArmed ? 'true' : 'false');
    }
  },

  /**
   * Apply an armed Ctrl to a chunk of typed input and disarm.
   * Returns the data unchanged (and leaves the modifier alone) when Ctrl is
   * not armed, so the caller can pipe every keystroke through it.
   */
  consumeCtrl(data) {
    if (!this._ctrlArmed) return data;
    const result = applyOneShotCtrl(data);
    if (result.consumed) this.clearCtrl();
    return result.data;
  },

  /** Exposed for tests: pure char to control byte mapping. */
  ctrlByteFor,

  _confirmTimer: null,
  _confirmAction: null,

  /** Handle accessory button actions */
  handleAction(action, btn) {
    if (typeof app === 'undefined') return;

    // Any key other than Ctrl itself spends the modifier. It is a one-shot for
    // the next TYPED character, so an accessory key tapped in between (Esc, an
    // arrow, paste) must not leave it armed to bite the keystroke after that.
    if (action !== 'ctrl') this.clearCtrl();

    switch (action) {
      case 'ctrl':
        this.toggleCtrl();
        break;
      case 'scroll-up':
        this.sendNavKey('\x1b[A');
        break;
      case 'scroll-down':
        this.sendNavKey('\x1b[B');
        break;
      case 'arrow-left':
        this.sendNavKey('\x1b[D');
        break;
      case 'arrow-right':
        this.sendNavKey('\x1b[C');
        break;
      case 'shift-left':
        this.sendNavKey('\x1b[1;2D');
        break;
      case 'shift-right':
        this.sendNavKey('\x1b[1;2C');
        break;
      case 'alt-m':
        // Antigravity alternate submit (send immediately / queue). If the CJK
        // field is open, submit its held/live text with ESC m instead of
        // leaving the draft stranded behind an empty keystroke; otherwise flush
        // any buffered local-echo text before sending ESC m.
        if (
          typeof CjkInput !== 'undefined' &&
          typeof document !== 'undefined' &&
          document.getElementById?.('cjkInput')?.classList.contains('cjk-input-visible') &&
          typeof CjkInput.submit === 'function'
        ) {
          CjkInput.submit('\x1bm');
        } else {
          this.flushPendingThen('\x1bm', 'accessory-alt-m');
        }
        break;
      case 'esc':
        this.sendKey('\x1b');
        break;
      case 'opt-enter':
        this.sendKey('\x1b\r');
        break;
      case 'tab':
        // Tab means "complete what I just typed", but with local echo the typed
        // text is still buffered in the overlay and has never reached the PTY —
        // a bare \t would ask the CLI to complete an empty composer.
        this.flushPendingThen('\t');
        break;
      case 'shift-tab':
        // Cycles a mode, never edits the composer: leave the unsent draft in the
        // overlay, as a typed Shift+Tab does.
        this.sendKey('\x1b[Z', { keepDraft: true });
        break;
      case 'ctrl-o':
        this.sendKey('\x0f');
        break;
      case 'effort-max':
        this.sendCommand('/effort max');
        break;
      case 'init':
        this.sendCommand('/init');
        break;
      case 'clear':
      case 'compact': {
        const cmd = action === 'clear' ? '/clear' : '/compact';
        if (this._confirmAction === action && this._confirmTimer) {
          this.clearConfirm();
          this.sendCommand(cmd);
        } else {
          this.setConfirm(action, btn);
        }
        break;
      }
      case 'readmymind':
        // Opens the shared Read My Mind modal (readmymind-ui.js); the modal
        // takes focus, so deliberately NOT in the terminal-refocus set.
        app.openReadMyMind?.();
        break;
      case 'paste':
        this.pasteFromClipboard();
        break;
      case 'compose':
        this.composePrompt();
        break;
      case 'pick-path':
        this.pickPath();
        break;
      case 'clear-input':
        this._prepareInput(undefined, 'accessory-clear');
        app.clearTerminalInput?.();
        break;
      case 'dismiss':
        // Blur active element to dismiss keyboard
        document.activeElement?.blur();
        break;
    }
  },

  /** Enter confirm state: button turns amber for 2s waiting for second tap */
  setConfirm(action, btn) {
    this.clearConfirm();
    this._confirmAction = action;
    if (btn) {
      btn.classList.add('confirming');
      btn.dataset.origHtml = btn.innerHTML;
      btn.textContent = 'Tap again';
    }
    this._confirmTimer = setTimeout(() => this.clearConfirm(), 2000);
  },

  /** Reset confirm state */
  clearConfirm() {
    if (this._confirmTimer) {
      clearTimeout(this._confirmTimer);
      this._confirmTimer = null;
    }
    if (this._confirmAction && this.element) {
      const btn = this.element.querySelector(`[data-action="${this._confirmAction}"]`);
      if (btn && btn.dataset.origHtml) {
        btn.innerHTML = btn.dataset.origHtml;
        delete btn.dataset.origHtml;
      }
      if (btn) btn.classList.remove('confirming');
    }
    this._confirmAction = null;
  },

  /** Reveal/hide the 🧠 key from the synced `readMyMindEnabled` setting.
   *  The marker class lives on the BAR because setMode() rebuilds the buttons'
   *  innerHTML on every layout switch (per-key state would be wiped). Called at
   *  init and re-synced by applyHeaderVisibilitySettings() on every settings
   *  apply, so a live toggle needs no reload. */
  syncReadMyMind() {
    if (!this.element) return;
    const enabled = typeof app !== 'undefined' && typeof app.readMyMindEnabled === 'function' && app.readMyMindEnabled();
    this.element.classList.toggle('rmm-enabled', enabled === true);
  },

  /** Reveal the ⇧←/⇧→ keys only while the active session runs Codex. They are
   *  Codex bindings (edit the last queued message / prompt stack back) and do
   *  nothing in any other CLI, yet a tap still goes through sendNavKey(), which
   *  hands the session to plain PTY echo for the rest of the prompt, so on a
   *  phone a dead key would also switch off local echo. Same marker-class
   *  shape as syncReadMyMind(): the class lives on the BAR because setMode()
   *  rebuilds the buttons' innerHTML. Synced at init and on every session
   *  switch (refreshForActiveSession); a session's mode is fixed at create, so
   *  no other event can change the answer. */
  syncCodexKeys() {
    if (!this.element) return;
    this.element.classList.toggle('codex-enabled', this._isCodexSession());
  },

  /** Reveal the Alt+M key only while the active session runs Antigravity,
   *  mirroring syncCodexKeys() so the gate survives setMode() DOM rebuilds. */
  syncAntigravityKeys() {
    if (!this.element?.classList) return;
    this.element.classList.toggle('antigravity-enabled', this._isAntigravitySession());
  },

  /** Capture the destination before settling native input; background drafts
   *  must never reset a different pane's owner. */
  _prepareInput(sessionId, reason, opts) {
    const target = sessionId || (typeof app._focusedPane === 'function' ? app._focusedPane()?.sessionId : app.activeSessionId);
    const pane = app._paneForSession?.(target);
    if (pane) {
      if (opts) app._prepareExternalInput?.(pane, reason, opts);
      else app._prepareExternalInput?.(pane, reason);
    }
    return target;
  },

  /** Send a slash command to the active session.
   *  Sends text and Enter separately so Ink processes them as distinct events.
   *  The unsent local-echo draft stays in the overlay: flushing it would submit `draft/command`. */
  sendCommand(command) {
    const sessionId = this._prepareInput(undefined, 'accessory-command');
    if (!sessionId) return;
    app._enqueueInput(sessionId, [{ write: command, useMux: true }, { gap: 120 }, { write: '\r', useMux: true }]);
  },

  /**
   * Flush local echo and reserve the following key atomically in the session
   * FIFO, so switching panes during the settle gap cannot redirect the key.
   */
  flushPendingThen(sequence, reason = 'accessory-key', passthrough = false) {
    const pane = app._focusedPane?.();
    const sessionId = typeof app._focusedPane === 'function' ? pane?.sessionId : app.activeSessionId;
    if (!sessionId) return;
    if (pane) app._prepareExternalInput?.(pane, reason);
    const overlay = !pane || pane.isPrimary ? app._localEchoOverlay : null;
    const pending = (app._localEchoEnabled && overlay?.pendingText) || '';
    if (passthrough) {
      if (!app._echoPassthroughSessions) app._echoPassthroughSessions = new Set();
      app._echoPassthroughSessions.add(sessionId);
    }
    const ops = [];
    if (pending) {
      overlay.clear();
      overlay.suppressBufferDetection?.();
      app._flushedOffsets?.delete(sessionId);
      app._flushedTexts?.delete(sessionId);
      ops.push({ write: pending, useMux: true }, { gap: 120 });
    }
    app._predictiveEcho?.clearPredictions();
    ops.push({ write: sequence });
    app._enqueueInput(sessionId, ops);
  },

  /**
   * A composer nav key (arrows, including Shift+Left/Right) from the bar, under the SAME contract
   * as pressing one on a hardware keyboard (the `isComposerNavKey` branch of
   * terminal-ui.js's onData): flush the unsent draft so the key edits the real
   * composer, then hand the session to plain PTY echo until Enter or Ctrl+C,
   * because after a nav key the cursor can sit mid-text where the overlay's
   * append-only buffering cannot track edits (issue #218).
   *
   * Without the flush the arrow reached a composer the CLI still saw as EMPTY:
   * Up recalled a history entry into it while the overlay went on painting the
   * draft over the same row and still believed it was pending. The draft was
   * then submitted on top of the recalled text, and history recall looked
   * broken because what came back was never what the row showed.
   */
  sendNavKey(sequence) {
    this.flushPendingThen(sequence, 'accessory-navigation', true);
  },

  /** Send a special key (arrow, escape, etc.) directly to the PTY.
   *  Bypasses tmux send-keys -l (literal mode) since escape sequences
   *  must be written raw to be interpreted as key presses by Ink.
   *  `keepDraft` leaves the unsent local-echo draft in the overlay. */
  sendKey(escapeSequence, { keepDraft = false } = {}) {
    const sessionId = this._prepareInput(undefined, 'accessory-key', keepDraft ? undefined : { flushEcho: true });
    if (!sessionId) return;
    app._predictiveEcho?.clearPredictions();
    app._enqueueInput(sessionId, [{ write: escapeSequence }]);
  },

  /** Browse the active session's workspace and insert a selected path without Enter. */
  pickPath() {
    const pane = app._focusedPane?.();
    const sessionId = typeof app._focusedPane === 'function' ? pane?.sessionId : app.activeSessionId;
    if (!sessionId) return;
    const session = app.sessions?.get(sessionId);
    PathPicker.open({
      title: 'Insert File or Folder Path',
      sessionId,
      initialPath: session?.workingDir || '',
      directoriesOnly: false,
      onSelect: (path) => {
        const targetPane = app._paneForSession?.(sessionId);
        if (targetPane?.isPrimary && app._localEchoPolicy === 'predict') app._predictiveEcho?.clearPredictions();
        if (targetPane?.isPrimary && app._localEchoEnabled && app._localEchoOverlay && !app._echoPassthroughSessions?.has(sessionId)) {
          app._prepareExternalInput?.(targetPane, 'accessory-path');
          app._localEchoOverlay.appendText(path);
        } else {
          if (targetPane) app._prepareExternalInput?.(targetPane, 'accessory-path', { flushEcho: true });
          app._sendInputAsync(sessionId, path, { useMux: true });
        }
        setTimeout(() => app.terminal?.focus(), 100);
      },
    });
  },

  /** Move the whole editable terminal prompt into the composer. Pending text
   *  exists only in the overlay; flushed text already reached the PTY, so erase
   *  that prefix before making the textarea authoritative. */
  _takePendingLocalEcho(sessionId) {
    this._prepareInput(sessionId, 'accessory-compose-adopt');
    const pane = app._focusedPane?.();
    if (pane && (!pane.isPrimary || pane.sessionId !== sessionId)) return '';
    if (!app._localEchoEnabled || !app._localEchoOverlay) return '';
    const pending = app._localEchoOverlay.pendingText || '';
    const overlayFlushed = app._localEchoOverlay.getFlushed?.() || {};
    const flushedText = overlayFlushed.text || app._flushedTexts?.get(sessionId) || '';
    const flushedLength = Array.from(flushedText).length;
    app._localEchoOverlay.clear();
    app._localEchoOverlay.suppressBufferDetection?.();
    app._flushedOffsets?.delete(sessionId);
    app._flushedTexts?.delete(sessionId);
    if (flushedLength > 0) {
      app._sendInputAsync(sessionId, '\x7f'.repeat(flushedLength), { useMux: true });
    }
    return flushedText + pending;
  },

  /** Insert text at the textarea selection, adding one separating space when
   *  an attachment path would otherwise run into neighboring prompt text. */
  _insertComposerText(textarea, text) {
    if (!textarea || !text) return;
    const start = Number.isInteger(textarea.selectionStart) ? textarea.selectionStart : textarea.value.length;
    const end = Number.isInteger(textarea.selectionEnd) ? textarea.selectionEnd : start;
    const before = textarea.value.slice(0, start);
    const after = textarea.value.slice(end);
    const prefix = before && !/\s$/.test(before) ? ' ' : '';
    const suffix = after && !/^\s/.test(after) ? ' ' : '';
    const inserted = `${prefix}${text}${suffix}`;
    textarea.setRangeText(inserted, start, end, 'end');
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  },

  /** Deliver one complete prompt as an explicit bracketed paste
   *  (_sendBracketedPaste()), then Enter. xterm loses its DECSET 2004 mirror
   *  after terminal replay, even though the CLI still expects bracketed input,
   *  so the frame is built directly rather than through terminal.paste().
   *  Enter stays a separate delayed write because Codex drops keys sharing a
   *  PTY read with a bracketed paste. */
  _sendComposedPrompt(sessionId, text, submitKey = '\r') {
    return this._sendBracketedPaste(sessionId, text, 'Prompt', submitKey === '\r' ? true : submitKey);
  },

  /** One bracketed-paste write on the durable session-bound path, the same
   *  bytes a terminal paste produces, so the receiving shell or CLI takes a
   *  multi-line block as one edit. Never presses Enter: callers decide.
   *  `label` names the payload in the too-long toast. */
  _sendBracketedPaste(sessionId, text, label, submit = false) {
    if (!sessionId || !text || typeof app._enqueueInput !== 'function') return false;
    app._predictiveEcho?.clearPredictions();
    // Match xterm's prepareTextForTerminal(): CR keeps embedded newlines inside
    // the single-line input transport and is what terminal.paste() emitted.
    // Paste markers inside the text are dropped first: a clipboard carrying
    // `ESC[201~` would end the bracket early and run the rest without Enter.
    // Strip until none is left: one pass over `ESC[20` + `ESC[201~` + `1~` leaves
    // an `ESC[201~` behind.
    let pasteText = text;
    while (/\x1b\[20[01]~/.test(pasteText)) pasteText = pasteText.replace(/\x1b\[20[01]~/g, '');
    pasteText = pasteText.replace(/\r?\n/g, '\r');
    if (pasteText.length > this._composerMaxLength) {
      app.showToast?.(`${label} is too long to send (maximum ${this._composerMaxLength.toLocaleString()} characters)`, 'error');
      return false;
    }
    this._prepareInput(sessionId, submit ? 'accessory-compose-send' : 'accessory-paste', { flushEcho: true });
    const ops = [{ write: `${COMPOSER_PASTE_START}${pasteText}${COMPOSER_PASTE_END}` }];
    if (submit === true) ops.push({ gap: 120 }, { write: '\r', useMux: true });
    else if (typeof submit === 'string' && submit) ops.push({ gap: 120 }, { write: submit });
    app._enqueueInput(sessionId, ops);
    return true;
  },

  /** Forget a draft when its target session no longer exists. */
  discardComposerDraft(sessionId) {
    this._composerDrafts.delete(sessionId);
    this._composerUploads.delete(sessionId);
    this._syncComposerDraftIndicator();
    if (this._composerOverlay?.dataset.sessionId === sessionId) {
      this._composerOverlay._closeComposer?.({ preserveDraft: false });
    }
  },

  /** Open the manual agent prompt composer. Enter remains a newline; only the
   *  Send button submits. Cancel/backdrop/Escape preserve the per-session draft. */
  composePrompt() {
    if (typeof app === 'undefined') return;
    const pane = app._focusedPane?.();
    const sessionId = typeof app._focusedPane === 'function' ? pane?.sessionId : app.activeSessionId;
    if (!sessionId) return;
    if (app.sessions?.get(sessionId)?.mode === 'shell') {
      this.pasteFromClipboard();
      return;
    }

    const pending = this._takePendingLocalEcho(sessionId);
    const saved = this._composerDrafts.get(sessionId) || '';
    // A parked draft and text typed (or attached) on the prompt since are two
    // separate pieces of prose; one space keeps the draft's last word off the
    // prompt's first, unless either side already supplies the gap.
    const needsGap = saved && pending && !/\s$/.test(saved) && !/^\s/.test(pending);
    const initial = needsGap ? `${saved} ${pending}` : saved + pending;

    this._composerOverlay?._closeComposer?.({ restoreFocus: false });
    const overlay = document.createElement('div');
    overlay.className = 'paste-overlay prompt-composer-overlay';
    overlay.dataset.sessionId = sessionId;
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', 'Compose prompt');
    overlay.innerHTML = `
      <div class="paste-dialog prompt-composer-dialog">
        <div class="prompt-composer-header">
          <strong>Compose prompt</strong>
          <span>Enter adds a new line</span>
        </div>
        <textarea class="paste-textarea prompt-composer-textarea" dir="auto" aria-label="Prompt" placeholder="Write your prompt…" autocorrect="on" autocapitalize="sentences" spellcheck="true"></textarea>
        <div class="paste-actions prompt-composer-actions">
          <button type="button" class="prompt-composer-terminal">Use terminal keyboard</button>
          <button type="button" class="paste-image">📎 Attach</button>
          <button type="button" class="paste-cancel">Cancel</button>
          <button type="button" class="paste-send">Send</button>
        </div>
        <input type="file" class="paste-file-input" accept="image/*,video/*,.pdf,.docx,.pptx,.xlsx,.zip,.txt,.md,.csv,.tsv,.json,.log,.yaml,.yml,.xml,.html,.htm" multiple hidden>
      </div>
    `;

    this._composerOverlay = overlay;
    const textarea = overlay.querySelector('.prompt-composer-textarea');
    // The textarea's dir="auto" lays a prompt written in Persian, Arabic or
    // Hebrew out right to left, from its first letter (#715).
    // i18n.js skips <textarea> subtrees (what is typed there is user content),
    // so the placeholder and label are translated here, when the dialog is built.
    const i18n = typeof window !== 'undefined' ? window.CodemanI18n : undefined;
    if (typeof i18n?.t === 'function') {
      textarea.placeholder = i18n.t('Write your prompt…');
      textarea.setAttribute('aria-label', i18n.t('Prompt'));
    }
    const fileInput = overlay.querySelector('.paste-file-input');
    const imageButton = overlay.querySelector('.paste-image');
    const sendButton = overlay.querySelector('.paste-send');
    // Disabled alongside Send while an upload runs: this button deletes the draft
    // and closes the overlay, and the upload would then land its paths in a FRESH
    // draft, which the next open would prepend to the handed-back text.
    const terminalButton = overlay.querySelector('.prompt-composer-terminal');
    const focusTrap = new FocusTrap(overlay);
    textarea.value = initial;
    if (initial) this._composerDrafts.set(sessionId, initial);
    this._syncComposerDraftIndicator();
    const initialUploads = this._composerUploads.get(sessionId) || 0;
    imageButton.disabled = initialUploads > 0;
    sendButton.disabled = initialUploads > 0;
    terminalButton.disabled = initialUploads > 0;
    if (initialUploads > 0) imageButton.textContent = 'Uploading…';

    const saveDraft = () => {
      if (textarea.value) this._composerDrafts.set(sessionId, textarea.value);
      else this._composerDrafts.delete(sessionId);
      this._syncComposerDraftIndicator();
    };
    const close = ({ focusTerminal = false, preserveDraft = true, restoreFocus = true } = {}) => {
      if (preserveDraft) saveDraft();
      focusTrap.deactivate({ restoreFocus });
      overlay.remove();
      if (this._composerOverlay === overlay) this._composerOverlay = null;
      if (focusTerminal) app.terminal?.focus();
    };
    overlay._closeComposer = close;
    const send = () => {
      // Whitespace-only counts as empty (it would submit blank lines), but the
      // text goes out untrimmed so deliberate leading or trailing lines survive.
      const text = textarea.value;
      if (!text.trim() || !this._sendComposedPrompt(sessionId, text)) return;
      app._echoPassthroughSessions?.delete(sessionId);
      this._composerDrafts.delete(sessionId);
      this._syncComposerDraftIndicator();
      close({ preserveDraft: false });
    };
    // Takes files already admitted by app._admitPromptAttachments (the picker and
    // the paste below), which also toasts whatever it refused.
    const handleImages = async (images) => {
      if (images.length === 0 || typeof app._uploadAndInsertImages !== 'function') return;
      saveDraft();
      this._composerUploads.set(sessionId, (this._composerUploads.get(sessionId) || 0) + 1);
      const syncUploadUi = () => {
        const currentOverlay =
          this._composerOverlay?.isConnected && this._composerOverlay.dataset.sessionId === sessionId
            ? this._composerOverlay
            : null;
        const count = this._composerUploads.get(sessionId) || 0;
        const currentImageButton = currentOverlay?.querySelector('.paste-image');
        const currentSendButton = currentOverlay?.querySelector('.paste-send');
        if (currentImageButton) {
          currentImageButton.disabled = count > 0;
          currentImageButton.textContent = count > 0 ? 'Uploading…' : '📎 Attach';
        }
        if (currentSendButton) currentSendButton.disabled = count > 0;
        const currentTerminalButton = currentOverlay?.querySelector('.prompt-composer-terminal');
        if (currentTerminalButton) currentTerminalButton.disabled = count > 0;
      };
      syncUploadUi();
      try {
        const paths = await app._uploadAndInsertImages(images, { insert: false, sessionId });
        if (paths?.length) {
          const currentOverlay =
            this._composerOverlay?.isConnected && this._composerOverlay.dataset.sessionId === sessionId
              ? this._composerOverlay
              : null;
          const currentTextarea = currentOverlay?.querySelector('.prompt-composer-textarea');
          if (currentTextarea) this._insertComposerText(currentTextarea, paths.join(' '));
          else if (app.sessions?.has(sessionId)) {
            const draft = this._composerDrafts.get(sessionId) || '';
            this._composerDrafts.set(sessionId, `${draft}${draft && !/\s$/.test(draft) ? ' ' : ''}${paths.join(' ')}`);
            this._syncComposerDraftIndicator();
          }
        }
      } finally {
        const remaining = Math.max(0, (this._composerUploads.get(sessionId) || 1) - 1);
        if (remaining > 0) this._composerUploads.set(sessionId, remaining);
        else this._composerUploads.delete(sessionId);
        syncUploadUi();
      }
    };

    textarea.addEventListener('input', saveDraft);
    textarea.addEventListener('paste', (event) => {
      const items = event.clipboardData?.items;
      if (!items) return;
      const files = Array.from(items)
        .map((item) => item.getAsFile())
        .filter(Boolean);
      // Pasted text with no admitted file lands in the textarea natively: no toast.
      const images = app._admitPromptAttachments(files, { textPasted: !!event.clipboardData.getData('text/plain') });
      if (images.length > 0) {
        event.preventDefault();
        void handleImages(images);
      }
    });
    overlay.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        close();
      }
    });
    imageButton.addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', () => {
      const files = Array.from(fileInput.files || []);
      // Reset so picking the same refused file again still fires change (and its toast).
      fileInput.value = '';
      void handleImages(app._admitPromptAttachments(files));
    });
    overlay.querySelector('.prompt-composer-terminal').addEventListener('click', () => {
      // Hand the text BACK to the terminal prompt so both surfaces hold the same
      // prompt, the mirror of the adoption composePrompt() does on open. Only a
      // single-line draft can make the trip: the terminal prompt is one line and
      // its text reaches the PTY as typed input, where an embedded newline is a
      // key, so a multi-line draft would arrive mangled and instead stays parked
      // as a draft (the dot on the Compose key shows it).
      const text = textarea.value;
      if (!text || text.includes('\n')) {
        close({ focusTerminal: true });
        return;
      }
      // Refuse an oversized draft BEFORE it is deleted, or the text is gone from
      // both surfaces. Same cap as Send: the overlay branch lays the whole text out
      // as DOM lines on every repaint, so the transport's larger paste cap is not
      // the bound that matters here.
      if (text.length > this._composerMaxLength) {
        app.showToast?.(`Prompt is too long to send (maximum ${this._composerMaxLength.toLocaleString()} characters)`, 'error');
        return;
      }
      // Cleared, never kept: the text now lives on the prompt, and a surviving
      // draft would be prepended to it the next time the composer opens.
      this._composerDrafts.delete(sessionId);
      close({ focusTerminal: true, preserveDraft: false });
      const targetPane = app._focusedPane?.();
      if (targetPane?.sessionId === sessionId) app._prepareExternalInput?.(targetPane, 'accessory-compose-insert');
      if (
        app._localEchoEnabled &&
        app._localEchoOverlay &&
        app.activeSessionId === sessionId &&
        (!targetPane || (targetPane.isPrimary && targetPane.sessionId === sessionId)) &&
        !app._tilesOwnTerminal?.() &&
        !app._echoPassthroughSessions?.has(sessionId)
      ) {
        // Buffer echo: the prompt is the overlay, so the text goes there unsent.
        // Passthrough is excluded deliberately: such a session skips the overlay
        // branch on Enter, so text parked there would never be submitted. The tile
        // grid is excluded for the same reason _attachFromToolbar is: the main
        // terminal is parked and hidden then, and a tile's Enter cannot flush its
        // overlay, so the text goes to the PTY below instead of stranding there.
        app._localEchoOverlay.appendText(text);
      } else {
        // Write-through echo (codex) or no local echo at all: there is no buffer
        // to park text in, because the prompt the user sees IS the CLI's own
        // composer on the PTY. Checking for the overlay alone left this branch
        // doing nothing on codex, so the button looked dead there. That composer
        // may already hold text the open adopted nothing of, so lead with a
        // separator rather than fuse onto its last word (harmless when empty).
        app._predictiveEcho?.clearPredictions();
        app._sendInputAsync(sessionId, ` ${text}`);
      }
      this._syncComposerDraftIndicator();
    });
    overlay.querySelector('.paste-cancel').addEventListener('click', () => close());
    sendButton.addEventListener('click', send);
    overlay.addEventListener('click', (event) => {
      if (event.target === overlay) close();
    });

    document.body.appendChild(overlay);
    focusTrap.activate();
    textarea.focus();
    textarea.selectionStart = textarea.selectionEnd = textarea.value.length;
  },

  /** Show a paste overlay for iOS compatibility.
   *  Handles three input paths from one dialog:
   *   - Text: long-press the textarea → Paste → Send (unchanged).
   *   - File (picker): the "Attach" button opens a native file picker
   *     (accept=image/*,video/* plus the document extensions → camera / photo
   *     library / files), the most reliable way to attach anything on mobile.
   *   - File (paste): if the browser exposes file blobs on the textarea's
   *     paste event, we intercept them and upload directly. Support is spotty
   *     on mobile, so it is a best-effort enhancement layered on the picker.
   *  All upload paths reuse app._uploadAndInsertImages() (image-input.js), which
   *  uploads to /api/sessions/:id/paste-image and inserts the saved path. */
  pasteFromClipboard() {
    if (typeof app === 'undefined') return;
    // Capture once: switching focus while the dialog is open cannot redirect it.
    const pane = app._focusedPane?.();
    const sessionId = typeof app._focusedPane === 'function' ? pane?.sessionId : app.activeSessionId;
    if (!sessionId) return;

    // Create overlay
    const overlay = document.createElement('div');
    overlay.className = 'paste-overlay';
    overlay.innerHTML = `
      <div class="paste-dialog">
        <textarea class="paste-textarea" placeholder="Long-press to paste text — or tap 📎 to attach a file"></textarea>
        <div class="paste-actions">
          <button class="paste-image">📎 Attach</button>
          <button class="paste-cancel">Cancel</button>
          <button class="paste-send">Send</button>
        </div>
        <input type="file" class="paste-file-input" accept="image/*,video/*,.pdf,.docx,.pptx,.xlsx,.zip,.txt,.md,.csv,.tsv,.json,.log,.yaml,.yml,.xml,.html,.htm" multiple hidden>
      </div>
    `;

    const textarea = overlay.querySelector('.paste-textarea');
    const fileInput = overlay.querySelector('.paste-file-input');

    const close = () => overlay.remove();

    // Only shell sessions reach this overlay (agent bars get Compose instead),
    // so the text lands at the prompt as one bracketed paste and is NOT run:
    // sent raw, every newline was an Enter and each line ran on its own as it
    // arrived. The user reviews the block and presses Enter themselves. A shell
    // that never enabled bracketed paste (dash, bash before 5.1) gets the
    // markers stripped by tmux, so there every line but the last still runs.
    const sendText = () => {
      const text = textarea.value;
      if (!text) {
        close();
        return;
      }
      // A refused (too-long) paste keeps the dialog and its text for trimming.
      if (this._sendBracketedPaste(sessionId, text, 'Paste')) close();
    };

    // Filter to what the server admits (app._admitPromptAttachments toasts what it
    // refuses), close the dialog, and hand off to the shared upload+insert
    // pipeline. Returns true if any file was handled.
    const handleImages = (files, options) => {
      const images = app._admitPromptAttachments(Array.from(files || []), options);
      if (images.length === 0) return false;
      close();
      // Upload to, and insert into, the shell this overlay was opened for.
      if (typeof app._uploadAndInsertImages === 'function') app._uploadAndInsertImages(images, { sessionId });
      return true;
    };

    // File picker (camera / photo library / files) — the reliable mobile path.
    overlay.querySelector('.paste-image').addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', () => {
      const files = Array.from(fileInput.files || []);
      // Reset so picking the same refused file again still fires change (and its toast).
      fileInput.value = '';
      handleImages(files);
    });

    // Best-effort: capture images pasted straight into the textarea.
    textarea.addEventListener('paste', (e) => {
      const items = e.clipboardData && e.clipboardData.items;
      if (!items) return;
      const files = [];
      for (let i = 0; i < items.length; i++) {
        const blob = items[i].getAsFile();
        if (blob) files.push(blob);
      }
      // Pasted text with no admitted file lands in the textarea natively: no toast.
      if (handleImages(files, { textPasted: !!e.clipboardData.getData('text/plain') })) e.preventDefault();
    });

    overlay.querySelector('.paste-cancel').addEventListener('click', close);
    overlay.querySelector('.paste-send').addEventListener('click', sendText);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });

    document.body.appendChild(overlay);
    textarea.focus();
  },

  /** Show the accessory bar */
  show() {
    if (this.element) {
      this.element.classList.add('visible');
    }
  },

  /** Hide the accessory bar */
  hide() {
    // The bar goes away with the keyboard, so an armed Ctrl has nothing left
    // to modify, and a modifier the user can no longer see must not survive
    // to the next time they open the keyboard.
    this.clearCtrl();
    if (this.element) {
      this.element.classList.remove('visible');
    }
  }
};

// ═══════════════════════════════════════════════════════════════
// Accessibility: Focus Trap for Modals
// ═══════════════════════════════════════════════════════════════

/**
 * FocusTrap - Traps keyboard focus within an element (typically a modal).
 * Saves the previously focused element and restores focus when deactivated.
 *
 * What it saves is {@link FocusTrap.focusToReturn}, not `document.activeElement`.
 * By the time a dialog opens, the mouse press that opened it has already moved
 * focus: in Chromium and Firefox the pressed control took it, and in WebKit on
 * macOS (Safari, the Mac app) a button takes no focus from the mouse, so the
 * press clears focus to `<body>`. Handing either one back left the keyboard out
 * of the terminal the user was typing in until they clicked it again.
 */
class FocusTrap {
  constructor(element) {
    this.element = element;
    this.previouslyFocused = null;
    this.boundHandleKeydown = this.handleKeydown.bind(this);
  }

  /**
   * The element a dialog that is about to open should hand the keyboard back to
   * when it closes.
   *
   * That is `document.activeElement`, with one exception: a dialog opened by a
   * mouse press while the user was typing in a field (a terminal's textarea, the
   * CJK field, a search box). The field is the answer when that press is the
   * only reason focus is somewhere else now, which is the case when focus sits
   * on the pressed control or on nothing at all.
   *
   * ⚠️ One press, and only from a typing field. A press made from a button (a
   * dialog opened from inside another dialog) still returns to the pressed
   * control, and the field of an earlier press is not carried over: it can be
   * behind a dialog that has opened since. The one exception is a press on a
   * menu item, see {@link FocusTrap._notePress}. A control reached with the
   * keyboard keeps the usual pattern too, because any key forgets the press.
   *
   * ⚠️ Asking spends the press. Whatever is pressed inside the dialog that is
   * opening starts with nothing remembered, so nothing in it can hand the
   * keyboard to a field behind it.
   */
  static focusToReturn() {
    const active = document.activeElement || null;
    const press = FocusTrap._press;
    FocusTrap._press = null;
    if (!press || !press.field || press.field === active || press.field.isConnected === false) return active;
    const moved =
      !active ||
      active === document.body ||
      active === press.target ||
      (typeof active.contains === 'function' && active.contains(press.target));
    return moved ? press.field : active;
  }

  /** True for an element text is typed into: a textarea, a text-like input, an editable region. */
  static isTypingField(el) {
    if (!el || el === document.body) return false;
    const tag = String(el.tagName || '').toUpperCase();
    if (tag === 'TEXTAREA') return true;
    if (tag === 'INPUT') return !FocusTrap.NON_TEXT_INPUT_TYPES.includes(String(el.type || 'text').toLowerCase());
    return el.isContentEditable === true;
  }

  /**
   * Remember what a mouse press began on and which typing field had the keyboard.
   *
   * ⚠️ `pointerdown`, not `mousedown` or `click`: moving focus is the default
   * action of `mousedown`, which comes after it, so `activeElement` is still the
   * element that had the keyboard before the press.
   *
   * ⚠️ A finger or a pen forgets the press and records nothing: on a touch device
   * a focused field means the on-screen keyboard, and handing focus back to it
   * would raise the keyboard when a dialog closes.
   *
   * ⚠️ A press on an item of a menu (`[role="menu"]`) keeps the field of the
   * press before it, the one that opened the menu: a tile's menu button and then
   * "Session options" are two presses and one way into a dialog. No other press
   * inherits a field.
   */
  static _notePress(e) {
    if (!e || e.pointerType !== 'mouse') {
      FocusTrap._press = null;
      return;
    }
    const active = document.activeElement;
    const target = e.target || null;
    let field = FocusTrap.isTypingField(active) ? active : null;
    if (!field && FocusTrap._press && typeof target?.closest === 'function' && target.closest('[role="menu"]')) {
      field = FocusTrap._press.field;
    }
    FocusTrap._press = { target, field };
  }

  /** Any key but a modifier held for the click (Shift+click) ends the press's say. */
  static _forgetPress(e) {
    if (e && FocusTrap.MODIFIER_KEYS.includes(e.key)) return;
    FocusTrap._press = null;
  }

  /** Install the two document listeners behind {@link FocusTrap.focusToReturn}, once per page. */
  static watchPresses() {
    if (FocusTrap._watching) return;
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
    FocusTrap._watching = true;
    document.addEventListener('pointerdown', FocusTrap._notePress, true);
    document.addEventListener('keydown', FocusTrap._forgetPress, true);
  }

  activate() {
    this.previouslyFocused = FocusTrap.focusToReturn();
    this.element.addEventListener('keydown', this.boundHandleKeydown);

    // Focus first focusable element after a brief delay (for CSS transitions)
    requestAnimationFrame(() => {
      const focusable = this.getFocusableElements();
      if (focusable.length) {
        focusable[0].focus();
      }
    });
  }

  deactivate({ restoreFocus = true } = {}) {
    this.element.removeEventListener('keydown', this.boundHandleKeydown);
    if (restoreFocus && this.previouslyFocused && typeof this.previouslyFocused.focus === 'function') {
      this.previouslyFocused.focus();
    }
  }

  getFocusableElements() {
    const selector = [
      'button:not([disabled]):not([tabindex="-1"])',
      'input:not([disabled]):not([tabindex="-1"])',
      'select:not([disabled]):not([tabindex="-1"])',
      'textarea:not([disabled]):not([tabindex="-1"])',
      'a[href]:not([tabindex="-1"])',
      '[tabindex]:not([tabindex="-1"]):not([disabled])'
    ].join(', ');

    return [...this.element.querySelectorAll(selector)].filter(
      el => el.offsetParent !== null // Exclude hidden elements
    );
  }

  handleKeydown(e) {
    if (e.key !== 'Tab') return;

    const focusable = this.getFocusableElements();
    if (focusable.length === 0) return;

    const first = focusable[0];
    const last = focusable[focusable.length - 1];

    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  }
}

/** The last mouse press, `{ target, field }`, or null. See {@link FocusTrap._notePress}. */
FocusTrap._press = null;
FocusTrap._watching = false;
/** `<input>` types nobody types text into; every other type counts as a typing field. */
FocusTrap.NON_TEXT_INPUT_TYPES = ['button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit'];
FocusTrap.MODIFIER_KEYS = ['Shift', 'Control', 'Alt', 'Meta'];
FocusTrap.watchPresses();
