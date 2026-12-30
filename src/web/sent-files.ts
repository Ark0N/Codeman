import { basename } from 'node:path';
import { attachmentRegistry, registerExternalAttachment } from '../attachment-registry.js';
import { ATTACHMENT_HISTORY_LIMIT, buildExternalAttachmentHistoryItem } from '../session-attachment-history.js';
import type { Session } from '../session.js';
import type { ClaudeSentFiles } from './claude-response-transcript.js';

interface PublishedSentFile {
  name: string;
  size?: number;
  width?: number;
  height?: number;
  image?: boolean;
  attachmentId?: string;
  url?: string;
}

type PublishedSentFiles = Omit<ClaudeSentFiles, 'files'> & { files: PublishedSentFile[] };

export class SentFilePublisher {
  private readonly pending = new WeakMap<Session, Map<string, Promise<PublishedSentFile>>>();

  constructor(private readonly persist: (session: Session) => void) {}

  async publish(session: Session, sent: readonly ClaudeSentFiles[]): Promise<PublishedSentFiles[]> {
    const newest = new Map<string, string | undefined>();
    for (let index = sent.length - 1; index >= 0 && newest.size < ATTACHMENT_HISTORY_LIMIT; index--) {
      const group = sent[index];
      for (const file of group.files) {
        if (newest.size === ATTACHMENT_HISTORY_LIMIT) break;
        if (!newest.has(file.path)) newest.set(file.path, group.timestamp);
      }
    }

    const published = new Map<string, PublishedSentFile>();
    for (const path of newest.keys()) published.set(path, await this.look(session, path));

    const known = new Set(session.getAttachmentHistoryForPersist()?.map((item) => item.externalPath));
    let changed = false;
    for (const [path, timestamp] of [...newest].reverse()) {
      const id = published.get(path)?.attachmentId;
      const record = id ? attachmentRegistry.get(session.id, id) : undefined;
      if (!record || known.has(record.filePath)) continue;
      known.add(record.filePath);
      session.upsertAttachmentHistory(
        buildExternalAttachmentHistoryItem({
          sessionId: session.id,
          externalPath: record.filePath,
          size: record.size,
          mtimeMs: record.mtimeMs,
          timestamp: timestamp ? Date.parse(timestamp) : undefined,
          sentFile: true,
        })
      );
      changed = true;
    }
    if (changed) this.persist(session);

    return sent.map(({ after, turn, timestamp, caption, files }) => ({
      after,
      turn,
      timestamp,
      caption: files.reduce((text, file) => text.replaceAll(file.path, () => basename(file.path)), caption),
      files: files.map(({ path, width, height }) => {
        const file = published.get(path);
        return file?.attachmentId ? { ...file, width, height } : { name: basename(path) };
      }),
    }));
  }

  private async look(session: Session, path: string): Promise<PublishedSentFile> {
    const unavailable = { name: basename(path) };
    if (session.remote || session.isAdopted) return unavailable;

    let pending = this.pending.get(session);
    if (!pending) this.pending.set(session, (pending = new Map()));
    const existing = pending.get(path);
    if (existing) return existing;

    const check = registerExternalAttachment(session.id, path, {
      sessionWorkingDir: session.workingDir,
      sentFile: true,
    })
      .then((event) => ({
        name: event.fileName,
        size: event.size,
        image: event.attachmentType === 'image',
        attachmentId: event.attachmentId,
        url: event.rawUrl,
      }))
      .catch(() => unavailable)
      .finally(() => pending.delete(path));
    pending.set(path, check);
    return check;
  }
}
