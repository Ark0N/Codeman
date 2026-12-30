import { describe, expect, it } from 'vitest';
import { DocumentVersionStore } from '../src/document-version-store.js';

describe('DocumentVersionStore', () => {
  it('stores distinct consecutive snapshots and lists metadata in capture order', () => {
    const store = new DocumentVersionStore();
    const first = store.record('session', '/draft.md', 'first', 10)!;
    expect(store.record('session', '/draft.md', 'first', 20)).toBeNull();
    const second = store.record('session', '/draft.md', 'second', 30)!;
    const reverted = store.record('session', '/draft.md', 'first', 40)!;
    const versions = store.list('session', '/draft.md');
    expect(versions.map((version) => version.id)).toEqual([first.id, second.id, reverted.id]);
    expect(versions[0]).toMatchObject({ seq: 1, size: 5, mtimeMs: 10 });
    expect(versions[0]).not.toHaveProperty('content');
    expect(store.get('session', '/draft.md', first.id)?.content).toBe('first');
  });

  it('keeps the latest 50 versions of a document by default', () => {
    const store = new DocumentVersionStore();
    for (let i = 0; i < 51; i++) store.record('session', '/draft.md', String(i), i);
    const versions = store.list('session', '/draft.md');
    expect(versions).toHaveLength(50);
    expect(versions[0].seq).toBe(2);
    expect(store.totalVersions).toBe(50);
  });

  it('uses UTF-8 byte counts and evicts the oldest revisions at the document byte limit', () => {
    const store = new DocumentVersionStore(50, 5, 20);
    store.record('session', '/draft.md', '\u00e9\u00e9', 1);
    expect(store.totalBytes).toBe(4);
    store.record('session', '/draft.md', 'se', 2);
    expect(store.totalBytes).toBe(2);
    expect(store.list('session', '/draft.md')).toHaveLength(1);
  });

  it('skips a single version above 512 KiB and keeps the previous snapshots', () => {
    const store = new DocumentVersionStore();
    expect(store.maxVersionBytes).toBe(524_288);
    store.record('session', '/draft.md', 'a'.repeat(524_288), 1);
    expect(store.totalBytes).toBe(524_288);
    expect(store.record('session', '/draft.md', 'a'.repeat(524_289), 2)).toBeNull();
    expect(store.list('session', '/draft.md')).toHaveLength(1);
  });

  it('evicts the least recently used document at the global byte cap', () => {
    const store = new DocumentVersionStore(50, 6, 8);
    const first = store.record('session', '/draft.md', 'abcd', 1)!;
    const dropped = store.record('session', '/other.md', 'efgh', 2)!;
    expect(store.get('session', '/draft.md', first.id)).toBeDefined();
    store.record('other-session', '/draft.md', 'ijkl', 3);
    expect(store.list('session', '/other.md')).toEqual([]);
    expect(store.list('session', '/draft.md')).toHaveLength(1);
    expect(store.totalBytes).toBe(8);
    const recaptured = store.record('session', '/other.md', 'efgh', 4)!;
    expect(recaptured.id).not.toBe(dropped.id);
  });

  it('enforces the default 16 MiB per-file and 64 MiB global byte budgets', () => {
    const store = new DocumentVersionStore();
    const chunks = ['a'.repeat(524_288), 'b'.repeat(524_288)];
    for (let file = 0; file < 5; file++) {
      const path = `/draft-${file}.md`;
      for (let i = 0; i < 33; i++) store.record('session', path, chunks[i % 2], i);
      expect(store.list('session', path)).toHaveLength(32);
    }
    expect(store.totalBytes).toBe(67_108_864);
    expect(store.totalVersions).toBe(128);
    expect(store.list('session', '/draft-0.md')).toEqual([]);
  });

  it('bounds total snapshots even across empty files', () => {
    const store = new DocumentVersionStore();
    for (let i = 0; i < 1_001; i++) store.record('session', `/empty-${i}.txt`, '', i);
    expect(store.totalBytes).toBe(0);
    expect(store.totalVersions).toBe(1_000);
    expect(store.list('session', '/empty-0.txt')).toEqual([]);
    expect(store.list('session', '/empty-1000.txt')).toHaveLength(1);
  });

  it('prunes only the closed session and releases its byte and count accounting', () => {
    const store = new DocumentVersionStore();
    store.record('session', '/draft.md', 'abc', 1);
    store.record('session', '/other.md', 'abcd', 1);
    store.record('session-2', '/draft.md', 'de', 1);
    store.clearSession('session');
    expect(store.list('session', '/draft.md')).toEqual([]);
    expect(store.list('session', '/other.md')).toEqual([]);
    expect(store.list('session-2', '/draft.md')).toHaveLength(1);
    expect(store.totalBytes).toBe(2);
    expect(store.totalVersions).toBe(1);
  });
});
