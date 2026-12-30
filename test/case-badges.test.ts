/**
 * @fileoverview Unit and schema tests for per-case project badge persistence.
 */

import { describe, expect, it } from 'vitest';
import { dropCaseBadges, mergeCaseBadge, normalizeCaseBadge, renameCaseBadges } from '../src/web/case-state-sync.js';
import { CaseBadgeUpdateSchema, SettingsUpdateSchema, UpdateCaseSchema } from '../src/web/schemas.js';

describe('case badge persistence helpers', () => {
  it('normalizes valid short codes to uppercase and rejects invalid values', () => {
    expect(normalizeCaseBadge({ code: 'cd', tone: 'emerald' })).toEqual({ code: 'CD', tone: 'emerald' });
    expect(normalizeCaseBadge({ code: ' kb ' })).toEqual({ code: 'KB' });
    expect(normalizeCaseBadge({ tone: 'sky' })).toEqual({ tone: 'sky' });
    expect(normalizeCaseBadge({ code: '', tone: '' })).toBeNull();
    expect(normalizeCaseBadge({ code: 'TOOLONG', tone: 'invalid' })).toBeNull();
    expect(normalizeCaseBadge(null)).toBeNull();
    expect(normalizeCaseBadge({ code: '<img src=x onerror=alert(1)>', tone: '#fff' })).toBeNull();
    expect(normalizeCaseBadge({ code: '\u00df' })).toBeNull();
  });

  it('merges, renames, and drops badge entries cleanly', () => {
    let map = mergeCaseBadge({}, 'codeman', { code: 'cd', tone: 'emerald' });
    map = mergeCaseBadge(map, 'smobile', { code: 'sm', tone: 'amber' });
    expect(map).toEqual({
      codeman: { code: 'CD', tone: 'emerald' },
      smobile: { code: 'SM', tone: 'amber' },
    });

    // Clearing removes the entry without touching siblings.
    map = mergeCaseBadge(map, 'smobile', null);
    expect(map).toEqual({ codeman: { code: 'CD', tone: 'emerald' } });

    const renamed = renameCaseBadges(map, 'codeman', 'codeman-ng');
    expect(renamed).toEqual({ 'codeman-ng': { code: 'CD', tone: 'emerald' } });
    expect(renameCaseBadges(map, 'missing', 'other')).toBeNull();

    expect(dropCaseBadges(renamed, 'codeman-ng')).toEqual({});
    expect(dropCaseBadges(renamed, 'missing')).toBeNull();
    expect(dropCaseBadges({ old: { tone: 'red' } }, 'old')).toEqual({});
    const special = mergeCaseBadge({}, '__proto__', { code: 'AB' });
    expect(Object.hasOwn(special, '__proto__')).toBe(true);
    expect(JSON.stringify(special)).toBe('{"__proto__":{"code":"AB"}}');
  });

  it('validates CaseBadgeUpdateSchema and UpdateCaseSchema', () => {
    expect(CaseBadgeUpdateSchema.parse({ code: 'CD', tone: 'emerald' })).toEqual({ code: 'CD', tone: 'emerald' });
    expect(CaseBadgeUpdateSchema.safeParse({ code: '', tone: '' }).success).toBe(false);
    expect(CaseBadgeUpdateSchema.safeParse({ code: 'ABCD' }).success).toBe(false);
    expect(CaseBadgeUpdateSchema.safeParse({ code: 'A!' }).success).toBe(false);
    expect(CaseBadgeUpdateSchema.safeParse({ tone: 'neon' }).success).toBe(false);
    expect(UpdateCaseSchema.safeParse({ badge: { code: 'KB', tone: 'sky' } }).success).toBe(true);
    expect(UpdateCaseSchema.safeParse({ badge: null }).success).toBe(true);
    expect(UpdateCaseSchema.safeParse({}).success).toBe(false);
    expect(UpdateCaseSchema.safeParse({ badge: {}, name: 'new-name' }).success).toBe(false);
    expect(SettingsUpdateSchema.safeParse({ projectBadgesEnabled: true }).success).toBe(true);
    expect(SettingsUpdateSchema.safeParse({ projectBadgesEnabled: 'true' }).success).toBe(false);
    expect(SettingsUpdateSchema.safeParse({ caseBadges: {} }).success).toBe(false);
  });
});
