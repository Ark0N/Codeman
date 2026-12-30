import {
  DOCUMENT_VERSION_MAX_FILE_BYTES,
  DOCUMENT_VERSION_MAX_TOTAL_BYTES,
  DOCUMENT_VERSION_MAX_TOTAL_COUNT,
} from './config/buffer-limits.js';
import { MAX_EDITABLE_BYTES } from './config/file-editing.js';

export interface DocumentVersionMeta {
  id: string;
  seq: number;
  timestamp: number;
  size: number;
  mtimeMs: number;
}

interface DocumentVersion extends DocumentVersionMeta {
  content: string;
}

interface DocumentHistory {
  versions: DocumentVersion[];
  bytes: number;
}

export class DocumentVersionStore {
  // Map order is least to most recently used.
  private readonly histories = new Map<string, DocumentHistory>();
  private bytes = 0;
  private count = 0;
  // IDs are never reused after eviction, with no per-file bookkeeping left behind.
  private nextId = 0;
  readonly maxVersionBytes: number;

  constructor(
    private readonly maxVersions = 50,
    private readonly maxFileBytes = DOCUMENT_VERSION_MAX_FILE_BYTES,
    private readonly maxTotalBytes = DOCUMENT_VERSION_MAX_TOTAL_BYTES,
    private readonly maxTotalCount = DOCUMENT_VERSION_MAX_TOTAL_COUNT
  ) {
    this.maxVersionBytes = Math.min(MAX_EDITABLE_BYTES, maxFileBytes, maxTotalBytes);
  }

  get totalBytes(): number {
    return this.bytes;
  }

  get totalVersions(): number {
    return this.count;
  }

  private touch(key: string): DocumentHistory | undefined {
    const history = this.histories.get(key);
    if (history) {
      this.histories.delete(key);
      this.histories.set(key, history);
    }
    return history;
  }

  private drop(key: string, history: DocumentHistory): void {
    this.bytes -= history.bytes;
    this.count -= history.versions.length;
    this.histories.delete(key);
  }

  record(sessionId: string, filePath: string, content: string, mtimeMs: number): DocumentVersion | null {
    const size = Buffer.byteLength(content, 'utf8');
    if (size > this.maxVersionBytes) return null;

    const key = `${sessionId}\0${filePath}`;
    const history = this.touch(key) ?? { versions: [], bytes: 0 };
    const latest = history.versions.at(-1);
    if (latest?.content === content) return null;

    const version = {
      id: `v${++this.nextId}`,
      seq: (latest?.seq ?? 0) + 1,
      timestamp: Date.now(),
      size,
      mtimeMs,
      content,
    };
    history.versions.push(version);
    history.bytes += size;
    this.bytes += size;
    this.count++;

    const fileCount = Math.min(this.maxVersions, this.maxTotalCount);
    const fileBytes = Math.min(this.maxFileBytes, this.maxTotalBytes);
    while (history.versions.length > fileCount || history.bytes > fileBytes) {
      const oldest = history.versions.shift()!;
      history.bytes -= oldest.size;
      this.bytes -= oldest.size;
      this.count--;
    }
    this.histories.set(key, history);

    for (const [otherKey, otherHistory] of this.histories) {
      if (this.bytes <= this.maxTotalBytes && this.count <= this.maxTotalCount) break;
      this.drop(otherKey, otherHistory);
    }
    return version;
  }

  list(sessionId: string, filePath: string): DocumentVersionMeta[] {
    const versions = this.touch(`${sessionId}\0${filePath}`)?.versions ?? [];
    return versions.map(({ id, seq, timestamp, size, mtimeMs }) => ({ id, seq, timestamp, size, mtimeMs }));
  }

  get(sessionId: string, filePath: string, versionId: string): DocumentVersion | undefined {
    return this.touch(`${sessionId}\0${filePath}`)?.versions.find((version) => version.id === versionId);
  }

  clearSession(sessionId: string): void {
    const prefix = `${sessionId}\0`;
    for (const [key, history] of this.histories) {
      if (key.startsWith(prefix)) this.drop(key, history);
    }
  }
}

export const documentVersionStore = new DocumentVersionStore();
