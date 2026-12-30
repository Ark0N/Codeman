/**
 * @fileoverview Pure helpers for the opt-in shared per-case run options (`caseSettings` in
 * settings.json) and project badges (`caseBadges`). They run inside `mutateSettingsFile()`, so
 * every change is serialised with the file's other writers: two devices saving different cases
 * both land, where a replacement map would let the second discard the first.
 */

import type { CaseBadge, CaseBadgeTone } from '../types/api.js';

export interface CaseRunOptions {
  agentTeams: boolean;
  opusContext1m: boolean;
}

const VALID_CASE_BADGE_TONES = new Set<string>(['violet', 'sky', 'amber', 'emerald', 'rose', 'indigo']);

/** Normalize a raw badge object; returns null when both code and tone are empty/invalid. */
export function normalizeCaseBadge(raw: unknown): CaseBadge | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const code = typeof obj.code === 'string' ? obj.code.trim() : '';
  const toneRaw = typeof obj.tone === 'string' ? obj.tone.trim() : '';
  const out: CaseBadge = {};
  if (/^[A-Za-z0-9]{1,3}$/.test(code)) out.code = code.toUpperCase();
  if (toneRaw && VALID_CASE_BADGE_TONES.has(toneRaw)) out.tone = toneRaw as CaseBadgeTone;
  return out.code || out.tone ? out : null;
}

/** Read one override from the persisted map. */
export function readCaseBadge(value: unknown, name: string): CaseBadge | null {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.hasOwn(value, name)) return null;
  return normalizeCaseBadge((value as Record<string, unknown>)[name]);
}

function asBadgeMap(value: unknown): Record<string, CaseBadge> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out: Record<string, CaseBadge> = Object.create(null);
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    const normalized = normalizeCaseBadge(raw);
    if (normalized) out[key] = normalized;
  }
  return out;
}

/** Return `caseBadges` with `name` updated (or removed when `badge` is null/empty). */
export function mergeCaseBadge(current: unknown, name: string, badge: CaseBadge | null): Record<string, CaseBadge> {
  const map = asBadgeMap(current);
  const normalized = normalizeCaseBadge(badge);
  if (!normalized) {
    delete map[name];
    return map;
  }
  map[name] = normalized;
  if (Object.keys(map).length > MAX_SHARED_CASES) throw new SharedCaseLimitError();
  return map;
}

/** Return `caseBadges` with `from` moved to `to`, or null when there is nothing to move. */
export function renameCaseBadges(current: unknown, from: string, to: string): Record<string, CaseBadge> | null {
  if (from === to) return null;
  const map = asBadgeMap(current);
  if (!current || typeof current !== 'object' || !Object.hasOwn(current, from)) return null;
  const { [from]: moved, ...rest } = map;
  return moved ? { ...rest, [to]: moved } : rest;
}

/** Return `caseBadges` without `name`, or null when it has no entry for it. */
export function dropCaseBadges(current: unknown, name: string): Record<string, CaseBadge> | null {
  const map = asBadgeMap(current);
  if (!current || typeof current !== 'object' || !Object.hasOwn(current, name)) return null;
  const { [name]: _gone, ...rest } = map;
  return rest;
}

/** Most cases the shared map holds, counted after a merge (the schema bounds one request, not the file). */
export const MAX_SHARED_CASES = 500;

export class SharedCaseLimitError extends Error {
  constructor() {
    super(`Shared case options are limited to ${MAX_SHARED_CASES} cases`);
    this.name = 'SharedCaseLimitError';
  }
}

function asMap(value: unknown): Record<string, CaseRunOptions> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, CaseRunOptions>) : {};
}

/** The stored map with `incoming` merged in per case. Throws SharedCaseLimitError past the limit. */
export function mergeCaseSettings(current: unknown, incoming: Record<string, CaseRunOptions>) {
  const merged = { ...asMap(current), ...incoming };
  if (Object.keys(merged).length > MAX_SHARED_CASES) throw new SharedCaseLimitError();
  return merged;
}

/** The map with `from` moved to `to`, or null when there is nothing to move. */
export function renameCaseSettings(current: unknown, from: string, to: string) {
  const map = asMap(current);
  if (!Object.hasOwn(map, from)) return null;
  const { [from]: moved, ...rest } = map;
  return { ...rest, [to]: moved };
}

/** The map without `name`, or null when it has no entry for it. */
export function dropCaseSettings(current: unknown, name: string) {
  const map = asMap(current);
  if (!Object.hasOwn(map, name)) return null;
  const { [name]: _gone, ...rest } = map;
  return rest;
}
