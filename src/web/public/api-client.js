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
   * Sends X-Requested-With: fetch so plain HTTP LAN servers can suppress Basic Auth prompts.
   * @param {string} path - API path (e.g., '/api/sessions/123/input')
   * @param {object} [opts] - { method, body, signal, headers }
   * @returns {Promise<Response|null>} Response or null on error
   */
  async _api(path, opts = {}) {
    const { method = 'GET', body, signal, headers: extraHeaders } = opts;
    const headers = { 'X-Requested-With': 'fetch' };
    if (extraHeaders) {
      if (typeof Headers !== 'undefined' && extraHeaders instanceof Headers) {
        extraHeaders.forEach((value, key) => {
          headers[key] = value;
        });
      } else if (Array.isArray(extraHeaders)) {
        for (const [key, value] of extraHeaders) headers[key] = value;
      } else {
        Object.assign(headers, extraHeaders);
      }
    }
    const fetchOpts = { method, signal, headers };
    if (body !== undefined) {
      if (!Object.keys(headers).some((key) => key.toLowerCase() === 'content-type')) {
        headers['Content-Type'] = 'application/json';
      }
      fetchOpts.body = JSON.stringify(body);
    }
    try {
      const res = await fetch(path, fetchOpts);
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
