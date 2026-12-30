import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { RESERVED_LINK_SCHEMES, SettingsUpdateSchema } from '../src/web/schemas.js';

describe('custom desktop link scheme settings', () => {
  it('normalizes and deduplicates scheme names and preserves partial PUT semantics', () => {
    expect(SettingsUpdateSchema.parse({})).toEqual({});
    expect(SettingsUpdateSchema.parse({ customLinkSchemes: [] })).toEqual({ customLinkSchemes: [] });
    expect(SettingsUpdateSchema.parse({ customLinkSchemes: [' Evernote:// ', 'evernote:', 'My.App+V2'] })).toEqual({
      customLinkSchemes: ['evernote', 'my.app+v2'],
    });
  });

  it.each([
    'javascript',
    'data',
    'vbscript',
    'file',
    'blob',
    'about',
    'filesystem',
    'view-source',
    'http',
    'https',
    'mailto',
    'tel',
  ])('rejects reserved scheme %s after normalization', (scheme) => {
    expect(
      SettingsUpdateSchema.safeParse({ customLinkSchemes: ['evernote', ` ${scheme.toUpperCase()}:// `] }).success
    ).toBe(false);
  });

  it('validates the RFC 3986 alphabet and caps distinct normalized schemes at 20', () => {
    const valid = Array.from({ length: 20 }, (_, i) => `app+v${i}`);
    expect(SettingsUpdateSchema.parse({ customLinkSchemes: [...valid, ' APP+V0:// '] }).customLinkSchemes).toEqual(
      valid
    );
    expect(SettingsUpdateSchema.safeParse({ customLinkSchemes: ['a'.repeat(32)] }).success).toBe(true);
    for (const input of [
      'evernote',
      null,
      {},
      [42],
      [''],
      ['1bad'],
      ['my_app'],
      ['two words'],
      ['evernote:///'],
      ['a'.repeat(33)],
      [...valid, 'another'],
    ]) {
      expect(SettingsUpdateSchema.safeParse({ customLinkSchemes: input }).success, JSON.stringify(input)).toBe(false);
    }
  });

  it('reserves the same schemes in the browser as in the schema', () => {
    const constants = readFileSync(resolve(import.meta.dirname, '../src/web/public/constants.js'), 'utf8');
    const context = vm.createContext({});
    const browserList = vm.runInContext(`${constants}\n[...RESERVED_LINK_SCHEMES].join()`, context) as string;
    expect(browserList.split(',').sort()).toEqual([...RESERVED_LINK_SCHEMES].sort());
  });
});
