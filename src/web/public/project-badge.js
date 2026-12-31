/** Project badge resolution and safe rendering for the rail and Quick Switcher. */

(function initCodemanProjectBadge() {
  const TONES = ['violet', 'sky', 'amber', 'emerald', 'rose', 'indigo'];
  const TONE_SET = new Set(TONES);
  const COLOR_TO_TONE = {
    purple: 'violet',
    blue: 'sky',
    cyan: 'sky',
    orange: 'amber',
    yellow: 'amber',
    green: 'emerald',
    red: 'rose',
    pink: 'rose',
    indigo: 'indigo',
  };

  /**
   * Default 2-character uppercase monogram for a case/project name.
   * @param {string} caseName
   * @returns {string}
   */
  function computeDefaultMonogram(caseName) {
    const clean = String(caseName || '')
      .trim()
      .replace(/^[^A-Za-z0-9]+/, '');
    if (!clean) return 'CM';
    const parts = clean.split(/[^A-Za-z0-9]+/).filter(Boolean);
    if (parts.length >= 2) {
      return `${parts[0][0] || ''}${parts[1][0] || ''}`.toUpperCase();
    }
    const camel = clean.replace(/([a-z])([A-Z])/g, '$1 $2').split(/\s+/);
    if (camel.length >= 2) {
      return `${camel[0][0] || ''}${camel[1][0] || ''}`.toUpperCase();
    }
    return (clean.match(/^[A-Za-z0-9]+/)?.[0] || 'CM').slice(0, 2).toUpperCase();
  }

  /**
   * Deterministic tone from session color or case name hash.
   * @param {string} caseName
   * @param {string} [sessionColor]
   * @returns {'violet'|'sky'|'amber'|'emerald'|'rose'|'indigo'}
   */
  function computeDefaultTone(caseName, sessionColor) {
    if (sessionColor && Object.prototype.hasOwnProperty.call(COLOR_TO_TONE, sessionColor)) {
      return COLOR_TO_TONE[sessionColor];
    }
    const str = String(caseName || 'codeman');
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
      hash = (hash * 31 + str.charCodeAt(i)) | 0;
    }
    return TONES[Math.abs(hash) % TONES.length];
  }

  function findCaseEntry(caseName, cases) {
    const target = String(caseName || '').trim();
    if (!target || !Array.isArray(cases)) return null;
    let ciMatch = null;
    const targetLower = target.toLowerCase();
    for (const entry of cases) {
      if (!entry || typeof entry.name !== 'string') continue;
      if (entry.name === target) return entry;
      if (!ciMatch && entry.name.toLowerCase() === targetLower) ciMatch = entry;
    }
    return ciMatch;
  }

  /**
   * Resolves effective `{ caseName, code, tone, customCode, customTone }` using optional
   * per-case overrides from `CaseInfo.badge`.
   * @param {string} caseName
   * @param {Array<object>} [cases]
   * @param {string} [sessionColor]
   */
  function resolveCaseBadge(caseName, cases, sessionColor) {
    const safeCase = String(caseName || '').trim();
    const entry = findCaseEntry(safeCase, cases);
    const rawBadge = entry?.badge && typeof entry.badge === 'object' ? entry.badge : null;
    const rawCode = typeof rawBadge?.code === 'string' ? rawBadge.code.trim() : '';
    const customCode = /^[A-Za-z0-9]{1,3}$/.test(rawCode) ? rawCode.toUpperCase() : '';
    const rawTone = typeof rawBadge?.tone === 'string' ? rawBadge.tone.trim() : '';
    const customTone = rawTone && TONE_SET.has(rawTone) ? rawTone : '';
    return {
      caseName: entry?.name || safeCase,
      code: customCode || computeDefaultMonogram(entry?.name || safeCase),
      tone: customTone || computeDefaultTone(entry?.name || safeCase, sessionColor),
      customCode,
      customTone,
    };
  }

  function matchesCaseToken(token, caseName, candidates) {
    const tok = String(token || '')
      .trim()
      .toLowerCase();
    if (!tok) return false;
    if (candidates.has(tok)) return true;
    const caseLower = String(caseName || '')
      .trim()
      .toLowerCase();
    if (caseLower && tok.length >= 2 && caseLower.startsWith(tok)) return true;
    return false;
  }

  /**
   * Display-only name formatter that strips `<case>` while preserving slot (`w10`, `w12`, `s1`).
   * Never mutates stored session names.
   *
   * Examples (case = `codeman`):
   *   `w10-codeman: Proposal to bring T3` -> `{ slot: 'w10', topic: 'Proposal to bring T3', displayText: 'w10 Proposal to bring T3', strippedCase: true }`
   *   `w12-codeman`                        -> `{ slot: 'w12', topic: '',                      displayText: 'w12',                      strippedCase: true }`
   *   `codeman: Quick fix`                 -> `{ slot: '',    topic: 'Quick fix',             displayText: 'Quick fix',                strippedCase: true }`
   *   `s1-sm: Fix triage` (case=`smobile`) -> `{ slot: 's1',  topic: 'Fix triage',            displayText: 's1 Fix triage',            strippedCase: true }`
   *
   * @param {string} rawName
   * @param {string} [caseName]
   * @param {string} [badgeCode]
   */
  function formatSessionDisplayName(rawName, caseName, badgeCode) {
    const name = String(rawName || '');
    if (!name) return { slot: '', topic: '', displayText: '', strippedCase: false };

    const candidates = new Set();
    for (const candidate of [caseName, badgeCode, computeDefaultMonogram(caseName)]) {
      const clean = String(candidate || '')
        .trim()
        .toLowerCase();
      if (clean) candidates.add(clean);
    }

    const withTopic = /^(w\d+|s\d+)[-_]([a-zA-Z0-9._-]+):\s*(.+)$/.exec(name);
    if (withTopic && matchesCaseToken(withTopic[2], caseName, candidates)) {
      const slot = withTopic[1];
      const topic = withTopic[3];
      return { slot, topic, displayText: `${slot} ${topic}`, strippedCase: true };
    }

    const slotOnly = /^(w\d+|s\d+)[-_]([a-zA-Z0-9._-]+)$/.exec(name);
    if (slotOnly && matchesCaseToken(slotOnly[2], caseName, candidates)) {
      const slot = slotOnly[1];
      return { slot, topic: '', displayText: slot, strippedCase: true };
    }

    const caseColon = /^([a-zA-Z0-9._-]+):\s*(.+)$/.exec(name);
    if (caseColon && matchesCaseToken(caseColon[1], caseName, candidates)) {
      const topic = caseColon[2];
      return { slot: '', topic, displayText: topic, strippedCase: true };
    }

    return { slot: '', topic: name, displayText: name, strippedCase: false };
  }

  /**
   * Builds DOM nodes representing a formatted session display name.
   * @param {Document} doc
   * @param {{ slot: string, topic: string }} formatted
   * @returns {Node[]}
   */
  function renderSessionNameNodes(doc, formatted) {
    if (!formatted || typeof formatted !== 'object') return [doc.createTextNode('')];
    const slot = String(formatted.slot || '');
    const topic = String(formatted.topic || '');
    if (slot && topic) {
      const slotEl = doc.createElement('span');
      slotEl.className = 'pb-slot';
      slotEl.textContent = slot;
      const topicEl = doc.createElement('span');
      topicEl.className = 'pb-topic';
      topicEl.textContent = topic;
      return [slotEl, topicEl];
    }
    if (slot) {
      const slotEl = doc.createElement('span');
      slotEl.className = 'pb-slot pb-slot--solo';
      slotEl.textContent = slot;
      return [slotEl];
    }
    const topicEl = doc.createElement('span');
    topicEl.className = 'pb-topic';
    topicEl.textContent = topic;
    return [topicEl];
  }

  function renderSessionNameHtml(doc, formatted) {
    return renderSessionNameNodes(doc, formatted)
      .map((node) => node.outerHTML)
      .join('');
  }

  /** Build an inert badge with a validated monogram and a fixed palette class. */
  function createBadgeEl(doc, badge, { group = false } = {}) {
    const code = /^[A-Z0-9]{1,3}$/.test(badge?.code || '') ? badge.code : 'CM';
    const tone = TONE_SET.has(badge?.tone) ? badge.tone : 'violet';
    const el = doc.createElement('span');
    el.className = `pb-badge pb-badge--${tone}`;
    if (code.length === 3) el.classList.add('pb-badge--3ch');
    if (group) el.classList.add('pb-badge--group');
    el.textContent = code;
    if (badge?.caseName) el.title = badge.caseName;
    el.setAttribute('aria-hidden', 'true');
    el.setAttribute('data-i18n-skip', '');
    return el;
  }

  if (typeof window !== 'undefined') {
    window.CodemanProjectBadge = {
      TONES: Object.freeze(TONES),
      computeDefaultMonogram,
      computeDefaultTone,
      resolveCaseBadge,
      formatSessionDisplayName,
      renderSessionNameNodes,
      renderSessionNameHtml,
      createBadgeEl,
    };
  }
})();
