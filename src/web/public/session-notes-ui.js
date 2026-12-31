/** Session panel and global browser share one owner-scoped canonical notebook collection. */
(function () {
  const node = (tag, text, className) => {
    const element = document.createElement(tag);
    if (text !== undefined) element.textContent = text;
    if (className) element.className = className;
    return element;
  };
  const button = (text, action) => {
    const element = node('button', text, 'btn-toolbar');
    element.type = 'button';
    element.addEventListener('click', action);
    return element;
  };
  const field = (tag, label) => {
    const element = node(tag);
    element.setAttribute('aria-label', label);
    return element;
  };
  Object.assign(CodemanApp.prototype, {
    async _notesRequest(path = '', body, method = 'GET') {
      if (!(this._sessionNotesEnabled === true)) throw new Error('Session notebooks are disabled.');
      const response = await fetch('/api/session-notes' + path, {
        method,
        headers: { 'X-Requested-With': 'fetch', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const payload = await response.json();
      if (!response.ok || !payload.success) {
        const error = new Error(payload.error || 'Notes request failed');
        error.status = response.status;
        error.current = payload.data?.current;
        error.data = payload.data;
        throw error;
      }
      return payload.data;
    },
    async _initSessionNotes(loadProjects = true) {
      if (!this._notesReady) {
        this._notesReady = (async () => {
          const scope = await this._notesRequest('/context');
          this._notesScope = scope;
          this._notesController = new window.SessionNotesEditor({
            scope,
            storage: {
              getItem: (key) => window.localStorage.getItem(key),
              setItem: (key, value) => window.localStorage.setItem(key, value),
              removeItem: (key) => window.localStorage.removeItem(key),
            },
            request: (...args) => this._notesRequest(...args),
            changed: (state) => this._renderNotesState(state),
          });
          window.addEventListener('pagehide', () => this._notesController.flush());
          document.addEventListener('visibilitychange', () => {
            if (document.hidden) this._notesController.flush();
          });
        })().catch((error) => {
          this._notesReady = null;
          throw error;
        });
      }
      await this._notesReady;
      if (loadProjects) this._notesProjects = await this._notesRequest('/projects');
    },
    _captureNotesView(trackSelection = true) {
      const navigation = this._notesNavigation;
      const selection = this._notesNotebookSequence;
      const shell = this._notesShell;
      const host = this._notesEditorHost;
      return () =>
        Boolean(shell) &&
        this._notesNavigation === navigation &&
        (!trackSelection || this._notesNotebookSequence === selection) &&
        this._notesShell === shell &&
        this._notesEditorHost === host;
    },
    _notesError(error) {
      if (this._notesShell) {
        this._notesErrorElement.textContent = error.message || 'Notes unavailable';
      } else {
        this.showToast?.(error.message || 'Notes unavailable', 'error');
      }
    },
    _createNotesShell(mode) {
      this.closeSessionNotes();
      this._notesReturnFocus = document.activeElement;
      this._notesMode = mode;
      const shell = node('section', undefined, 'session-notes-shell session-notes-' + mode);
      shell.setAttribute('aria-label', mode === 'browser' ? 'Notes browser' : 'Session notes');
      const modal = mode === 'browser' || window.innerWidth < 768;
      shell.setAttribute('role', modal ? 'dialog' : 'complementary');
      if (modal) shell.setAttribute('aria-modal', 'true');
      const header = node('header', undefined, 'notes-shell-header');
      header.append(
        node('h2', 'Notes'),
        button(mode === 'panel' ? 'Back to session' : 'Close notes', () => this.closeSessionNotes())
      );
      shell.append(header);
      this._notesErrorElement = node('div', '', 'notes-error');
      this._notesErrorElement.setAttribute('role', 'alert');
      shell.append(this._notesErrorElement);
      const body = node('div', undefined, 'notes-shell-body');
      shell.append(body);
      this._notesShell = shell;
      this._notesBody = body;
      this._notesEditorHost = node('div', undefined, 'notes-editor');
      body.append(this._notesEditorHost);
      if (mode === 'panel' && !modal) {
        const wrap = document.querySelector('.terminal-wrap');
        const separator = node('div', undefined, 'notes-resizer');
        separator.tabIndex = 0;
        separator.setAttribute('role', 'separator');
        separator.setAttribute('aria-label', 'Resize notes panel');
        separator.setAttribute('aria-orientation', 'vertical');
        const resize = (width) => {
          const maximum = Math.max(280, (wrap?.clientWidth || window.innerWidth) - 360);
          const value = Math.max(280, Math.min(width, maximum));
          shell.style.width = value + 'px';
          separator.setAttribute('aria-valuenow', String(Math.round(value)));
          separator.setAttribute('aria-valuemin', '280');
          separator.setAttribute('aria-valuemax', String(Math.round(maximum)));
          window.dispatchEvent(new Event('resize'));
        };
        separator.addEventListener('keydown', (event) => {
          if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
            event.preventDefault();
            resize(shell.getBoundingClientRect().width + (event.key === 'ArrowLeft' ? 20 : -20));
          }
        });
        separator.addEventListener('pointerdown', (event) => {
          separator.setPointerCapture(event.pointerId);
          const move = (e) => resize(shell.getBoundingClientRect().right - e.clientX);
          const end = () => {
            separator.removeEventListener('pointermove', move);
            separator.removeEventListener('pointerup', end);
            separator.removeEventListener('pointercancel', end);
            window.dispatchEvent(new Event('resize'));
          };
          separator.addEventListener('pointermove', move);
          separator.addEventListener('pointerup', end);
          separator.addEventListener('pointercancel', end);
        });
        shell.prepend(separator);
        wrap?.classList.add('notes-open');
        (wrap || document.body).append(shell);
        resize(420);
      } else {
        document.body.append(shell);
        if (typeof FocusTrap !== 'undefined') {
          this._notesTrap = new FocusTrap(shell);
          this._notesTrap.activate();
        }
        const viewport = window.visualViewport;
        this._notesViewportHandler = () => {
          shell.style.height = (viewport?.height || window.innerHeight) + 'px';
          shell.style.top = (viewport?.offsetTop || 0) + 'px';
        };
        viewport?.addEventListener('resize', this._notesViewportHandler);
        viewport?.addEventListener('scroll', this._notesViewportHandler);
        this._notesViewportHandler();
      }
      shell.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          this.closeSessionNotes();
        }
      });
      header.querySelector('button').focus();
      return shell;
    },
    closeSessionNotes() {
      this._closeNotesSharing?.();
      this._notesNavigation = (this._notesNavigation || 0) + 1;
      this._notesListSequence = (this._notesListSequence || 0) + 1;
      clearTimeout(this._notesFilterTimer);
      this._notesController?.flush();
      this._notesTrap?.deactivate();
      this._notesTrap = null;
      if (this._notesViewportHandler) {
        window.visualViewport?.removeEventListener('resize', this._notesViewportHandler);
        window.visualViewport?.removeEventListener('scroll', this._notesViewportHandler);
        this._notesViewportHandler = null;
      }
      this._notesShell?.remove();
      this._notesShell = null;
      this._notesMode = null;
      this._notesEditorElements = null;
      document.querySelector('.terminal-wrap')?.classList.remove('notes-open');
      this._notesReturnFocus?.focus?.();
      window.dispatchEvent(new Event('resize'));
    },
    async openSessionNotes(sessionId = this.activeSessionId) {
      if (!(this._sessionNotesEnabled === true)) return;
      if (!sessionId) return;
      this._createNotesShell('panel');
      const navigation = this._notesNavigation;
      try {
        // Context is needed to scope local drafts, but its IO need not delay opening the notebook.
        const [, note] = await Promise.all([
          this._initSessionNotes(false),
          this._notesRequest('/open', { sessionId }, 'POST'),
        ]);
        if (navigation !== this._notesNavigation) return;
        this._mountNotesEditor(note);
        // Case discovery is only needed for reassignment. Keep it off the typing path.
        const isCurrentView = this._captureNotesView();
        this._notesEditorElements.project.disabled = true;
        this._notesRequest('/projects').then(
          (projects) => {
            if (!isCurrentView()) return;
            this._notesProjects = projects;
            this._renderNotesEditorProjects();
          },
          (error) => {
            if (isCurrentView()) this._notesError(error);
          }
        );
      } catch (error) {
        if (navigation !== this._notesNavigation) return;
        if (error.status === 422) this._mountNotesRepair(error.data);
        else this._notesError(error);
      }
    },
    async openNotesBrowser() {
      if (!(this._sessionNotesEnabled === true)) return;
      this._createNotesShell('browser');
      const navigation = this._notesNavigation;
      try {
        await this._initSessionNotes();
        if (navigation !== this._notesNavigation) return;
        this._mountNotesBrowser();
        await this._refreshNotesList();
      } catch (error) {
        if (navigation === this._notesNavigation) this._notesError(error);
      }
    },
    _mountNotesBrowser() {
      const sidebar = node('nav', undefined, 'notes-projects');
      sidebar.setAttribute('aria-label', 'Notes projects');
      const filters = node('div', undefined, 'notes-filters');
      const search = field('input', 'Search notes');
      search.type = 'search';
      search.placeholder = 'Search title and notes';
      const session = field('input', 'Filter by originating session');
      session.placeholder = 'Session ID';
      const unfinished = field('input', 'Only unfinished items');
      unfinished.type = 'checkbox';
      const label = node('label', 'Unfinished items');
      label.prepend(unfinished);
      const list = node('div', undefined, 'notes-list');
      list.setAttribute('aria-label', 'Notebooks');
      list.setAttribute('aria-live', 'polite');
      const column = node('div', undefined, 'notes-list-column');
      filters.append(
        search,
        session,
        label,
        button('Refresh', () => this._refreshNotesList())
      );
      column.append(filters, list);
      this._notesBody.prepend(sidebar, column);
      this._notesFilters = { search, session, unfinished, projectId: '' };
      this._notesList = list;
      this._notesSidebar = sidebar;
      const select = (id) => {
        this._notesFilters.projectId = id;
        this._renderNotesProjects();
        this._refreshNotesList();
      };
      this._notesSelectProject = select;
      for (const input of [search, session])
        input.addEventListener('input', () => {
          clearTimeout(this._notesFilterTimer);
          this._notesFilterTimer = setTimeout(() => this._refreshNotesList(), 200);
        });
      unfinished.addEventListener('change', () => this._refreshNotesList());
      this._renderNotesProjects();
      this._notesEditorHost.append(node('p', 'Choose a notebook. Notes remain available after its session ends.'));
    },
    _renderNotesProjects() {
      const sidebar = this._notesSidebar;
      sidebar.replaceChildren();
      const all = button('All projects', () => this._notesSelectProject(''));
      all.setAttribute('aria-pressed', String(!this._notesFilters.projectId));
      sidebar.append(all);
      for (const project of this._notesProjects) {
        const row = node('div', undefined, 'notes-project-row');
        const select = button(project.name + (project.historical ? ' (historical)' : ''), () =>
          this._notesSelectProject(project.id)
        );
        select.setAttribute('aria-pressed', String(this._notesFilters.projectId === project.id));
        const rename = button('Rename', async () => {
          const name = window.prompt('Project display name', project.name);
          if (!name?.trim()) return;
          const isCurrentView = this._captureNotesView();
          try {
            await this._notesRequest('/projects/' + encodeURIComponent(project.id), { name }, 'PATCH');
            const projects = await this._notesRequest('/projects');
            if (!isCurrentView()) return;
            this._notesProjects = projects;
            this._renderNotesProjects();
            await this._refreshNotesList();
          } catch (error) {
            if (isCurrentView()) this._notesError(error);
          }
        });
        rename.setAttribute('aria-label', 'Rename project ' + project.name);
        row.append(select, rename);
        sidebar.append(row);
      }
    },
    async _refreshNotesList() {
      if (!this._notesShell || this._notesMode !== 'browser' || !this._notesFilters) return;
      const isCurrentView = this._captureNotesView(false);
      const sequence = (this._notesListSequence = (this._notesListSequence || 0) + 1);
      const filters = this._notesFilters;
      const query = new URLSearchParams();
      if (filters.search.value) query.set('q', filters.search.value);
      if (filters.session.value) query.set('sessionId', filters.session.value);
      if (filters.projectId) query.set('projectId', filters.projectId);
      if (filters.unfinished.checked) query.set('unfinished', 'true');
      try {
        const [entries, recovery] = await Promise.all([
          this._notesRequest('?' + query),
          this._notesRequest('/recovery'),
        ]);
        if (!isCurrentView() || sequence !== this._notesListSequence || this._notesMode !== 'browser') return;
        this._notesList.replaceChildren();
        if (!entries.length) this._notesList.append(node('p', 'No matching notebooks'));
        for (const entry of entries) {
          const metadata = entry.note?.metadata;
          const row = node('article', undefined, 'notes-list-row');
          const open = button(metadata?.title || 'Notebook requires repair', () => this.openNotesNotebook(entry.id));
          const project = this._notesProjects.find((p) => p.id === entry.projectId);
          row.append(
            open,
            node('div', project?.name || entry.projectId),
            node('div', metadata?.sessionTitle || metadata?.sessionId || 'Retained notebook')
          );
          const time = entry.lastModified ? new Date(entry.lastModified).toLocaleString() : 'Not yet saved';
          row.append(node('small', time + ' | ' + (entry.unfinishedCount || 0) + ' unfinished'));
          if (entry.error) row.append(node('p', entry.error, 'notes-error'));
          if (entry.conflict && (entry.revision || entry.note?.revision)) {
            row.append(
              node('p', entry.conflict),
              button('Keep external version', () => this._resolveNotesRecovery(entry, 'external')),
              button('Keep staged version', () => this._resolveNotesRecovery(entry, 'staged'))
            );
          }
          for (const item of entry.checklist || []) {
            if (item.checked) continue;
            const task = node('label', undefined, 'notes-checklist-item');
            const check = field('input', 'Complete ' + item.text);
            check.type = 'checkbox';
            check.addEventListener('change', async () => {
              const isCurrentAction = this._captureNotesView();
              check.disabled = true;
              try {
                const saved = await this._notesRequest(
                  '/' + encodeURIComponent(entry.id) + '/checklist',
                  { revision: entry.note.revision, line: item.line, checked: true },
                  'PATCH'
                );
                if (!isCurrentAction()) return;
                if (this._notesController.current?.id === entry.id) this._notesController.external(saved);
                await this._refreshNotesList();
              } catch (error) {
                if (!isCurrentAction()) return;
                check.checked = false;
                check.disabled = false;
                this._notesError(error);
                await this._refreshNotesList();
              }
            });
            task.append(check);
            task.append(button(item.text, () => this.openNotesNotebook(entry.id)));
            row.append(task);
          }
          this._notesList.append(row);
        }
        if (recovery.length) {
          const details = node('details');
          details.append(node('summary', recovery.length + ' preserved recovery artifacts'));
          for (const issue of recovery) {
            details.append(node('p', issue.path), node('p', issue.error), node('pre', issue.raw));
          }
          this._notesList.append(details);
        }
      } catch (error) {
        if (isCurrentView() && sequence === this._notesListSequence) this._notesError(error);
      }
    },
    async _resolveNotesRecovery(entry, choice) {
      const isCurrentView = this._captureNotesView();
      try {
        await this._notesRequest(
          '/' + encodeURIComponent(entry.id) + '/resolve-recovery',
          { revision: entry.revision || entry.note?.revision, projectId: entry.projectId, choice },
          'POST'
        );
        if (isCurrentView()) await this._refreshNotesList();
      } catch (error) {
        if (isCurrentView()) this._notesError(error);
      }
    },
    async openNotesNotebook(id) {
      if (!(this._sessionNotesEnabled === true) || !this._notesShell) return;
      this._notesController?.flush();
      const sequence = (this._notesNotebookSequence = (this._notesNotebookSequence || 0) + 1);
      const navigation = this._notesNavigation;
      try {
        const note = await this._notesRequest('/' + encodeURIComponent(id));
        if (sequence !== this._notesNotebookSequence || navigation !== this._notesNavigation || !this._notesShell)
          return;
        this._mountNotesEditor(note);
      } catch (error) {
        if (sequence !== this._notesNotebookSequence || navigation !== this._notesNavigation) return;
        if (error.status === 422) this._mountNotesRepair(error.data);
        else this._notesError(error);
      }
    },
    _mountNotesEditor(note) {
      this._closeNotesSharing();
      this._notesErrorElement.textContent = '';
      const host = this._notesEditorHost;
      host.replaceChildren();
      const title = field('input', 'Notebook title');
      title.maxLength = 256;
      const status = node('span', '', 'notes-save-status');
      status.setAttribute('role', 'status');
      const source = button('Source: ' + (note.metadata.sessionTitle || note.metadata.sessionId), () =>
        this.showNotesSource()
      );
      source.setAttribute('aria-label', 'Source session');
      const project = field('select', 'Reassign notebook project');
      const actions = node('div', undefined, 'notes-editor-actions');
      const previewButton = button('Preview', () => {
        const elements = this._notesEditorElements;
        if (!elements) return;
        elements.previewing = !elements.previewing;
        previewButton.textContent = elements.previewing ? 'Edit' : 'Preview';
        this._renderNotesState(this._notesController.current);
      });
      const exportLink = node('a', 'Download Markdown', 'btn-toolbar');
      exportLink.href = '/api/session-notes/' + encodeURIComponent(note.metadata.id) + '/export';
      exportLink.download = '';
      const template = button('Insert starter headings', () => {
        const state = this._notesController.current;
        if (!state.markdown.trim()) this._notesController.edit('# Notes\n\n## Ideas\n\n## Next steps\n\n', state.title);
      });
      const retry = button('Save now / Retry', () => this._notesController.flush());
      actions.append(
        previewButton,
        retry,
        template,
        exportLink,
        button('Send to session', () => this.sendNotesToSession()),
        button('Save response to notes', () => this.saveResponseToNotes())
      );
      const markdown = field('textarea', 'Markdown notes');
      markdown.spellcheck = true;
      const preview = node('div', undefined, 'notes-preview');
      preview.hidden = true;
      const conflict = node('div', undefined, 'notes-conflict');
      conflict.hidden = true;
      const errors = node('p', '', 'notes-error');
      errors.setAttribute('role', 'alert');
      const sourceSummary = node('div', undefined, 'notes-source-summary');
      sourceSummary.hidden = true;
      host.append(title, status, project, source, sourceSummary, actions, errors, conflict, markdown, preview);
      this._notesEditorElements = {
        id: note.metadata.id,
        title,
        status,
        project,
        markdown,
        preview,
        previewing: false,
        conflict,
        errors,
        template,
        sourceSummary,
        exportLink,
      };
      const edit = () => this._notesController.edit(markdown.value, title.value);
      markdown.addEventListener('input', edit);
      title.addEventListener('input', edit);
      project.addEventListener('change', async () => {
        const isCurrentView = this._captureNotesView();
        const state = this._notesController.current;
        const wanted = project.value;
        project.disabled = true;
        try {
          await this._notesController.flush(state);
          if (!isCurrentView()) return;
          if (state.dirty || state.conflict)
            throw new Error('Save or resolve the draft before reassigning its project.');
          const saved = await this._notesRequest(
            '/' + encodeURIComponent(state.id) + '/reassign',
            { revision: state.revision, projectId: wanted },
            'POST'
          );
          if (!isCurrentView()) return;
          if (this._notesController.current === state) this._notesController.external(saved);
          await this._refreshNotesList();
        } catch (error) {
          if (!isCurrentView()) return;
          this._notesError(error);
          project.value = state.note.metadata.projectId;
        } finally {
          project.disabled = false;
        }
      });
      this._notesController.load(note);
      this._renderNotesEditorProjects();
      markdown.focus();
    },
    _renderNotesEditorProjects() {
      const project = this._notesEditorElements.project;
      const projectId = this._notesController.current.note.metadata.projectId;
      project.replaceChildren();
      for (const item of this._notesProjects || []) {
        const option = node('option', item.name);
        option.value = item.id;
        project.append(option);
      }
      if (![...project.options].some((option) => option.value === projectId)) {
        const option = node('option', 'Current project');
        option.value = projectId;
        project.append(option);
      }
      project.value = projectId;
      project.disabled = !this._notesProjects?.length;
    },
    _renderNotesState(state) {
      const elements = this._notesEditorElements;
      if (!elements || elements.id !== state.id || !this._notesShell) return;
      if (elements.markdown.value !== state.markdown) elements.markdown.value = state.markdown;
      if (elements.title.value !== state.title) elements.title.value = state.title;
      elements.status.textContent = state.status;
      elements.errors.textContent = [state.error, state.storageError].filter(Boolean).join(' ');
      elements.project.value = state.note.metadata.projectId;
      elements.template.hidden = Boolean(state.markdown.trim());
      elements.markdown.hidden = elements.previewing;
      elements.preview.hidden = !elements.previewing;
      if (elements.previewing) {
        if (typeof marked !== 'undefined' && window.sanitizeMarkdownHtml)
          elements.preview.innerHTML = window.sanitizeMarkdownHtml(marked.parse(state.markdown));
        else elements.preview.textContent = state.markdown;
      }
      elements.conflict.hidden = !state.conflict;
      elements.conflict.replaceChildren();
      if (state.conflict) {
        elements.conflict.append(
          node('h3', 'Notes changed. Compare before saving.'),
          node('h4', 'Current file'),
          node('pre', state.conflict.markdown ?? state.conflict.raw ?? 'Current file unavailable'),
          node('h4', 'Your draft'),
          node('pre', state.markdown)
        );
        if (state.conflict.metadata) {
          for (const [text, choice] of [
            ['Reload current', 'reload'],
            ['Combine current and draft', 'combine'],
            ['Replace current with my draft', 'replace'],
          ]) {
            elements.conflict.append(button(text, () => this._notesController.resolve(choice)));
          }
        } else {
          elements.conflict.append(
            node(
              'p',
              'Automatic saving is blocked. Your draft is retained; open the notebook from the browser to inspect repair or recovery options.'
            )
          );
        }
      }
    },
    _mountNotesRepair(data) {
      this._notesEditorElements = null;
      const host = this._notesEditorHost;
      host.replaceChildren();
      host.append(
        node('h3', 'Notebook requires repair'),
        node('p', 'Original bytes are preserved. Repair is an explicit action; this content will not autosave.'),
        node('pre', data.raw || '')
      );
      if (data.repairable && data.id) {
        const markdown = field('textarea', 'Repaired Markdown notes');
        host.append(
          markdown,
          button('Repair notebook', async () => {
            const isCurrentView = this._captureNotesView();
            const isCurrentRepair = () => isCurrentView() && host.contains(markdown);
            try {
              const note = await this._notesRequest(
                '/' + encodeURIComponent(data.id) + '/repair',
                { revision: data.revision, markdown: markdown.value },
                'POST'
              );
              if (!isCurrentRepair()) return;
              this._mountNotesEditor(note);
              await this._refreshNotesList();
            } catch (error) {
              if (isCurrentRepair()) this._notesError(error);
            }
          })
        );
      } else
        host.append(
          node(
            'p',
            'Trusted original session metadata is unavailable. Restore a valid notebook from your backup before editing.'
          )
        );
    },
    async showNotesSource() {
      const state = this._notesController.current;
      const element = this._notesEditorElements?.sourceSummary;
      if (!state || !element) return;
      element.hidden = false;
      const metadata = state.note.metadata;
      element.replaceChildren(
        node(
          'p',
          (metadata.sessionTitle || metadata.sessionId) +
            ' | ' +
            metadata.executionLocation +
            ' | ' +
            metadata.workingDir
        )
      );
      // Read-only metadata lookup; never resume a historical session to display its notes.
      try {
        const response = await fetch(
          '/api/sessions/unified?q=' + encodeURIComponent(metadata.sessionTitle || metadata.sessionId)
        );
        if (response.ok) {
          const payload = await response.json();
          if (this._notesController.current !== state) return;
          const history = (payload.sessions || []).find(
            (item) =>
              item.id === metadata.sessionId ||
              item.sessionId === metadata.sessionId ||
              metadata.sessionAliases?.includes(item.id)
          );
          element.append(
            node(
              'pre',
              history
                ? JSON.stringify(history, null, 2)
                : 'Session history unavailable. Retained source summary shown above.'
            )
          );
        } else element.append(node('p', 'Session history unavailable. The retained source summary is shown above.'));
      } catch {
        element.append(node('p', 'Session history unavailable. The retained source summary is shown above.'));
      }
    },
    async _onNotesChanged(event) {
      if (!this._notesScope || event.ownerKey !== this._notesScope.ownerKey || !this._notesShell) return;
      const isCurrentView = this._captureNotesView();
      const state = this._notesController.current;
      if (state && this._notesEditorElements) {
        let revision;
        try {
          if (state.saving) await state.saving;
          if (!isCurrentView()) return;
          revision = state.revision;
          const note = await this._notesRequest('/' + encodeURIComponent(state.id));
          if (!isCurrentView()) return;
          if (this._notesController.current === state && state.revision === revision)
            this._notesController.external(note);
        } catch (error) {
          if (!isCurrentView() || this._notesController.current !== state || state.revision !== revision) return;
          if (error.status === 422) {
            if (state.dirty) {
              state.conflict = error.data;
              this._renderNotesState(state);
            } else this._mountNotesRepair(error.data);
          } else this._notesError(error);
        }
      }
      if (isCurrentView()) await this._refreshNotesList();
    },
    _closeNotesSharing() {
      const dialog = this._notesShare;
      if (!dialog) return;
      this._notesShare = null;
      dialog.trap?.deactivate({ restoreFocus: false });
      window.visualViewport?.removeEventListener('resize', dialog.viewport);
      window.visualViewport?.removeEventListener('scroll', dialog.viewport);
      dialog.element.remove();
      if (dialog.focus?.isConnected) dialog.focus.focus();
    },
    _notesSharingDialog(title) {
      this._closeNotesSharing();
      const focus = document.activeElement;
      const overlay = node('div', undefined, 'notes-share-overlay');
      const element = node('section', undefined, 'notes-share-dialog');
      element.setAttribute('role', 'dialog');
      element.setAttribute('aria-modal', 'true');
      element.setAttribute('aria-label', title);
      const header = node('header');
      header.append(
        node('h2', title),
        button('Cancel', () => this._closeNotesSharing())
      );
      const message = node('p', '', 'notes-share-status');
      message.setAttribute('role', 'status');
      element.append(header, message);
      overlay.append(element);
      document.body.append(overlay);
      const dialog = { element: overlay, content: element, focus, message, busy: false };
      this._notesShare = dialog;
      dialog.current = () => this._notesShare === dialog && overlay.isConnected;
      overlay.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          this._closeNotesSharing();
        }
      });
      dialog.viewport = () => {
        overlay.style.height = (window.visualViewport?.height || window.innerHeight) + 'px';
        overlay.style.top = (window.visualViewport?.offsetTop || 0) + 'px';
      };
      window.visualViewport?.addEventListener('resize', dialog.viewport);
      window.visualViewport?.addEventListener('scroll', dialog.viewport);
      dialog.viewport();
      if (typeof FocusTrap !== 'undefined') {
        dialog.trap = new FocusTrap(overlay);
        dialog.trap.activate();
      }
      header.querySelector('button').focus();
      return dialog;
    },
    async sendNotesToSession() {
      if (!(this._sessionNotesEnabled === true)) return;
      const selection = this.getNotesSelection();
      const state = this._notesController?.current;
      if (!selection || !state) return;
      const isCurrentView = this._captureNotesView();
      const wholeText = state.markdown;
      const dialog = this._notesSharingDialog('Send to session');
      const current = () => dialog.current() && isCurrentView() && this._notesController.current === state;
      const text = node('pre', selection.text);
      text.setAttribute('aria-label', 'Text to send');
      const destination = field('select', 'Destination session');
      destination.append(node('option', 'Choose an active destination'));
      destination.firstChild.value = '';
      const summary = node('p', 'Choose a destination. No session will be started or resumed.');
      const confirm = button('Confirm send', async () => {
        if (!current() || dialog.busy || !dialog.preview) return;
        const preview = dialog.preview;
        dialog.busy = true;
        confirm.disabled = true;
        destination.disabled = true;
        try {
          const result = await this._notesRequest(
            '/' + encodeURIComponent(selection.notebookId) + '/send',
            { token: preview.token },
            'POST'
          );
          if (!current()) return;
          dialog.message.textContent =
            result.delivery === 'submitted'
              ? 'Submitted to ' + preview.destination.name + '. Agent processing is not confirmed.'
              : result.message || 'Nothing was sent. The destination is unavailable.';
        } catch (error) {
          if (current())
            dialog.message.textContent =
              error.message + ' Delivery may be unknown. Inspect the destination before sending again.';
        }
        // Confirmation is single-use, even after a failed or ambiguous request. No automatic retry.
      });
      confirm.disabled = true;
      let previewSequence = 0;
      const prepare = async () => {
        const sequence = ++previewSequence;
        dialog.preview = null;
        confirm.disabled = true;
        if (!current() || dialog.busy || !destination.value || !text.textContent.trim()) return;
        try {
          const preview = await this._notesRequest(
            '/' + encodeURIComponent(selection.notebookId) + '/send-preview',
            { destinationId: destination.value, text: text.textContent },
            'POST'
          );
          if (!current() || sequence !== previewSequence) return;
          dialog.preview = preview;
          text.textContent = preview.text;
          summary.textContent = 'Destination: ' + preview.destination.name + ' (' + preview.destination.id + ')';
          dialog.message.textContent = '';
          confirm.disabled = false;
        } catch (error) {
          if (current() && sequence === previewSequence) dialog.message.textContent = error.message;
        }
      };
      destination.addEventListener('change', prepare);
      const whole = button('Use whole notebook', () => {
        if (dialog.busy) return;
        text.textContent = wholeText;
        dialog.message.textContent = wholeText.trim()
          ? 'Whole notebook chosen. Choose a destination and review before sending.'
          : 'The notebook is empty. Add note text before sending.';
        prepare();
      });
      if (!selection.text) dialog.message.textContent = 'Select note text, or explicitly choose the whole notebook.';
      dialog.content.append(summary, destination, text, whole, confirm);
      try {
        const destinations = await this._notesRequest('/destinations');
        if (!current()) return;
        for (const item of destinations) {
          const option = node('option', item.name + ' | ' + (item.mode || 'session') + ' | ' + item.id);
          option.value = item.id;
          destination.append(option);
        }
        if (destinations.some((item) => item.id === selection.sessionId)) {
          destination.value = selection.sessionId;
          await prepare();
        } else if (!destinations.length)
          dialog.message.textContent = 'No active destination owned by you. Notes remain editable.';
      } catch (error) {
        if (current()) dialog.message.textContent = error.message;
      }
    },
    async saveResponseToNotes() {
      if (!(this._sessionNotesEnabled === true)) return;
      if (this.terminalLoadStates?.has(this.activeSessionId)) {
        this.showToast?.('Wait for the active terminal to finish loading, then select response text.', 'error');
        return;
      }
      // Capture the user's actual xterm selection synchronously, before focus/navigation changes.
      const raw = this.terminal?.getSelection?.() || '';
      const selectedText = this.cleanedTerminalSelection ? this.cleanedTerminalSelection(raw) : raw;
      const sourceSessionId = this.activeSessionId;
      if (!selectedText.trim() || !sourceSessionId) {
        this.showToast?.('Select terminal response text before saving it to notes.', 'error');
        return;
      }
      const dialog = this._notesSharingDialog('Save response to notes');
      const source = node('p', 'Source session: ' + sourceSessionId);
      const text = node('pre', selectedText);
      text.setAttribute('aria-label', 'Selected response');
      const notebook = field('select', 'Destination notebook');
      const targetPreview = node('pre', '');
      targetPreview.setAttribute('aria-label', 'Current notebook');
      const label = node('p', 'Append to the current saved notebook. Local editor drafts are retained.');
      let target = null,
        sequence = 0;
      const loadTarget = async () => {
        const requestSequence = ++sequence;
        confirm.disabled = true;
        target = null;
        if (!notebook.value || dialog.busy) return;
        try {
          const note = await this._notesRequest('/' + encodeURIComponent(notebook.value));
          if (!dialog.current() || requestSequence !== sequence) return;
          target = note;
          targetPreview.textContent = note.markdown;
          dialog.message.textContent = 'Review the current notebook, then confirm append.';
          confirm.disabled = false;
        } catch (error) {
          if (dialog.current() && requestSequence === sequence) {
            dialog.message.textContent = error.message + ' Selected response is retained here.';
            targetPreview.textContent = error.data?.raw || '';
          }
        }
      };
      const confirm = button('Confirm append', async () => {
        if (!dialog.current() || dialog.busy || !target) return;
        const captured = target;
        dialog.busy = true;
        confirm.disabled = true;
        notebook.disabled = true;
        reload.disabled = true;
        try {
          const saved = await this._notesRequest(
            '/' + encodeURIComponent(captured.metadata.id) + '/append-response',
            { revision: captured.revision, sourceSessionId, text: selectedText },
            'POST'
          );
          if (!dialog.current()) return;
          const state = this._notesController?.current;
          if (state?.id === saved.metadata.id && this._notesEditorElements?.id === state.id)
            this._notesController.external(saved);
          dialog.message.textContent = 'Selected response appended. Any local draft is retained.';
          this._refreshNotesList();
        } catch (error) {
          if (!dialog.current()) return;
          dialog.message.textContent =
            error.message + ' Selected response is retained. Review current content before confirming again.';
          targetPreview.textContent =
            error.current?.markdown ?? error.current?.raw ?? error.data?.raw ?? captured.markdown;
          target = null;
          dialog.busy = false;
          notebook.disabled = false;
          reload.disabled = false;
        }
      });
      confirm.disabled = true;
      const reload = button('Review current notebook again', loadTarget);
      notebook.addEventListener('change', loadTarget);
      dialog.content.append(
        source,
        text,
        label,
        notebook,
        node('h3', 'Current saved notebook'),
        targetPreview,
        reload,
        confirm
      );
      try {
        await this._initSessionNotes();
        if (!dialog.current()) return;
        const currentNote = this._notesEditorElements && this._notesController?.current?.note;
        const sourceNote = currentNote || (await this._notesRequest('/open', { sessionId: sourceSessionId }, 'POST'));
        const entries = await this._notesRequest('');
        if (!dialog.current()) return;
        const choices = new Map([[sourceNote.metadata.id, sourceNote]]);
        for (const entry of entries) if (entry.note) choices.set(entry.id, entry.note);
        for (const note of choices.values()) {
          const option = node('option', note.metadata.title + ' | ' + note.metadata.sessionId);
          option.value = note.metadata.id;
          notebook.append(option);
        }
        notebook.value = sourceNote.metadata.id;
        await loadTarget();
      } catch (error) {
        if (dialog.current()) dialog.message.textContent = error.message + ' Selected response is retained here.';
      }
    },
    // Selection is an explicit snapshot; sharing never injects notes automatically.
    getNotesSelection() {
      const state = this._notesController?.current;
      const editor = this._notesEditorElements?.markdown;
      if (!state || !editor) return null;
      return {
        notebookId: state.id,
        sessionId: state.note.metadata.sessionId,
        text: editor.value.slice(editor.selectionStart, editor.selectionEnd),
      };
    },
  });
})();
