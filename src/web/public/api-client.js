/**
 * @fileoverview Centralized API fetch helpers mixed into CodemanApp.prototype.
 *
 * Provides _api(), _apiJson(), _apiPost(), _apiPut(), _apiDelete() methods that handle
 * JSON serialization, Content-Type headers, and error swallowing. All API calls in the
 * frontend route through these helpers.
 *
 * @mixin Extends CodemanApp.prototype via Object.assign
 * @dependency app.js (CodemanApp class must be defined)
 * @loadorder 14 of 15 — loaded after session-ui.js
 */

// Codeman — Centralized API fetch helpers for CodemanApp
// Loaded after app.js (needs CodemanApp class defined)

Object.assign(CodemanApp.prototype, {
  /**
   * Send a JSON API request. Handles Content-Type, JSON serialization, and error swallowing.
   * @param {string} path - API path (e.g., '/api/sessions/123/input')
   * @param {object} [opts] - { method, body, signal }
   * @returns {Promise<Response|null>} Response or null on error
   */
  async _api(path, opts = {}) {
    await this._uiIdentityReady;
    // Direct API producers (approvals and Read My Mind) share the same gate. A resize
    // goes out before the first snapshot too; input waits for it.
    if (
      /^\/api\/sessions\/[^/]+\/resize$/.test(path)
        ? !this._uiMaySendResize()
        : /^\/api\/(?:sessions\/[^/]+\/(?:input|send-key)|approvals\/[^/]+\/answer)$/.test(path) &&
          !this._uiHoldsPriority()
    )
      return null;
    const { method = 'GET', body, signal } = opts;
    const fetchOpts = { method, signal };
    if (body !== undefined) {
      fetchOpts.headers = { 'Content-Type': 'application/json' };
      fetchOpts.body = JSON.stringify(body);
    }
    fetchOpts.headers = this._uiTabHeaders(fetchOpts.headers);
    try {
      const res = await fetch(path, fetchOpts);
      if (res.status === 409) {
        const error = await res
          .clone()
          .json()
          .catch(() => null);
        if (error?.errorCode === 'NOT_PRIORITY_HOLDER') void this._onUiPriorityDenied();
      }
      return res;
    } catch {
      return null;
    }
  },

  /**
   * Send a JSON API request and parse the response as JSON.
   * @param {string} path - API path
   * @param {object} [opts] - { method, body, signal }
   * @returns {Promise<any|null>} Parsed JSON or null on error
   */
  async _apiJson(path, opts = {}) {
    const res = await this._api(path, opts);
    if (!res || !res.ok) return null;
    let body;
    try {
      body = await res.json();
    } catch {
      return null;
    }
    // Uniform API envelope (stable HTTP contract): unwrap { success:true, data } → data;
    // { success:false } → null (errors also surface as a non-ok HTTP status above).
    // Legacy/bare bodies pass through unchanged.
    if (body && typeof body === 'object') {
      if (body.success === false) return null;
      if (body.success === true && 'data' in body) return body.data;
    }
    return body;
  },

  /**
   * POST JSON to an API endpoint (most common pattern).
   * @param {string} path - API path
   * @param {object} body - JSON body
   * @returns {Promise<Response|null>}
   */
  async _apiPost(path, body) {
    return this._api(path, { method: 'POST', body });
  },

  /**
   * PUT JSON to an API endpoint.
   * @param {string} path - API path
   * @param {object} body - JSON body
   * @returns {Promise<Response|null>}
   */
  async _apiPut(path, body) {
    return this._api(path, { method: 'PUT', body });
  },

  /**
   * DELETE an API resource.
   * @param {string} path - API path
   * @returns {Promise<Response|null>}
   */
  async _apiDelete(path) {
    return this._api(path, { method: 'DELETE' });
  },
});
