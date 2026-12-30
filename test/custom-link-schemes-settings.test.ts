import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { SettingsUpdateSchema } from '../src/web/schemas.js';

function readReservedSchemes(relPath: string): string[] {
  const source = readFileSync(resolve(process.cwd(), relPath), 'utf8');
  const match = source.match(/const RESERVED_LINK_SCHEMES = new Set\(\[([\s\S]*?)\]\);/);
  if (!match) throw new Error(`RESERVED_LINK_SCHEMES not found in ${relPath}`);
  return [...match[1].matchAll(/'([^']+)'/g)].map((m) => m[1]).sort();
}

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

  it('keeps RESERVED_LINK_SCHEMES identical between constants.js and schemas.ts', () => {
    expect(readReservedSchemes('src/web/public/constants.js')).toEqual(readReservedSchemes('src/web/schemas.ts'));
  });

  it('announces solo window redock on pagehide only so external handoff beforeunload does not redock', () => {
    const source = readFileSync(resolve(process.cwd(), 'src/web/public/app.js'), 'utf8');
    const start = source.indexOf('_initWindowChannel() {');
    const end = source.indexOf('\n  _postWindowMessage(', start);
    if (start < 0 || end < 0) throw new Error('_initWindowChannel not found in app.js');
    const methodSource = source.slice(start, end);
    const addEventListener = vi.fn();
    const postWindowMessage = vi.fn();
    class FakeChannel {
      onmessage: unknown = null;
    }
    const init = runInNewContext(`({ ${methodSource} })._initWindowChannel`, {
      BroadcastChannel: FakeChannel,
      window: { addEventListener },
    }) as () => void;
    init.call({
      isSoloWindow: true,
      soloSessionId: 's-1',
      _postWindowMessage: postWindowMessage,
      _onWindowMessage: vi.fn(),
    });

    expect(postWindowMessage).toHaveBeenCalledWith({ type: 'detached', id: 's-1' });
    const events = addEventListener.mock.calls.map(([event]) => event);
    expect(events).toEqual(['pagehide']);
    const handler = addEventListener.mock.calls[0][1] as () => void;
    handler();
    expect(postWindowMessage).toHaveBeenLastCalledWith({ type: 'redocked', id: 's-1' });
  });
});
