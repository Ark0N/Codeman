/**
 * @fileoverview File browser and streaming routes.
 * Provides directory listing, file content preview, raw file serving, tail
 * streaming, the File Viewer edit-mode write path (edit=1 read +
 * PUT /api/sessions/:id/file-content; policy in src/config/file-editing.ts,
 * design in docs/file-viewer-edit-plan.md), and the Files panel's delete
 * (DELETE /api/sessions/:id/files?path=: one regular file, the edit route's
 * confinement and guards, symbolic links refused), rename and new folder
 * (POST /api/sessions/:id/files/rename and .../files/mkdir: one name in the same
 * folder, delete's guards on both ends, nothing ever replaced), upload
 * (POST /api/sessions/:id/files/upload: one file into a workspace folder under the
 * prompt-upload size cap and type list, never over an existing name).
 */

import { FastifyInstance, type FastifyReply } from 'fastify';
import {
  basename as pathBasename,
  dirname,
  extname,
  isAbsolute,
  join,
  posix as pathPosix,
  relative,
  resolve,
  sep,
} from 'node:path';
import { constants, createReadStream, realpathSync, type Dirent, type Stats } from 'node:fs';
import type { Readable } from 'node:stream';
import fs from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import type {
  ApiResponse,
  FilesystemBrowseData,
  FilesystemBrowseEntry,
  FilesystemBrowseRoot,
  FilesystemPreviewKind,
  FileDeleteData,
  FileEntryWriteData,
  FileWriteData,
  LazyFileListingData,
} from '../../types.js';
import { ApiErrorCode, createErrorResponse, getErrorMessage } from '../../types.js';
import { compileFileQuery } from '../../utils/file-query.js';
import { describeUnknownPath, probePathKind } from '../../utils/bounded-path-probe.js';
import { fileStreamManager } from '../../file-stream-manager.js';
import { documentVersionStore } from '../../document-version-store.js';
import { wordDiff } from '../../utils/word-diff.js';
import type { Session } from '../../session.js';
import {
  AUDIO_ATTACHMENT_EXTENSIONS,
  AttachmentRegistrationError,
  attachmentRecordToEvent,
  attachmentRegistry,
  buildFileThumbnailRoute,
  getAttachmentType,
  isSupportedAttachmentExtension,
  registerExternalAttachment,
  TEXT_ATTACHMENT_EXTENSIONS,
  VIDEO_ATTACHMENT_EXTENSIONS,
  type AttachmentRecord,
} from '../../attachment-registry.js';
import {
  FolderListingError,
  folderFilePath,
  folderGrants,
  folderAllowedForUser,
  listFolder,
  validFolderFileName,
} from '../../folder-listing.js';
import { generateFirstPageThumbnail } from '../../document-thumbnailer.js';
import { getOfficePreviewPdfPath, getPreviewPdfDownloadName } from '../../document-preview-cache.js';
import { sanitizeAttachmentHistoryItem } from '../../session-attachment-history.js';
import {
  isBlockedAttachmentDirectory,
  isBlockedAttachmentPath,
  isOutsideWorktreeRootRefused,
  isUnderTree,
  loadAttachmentGuardConfig,
} from '../../config/attachment-guard.js';
import { isMultiUserMode, userSpacePath } from '../../config/multiuser.js';
import { getDataDir } from '../../config/instance.js';
import { PATH_PROBE_TIMEOUT_MS } from '../../config/path-probe.js';
import { foldPathCase, isCaseLockInside, isCasePathLocked, isCaseSessionStarting } from '../../case-rename.js';
import {
  CASES_DIR,
  canAccessOwned,
  findSessionOrFail,
  getAuthUser,
  parseBody,
  readJsonConfig,
  resolveCasesDir,
  SETTINGS_PATH,
  validateLocalSessionFilePath,
  validateSessionFilePath,
  validateSessionFilePathLexical,
} from '../route-helpers.js';
import type { FastifyRequest } from 'fastify';
import type { SessionAttachmentHistoryItem, SessionRemote, SessionState } from '../../types/session.js';
import { classifyDotGit, type LiveWorktree } from '../../live-worktree.js';
import {
  RemoteFileAccessError,
  remoteCreateReadStream,
  remoteProbePaths,
  remoteReadFile,
  type RemoteProbe,
} from '../../remote-files.js';
import { MAX_PASTE_IMAGE_BYTES, downloadTooLargeMessage, exceedsDownloadLimit } from '../../config/buffer-limits.js';
import {
  ALLOWED_DOCUMENT_EXTS,
  ALLOWED_UPLOAD_IMAGE_EXTS,
  imageMagicMatchesExt,
  multipartUploadOriginOk,
} from './session-routes.js';
import { parseByteRange } from '../http-range.js';
import { isSensitivePath } from '../sensitive-path.js';
import { forgetUserFile, noteUserFile } from '../../user-file-notes.js';
import { SseEvent } from '../sse-events.js';
import type { ConfigPort, EventPort, SessionPort } from '../ports/index.js';
import {
  FilesystemBrowseQuerySchema,
  FileEntryNameSchema,
  FileMkdirSchema,
  FileRenameSchema,
  FileUploadQuerySchema,
  FilesystemMkdirSchema,
  FilesystemPreviewQuerySchema,
  FileWriteSchema,
  DocumentVersionsQuerySchema,
  DocumentDiffQuerySchema,
  DocumentRollbackSchema,
  LazyFileListingQuerySchema,
  FileListingCursorSchema,
} from '../schemas.js';
import {
  MAX_EDITABLE_BYTES,
  applyEol,
  detectEol,
  isDeniedEditRelativePath,
  isEditableFileName,
} from '../../config/file-editing.js';

/**
 * Upper bound on an XLSX the browser preview will fetch (`?preview=true`).
 * Parsing happens client-side in spreadsheet-preview-worker.js, so this caps
 * what a single preview can hand the worker; the renderer refuses the same size
 * before fetching. An explicit download is unaffected (global download cap).
 */
export const MAX_XLSX_BROWSER_PREVIEW_BYTES = 10 * 1024 * 1024;

/** Whether a raw request is an XLSX browser preview over the preview cap. */
function exceedsXlsxPreviewLimit(extension: string, query: { preview?: string; download?: string }, size: number) {
  return (
    extension === 'xlsx' &&
    query.preview === 'true' &&
    query.download !== 'true' &&
    size > MAX_XLSX_BROWSER_PREVIEW_BYTES
  );
}

function sendXlsxPreviewTooLarge(reply: FastifyReply, size: number): void {
  reply
    .code(413)
    .send(
      createErrorResponse(
        ApiErrorCode.INVALID_INPUT,
        `File too large to preview (${Math.ceil(size / 1024 / 1024)}MB > ${MAX_XLSX_BROWSER_PREVIEW_BYTES / 1024 / 1024}MB limit)`
      )
    );
}

const MIME_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  ico: 'image/x-icon',
  bmp: 'image/bmp',
  // Media needs a real type, not the octet-stream fallback: a <video>/<audio>
  // element refuses to decode an unknown type, so a missing entry here presents
  // as a player that renders and then does nothing.
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  m4v: 'video/x-m4v',
  ogv: 'video/ogg',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  flac: 'audio/flac',
  opus: 'audio/opus',
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  json: 'application/json',
  md: 'text/markdown',
  txt: 'text/plain',
};

function buildContentDisposition(disposition: 'inline' | 'attachment', fileName: string): string {
  const cleaned = fileName.replace(/["\\\r\n]/g, '_');
  const fallback = cleaned.replace(/[^\x20-\x7e]/g, '_') || 'file';
  const encoded = encodeURIComponent(cleaned).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `${disposition}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

function sendRawStream(reply: FastifyReply, content: Readable, cleanup?: () => void): void {
  const headers = reply.getHeaders();
  // hijack() answers on reply.raw, which keeps Fastify's own status handling out
  // of the picture — so a 206 set with reply.code() has to be carried across by
  // hand or a partial body would go out labelled 200 and the browser would treat
  // it as the whole file.
  const statusCode = reply.statusCode;
  reply.hijack();
  reply.raw.statusCode = statusCode;

  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined) {
      reply.raw.setHeader(name, value);
    }
  }

  // A remote body is an `ssh` child process, not a file handle: it has to be reaped
  // when the client goes away (tab closed, video seek, a cancelled fetch), or the
  // ssh process outlives the request. Registered here because this is the one place
  // that owns the response's lifecycle.
  //
  // ⚠️ Check BEFORE attaching: the guard probe that ran ahead of this is an ssh round
  // trip, and a client that gave up during it has already closed the response, so
  // `close` has already fired and a listener attached now would never run. The
  // `open()` call above still spawned the body's ssh child; reap it here instead.
  if (reply.raw.destroyed) {
    cleanup?.();
    content.destroy();
    return;
  }
  if (cleanup) {
    reply.raw.on('close', cleanup);
  }

  content.on('error', (err) => {
    if (reply.raw.headersSent) {
      reply.raw.destroy(err);
      return;
    }

    reply.raw.statusCode = 500;
    reply.raw.end('Failed to read file');
  });
  content.pipe(reply.raw);
}

/**
 * Where a response body's bytes come from. Local files and remote (SSH) files share
 * the range math below; only the source differs.
 */
interface FileBodySource {
  content: Readable;
  cleanup?: () => void;
}

/** Byte source for a LOCAL file (the historical, only path). Shared with html-view-routes.ts. */
export function localFileSource(resolvedPath: string) {
  return (range?: { start: number; end: number }): FileBodySource => ({
    content: createReadStream(resolvedPath, range ? { start: range.start, end: range.end } : undefined),
  });
}

/**
 * Stream a file body, honoring a `Range` request header.
 *
 * Callers set Content-Type/Content-Disposition first; this adds the
 * range-related headers and the body. Range support is what makes the file
 * viewer's `<video>`/`<audio>` seekable: with a plain 200 and no
 * `Accept-Ranges`, Chrome reports `video.seekable` as `[0, 0]`, the scrub bar
 * does nothing and `currentTime = x` is silently reverted (measured against an
 * 18MB mp4 before this existed). It also stops each seek from re-reading the
 * whole file into memory.
 *
 * `open` supplies the bytes for the (optional) range, which is what lets a remote
 * case reuse this instead of re-implementing the 206/416 contract: same headers,
 * same status codes, whether the file sits on this host or behind an ssh pipe.
 *
 * Exported for the rendered-HTML route (html-view-routes.ts), so a page's own
 * `<video>`/`<audio>` can seek as well.
 */
export function sendFileBody(
  reply: FastifyReply,
  size: number,
  rangeHeader: string | string[] | undefined,
  open: (range?: { start: number; end: number }) => FileBodySource
): void {
  reply.header('Accept-Ranges', 'bytes');
  const range = parseByteRange(rangeHeader, size);

  if (range.kind === 'unsatisfiable') {
    reply
      .code(416)
      .header('Content-Range', `bytes */${size}`)
      .type('application/json; charset=utf-8')
      .send(createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Requested range not satisfiable'));
    return;
  }

  if (range.kind === 'partial') {
    reply.code(206);
    reply.header('Content-Range', `bytes ${range.start}-${range.end}/${size}`);
    reply.header('Content-Length', range.end - range.start + 1);
    const { content, cleanup } = open({ start: range.start, end: range.end });
    sendRawStream(reply, content, cleanup);
    return;
  }

  reply.header('Content-Length', size);
  const { content, cleanup } = open();
  sendRawStream(reply, content, cleanup);
}

async function serveRawFile(
  reply: FastifyReply,
  target: FileTarget,
  size: number,
  fileName: string,
  extension: string,
  download?: boolean,
  rangeHeader?: string | string[]
): Promise<void> {
  if (exceedsDownloadLimit(size)) {
    reply.code(413).send(createErrorResponse(ApiErrorCode.INVALID_INPUT, downloadTooLargeMessage(size)));
    return;
  }
  // Markup is download-only: served with a renderable type on our own origin it
  // would be stored XSS. SVG was always here; HTML/HTM join it now that the text
  // family is servable, so widening what can be READ never widened what can RUN.
  // The preview overlay reads these through `fetch()`, which ignores the
  // disposition, so the source view of a clicked .html still works. Rendering it
  // as a page is html-view-routes.ts's job (sandboxed, opaque origin), never this
  // route's.
  const markupOnly = extension === 'svg' || extension === 'html' || extension === 'htm';
  if (download || markupOnly) {
    reply.header(
      'Content-Type',
      markupOnly ? 'application/octet-stream' : MIME_TYPES[extension] || 'application/octet-stream'
    );
    reply.header('Content-Disposition', buildContentDisposition('attachment', fileName));
    reply.header('X-Content-Type-Options', 'nosniff');
    sendFileBody(reply, size, rangeHeader, fileTargetSource(target));
    return;
  }

  // Plain text with no dedicated MIME entry (code, config, logs, csv, xml) goes
  // out as inert text/plain rather than the octet-stream fallback, matching what
  // the path picker already does. Never a type the browser would execute.
  if (!MIME_TYPES[extension] && TEXT_ATTACHMENT_EXTENSIONS.has(extension)) {
    reply.header('Content-Type', 'text/plain; charset=utf-8');
    reply.header('Content-Disposition', buildContentDisposition('inline', fileName));
    reply.header('X-Content-Type-Options', 'nosniff');
    sendFileBody(reply, size, rangeHeader, fileTargetSource(target));
    return;
  }

  reply.header('Content-Type', MIME_TYPES[extension] || 'application/octet-stream');
  reply.header('Content-Disposition', buildContentDisposition('inline', fileName));
  reply.header('X-Content-Type-Options', 'nosniff');
  sendFileBody(reply, size, rangeHeader, fileTargetSource(target));
}

function getAttachmentOr404(
  reply: FastifyReply,
  sessionId: string,
  attachmentId: string
): AttachmentRecord | undefined {
  const record = attachmentRegistry.get(sessionId, attachmentId);
  if (!record) {
    reply.code(404).send(createErrorResponse(ApiErrorCode.NOT_FOUND, 'Attachment not found'));
    return undefined;
  }
  return record;
}

/**
 * A registered attachment that passed the guard, plus the remote stat the resolution
 * already paid for (absent for a local file, where callers stat it themselves).
 */
interface ServableAttachment {
  path: string;
  probe?: RemoteProbe;
}

/**
 * COD-53 defense-in-depth: refuse to stream a record whose underlying path is
 * blocked by the active attachment-guard policy, even though registration
 * already blocks them. Guards against records that predate the guard or were
 * crafted to point at a sensitive file. Resolves symlinks before the check so a
 * record pointing at a symlink that now resolves to a sensitive target is also
 * caught; if the path can't be resolved (deleted/unreadable) the check still
 * runs on the stored path. When workspace confinement is enabled it additionally
 * rejects any record outside the session workspace. Returns null (and sends a
 * 403) when blocked.
 *
 * A remote case resolves the same checks on the remote host (see
 * {@link resolveServableRemoteAttachment}); `scope` — not just the working dir — is
 * what tells the two apart, because the same absolute path STRING means a different
 * file on each host.
 */
async function resolveServableAttachmentPath(
  reply: FastifyReply,
  record: AttachmentRecord,
  scope: SessionFileScope
): Promise<ServableAttachment | null> {
  if (scope.remote) {
    return resolveServableRemoteAttachment(reply, record, scope);
  }

  let pathToCheck = record.filePath;
  let resolved = false;
  try {
    pathToCheck = realpathSync(record.filePath);
    resolved = true;
  } catch {
    // Fall back to the stored (already realpath-resolved at registration) path.
  }

  const guard = await loadAttachmentGuardConfig();

  const blocked =
    isBlockedAttachmentPath(pathToCheck, guard.blockedTrees) ||
    isBlockedAttachmentPath(record.filePath, guard.blockedTrees) ||
    (guard.confineToWorkspace && (!scope.workingDir || !validateSessionFilePath(scope.workingDir, pathToCheck)));

  if (blocked) {
    reply.code(403).send(createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Access to this file is blocked'));
    return null;
  }
  // Serve the freshly-resolved path, not the stored one: if a path component
  // became a symlink after registration, the guard checked the resolved target
  // but streaming record.filePath would follow the symlink to a swapped file.
  return { path: resolved ? pathToCheck : record.filePath };
}
/**
 * Remote counterpart of {@link resolveServableAttachmentPath}.
 *
 * The record's stored path was already symlink-resolved on the remote host at
 * registration time; re-probing keeps the same defense-in-depth against a path that
 * changed into a symlink afterwards, and yields the size/mtime the serving route needs
 * anyway — so this costs one ssh round trip, not two.
 *
 * The blocked-tree list is a pattern list over absolute paths, so it is host-agnostic
 * and applies unchanged. An unreachable host is a 502, not a silent "blocked".
 */
async function resolveServableRemoteAttachment(
  reply: FastifyReply,
  record: AttachmentRecord,
  scope: SessionFileScope
): Promise<ServableAttachment | null> {
  const remote = scope.remote;
  if (!remote) return null;

  let probes: Array<RemoteProbe | null>;
  try {
    probes = await remoteProbePaths(remote, [record.filePath, scope.workingDir]);
  } catch (err) {
    const detail = err instanceof RemoteFileAccessError ? err.message : getErrorMessage(err);
    reply.code(502).send(createErrorResponse(ApiErrorCode.OPERATION_FAILED, detail));
    return null;
  }

  const [probe, rootProbe] = probes;
  // Unlike the local branch there is no stale-path fallback to fall back TO: the file
  // is either on the remote host or it is gone, and the local `fs` was never able to
  // answer for it. A vanished attachment answers 404 here (the local path lets its
  // stat throw and answers 500 — a historical wart, not worth copying).
  if (!probe) {
    reply.code(404).send(createErrorResponse(ApiErrorCode.NOT_FOUND, 'Attachment file not found'));
    return null;
  }

  const guard = await loadAttachmentGuardConfig();
  const root = rootProbe?.realPath ?? scope.workingDir;
  const blocked =
    isBlockedAttachmentPath(probe.realPath, guard.blockedTrees) ||
    isBlockedAttachmentPath(record.filePath, guard.blockedTrees) ||
    (guard.confineToWorkspace && !isPathWithinRoot(root, probe.realPath));

  if (blocked) {
    reply.code(403).send(createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Access to this file is blocked'));
    return null;
  }

  return { path: probe.realPath, probe };
}

/**
 * Stream a guard-checked file ({@link resolveServableAttachmentPath}) — the body of
 * the attachment raw route, shared with the folder-grid file route.
 *
 * A remote file streams over ssh exactly like file-raw, with the same 200/206/416
 * contract, and its size comes from the guard's own re-probe — so serving a remote
 * file needs no stat the local branch would not also need.
 */
async function serveServableRaw(
  reply: FastifyReply,
  servable: ServableAttachment,
  remote: SessionRemote | undefined,
  fileName: string,
  extension: string,
  query: { download?: string; preview?: string; range?: string }
): Promise<void> {
  try {
    const target: FileTarget =
      servable.probe && remote
        ? { kind: 'remote', resolvedPath: servable.path, relativePath: '', remote, probe: servable.probe }
        : { kind: 'local', resolvedPath: servable.path, relativePath: '' };
    const size = servable.probe ? servable.probe.size : (await fs.stat(servable.path)).size;
    if (exceedsXlsxPreviewLimit(extension, query, size)) {
      sendXlsxPreviewTooLarge(reply, size);
      return;
    }
    await serveRawFile(reply, target, size, fileName, extension, query.download === 'true', query.range);
  } catch (err) {
    reply
      .code(err instanceof RemoteFileAccessError ? 502 : 500)
      .send(createErrorResponse(ApiErrorCode.OPERATION_FAILED, `Failed to read file: ${getErrorMessage(err)}`));
  }
}

/**
 * Convert a DOCX/PPTX to a single-PDF preview (LibreOffice when available) and
 * stream it inline. PDF/PNG and text formats don't need conversion — callers
 * redirect those to the raw route instead.
 */
async function serveConvertedPreview(
  reply: FastifyReply,
  resolvedPath: string,
  fileName: string,
  extension: string
): Promise<void> {
  if (extension !== 'docx' && extension !== 'pptx') {
    reply
      .code(400)
      .send(createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Preview is not supported for this file type'));
    return;
  }

  try {
    const previewPath = await getOfficePreviewPdfPath(resolvedPath, extension);
    if (!previewPath) {
      reply.code(500).send(createErrorResponse(ApiErrorCode.OPERATION_FAILED, 'Document preview conversion failed'));
      return;
    }

    const content = await fs.readFile(previewPath);
    reply.header('Content-Type', 'application/pdf');
    reply.header(
      'Content-Disposition',
      buildContentDisposition('inline', getPreviewPdfDownloadName(fileName, extension))
    );
    reply.header('Cache-Control', 'no-cache');
    reply.header('Content-Length', content.length);
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.send(content);
  } catch (err) {
    reply
      .code(500)
      .send(createErrorResponse(ApiErrorCode.OPERATION_FAILED, `Failed to generate preview: ${getErrorMessage(err)}`));
  }
}

/** Generate and stream a first-page thumbnail (PNG) for a supported attachment. */
async function serveThumbnail(reply: FastifyReply, resolvedPath: string, extension: string): Promise<void> {
  const thumbnail = await generateFirstPageThumbnail(resolvedPath, extension);
  if (!thumbnail) {
    reply.code(204).send();
    return;
  }

  reply.header('Content-Type', thumbnail.contentType);
  reply.header('Cache-Control', 'no-cache');
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.send(thumbnail.content);
}

/**
 * Resolve a session's working dir from the live session, falling back to the
 * persisted record so preview/thumbnail requests keep working for a session
 * that has since detached. Sends a 404 and returns undefined when unknown.
 */
function getKnownSessionWorkingDir(
  ctx: SessionPort & ConfigPort,
  sessionId: string,
  reply: FastifyReply,
  req: FastifyRequest
): string | undefined {
  // One implementation of the live-or-persisted lookup and its ownership rule; this
  // wrapper exists for the callers that only need the workspace PATH.
  return getKnownSessionFileScope(ctx, sessionId, reply, req)?.workingDir;
}

// ===== Remote (SSH) file access =====
//
// A remote case's `workingDir` is an absolute path on ANOTHER host
// (`Session.workingDir = RemoteCase.remotePath`). Every read route below used to call
// `validateSessionFilePath`, whose LOCAL `realpathSync` cannot resolve a path that by
// definition does not exist on this machine — so a remote preview failed as a 404
// before the read, and the ssh-aware launch path next door had no counterpart on the
// file side (#415). The helpers here give both kinds of case one entry point:
//
//   local  → realpath + workspace boundary + local `fs`        (unchanged behavior)
//   remote → lexical pre-check, then realpath + boundary + stat ON THE REMOTE HOST
//
// The remote branch is not a weaker check: the symlink resolution that makes the
// local boundary honest is performed remotely (`remoteProbePaths`), and the same
// containment rule (`isPathWithinRoot`) is applied to its result, so a symlink inside
// a remote workspace still cannot reach outside it. Everything is read-only — remote
// WRITES (edit mode) stay unsupported on purpose, see docs/file-viewer-edit-plan.md §6.

/** Where a session's files live: this host, or a host reachable over ssh. */
interface SessionFileScope {
  workingDir: string;
  /**
   * A live local session's worktree (#765). Only one with `outside` set changes anything here: it
   * is a second root that ABSOLUTE paths inside it are confined to (`validateLocalSessionFilePath`).
   */
  liveWorktree?: LiveWorktree;
  remote?: SessionRemote;
  /** The session runs inside a Docker case: a local session for these routes, but `~` is the container's. */
  docker?: boolean;
}

/**
 * A Docker case is a LOCAL session for the file routes (the workspace is a
 * bind mount, so its paths are host paths), but `~` inside the container is the
 * container's own seeded home, not this host's. Expanding `~/x.png` against the
 * host's home would open a different file than the one the agent printed, so
 * the form is refused instead of guessed.
 */
export const DOCKER_HOME_PATH_ERROR =
  'A ~/ path inside a Docker case is the container home, which this server cannot read; use the absolute path';

/**
 * The file-access scope of a session, live or persisted — the `workingDir`-only
 * variant of {@link getKnownSessionWorkingDir}, plus the remote metadata the routes
 * need to decide WHERE to read. Same 404-and-return-undefined contract for an
 * unknown/foreign session, so multi-user scoping is unchanged.
 */
function getKnownSessionFileScope(
  ctx: SessionPort & ConfigPort,
  sessionId: string,
  reply: FastifyReply,
  req: FastifyRequest
): SessionFileScope | undefined {
  // Multi-user: a non-admin may only reach their OWN session's files. A foreign
  // (or missing) session is reported identically as 404 so existence isn't leaked.
  const user = getAuthUser(req);
  const liveSession = ctx.sessions.get(sessionId);
  if (liveSession && canAccessOwned(user, liveSession.owner)) {
    return {
      workingDir: liveSession.workingDir,
      liveWorktree: liveSession.liveWorktree,
      remote: liveSession.remote,
      docker: !!liveSession.docker,
    };
  }

  const stored = ctx.store.getSession(sessionId);
  if (stored && canAccessOwned(user, (stored as { owner?: string }).owner)) {
    return { workingDir: stored.workingDir, remote: stored.remote, docker: !!stored.docker };
  }

  reply.code(404).send(createErrorResponse(ApiErrorCode.NOT_FOUND, `Session ${sessionId} not found`));
  return undefined;
}

/**
 * A file a read route may serve.
 *
 * For a remote case `resolvedPath` is the path with symlinks resolved ON THE REMOTE
 * HOST (never a local path), which is what the guards, the size cap and the stream
 * all operate on. `probe` carries the remote stat the resolution already paid for, so
 * the routes do not need a second round trip.
 */
type FileTarget =
  | { kind: 'local'; resolvedPath: string; relativePath: string }
  | {
      kind: 'remote';
      resolvedPath: string;
      relativePath: string;
      remote: SessionRemote;
      probe: RemoteProbe;
    };

/** Resolution outcome, so each route can answer in its own established style. */
type FileTargetResolution =
  | { ok: true; target: FileTarget }
  | {
      ok: false;
      /** `unreachable` = the ssh probe failed; everything else is a refusal. */
      reason: 'not-found' | 'unreachable';
      status: number;
      errorCode: ApiErrorCode;
      message: string;
    };

/**
 * The scope with an outside worktree (#765) dropped when the attachment guard refuses its root
 * right now. `findOutsideWorktree()` judged the guard when the pane moved, and an admin can turn
 * on workspace confinement or block the folder afterwards, so every request judges it again. A
 * scope without an outside worktree comes back unchanged and reads no settings.
 */
async function withGuardedOutsideWorktree<T extends { liveWorktree?: LiveWorktree }>(scope: T): Promise<T> {
  const worktree = scope.liveWorktree;
  if (!worktree?.outside) return scope;
  if (!isOutsideWorktreeRootRefused(worktree.path, await loadAttachmentGuardConfig())) return scope;
  return { ...scope, liveWorktree: undefined };
}

/**
 * The Files panel's write verbs (delete, rename, new folder) act on THIS host's files, so they
 * refuse, ahead of any path check, a remote (SSH) session, whose `workingDir` names a folder on
 * another host (a same-named local folder would take the write), and an adopted one, whose folder
 * is the neutral `/tmp`: the older read surfaces keep serving it as a standing exception, which a
 * write surface does not copy. `action` is the verb's gerund ("Deleting").
 */
function refuseNonLocalFileWrite(session: { remote?: unknown; isAdopted?: boolean }, action: string): void {
  if (session.remote) {
    throwRouteError(400, ApiErrorCode.INVALID_INPUT, `${action} is not supported for remote (SSH) sessions`);
  }
  if (session.isAdopted) {
    throwRouteError(400, ApiErrorCode.INVALID_INPUT, `${action} is not supported for adopted sessions`);
  }
}

/**
 * The scope a Files panel write resolves `filePath` against, after a bounded probe (#516) of the
 * folders the confinement check will touch: the session folder, and the outside worktree's root
 * for an absolute path inside it. `validateLocalSessionFilePath()` runs realpathSync, which would
 * freeze the server on a mount that stopped answering; such a mount is a 422.
 */
async function probedFileWriteScope(
  session: { workingDir: string; liveWorktree?: LiveWorktree },
  filePath: string
): Promise<{ workingDir: string; liveWorktree?: LiveWorktree }> {
  const scope = await withGuardedOutsideWorktree({
    workingDir: session.workingDir,
    liveWorktree: session.liveWorktree,
  });
  const worktreeRoot = scope.liveWorktree?.outside && isAbsolute(filePath) ? scope.liveWorktree.path : null;
  for (const folder of worktreeRoot ? [session.workingDir, worktreeRoot] : [session.workingDir]) {
    if ((await probePathKind(folder, { pastCap: true })) === 'unknown') {
      throwRouteError(422, ApiErrorCode.OPERATION_FAILED, describeUnknownPath('Workspace', folder, { pastCap: true }));
    }
  }
  return scope;
}

/**
 * Refuse (403) a Files panel write on a sensitive path, a blocked tree or anything under `.git`,
 * each tested against BOTH spellings: the real path (a `.git` reached through a linked folder)
 * and the path as the client named it (a linked `.git`). For a FOLDER the sensitive patterns are
 * also tested one level down (`isBlockedAttachmentDirectory()`): they describe file locations such
 * as `.ssh/<key>`, so that probe is what refuses moving or making `.ssh` itself.
 *
 * `foldCase` names the workspace roots (named and real spellings): every segment BELOW the root
 * the path lies in is also tested lowercased, for the source of a write as well as what it
 * creates, because on a case-insensitive volume (macOS's default) `.GIT`, `.ENV` or `.SSH` IS the
 * protected entry and the patterns compare exactly. That holds for the folders above the last
 * component too: Node's realpath keeps the spelling it was given for every component that is not
 * a symbolic link, so `.GIT/config` validates as `.GIT/config`, never `.git/config`. The root
 * itself keeps its spelling (`/Users/Me` stays as named).
 */
function refuseProtectedFilePath(
  workingDir: string,
  target: { resolvedPath: string; namedPath: string; relativePath: string },
  guard: { blockedTrees: readonly string[] },
  messages: { blocked: string; git: string },
  options: { folder?: boolean; foldCase?: readonly string[] } = {}
): void {
  const blocked = (path: string) =>
    options.folder
      ? isBlockedAttachmentDirectory(path, guard.blockedTrees)
      : isSensitivePath(path) || isBlockedAttachmentPath(path, guard.blockedTrees);
  const roots = options.foldCase;
  const spellings = (path: string) => (roots ? [path, foldBelowRoots(path, roots)] : [path]);
  if (spellings(target.resolvedPath).some(blocked) || spellings(target.namedPath).some(blocked)) {
    throwRouteError(403, ApiErrorCode.FORBIDDEN, messages.blocked);
  }
  const relativeSpellings = (path: string) => (roots ? [path, foldRelative(path, roots)] : [path]);
  if (
    relativeSpellings(target.relativePath).some(isDeniedEditRelativePath) ||
    relativeSpellings(relative(workingDir, target.namedPath).split(sep).join('/')).some(isDeniedEditRelativePath)
  ) {
    throwRouteError(403, ApiErrorCode.FORBIDDEN, messages.git);
  }
}

/**
 * `path` with every segment below the deepest of `roots` it lies in lowercased; a path in none
 * of them (never the case after confinement) has only its last component lowercased.
 */
function foldBelowRoots(path: string, roots: readonly string[]): string {
  let root = '';
  for (const r of roots) {
    const abs = resolve(r);
    if (isAtOrUnder(path, abs) && abs.length > root.length) root = abs;
  }
  if (root) return root + path.slice(root.length).toLowerCase();
  const cut = path.lastIndexOf(sep);
  return path.slice(0, cut + 1) + path.slice(cut + 1).toLowerCase();
}

/** A workspace-relative path folded whole; an absolute one (an outside worktree) below its root. */
function foldRelative(path: string, roots: readonly string[]): string {
  return isAbsolute(path) ? foldBelowRoots(path, roots) : path.toLowerCase();
}

/** The roots `refuseProtectedFilePath()` folds below: the named session folder and worktree, and their real spellings. */
function foldRoots(scope: { workingDir: string; liveWorktree?: LiveWorktree }, realRoots: readonly string[]): string[] {
  return [scope.workingDir, ...(scope.liveWorktree?.outside ? [scope.liveWorktree.path] : []), ...realRoots];
}

/**
 * The entry a Files panel write acts on, read with `lstat` on the path as the client NAMED it,
 * because the confinement check hands back the realpath, which for a symbolic link is its target
 * (#529's review: deleting `AGENTS.md -> CLAUDE.md` deleted CLAUDE.md). A link is refused (400),
 * never followed. The realpath is then read again and must be the same inode and device, so the
 * entry checked is the entry written (a swap in between is a 409).
 */
async function lstatNamedEntry(
  namedPath: string,
  resolvedPath: string,
  messages: { symlink: string; type: string; conflict: string },
  allow: { directory?: boolean } = {}
): Promise<import('node:fs').Stats> {
  const named = await fs.lstat(namedPath).catch(() => undefined);
  if (!named) {
    throwRouteError(404, ApiErrorCode.NOT_FOUND, 'File not found');
  }
  if (named.isSymbolicLink()) {
    throwRouteError(400, ApiErrorCode.INVALID_INPUT, messages.symlink);
  }
  if (!named.isFile() && !(allow.directory && named.isDirectory())) {
    throwRouteError(400, ApiErrorCode.INVALID_INPUT, messages.type);
  }
  const real = await fs.lstat(resolvedPath).catch(() => undefined);
  if (
    !real ||
    real.ino !== named.ino ||
    real.dev !== named.dev ||
    real.isFile() !== named.isFile() ||
    real.isDirectory() !== named.isDirectory()
  ) {
    throwRouteError(409, ApiErrorCode.CONFLICT, messages.conflict);
  }
  return named;
}

/** What `link()` answers on a filesystem without hard links (some FUSE ones say ENOSYS), or past the link limit. */
const NO_HARD_LINK_CODES: ReadonlySet<string> = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EMLINK', 'ENOSYS']);

/**
 * Rename `from` to `to` in the same folder WITHOUT replacing anything at `to`. POSIX `rename()`
 * silently replaces a file, and an empty folder for a folder, and Node has no RENAME_NOREPLACE,
 * so:
 * - a FILE is moved by `link()` then `unlink()`: the link fails with EEXIST atomically when
 *   anything (a file, a folder, a dangling symlink) holds the name, and nothing is replaced;
 * - a FOLDER (no hard links), or a file on a filesystem without hard links, is `lstat`-checked
 *   and then `rename()`d. The window between the two can only lose an EMPTY folder created at
 *   `to` in it (a non-empty one fails ENOTEMPTY, a file ENOTDIR), and for the fallback a file
 *   created in it, the same check-then-use window every file route accepts.
 * `to` naming the SAME inode as `from` is a case-only rename on a case-insensitive filesystem
 * (`readme.md` to `README.md` on macOS): that one is a plain `rename()`, taken ONLY when the two
 * names differ by case alone AND the folder does not list `to`'s name exactly (a case-insensitive
 * volume lists the one spelling it keeps; two hard links `a.txt` and `A.txt` list both).
 * Otherwise the same inode is a second hard link of the file, where POSIX `rename()` does
 * nothing and reports success, so it is `exists` like any other name.
 */
async function renameNoReplace(
  from: string,
  to: string,
  source: import('node:fs').Stats
): Promise<'renamed' | 'exists'> {
  const existing = await fs.lstat(to).catch(() => undefined);
  if (existing) {
    if (
      existing.ino === source.ino &&
      existing.dev === source.dev &&
      differsByCaseOnly(from, to) &&
      !(await folderListsExactly(dirname(to), pathBasename(to)))
    ) {
      await fs.rename(from, to);
      return 'renamed';
    }
    return 'exists';
  }
  if (source.isFile()) {
    try {
      await fs.link(from, to);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') return 'exists';
      if (!NO_HARD_LINK_CODES.has(code ?? '')) throw err;
      // No hard links here (FAT, FUSE, some network mounts): the checked rename below.
      if (await fs.lstat(to).catch(() => undefined)) return 'exists';
      await fs.rename(from, to);
      return 'renamed';
    }
    try {
      await fs.unlink(from);
    } catch (err) {
      // Never leave the file under two names: take the new one back and report the failure.
      await fs.unlink(to).catch(() => {});
      throw err;
    }
    return 'renamed';
  }
  await fs.rename(from, to);
  return 'renamed';
}

/** `folder` lists an entry spelled exactly `name` (a failed read counts as listed: refuse, never guess). */
async function folderListsExactly(folder: string, name: string): Promise<boolean> {
  const entries = await fs.readdir(folder).catch(() => undefined);
  return !entries || entries.includes(name);
}

// How far `refuseLinkedWorktreeFolder()` looks under a folder being renamed: deep enough for
// Claude Code's `.claude/worktrees/<name>` from the workspace's `.claude`, and capped in folders
// read so a large tree costs a bounded number of `readdir` calls.
const LINKED_WORKTREE_SCAN_DEPTH = 3;
const LINKED_WORKTREE_SCAN_MAX_DIRS = 256;

/**
 * Refuse (409) renaming a folder that is a linked git worktree (its `.git` is a FILE naming the
 * main repository's `.git/worktrees/<id>`), or holds one within `LINKED_WORKTREE_SCAN_DEPTH`
 * levels: the move would leave `gitdir` in that record naming the old path, git then reports the
 * worktree prunable, and a later `git worktree prune` deletes the record the moved folder needs.
 * `classifyDotGit()` tells it from a submodule, whose `.git` is a file too and whose repository
 * can be renamed without harm.
 * Symbolic links are not followed, `.git` folders and `node_modules` are not entered, and past
 * `LINKED_WORKTREE_SCAN_MAX_DIRS` folders read the scan stops without refusing (documented).
 * The folder itself was already read by the caller; a mount BELOW it that stopped answering is
 * another matter, so every folder under it is probed first (#516, as `readWalkFolder()` does) and
 * anything but `directory` is skipped.
 */
async function refuseLinkedWorktreeFolder(folder: string): Promise<void> {
  let read = 0;
  let level: string[] = [folder];
  for (let depth = 0; depth <= LINKED_WORKTREE_SCAN_DEPTH && level.length; depth++) {
    const next: string[] = [];
    for (const dir of level) {
      if (read >= LINKED_WORKTREE_SCAN_MAX_DIRS) return;
      read++;
      if (dir !== folder && (await probePathKind(dir)) !== 'directory') continue;
      const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (entry.name === '.git' && entry.isFile() && (await classifyDotGit(dir)) === 'worktree') {
          throwRouteError(
            409,
            ApiErrorCode.CONFLICT,
            dir === folder
              ? 'This folder is a linked git worktree; move it with git worktree move'
              : `This folder holds a linked git worktree (${relative(folder, dir)}); move it with git worktree move`
          );
        }
        if (entry.isDirectory() && entry.name !== '.git' && entry.name !== 'node_modules') {
          next.push(join(dir, entry.name));
        }
      }
    }
    level = next;
  }
}

/** Two names of one folder that are different strings but the same name with case folded. */
function differsByCaseOnly(from: string, to: string): boolean {
  const a = pathBasename(from);
  const b = pathBasename(to);
  return a !== b && (a.toLowerCase() === b.toLowerCase() || a.toUpperCase() === b.toUpperCase());
}

/**
 * The client's own spelling of `name` placed next to `filePath` (rename) or inside `folderPath`
 * (new folder): workspace-relative stays relative, an absolute outside-worktree path stays absolute.
 */
function siblingClientPath(filePath: string, name: string): string {
  const parent = pathPosix.dirname(filePath.replace(/\/+$/, ''));
  return parent === '.' ? name : pathPosix.join(parent, name);
}

/** `child` is `parent` or lies inside it (absolute paths). */
function isAtOrUnder(child: string, parent: string): boolean {
  return child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
}

// One realpath per folder at a time: a call that outlived its deadline is still holding a
// threadpool worker, so a later request waits on THAT call (and gives up at the same deadline)
// rather than starting another one on the same dead mount.
const realpathInFlight = new Map<string, Promise<string | undefined>>();

/**
 * The real spelling of a folder, BOUNDED (#516): these folders are user-chosen (a session's
 * relocated `CLAUDE_CONFIG_DIR`, an outside worktree, `CODEMAN_DATA_DIR`) and can sit on a mount
 * that stopped answering. `probePathKind()` first; `realpath` only for a `directory`, and only
 * for as long as a probe may take, else the path as named (`resolve`), which keeps the check on
 * that spelling and waits on nothing. A missing folder holds nothing to protect or move.
 */
async function realOrSelf(path: string): Promise<string> {
  const named = resolve(path);
  if ((await probePathKind(named)) !== 'directory') return named;
  let pending = realpathInFlight.get(named);
  if (!pending) {
    const started = fs.realpath(named).catch(() => undefined);
    pending = started;
    realpathInFlight.set(named, started);
    void started.finally(() => {
      if (realpathInFlight.get(named) === started) realpathInFlight.delete(named);
    });
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<undefined>((done) => {
    timer = setTimeout(() => done(undefined), PATH_PROBE_TIMEOUT_MS);
    timer.unref?.();
  });
  try {
    return (await Promise.race([pending, deadline])) ?? named;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Claude's config dirs on this host: the server's own (`CLAUDE_CONFIG_DIR`, else `~/.claude`, as
 * `claudeCredentialsPath()` reads it) and every live LOCAL session's relocated one (#255). A
 * remote or Docker session's `CLAUDE_CONFIG_DIR` names a folder on another host or in a
 * container, so it is skipped. Read at call time, never captured at module load.
 */
function claudeConfigDirs(
  sessions: Iterable<{ claudeConfigDir?: () => string | undefined; remote?: unknown; docker?: unknown }>
): string[] {
  const configured = typeof process.env.CLAUDE_CONFIG_DIR === 'string' && process.env.CLAUDE_CONFIG_DIR.trim();
  const dirs = new Set<string>([resolve(configured || join(homedir(), '.claude'))]);
  for (const s of sessions) {
    if (s.remote || s.docker) continue;
    const dir = typeof s.claudeConfigDir === 'function' ? s.claudeConfigDir() : undefined;
    if (dir && isAbsolute(dir)) dirs.add(resolve(dir));
  }
  return [...dirs];
}

/**
 * The ONE check every Files panel write makes on the host side of its target (rename, new
 * folder, delete, upload). `paths` are the target's real path and the path as the client named it;
 * `workspaceRoots` are the session folder and the outside worktree's root, real.
 *
 * - Codeman's data dir (`getDataDir()`) and Claude's config dirs are refused at or under the
 *   target: a session whose folder is the home directory would otherwise move or write
 *   `~/.codeman` (a running server then writes a fresh one, which reads as a settings reset),
 *   `clis.json` past `mutateRegistryFile()`, or `~/.claude`. Compared on real paths, the way
 *   `uploadDirs()` (paste-image-gc.ts) compares them. A workspace that lies strictly INSIDE one
 *   of them (`~/.codeman/app`, a skill folder under `~/.claude/skills`) keeps working inside
 *   itself: only the rest of the protected folder is refused.
 * - `movesFolder` (a folder rename) also refuses a target that CONTAINS one of them, a folder
 *   that a non-remote session works in (`workingDir` or its recorded `liveWorktree.path`, the
 *   filter case rename uses in case-routes.ts), and one a case rename holds or a session is
 *   being created in (`isCasePathLocked()`, `isCaseLockInside()`, `isCaseSessionStarting()`).
 *   A session's folder counts as spelled and as its real path, so one opened through a symlink
 *   holds the folder the link leads to. Those real paths are read through `realOrSelf()` (#516),
 *   one folder at a time, in rounds until no session has an unread one; the locks and the starting
 *   sessions are then asked again, and no `await` follows before the decision.
 * - Any write refuses a target inside a folder a case rename is moving right now.
 * - Every comparison here folds case (`foldPathCase()`), since a case-insensitive volume opens the
 *   same folder under any spelling. On a case-sensitive one, two folders whose names differ only by
 *   case count as the same: that only ever refuses.
 *
 * Every refusal is 409 CONFLICT; session names are given only when the caller may see them.
 */
async function refuseOccupiedFileTarget(
  ctx: SessionPort,
  req: FastifyRequest,
  target: { paths: readonly string[]; workspaceRoots: readonly string[] },
  messages: { verb: string },
  options: { movesFolder?: boolean } = {}
): Promise<void> {
  const paths = [...new Set(target.paths.map((p) => resolve(p)))];
  const foldedPaths = paths.map((p) => foldPathCase(p));
  if (paths.some((p) => isCasePathLocked(p, { anyCase: true }))) {
    throwRouteError(409, ApiErrorCode.CONFLICT, 'A case rename is moving this folder; try again in a moment');
  }
  const sessions = Array.from(ctx.sessions.values());
  const protectedDirs = await Promise.all(
    [getDataDir(), ...claudeConfigDirs(sessions)].map(async (dir) => ({
      named: foldPathCase(resolve(dir)),
      real: foldPathCase(await realOrSelf(dir)),
    }))
  );
  const foldedRoots = target.workspaceRoots.map((r) => foldPathCase(resolve(r)));
  for (const dir of protectedDirs) {
    for (const spelling of new Set([dir.real, dir.named])) {
      // A workspace strictly inside the protected folder is the user's own project there.
      const roots = foldedRoots.filter((r) => r !== spelling && isAtOrUnder(r, spelling));
      const inside = foldedPaths.some((p) => isAtOrUnder(p, spelling) && !roots.some((r) => isAtOrUnder(p, r)));
      const contains = options.movesFolder && foldedPaths.some((p) => isAtOrUnder(spelling, p));
      if (inside || contains) {
        throwRouteError(
          409,
          ApiErrorCode.CONFLICT,
          `${messages.verb} is refused here: this folder holds Codeman's data or Claude's configuration`
        );
      }
    }
  }
  if (!options.movesFolder) return;
  if (paths.some((p) => isCaseLockInside(p) || isCaseSessionStarting(p))) {
    throwRouteError(
      409,
      ApiErrorCode.CONFLICT,
      'A session is starting or a case is moving in this folder; try again in a moment'
    );
  }
  // Resolve every session folder's realpath (bounded) in rounds so no await sits
  // between the last snapshot of sessions and the refusal decision.
  const foldersOf = (s: { remote?: unknown; workingDir: string; liveWorktree?: LiveWorktree }): string[] =>
    s.remote ? [] : [s.workingDir, s.liveWorktree?.path].filter((d): d is string => typeof d === 'string' && !!d);
  const realMap = new Map<string, string>();
  for (;;) {
    const missing = new Set<string>();
    for (const s of ctx.sessions.values()) {
      for (const d of foldersOf(s)) {
        const abs = resolve(d);
        if (!realMap.has(abs)) missing.add(abs);
      }
    }
    if (missing.size === 0) break;
    // One at a time: the probe's stall cap counts only probes that already timed out, so probing
    // every folder at once would put a stat of each on the threadpool before the cap could act.
    for (const abs of missing) realMap.set(abs, await realOrSelf(abs));
  }
  // Re-check locks/starts after the realpath awaits before reading the final map.
  if (paths.some((p) => isCaseLockInside(p) || isCaseSessionStarting(p))) {
    throwRouteError(
      409,
      ApiErrorCode.CONFLICT,
      'A session is starting or a case is moving in this folder; try again in a moment'
    );
  }
  const open = Array.from(ctx.sessions.values()).filter((s) =>
    foldersOf(s).some((d) => {
      const abs = resolve(d);
      const real = realMap.get(abs) ?? abs;
      const spellings = [foldPathCase(abs), foldPathCase(real)];
      return spellings.some((sp) => foldedPaths.some((p) => isAtOrUnder(sp, p)));
    })
  );
  if (open.length === 0) return;
  const user = getAuthUser(req);
  if (open.some((s) => !canAccessOwned(user, s.owner))) {
    throwRouteError(409, ApiErrorCode.CONFLICT, "Another user's session works in this folder");
  }
  const names = open.map((s) => `"${s.name || s.id}"`).join(', ');
  throwRouteError(
    409,
    ApiErrorCode.CONFLICT,
    `${open.length} live session${open.length === 1 ? ' works' : 's work'} in this folder (${names}). Stop ${
      open.length === 1 ? 'it' : 'them'
    } first.`
  );
}

/**
 * The real roots a Files panel write is confined to: the session folder, and the outside
 * worktree's root, each through the bounded `realOrSelf()` (the worktree root is realpathed even
 * for a relative request path, which `probedFileWriteScope()` does not probe).
 */
async function realWorkspaceRoots(scope: { workingDir: string; liveWorktree?: LiveWorktree }): Promise<string[]> {
  const roots = [scope.workingDir, ...(scope.liveWorktree?.outside ? [scope.liveWorktree.path] : [])];
  return Promise.all(roots.map(realOrSelf));
}

// Per-(IP, session) token bucket for the Files panel's rename, new-folder and upload verbs (one
// bucket for the three; delete keeps none): 30 a minute,
// refilled continuously (the shape of paste-image's). Taken AFTER the session is found, so in
// multi-user mode behind a tunnel, where every client is 127.0.0.1, one user cannot drain the
// bucket of another user's session. Entries untouched for an hour are pruned past 1000 keys.
const FILE_MANAGER_RATE_TOKENS = 30;
const FILE_MANAGER_BUCKET_TTL_MS = 60 * 60 * 1000;
const FILE_MANAGER_BUCKET_GC_THRESHOLD = 1000;
const fileManagerRateBuckets = new Map<string, { tokens: number; lastRefill: number }>();

/** Default OFF, read fresh per request (like `readAgentCoordinationEnabled`) so a toggle applies at once. */
export async function readFilesPanelUploadEnabled(): Promise<boolean> {
  const settings = await readJsonConfig<Record<string, unknown>>(SETTINGS_PATH, 'settings.json', {});
  return settings.filesPanelUploadEnabled === true;
}

/**
 * Rename and new folder: default ON (an absent key means on, only an explicit false is off), since
 * they shipped without a switch. Read fresh per request like the upload's setting.
 */
export async function readFilesPanelManageEnabled(): Promise<boolean> {
  const settings = await readJsonConfig<Record<string, unknown>>(SETTINGS_PATH, 'settings.json', {});
  return settings.filesPanelManageEnabled !== false;
}

/** The refusal rename and new folder send while the setting is off. Exported for the tests. */
export const FILES_PANEL_MANAGE_DISABLED_MESSAGE =
  'Rename and new folder in the Files panel are off. Turn on "Rename and new folder in the Files panel" in Settings (filesPanelManageEnabled) and save first.';

/** The refusal the upload sends while the setting is off. Exported for the tests. */
export const FILES_PANEL_UPLOAD_DISABLED_MESSAGE =
  'Upload in the Files panel is off. Turn on "Upload in the Files panel" in Settings (filesPanelUploadEnabled) and save first.';

/**
 * What the Files panel's upload accepts: the prompt upload's images (ALLOWED_UPLOAD_IMAGE_EXTS,
 * the one list paste-image reads too) and its curated documents (ALLOWED_DOCUMENT_EXTS), each
 * checked against its bytes (`imageMagicMatchesExt`). The panel's picker offers exactly this list
 * (`FILE_BROWSER_UPLOAD_ACCEPT` in panels-ui.js, pinned by
 * test/upload-document-list-parity.test.ts). That limits what KIND of file arrives (no .sh/.py/.js by extension); it is not a statement about where it
 * lands or what it is called: the folder and the name are the user's choice, so a YAML, JSON or
 * Markdown file may be a CI config, a package manifest or a CLAUDE.md, and rename can change any
 * extension afterwards. The session owner gains nothing their own shell does not give them.
 * Videos are left to the prompt upload, whose streamed path and 3-a-minute bucket exist for their
 * size.
 */
export const FILE_UPLOAD_EXTS: ReadonlySet<string> = new Set([...ALLOWED_UPLOAD_IMAGE_EXTS, ...ALLOWED_DOCUMENT_EXTS]);

function consumeFileManagerToken(key: string, now: number = Date.now()): boolean {
  if (fileManagerRateBuckets.size > FILE_MANAGER_BUCKET_GC_THRESHOLD) {
    for (const [k, b] of fileManagerRateBuckets) {
      if (now - b.lastRefill > FILE_MANAGER_BUCKET_TTL_MS) fileManagerRateBuckets.delete(k);
    }
  }
  let b = fileManagerRateBuckets.get(key);
  if (!b) {
    b = { tokens: FILE_MANAGER_RATE_TOKENS, lastRefill: now };
    fileManagerRateBuckets.set(key, b);
  }
  b.tokens = Math.min(FILE_MANAGER_RATE_TOKENS, b.tokens + (now - b.lastRefill) * (FILE_MANAGER_RATE_TOKENS / 60_000));
  b.lastRefill = now;
  if (b.tokens < 1) return false;
  b.tokens -= 1;
  return true;
}

/** Test hook: reset the Files panel rate buckets between runs. */
export function _resetFileManagerRateBuckets(): void {
  fileManagerRateBuckets.clear();
}

/**
 * Resolve a request's `?path=` against the session's file scope.
 *
 * Never throws: a transport failure comes back as `status: 502` with the remote
 * reason, so an unreachable host reads as an infrastructure problem instead of the
 * 404 that used to make it look like user error.
 */
async function resolveFileTarget(scope: SessionFileScope, filePath: string): Promise<FileTargetResolution> {
  if (!scope.remote) {
    const validated = validateLocalSessionFilePath(await withGuardedOutsideWorktree(scope), filePath);
    if (!validated) {
      return {
        ok: false,
        reason: 'not-found',
        status: 404,
        errorCode: ApiErrorCode.NOT_FOUND,
        message: 'File not found',
      };
    }
    return { ok: true, target: { kind: 'local', ...validated } };
  }

  const remote = scope.remote;
  // Cheap lexical reject BEFORE opening a connection: a `../` escape never needs to
  // be asked about on the remote host.
  const lexical = validateSessionFilePathLexical(scope.workingDir, filePath);
  if (!lexical) {
    return {
      ok: false,
      reason: 'not-found',
      status: 404,
      errorCode: ApiErrorCode.NOT_FOUND,
      message: 'File not found',
    };
  }

  let probes: Array<RemoteProbe | null>;
  try {
    // Both paths in one ssh round trip: the containment check below is only honest
    // when the workspace itself is canonicalized remotely too (a symlinked
    // `remotePath` is ordinary, and comparing a realpath'd file against a
    // non-canonical root would refuse every read in that case).
    probes = await remoteProbePaths(remote, [lexical.resolvedPath, scope.workingDir]);
  } catch (err) {
    const detail = err instanceof RemoteFileAccessError ? err.message : getErrorMessage(err);
    return {
      ok: false,
      reason: 'unreachable',
      status: 502,
      errorCode: ApiErrorCode.OPERATION_FAILED,
      message: detail,
    };
  }

  const [fileProbe, rootProbe] = probes;
  if (!fileProbe) {
    return {
      ok: false,
      reason: 'not-found',
      status: 404,
      errorCode: ApiErrorCode.NOT_FOUND,
      message: 'File not found',
    };
  }

  const root = rootProbe?.realPath ?? resolve(scope.workingDir);
  if (!isPathWithinRoot(root, fileProbe.realPath)) {
    return {
      ok: false,
      reason: 'not-found',
      status: 404,
      errorCode: ApiErrorCode.NOT_FOUND,
      message: 'File not found',
    };
  }

  return {
    ok: true,
    target: {
      kind: 'remote',
      resolvedPath: fileProbe.realPath,
      relativePath: relative(root, fileProbe.realPath),
      remote,
      probe: fileProbe,
    },
  };
}

/**
 * The bytes of a resolved target, as a Range-aware source for `sendFileBody`.
 *
 * The remote source's `cleanup` is what keeps a client that aborts a download from
 * leaving an `ssh` process behind (see `sendRawStream`).
 */
function fileTargetSource(target: FileTarget) {
  if (target.kind === 'local') return localFileSource(target.resolvedPath);
  return (range?: { start: number; end: number }): FileBodySource => {
    const remote = remoteCreateReadStream(target.remote, target.resolvedPath, range);
    return { content: remote.stream, cleanup: () => remote.close() };
  };
}

// Persisted sessions carry the private (externalPath-bearing) history under a
// `__attachmentHistory` key so the list route can re-register external files.
type StoredSessionWithPrivateAttachmentHistory = SessionState & {
  __attachmentHistory?: SessionAttachmentHistoryItem[];
};

type AttachmentHistoryRouteItem = Omit<SessionAttachmentHistoryItem, 'externalPath'> & {
  missing: boolean;
  rawUrl?: string;
  url?: string;
  previewUrl?: string;
  thumbnailUrl?: string;
  downloadUrl?: string;
  attachmentId?: string;
};

const FILESYSTEM_PICKER_ENTRY_LIMIT = 500;
const FILESYSTEM_TEXT_PREVIEW_LIMIT = 2 * 1024 * 1024;
const FILESYSTEM_BINARY_PREVIEW_LIMIT = 50 * 1024 * 1024;
const FILESYSTEM_IMAGE_PREVIEW_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp']);
const FILESYSTEM_TEXT_PREVIEW_EXTENSIONS = new Set(['md', 'txt', 'json']);
const FILESYSTEM_DOCUMENT_PREVIEW_EXTENSIONS = new Set(['pdf', 'docx', 'pptx']);

/**
 * Whether `candidate` is `root` itself or lies beneath it (both already resolved). The one lexical
 * containment check for workspace confinement; ralph-routes.ts uses it for a remote `@fix_plan.md`.
 */
export function isPathWithinRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
}

/**
 * Folder entries one Files panel listing may read, summed over the folders it opens. The budget of
 * the walk caps what a listing RETURNS, but taking turns means opening every folder found so far,
 * so this is what caps the reading: past it, folders not opened yet stay unread and are reported as
 * unfinished. It also bounds what the walk holds, since a folder keeps only entries it has read. A
 * folder is read whole, so the one that crosses this line overshoots by its own size.
 */
const MAX_WALK_ENTRIES_READ = 250_000;

/** One folder of a Files panel walk, tree or search. */
interface WalkCursor {
  dirPath: string;
  depth: number;
  /** What the listing can use of this folder, folders first. Unset until its first turn. */
  entries?: Dirent[];
  index: number;
  /** The read kept fewer entries than the folder lists, so running out of `entries` does not finish it. */
  more?: boolean;
  /** Its probe answered `unknown`: it may hold anything, so it must not pass for an empty folder. */
  unanswered?: boolean;
}

/**
 * First turn of a folder: reads it and sets `cursor.entries` to the part the listing could use,
 * which is the entries it lists, sorted, up to what is left of the budget. Leaves `entries` unset
 * for a folder it could not read, and sets `unanswered` when that was a probe that established
 * nothing. Answers the number of entries read, for the walk's read ceiling.
 */
async function readWalkFolder(
  cursor: WalkCursor,
  budgetLeft: number,
  isListed: (entry: Dirent) => boolean
): Promise<number> {
  // The walk's root is the session's own folder. Below it any folder can be a mount that stopped
  // answering, and a bulk scan keeps the stall cap (#516): an unbounded readdir there would hold a
  // threadpool worker for good. `unknown` is never `absent`, so only a folder the filesystem says
  // is gone drops out quietly: one that did not answer goes on the walk's unfinished list.
  if (cursor.depth > 1) {
    const kind = await probePathKind(cursor.dirPath);
    cursor.unanswered = kind === 'unknown';
    if (kind !== 'directory') return 0;
  }

  let read: Dirent[];
  try {
    read = await fs.readdir(cursor.dirPath, { withFileTypes: true });
  } catch {
    // Can't read directory (permission denied, etc.).
    return 0;
  }
  const listed = read.filter(isListed).sort((a, b) => {
    if (a.isDirectory() && !b.isDirectory()) return -1;
    if (!a.isDirectory() && b.isDirectory()) return 1;
    return a.name.localeCompare(b.name);
  });
  cursor.more = listed.length > budgetLeft;
  cursor.entries = cursor.more ? listed.slice(0, budgetLeft) : listed;
  return read.length;
}

/**
 * Where a folder's turn ends, given a `share` of the budget. Folders sort first, and each one found
 * here waits for a later round, by which time a folder that spent the rest of its share on its own
 * files has left nothing to read it with. So those files count as one more folder: they take an
 * equal part of what the subfolders left and the remainder stays in the budget. A turn that found
 * no subfolder has nothing to hold back for, and a turn always covers at least one entry.
 */
function walkTurnEnd(entries: Dirent[], start: number, share: number): number {
  const end = Math.min(start + share, entries.length);
  let firstFile = start;
  while (firstFile < end && entries[firstFile].isDirectory()) firstFile++;
  return firstFile + Math.floor((end - firstFile) / (firstFile - start + 1));
}

/**
 * Whether a `root=live` listing may start at a session's `liveWorktree` (#765). `findLiveWorktree()`
 * judged that path lexically when the pane moved, and a symlink can take its place, or a parent's,
 * without moving the pane. The probe and `readdir` both follow one, and the walk's `path`s only look
 * relative to `workingDir`, so this is the request-time half of the rule, the same one
 * `validateSessionFilePath()` applies to a file: resolved, the worktree must lie strictly inside the
 * resolved `workingDir`. Only the CHECK uses the resolved paths: the walk keeps the session's spelling,
 * or a workspace reached through a symlink would stop producing paths relative to `workingDir`.
 * Probed first (#516); both realpaths then walk the components that probe has just answered for.
 */
async function canWalkLiveWorktree(workingDir: string, worktreePath: string): Promise<boolean> {
  if ((await probePathKind(worktreePath, { pastCap: true })) !== 'directory') return false;
  try {
    const [realRoot, realWorktree] = await Promise.all([fs.realpath(workingDir), fs.realpath(worktreePath)]);
    return realWorktree !== realRoot && isPathWithinRoot(realRoot, realWorktree);
  } catch {
    return false;
  }
}

/**
 * Whether a `root=live-any` listing may start at a worktree OUTSIDE `workingDir` (`outside: true`,
 * published as `outsideWorktree`).
 * `findOutsideWorktree()` recorded its real path, and a symlink can take the folder's place, or a
 * parent's, without moving the pane, so the folder must still resolve to exactly that path. Probed
 * first (#516).
 */
async function canWalkOutsideWorktree(worktreePath: string): Promise<boolean> {
  if ((await probePathKind(worktreePath, { pastCap: true })) !== 'directory') return false;
  try {
    return (await fs.realpath(worktreePath)) === worktreePath;
  } catch {
    return false;
  }
}

function findMatchingPickerRoot(roots: FilesystemBrowseRoot[], candidate: string): FilesystemBrowseRoot | undefined {
  return roots
    .filter((root) => isPathWithinRoot(root.path, candidate))
    .sort((a, b) => b.path.length - a.path.length)[0];
}

/**
 * Whether a path has a dot-prefixed segment anywhere below its browse root.
 *
 * Checked against the REALPATH, so a plainly-named symlink pointing into a
 * hidden tree is caught too. Callers skip it when the request opts into hidden
 * entries (`showHidden`), which is why the sensitive-path blocklist and the
 * blocked-tree checks must stand on their own: with the toggle on, this is no
 * longer the thing keeping `~/.config/gh/hosts.yml` out of reach.
 */
function containsHiddenPickerSegment(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== '' && rel.split(sep).some((segment) => segment.startsWith('.'));
}

/** Parses the picker's opt-in `showHidden` query flag (absent means off). */
function wantsHiddenPickerEntries(showHidden?: string): boolean {
  return showHidden === 'true';
}

function getFilesystemPreviewKind(fileName: string): FilesystemPreviewKind | undefined {
  const extension = extname(fileName).slice(1).toLowerCase();
  if (FILESYSTEM_IMAGE_PREVIEW_EXTENSIONS.has(extension)) return 'image';
  if (FILESYSTEM_TEXT_PREVIEW_EXTENSIONS.has(extension)) return 'text';
  if (FILESYSTEM_DOCUMENT_PREVIEW_EXTENSIONS.has(extension)) return 'document';
  return undefined;
}

/**
 * Blocked trees, minus any tree that would swallow a configured picker root
 * whole.
 *
 * `/root` is a default blocked tree, and Codeman running as root (containers,
 * plenty of servers) makes `homedir()` exactly `/root` — so the picker's own
 * allowlisted Home root was blocked by the attachment guard, every other
 * candidate lives under it or does not exist, and the endpoint answered 403
 * "No filesystem browse roots are available" with no root the user could reach.
 *
 * Dropping the tree does NOT expose secrets: `isSensitivePath` independently
 * matches `.ssh/`, `.env`, `credentials*` and friends at any depth, and it is
 * what the directory probe below asks about. Trees with no configured root
 * beneath them (`/etc`) are untouched.
 */
function pickerBlockedTrees(blockedTrees: readonly string[], roots: readonly string[]): readonly string[] {
  if (roots.length === 0) return blockedTrees;
  return blockedTrees.filter((tree) => !roots.some((root) => isUnderTree(root, tree)));
}

/** Resolve candidate roots to realpaths, dropping the ones that do not exist. */
function resolveCandidateRootPaths(candidates: ReadonlyArray<{ path: string }>): string[] {
  const out: string[] = [];
  for (const candidate of candidates) {
    if (!isAbsolute(candidate.path)) continue;
    try {
      out.push(realpathSync(candidate.path));
    } catch {
      // Optional roots (for example /mnt/d on non-WSL hosts) are omitted.
    }
  }
  return out;
}

function isBlockedPickerPath(path: string, blockedTrees: readonly string[], directory = false): boolean {
  return directory ? isBlockedAttachmentDirectory(path, blockedTrees) : isBlockedAttachmentPath(path, blockedTrees);
}

function extraConfiguredPickerRoots(): Array<{ label: string; path: string }> {
  const extraRoots = process.env.CODEMAN_FILE_PICKER_ROOTS;
  if (!extraRoots) return [];
  return extraRoots
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)
    .map((path, index) => ({ label: `Configured ${index + 1}`, path }));
}

/**
 * Browse roots for the requesting identity.
 *
 * Single-user mode (and multi-user admins) get the host-wide set. ⚠️ A regular
 * multi-user user must NOT: per-user spaces live at `<USER_SPACES_DIR>/<name>`,
 * which is *inside* `homedir()`, so handing out a `Home` root would let any
 * authenticated user browse and preview every other user's workspace. The
 * shared `CASES_DIR` leaks the same way, and `/mnt/d` is a broad host mount
 * that a multi-user deployment should not expose by default. Operators who
 * genuinely want a shared area can still name it in `CODEMAN_FILE_PICKER_ROOTS`,
 * which stays an explicit opt-in in both modes.
 */
function configuredFilesystemPickerRoots(req: FastifyRequest): Array<{ label: string; path: string }> {
  const user = getAuthUser(req);
  if (isMultiUserMode() && user.role !== 'admin') {
    return [{ label: 'My Space', path: userSpacePath(user.username) }, ...extraConfiguredPickerRoots()];
  }
  return [
    { label: 'Home', path: homedir() },
    { label: 'Codeman Cases', path: CASES_DIR },
    { label: 'WSL D:', path: '/mnt/d' },
    ...extraConfiguredPickerRoots(),
  ];
}

async function resolveFilesystemPickerRoots(
  ctx: SessionPort & ConfigPort,
  req: FastifyRequest,
  sessionId?: string
): Promise<FilesystemBrowseRoot[]> {
  const candidates = configuredFilesystemPickerRoots(req);
  if (sessionId) {
    const session = ctx.sessions.get(sessionId) ?? ctx.store.getSession(sessionId);
    // ⚠️ Ownership must be checked here, exactly as `findSessionOrFail` does for
    // the other session-scoped handlers in this file. Without it a multi-user
    // caller could pin ANOTHER user's `workingDir` as a browse root just by
    // passing their sessionId. Report not-found rather than forbidden so the
    // endpoint does not confirm that a session id exists.
    if (!session || !canAccessOwned(getAuthUser(req), (session as { owner?: string }).owner)) {
      throw Object.assign(new Error(`Session ${sessionId} not found`), {
        statusCode: 404,
        body: createErrorResponse(ApiErrorCode.NOT_FOUND, `Session ${sessionId} not found`),
      });
    }
    candidates.unshift({ label: 'Current Folder', path: session.workingDir });
  }

  const guard = await loadAttachmentGuardConfig();
  const trees = pickerBlockedTrees(guard.blockedTrees, resolveCandidateRootPaths(candidates));
  const roots: FilesystemBrowseRoot[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (!isAbsolute(candidate.path)) continue;
    try {
      const resolved = realpathSync(candidate.path);
      if (seen.has(resolved) || isBlockedPickerPath(resolved, trees, true)) continue;
      const stat = await fs.stat(resolved);
      if (!stat.isDirectory()) continue;
      seen.add(resolved);
      roots.push({ label: candidate.label, path: resolved });
    } catch {
      // Optional roots (for example /mnt/d on non-WSL hosts) are omitted.
    }
  }
  return roots;
}

type ResolvedFilesystemPickerPath = {
  candidatePath: string;
  resolvedPath: string;
  roots: FilesystemBrowseRoot[];
  matchingRoot: FilesystemBrowseRoot;
  blockedTrees: readonly string[];
};

function throwFilesystemPickerError(statusCode: number, code: ApiErrorCode, message: string): never {
  throw Object.assign(new Error(message), {
    statusCode,
    body: createErrorResponse(code, message),
  });
}

async function resolveFilesystemPickerPath(
  ctx: SessionPort & ConfigPort,
  req: FastifyRequest,
  requestedPath: string | undefined,
  sessionId?: string,
  showHidden = false
): Promise<ResolvedFilesystemPickerPath> {
  const roots = await resolveFilesystemPickerRoots(ctx, req, sessionId);
  if (roots.length === 0) {
    throwFilesystemPickerError(403, ApiErrorCode.INVALID_INPUT, 'No filesystem browse roots are available');
  }

  // With no explicit path (the "Link Existing" case picker, which passes no
  // sessionId and an empty initialPath until the user has typed something),
  // land on the shared cases root rather than falling through to whichever
  // root happens to be first. `Codeman Cases` sits inside `Home` only on the
  // native default (~/codeman-cases); a Docker deployment binds them at
  // unrelated host paths (CODEMAN_APPDATA_PATH vs CODEMAN_CASES_PATH), so a
  // Home-first fallback opened the picker somewhere with no cases in sight —
  // and, worse, made an OLD case folder left behind by a since-changed
  // CODEMAN_CASES_PATH look like a normal thing to stumble across while
  // browsing for one to link.
  const fallbackRoot =
    roots.find((root) => root.label === 'Current Folder') ??
    roots.find((root) => root.label === 'Codeman Cases') ??
    roots.find((root) => root.path === '/mnt/d') ??
    roots[0];
  const candidatePath = resolve(requestedPath ?? fallbackRoot.path);

  let resolvedPath: string;
  try {
    resolvedPath = realpathSync(candidatePath);
  } catch {
    throwFilesystemPickerError(404, ApiErrorCode.NOT_FOUND, `Path not found: ${candidatePath}`);
  }

  const matchingRoot = findMatchingPickerRoot(roots, resolvedPath);
  if (!matchingRoot) {
    throwFilesystemPickerError(403, ApiErrorCode.INVALID_INPUT, 'Path is outside the allowed browse roots');
  }
  if (!showHidden && containsHiddenPickerSegment(matchingRoot.path, resolvedPath)) {
    throwFilesystemPickerError(403, ApiErrorCode.INVALID_INPUT, 'Hidden paths are not available in the file picker');
  }

  const guard = await loadAttachmentGuardConfig();
  // Navigation must use the SAME narrowed list the roots were selected with.
  // Handing the raw trees down here would admit a root and then refuse every
  // path inside it, which reads as a picker that opens and then does nothing.
  return {
    candidatePath,
    resolvedPath,
    roots,
    matchingRoot,
    blockedTrees: pickerBlockedTrees(
      guard.blockedTrees,
      roots.map((root) => root.path)
    ),
  };
}

function appendDownloadFlag(url: string): string {
  return `${url}${url.includes('?') ? '&' : '?'}download=true`;
}

// ===== File Viewer edit mode (issue #212) =====
// Policy lives in src/config/file-editing.ts; design in docs/file-viewer-edit-plan.md.

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

/** NUL byte in the first 8KB — same binary signal the plain read path uses. */
function sniffsBinary(buf: Buffer): boolean {
  const sniffLength = Math.min(buf.length, 8192);
  for (let i = 0; i < sniffLength; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

async function replaceWorkspaceFile(
  resolvedPath: string,
  stat: Stats,
  outBuf: Buffer,
  beforeRename?: () => Promise<void>
): Promise<void> {
  // Atomic replace: O_EXCL temp in the same directory, then rename.
  // 'wx' cannot follow a pre-existing symlink and rename() replaces (not
  // follows) a symlink in the final component, which closes the
  // validate-then-write TOCTOU window. fchmod because open()'s mode is
  // masked by the process umask; fsync so the rename never publishes a
  // partially-durable file. Trade-off (same as vim's default): the inode
  // changes, so hardlinks keep the old content.
  //
  // The new file would also take this process's own user and group, so a
  // `.env` shared by group (you:www-data, 0640) came back you:you and the
  // web server lost it. fchown puts both back where the account may: the
  // owner can give a file to a group they belong to, and only root can set
  // the user. Best effort, since a save that cannot keep the group is still
  // the save the user asked for.
  const fileMode = stat.mode & 0o777;
  const tmpPath = join(
    dirname(resolvedPath),
    `.${pathBasename(resolvedPath)}.codeman-tmp-${randomBytes(6).toString('hex')}`
  );
  let handle;
  let created = false;
  try {
    handle = await fs.open(tmpPath, 'wx', fileMode);
    created = true;
    const tmpHandle = handle;
    await tmpHandle
      .chown(stat.uid, stat.gid)
      .catch(() => tmpHandle.chown(-1, stat.gid))
      .catch(() => {});
    // After the chown: changing the owner can clear mode bits.
    await handle.chmod(fileMode);
    await handle.writeFile(outBuf);
    await handle.sync();
    await handle.close();
    handle = undefined;
    if (beforeRename) await beforeRename();
    await fs.rename(tmpPath, resolvedPath);
  } catch (err) {
    if (handle) await handle.close().catch(() => {});
    if (created) await fs.unlink(tmpPath).catch(() => {});
    if (err instanceof Error && 'statusCode' in err) throw err;
    throwFileEditError(500, ApiErrorCode.OPERATION_FAILED, `Failed to save file: ${getErrorMessage(err)}`);
  }
}

/**
 * Structured-throw variant for the edit read/write paths. Identical mechanics to
 * throwFilesystemPickerError (rendered by the central route error handler both
 * in prod and in the app.inject() test harness); a separate name only so edit
 * failures grep distinctly.
 */
function throwFileEditError(statusCode: number, code: ApiErrorCode, message: string): never {
  throwRouteError(statusCode, code, message);
}

/**
 * Throw an error the central route handler renders at `statusCode`.
 *
 * The one way to answer a NON-2xx status from a handler that otherwise RETURNS its
 * error envelope: a returned envelope is wrapped by the preSerialization hook in
 * production but arrives as a plain 200 in the `app.inject()` harness, so a status
 * asserted from a return value would be a test that cannot fail. `file-content`
 * predates that and keeps its returned envelopes for the errors it always had; every
 * NEW failure reason there (and everywhere in `file-raw`) goes through here.
 */
function throwRouteError(statusCode: number, code: ApiErrorCode, message: string): never {
  throw Object.assign(new Error(message), {
    statusCode,
    body: createErrorResponse(code, message),
  });
}

/**
 * Gate a resolved workspace file for edit-mode read/write. Throws a structured
 * error when the file may not be edited; returns void when it may. Order
 * matters for the message a user sees: confinement (the caller's 404) →
 * sensitive/blocked (403) → .git (403) → extension allowlist (400). Dotenv is
 * the one sensitive family the editor may open (`allowDotenv`): the plain
 * preview already serves it to the same user. Keep this and the `editable`
 * advertisement in the read route in step.
 */
function assertEditableTarget(resolvedPath: string, relativePath: string, blockedTrees: readonly string[]): void {
  // isBlockedAttachmentPath includes the sensitive-path check.
  if (isBlockedAttachmentPath(resolvedPath, blockedTrees, { allowDotenv: true })) {
    throwFileEditError(403, ApiErrorCode.FORBIDDEN, 'Editing this file is blocked');
  }
  if (isDeniedEditRelativePath(relativePath)) {
    throwFileEditError(403, ApiErrorCode.FORBIDDEN, 'Files under .git cannot be edited');
  }
  if (!isEditableFileName(pathBasename(resolvedPath))) {
    throwFileEditError(400, ApiErrorCode.INVALID_INPUT, 'This file type is not editable');
  }
}

/**
 * Decode a candidate edit buffer, refusing binary and non-UTF-8 content. The
 * round-trip compare is what protects against silent corruption: decoding
 * latin-1 (or any non-UTF-8) bytes yields U+FFFD replacements, and writing
 * those back would destroy the original bytes. A UTF-8 BOM round-trips and is
 * deliberately preserved.
 */
function decodeEditableText(buf: Buffer): string {
  if (sniffsBinary(buf)) {
    throwFileEditError(400, ApiErrorCode.INVALID_INPUT, 'Binary files cannot be edited');
  }
  const text = buf.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(buf)) {
    throwFileEditError(400, ApiErrorCode.INVALID_INPUT, 'Only UTF-8 text files can be edited');
  }
  return text;
}

interface SessionFileHistory {
  scope: SessionFileScope;
  history: SessionAttachmentHistoryItem[];
}

function getSessionAttachmentHistory(
  ctx: SessionPort & ConfigPort,
  sessionId: string,
  req: FastifyRequest
): SessionFileHistory | undefined {
  const user = getAuthUser(req);
  const liveSession = ctx.sessions.get(sessionId);
  if (liveSession) {
    if (!canAccessOwned(user, liveSession.owner)) return undefined;
    return {
      scope: { workingDir: liveSession.workingDir, remote: liveSession.remote },
      history: liveSession.getAttachmentHistoryForPersist() ?? liveSession.attachmentHistory ?? [],
    };
  }

  const stored = ctx.store.getSession(sessionId) as StoredSessionWithPrivateAttachmentHistory | undefined;
  if (!stored || !canAccessOwned(user, (stored as { owner?: string }).owner)) return undefined;

  return {
    scope: { workingDir: stored.workingDir, remote: stored.remote },
    history: stored.__attachmentHistory ?? stored.attachmentHistory ?? [],
  };
}

/**
 * The remote probes an attachment-history listing needs, resolved in ONE batch.
 *
 * The list route used to probe each entry on its own, i.e. one ssh handshake per
 * history item, up to `ATTACHMENT_HISTORY_LIMIT` (100) of them, and the attachments
 * drawer re-runs the route on every `attachment:detected` event while it is open,
 * which is exactly when an agent is writing files. OpenSSH's default
 * `MaxStartups 10:30:100` starts dropping connections at ten concurrent handshakes,
 * so most of such a burst simply failed. `remoteProbePaths` already takes an array
 * (and chunks it), so the whole history is one call, plus the global ssh limiter
 * bounding whatever is left.
 */
interface RemoteHistoryProbes {
  /** The workspace root, canonicalized on the remote host. */
  root: RemoteProbe | null;
  /** Keyed by the exact path handed to the probe (a lexical resolution or an external path). */
  byPath: Map<string, RemoteProbe | null>;
  /**
   * The batch itself failed (unreachable host). Every entry is then UNKNOWN, not
   * missing: reporting "missing" would tell the user their files are gone when the
   * host is merely asleep.
   */
  unreachable: boolean;
}

async function probeRemoteAttachmentHistory(
  scope: SessionFileScope,
  history: readonly SessionAttachmentHistoryItem[]
): Promise<RemoteHistoryProbes | undefined> {
  const remote = scope.remote;
  if (!remote || history.length === 0) return undefined;

  const paths = new Set<string>();
  for (const item of history) {
    if (item.source === 'external') {
      if (item.externalPath) paths.add(item.externalPath);
    } else if (item.relativePath) {
      const lexical = validateSessionFilePathLexical(scope.workingDir, item.relativePath);
      if (lexical) paths.add(lexical.resolvedPath);
    }
  }

  const list = [...paths];
  try {
    const [root, ...rest] = await remoteProbePaths(remote, [scope.workingDir, ...list]);
    return { root, byPath: new Map(list.map((path, index) => [path, rest[index] ?? null])), unreachable: false };
  } catch {
    return { root: null, byPath: new Map(), unreachable: true };
  }
}

// History item for a file detected inside the workspace: re-stat for live
// size/mtime and resolve preview/thumbnail/raw routes off the relative path.
async function buildDetectedAttachmentRouteItem(
  sessionId: string,
  scope: SessionFileScope,
  item: SessionAttachmentHistoryItem,
  batch?: RemoteHistoryProbes
): Promise<AttachmentHistoryRouteItem> {
  const safe = sanitizeAttachmentHistoryItem(item);
  if (!item.relativePath) {
    return { ...safe, missing: true };
  }

  const workingDir = scope.workingDir;
  let resolvedPath: string;
  let size = item.size;
  let mtimeMs = item.mtimeMs;

  if (scope.remote) {
    // Same check as the local branch (a workspace-relative entry must still resolve
    // inside the workspace), executed on the host that owns the files.
    const lexical = validateSessionFilePathLexical(workingDir, item.relativePath);
    if (!lexical) return { ...safe, missing: true };
    let probe: RemoteProbe | null;
    let rootProbe: RemoteProbe | null;
    if (batch) {
      // The list route resolved the whole history in one round trip.
      if (batch.unreachable) return { ...safe, missing: false, size, mtimeMs };
      probe = batch.byPath.get(lexical.resolvedPath) ?? null;
      rootProbe = batch.root;
    } else {
      try {
        [probe, rootProbe] = await remoteProbePaths(scope.remote, [lexical.resolvedPath, workingDir]);
      } catch {
        // Unreachable host: the entry is not "missing", it is unknown. Reporting it as
        // missing would tell the user their file is gone when its host is merely asleep.
        return { ...safe, missing: false, size, mtimeMs };
      }
    }
    if (!probe || !isPathWithinRoot(rootProbe?.realPath ?? workingDir, probe.realPath)) {
      return { ...safe, missing: true };
    }
    resolvedPath = probe.realPath;
    size = probe.size;
    mtimeMs = probe.mtimeMs;
  } else {
    const validated = validateSessionFilePath(workingDir, item.relativePath);
    if (!validated) {
      return { ...safe, missing: true };
    }
    resolvedPath = validated.resolvedPath;
    try {
      const stat = await fs.stat(resolvedPath);
      size = stat.size;
      mtimeMs = stat.mtimeMs ?? mtimeMs;
    } catch {
      return { ...safe, missing: true };
    }
  }

  const encodedPath = encodeURIComponent(item.relativePath);
  const rawUrl = `/api/sessions/${sessionId}/file-raw?path=${encodedPath}`;
  const previewUrl =
    item.extension === 'docx' || item.extension === 'pptx'
      ? `/api/sessions/${sessionId}/file-preview?path=${encodedPath}`
      : rawUrl;
  const thumbnailUrl = isSupportedAttachmentExtension(item.extension)
    ? buildFileThumbnailRoute(sessionId, item.relativePath)
    : undefined;

  return {
    ...safe,
    size,
    mtimeMs,
    missing: false,
    rawUrl,
    url: rawUrl,
    previewUrl,
    thumbnailUrl,
    downloadUrl: appendDownloadFlag(rawUrl),
  };
}

// History item for an explicitly published external file: re-register it to mint
// a fresh id + by-id routes (the guard runs again), or mark it missing.
async function buildExternalAttachmentRouteItem(
  sessionId: string,
  item: SessionAttachmentHistoryItem,
  scope: SessionFileScope,
  batch?: RemoteHistoryProbes
): Promise<AttachmentHistoryRouteItem> {
  const safe = sanitizeAttachmentHistoryItem(item);
  if (!item.externalPath) {
    return { ...safe, missing: true };
  }
  // Same answer as the detected branch for the same event: an unreachable host makes
  // the entry unknown, never missing.
  if (batch?.unreachable) {
    return { ...safe, missing: false };
  }

  try {
    const event = await registerExternalAttachment(sessionId, item.externalPath, {
      sessionWorkingDir: scope.workingDir,
      remote: scope.remote,
      remoteProbes: batch ? [batch.byPath.get(item.externalPath) ?? null, batch.root] : undefined,
    });
    return {
      ...safe,
      fileName: event.fileName,
      extension: event.extension,
      attachmentType: event.attachmentType,
      size: event.size,
      missing: false,
      attachmentId: event.attachmentId,
      rawUrl: event.rawUrl,
      url: event.rawUrl,
      previewUrl: event.previewUrl,
      thumbnailUrl: event.thumbnailUrl,
      downloadUrl: appendDownloadFlag(event.rawUrl),
    };
  } catch (err) {
    if (err instanceof AttachmentRegistrationError) {
      // 502 is the transport, not the file (see resolveRemoteAttachment): unknown,
      // like the detected branch. Anything else (404, 403, wrong kind) is missing.
      return { ...safe, missing: err.statusCode === 502 ? false : true };
    }
    throw err;
  }
}

/**
 * Headers Fastify already put on the reply, in a shape `writeHead` accepts.
 *
 * `reply.raw.writeHead()` writes straight to the Node response and bypasses
 * Fastify's header store, so anything the security `onRequest` hook granted — CORS
 * for localhost origins, nosniff, frame-options, CSP — is silently dropped on every
 * route that answers this way. Spread this first and let the route's own headers
 * win over it.
 */
function inheritedHeaders(reply: {
  getHeaders(): NodeJS.Dict<number | string | string[]>;
}): Record<string, number | string | string[]> {
  const out: Record<string, number | string | string[]> = {};
  for (const [name, value] of Object.entries(reply.getHeaders())) {
    if (value !== undefined) out[name] = value;
  }
  return out;
}

const DOCUMENT_HISTORY_DISABLED_MESSAGE =
  'Document history is off. Turn on "Document history" in Settings (documentHistoryEnabled) and save first.';
const DOCUMENT_ROLLBACK_DISABLED_MESSAGE =
  'Restoring versions requires "Rename and new folder in the Files panel" in Settings (filesPanelManageEnabled).';
const DOCUMENT_CHANGED_MESSAGE = 'The file changed while preparing the restore. Reload history and try again.';
const activeDocumentRollbacks = new Set<string>();

async function readDocumentHistorySettings(): Promise<Record<string, unknown>> {
  return (await readJsonConfig<Record<string, unknown> | null>(SETTINGS_PATH, 'settings.json', {})) ?? {};
}

async function requireDocumentHistory(): Promise<Record<string, unknown>> {
  const settings = await readDocumentHistorySettings();
  if (settings.documentHistoryEnabled !== true) {
    throwRouteError(403, ApiErrorCode.FORBIDDEN, DOCUMENT_HISTORY_DISABLED_MESSAGE);
  }
  return settings;
}

function isHistoryFileName(filePath: string): boolean {
  return isEditableFileName(pathBasename(filePath)) || extname(filePath).toLowerCase() === '.markdown';
}

interface DocumentHistoryTarget {
  resolvedPath: string;
  stat: Stats;
}

async function resolveDocumentHistoryTarget(
  ctx: SessionPort,
  req: FastifyRequest,
  session: Session,
  filePath: string
): Promise<DocumentHistoryTarget> {
  refuseNonLocalFileWrite(session, 'Document history');
  if (filePath.split(/[\\/]/).includes('..')) {
    throwRouteError(404, ApiErrorCode.NOT_FOUND, 'File not found');
  }
  const scope = await probedFileWriteScope(session, filePath);
  const validated = validateLocalSessionFilePath(scope, filePath);
  if (!validated) throwRouteError(404, ApiErrorCode.NOT_FOUND, 'File not found');

  const { resolvedPath, relativePath } = validated;
  const namedPath = resolve(scope.workingDir, filePath);
  const workspaceRoots = await realWorkspaceRoots(scope);
  refuseProtectedFilePath(
    scope.workingDir,
    { resolvedPath, namedPath, relativePath },
    await loadAttachmentGuardConfig(),
    { blocked: 'Document history is blocked for this file', git: 'Document history is blocked under .git' },
    { foldCase: foldRoots(scope, workspaceRoots) }
  );
  await refuseOccupiedFileTarget(
    ctx,
    req,
    { paths: [resolvedPath, namedPath], workspaceRoots },
    { verb: 'Document history' }
  );

  const stat = await lstatNamedEntry(namedPath, resolvedPath, {
    symlink: 'Document history is unavailable for symbolic links',
    type: 'Document history is available for regular files only',
    conflict: DOCUMENT_CHANGED_MESSAGE,
  });
  const lexicalRoots = [scope.workingDir, ...(scope.liveWorktree?.outside ? [scope.liveWorktree.path] : [])];
  const namedRealPaths = lexicalRoots.flatMap((root, index) => {
    const lexical = validateSessionFilePathLexical(root, namedPath);
    return lexical ? [join(workspaceRoots[index], lexical.relativePath)] : [];
  });
  if (!namedRealPaths.includes(resolvedPath)) {
    throwRouteError(400, ApiErrorCode.INVALID_INPUT, 'Document history is unavailable through symbolic links');
  }
  if (!isHistoryFileName(resolvedPath)) {
    throwRouteError(400, ApiErrorCode.INVALID_INPUT, 'This file type does not support document history');
  }
  if (stat.size > documentVersionStore.maxVersionBytes) {
    throwRouteError(413, ApiErrorCode.INVALID_INPUT, 'File is too large for document history');
  }
  return { resolvedPath, stat };
}

function sameDocumentFile(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

async function readDocumentSnapshot({ resolvedPath, stat }: DocumentHistoryTarget) {
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const file = await fs.open(resolvedPath, flags).catch(() => undefined);
  if (!file) throwRouteError(409, ApiErrorCode.CONFLICT, DOCUMENT_CHANGED_MESSAGE);
  try {
    if (!sameDocumentFile(stat, await file.stat())) {
      throwRouteError(409, ApiErrorCode.CONFLICT, DOCUMENT_CHANGED_MESSAGE);
    }
    const buffer = Buffer.alloc(stat.size);
    const { bytesRead } = await file.read({ buffer });
    if (bytesRead !== buffer.length || !sameDocumentFile(stat, await file.stat())) {
      throwRouteError(409, ApiErrorCode.CONFLICT, DOCUMENT_CHANGED_MESSAGE);
    }
    if (buffer.includes(0)) {
      throwRouteError(400, ApiErrorCode.INVALID_INPUT, 'Document history is available for UTF-8 text files only');
    }
    return { content: decodeEditableText(buffer), mtimeMs: stat.mtimeMs, stat };
  } finally {
    await file.close();
  }
}

function recordDocumentSnapshot(
  ctx: SessionPort,
  session: Session,
  filePath: string,
  snapshot: { content: string; mtimeMs: number }
): void {
  // A request that finished reading after session cleanup must not recreate history.
  if (ctx.sessions.get(session.id) === session) {
    documentVersionStore.record(session.id, filePath, snapshot.content, snapshot.mtimeMs);
  }
}

export function registerFileRoutes(app: FastifyInstance, ctx: SessionPort & EventPort & ConfigPort): void {
  // Lazy filesystem listing for the Link Existing and mobile input path pickers.
  app.get('/api/filesystem/browse', async (req, reply): Promise<ApiResponse<FilesystemBrowseData>> => {
    const { path: requestedPath, sessionId, showHidden } = parseBody(FilesystemBrowseQuerySchema, req.query);
    const includeHidden = wantsHiddenPickerEntries(showHidden);
    const { candidatePath, resolvedPath, roots, matchingRoot, blockedTrees } = await resolveFilesystemPickerPath(
      ctx,
      req,
      requestedPath,
      sessionId,
      includeHidden
    );

    if (isBlockedPickerPath(resolvedPath, blockedTrees, true)) {
      reply.code(403);
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Access to this folder is blocked');
    }

    try {
      const stat = await fs.stat(resolvedPath);
      if (!stat.isDirectory()) {
        reply.code(400);
        return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'The browse path must be a directory');
      }
    } catch {
      reply.code(404);
      return createErrorResponse(ApiErrorCode.NOT_FOUND, `Folder not found: ${candidatePath}`);
    }

    let dirEntries;
    try {
      dirEntries = await fs.readdir(resolvedPath, { withFileTypes: true });
    } catch {
      reply.code(403);
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'This folder cannot be read');
    }

    dirEntries.sort((a, b) => {
      if (a.isDirectory() && !b.isDirectory()) return -1;
      if (!a.isDirectory() && b.isDirectory()) return 1;
      return a.name.localeCompare(b.name);
    });

    const entries: FilesystemBrowseEntry[] = [];
    let truncated = false;
    for (const entry of dirEntries) {
      if (!includeHidden && entry.name.startsWith('.')) continue;
      if (entries.length >= FILESYSTEM_PICKER_ENTRY_LIMIT) {
        truncated = true;
        break;
      }

      const visiblePath = join(candidatePath, entry.name);
      let targetPath: string;
      try {
        targetPath = realpathSync(visiblePath);
      } catch {
        continue;
      }

      const targetRoot = findMatchingPickerRoot(roots, targetPath);
      if (!targetRoot) continue;
      if (!includeHidden && containsHiddenPickerSegment(targetRoot.path, targetPath)) continue;

      let type: FilesystemBrowseEntry['type'];
      let size: number | undefined;
      let mtimeMs: number | undefined;
      const symlink = entry.isSymbolicLink();
      if (entry.isDirectory()) {
        type = 'directory';
      } else if (entry.isFile()) {
        type = 'file';
      } else if (symlink) {
        try {
          const targetStat = await fs.stat(targetPath);
          type = targetStat.isDirectory() ? 'directory' : 'file';
          if (type === 'file') size = targetStat.size;
          mtimeMs = targetStat.mtimeMs;
        } catch {
          continue;
        }
      } else {
        continue;
      }

      if (isBlockedPickerPath(targetPath, blockedTrees, type === 'directory')) continue;
      if (mtimeMs === undefined) {
        // One stat per entry: the modified time lets the picker sort by date, and
        // a file's size rides along on the same call.
        try {
          const targetStat = await fs.stat(targetPath);
          mtimeMs = targetStat.mtimeMs;
          if (type === 'file') size = targetStat.size;
        } catch {
          // The path is still selectable even when a stat races a change.
        }
      }
      entries.push({
        name: entry.name,
        path: visiblePath,
        type,
        size,
        mtimeMs,
        symlink: symlink || undefined,
        previewKind: type === 'file' ? getFilesystemPreviewKind(entry.name) : undefined,
      });
    }

    const parentCandidate = resolve(candidatePath, '..');
    let parent: string | null = null;
    if (candidatePath !== matchingRoot.path) {
      try {
        const resolvedParent = realpathSync(parentCandidate);
        if (isPathWithinRoot(matchingRoot.path, resolvedParent)) parent = parentCandidate;
      } catch {
        // A concurrently removed parent simply disables upward navigation.
      }
    }

    return {
      success: true,
      data: {
        path: candidatePath,
        parent,
        root: matchingRoot.path,
        roots,
        entries,
        truncated,
      },
    };
  });

  // "New folder" in the path picker: creates ONE folder directly inside a folder the picker may browse.
  app.post('/api/filesystem/mkdir', async (req, reply): Promise<ApiResponse<{ path: string }>> => {
    const { path: parentPath, name, sessionId, showHidden } = parseBody(FilesystemMkdirSchema, req.body);
    // Probed first (#516): the picker's resolver runs realpathSync on this path, which would freeze the
    // whole server on a mount that stopped answering.
    if ((await probePathKind(parentPath, { pastCap: true })) === 'unknown') {
      reply.code(422);
      return createErrorResponse(
        ApiErrorCode.OPERATION_FAILED,
        describeUnknownPath('The folder', parentPath, { pastCap: true })
      );
    }
    const { candidatePath, resolvedPath, blockedTrees } = await resolveFilesystemPickerPath(
      ctx,
      req,
      parentPath,
      sessionId,
      wantsHiddenPickerEntries(showHidden)
    );
    const target = join(resolvedPath, name);
    if (isBlockedPickerPath(resolvedPath, blockedTrees, true) || isBlockedPickerPath(target, blockedTrees, true)) {
      reply.code(403);
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Folders cannot be created here');
    }
    // The cases directories (shared, and the caller's own in multi-user mode) are what GET /api/cases lists as
    // local cases: a folder made there is a case with no scaffold, which Link then refuses by name and which
    // deleting would take the linked folder with. A case there is made through Add Case > Create New with no
    // custom folder. The refusal has to read right from every picker that offers New folder: a Create New or
    // Clone Repo user is already on that tab, with the custom folder ticked, and this is where Browse opens
    // while the field is empty.
    const casesDirs = await Promise.all(
      [...new Set([CASES_DIR, resolveCasesDir(getAuthUser(req))])].map((dir) =>
        fs.realpath(dir).catch(() => resolve(dir))
      )
    );
    if (casesDirs.includes(resolvedPath)) {
      reply.code(400);
      return createErrorResponse(
        ApiErrorCode.INVALID_INPUT,
        'This is a cases folder: every folder in it is a case. Pick a folder outside it, or make the case with Add Case > Create New or Clone Repo (no custom folder).'
      );
    }
    // Like browse, a file is not a place to create in.
    try {
      if (!(await fs.stat(resolvedPath)).isDirectory()) throw new Error('not a directory');
    } catch {
      reply.code(400);
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'The folder to create in must be a directory');
    }
    try {
      // Not recursive: the parent was just resolved inside an allowed root, and an existing folder must be a 409.
      await fs.mkdir(target);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') {
        reply.code(409);
        return createErrorResponse(ApiErrorCode.ALREADY_EXISTS, `"${name}" already exists in this folder`);
      }
      if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
        reply.code(403);
        return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'This folder is not writable');
      }
      if (code === 'ENOENT') {
        reply.code(404);
        return createErrorResponse(ApiErrorCode.NOT_FOUND, `Folder not found: ${candidatePath}`);
      }
      if (code === 'ENAMETOOLONG') {
        reply.code(400);
        return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Folder name is too long');
      }
      // Never the errno text: it names the resolved, symlink-followed path, not the one the picker shows.
      reply.code(500);
      return createErrorResponse(
        ApiErrorCode.OPERATION_FAILED,
        `Could not create the folder${code ? ` (${code})` : ''}`
      );
    }
    return { success: true, data: { path: join(candidatePath, name) } };
  });

  // Inline preview for files selected through the root-confined filesystem picker.
  app.get('/api/filesystem/preview', { compress: false }, async (req, reply): Promise<void> => {
    const { path: requestedPath, sessionId, showHidden } = parseBody(FilesystemPreviewQuerySchema, req.query);
    const { candidatePath, resolvedPath, blockedTrees } = await resolveFilesystemPickerPath(
      ctx,
      req,
      requestedPath,
      sessionId,
      wantsHiddenPickerEntries(showHidden)
    );
    if (isBlockedPickerPath(resolvedPath, blockedTrees)) {
      throwFilesystemPickerError(403, ApiErrorCode.INVALID_INPUT, 'Access to this file is blocked');
    }

    let stat;
    try {
      stat = await fs.stat(resolvedPath);
    } catch {
      throwFilesystemPickerError(404, ApiErrorCode.NOT_FOUND, `File not found: ${candidatePath}`);
    }
    if (!stat.isFile()) {
      throwFilesystemPickerError(400, ApiErrorCode.INVALID_INPUT, 'The preview path must be a file');
    }

    const fileName = pathBasename(candidatePath);
    const extension = extname(fileName).slice(1).toLowerCase();
    const previewKind = getFilesystemPreviewKind(fileName);
    if (!previewKind) {
      throwFilesystemPickerError(400, ApiErrorCode.INVALID_INPUT, 'This file type cannot be previewed');
    }
    const sizeLimit = previewKind === 'text' ? FILESYSTEM_TEXT_PREVIEW_LIMIT : FILESYSTEM_BINARY_PREVIEW_LIMIT;
    if (stat.size > sizeLimit) {
      throwFilesystemPickerError(
        413,
        ApiErrorCode.INVALID_INPUT,
        `File too large to preview (${Math.ceil(stat.size / 1024 / 1024)}MB limit: ${sizeLimit / 1024 / 1024}MB)`
      );
    }

    reply.header('Cache-Control', 'no-cache');
    reply.header('X-Content-Type-Options', 'nosniff');
    if (previewKind === 'text') {
      const content = await fs.readFile(resolvedPath, 'utf8');
      reply.type('text/plain; charset=utf-8').send(content);
      return;
    }
    if (extension === 'docx' || extension === 'pptx') {
      await serveConvertedPreview(reply, resolvedPath, fileName, extension);
      return;
    }
    await serveRawFile(
      reply,
      { kind: 'local', resolvedPath, relativePath: '' },
      stat.size,
      fileName,
      extension,
      false,
      req.headers.range
    );
  });

  // File tree listing
  app.get('/api/sessions/:id/files', async (req) => {
    const { id } = req.params as { id: string };
    const { depth, showHidden, q, root, lazy } = req.query as {
      depth?: string;
      showHidden?: string;
      q?: string;
      root?: string;
      lazy?: string;
    };
    const session = findSessionOrFail(ctx, id, req);

    const maxDepth = Math.min(parseInt(depth || '5', 10), 10);
    const includeHidden = showHidden === 'true';
    const workingDir = session.workingDir;
    // `root=live` starts the walk at the linked worktree the pane is in (#765), once that folder
    // proves to be inside `workingDir` right now, and every `path` below stays relative to
    // `workingDir`, so file-content, file-raw and the edit route need nothing new and judge these
    // paths against the same root as any other. Only the search predicate reads a path relative
    // to the listing, since that is the tree the person is looking at.
    // A worktree OUTSIDE `workingDir` (the session's `outsideWorktree` on the wire) is a second
    // root, and walking it is opt-in: only `root=live-any` does. `root=live` never walks it (every
    // `path` stays relative to `workingDir`), so with an outside worktree it walks `workingDir`. The outside
    // walk happens only while the folder still resolves to the real path recorded for it, and it
    // lists ABSOLUTE `path`s, since a relative one resolves against `workingDir` on every other
    // route. Those routes confine an absolute path inside it to it (`validateLocalSessionFilePath`).
    const liveWorktree = (await withGuardedOutsideWorktree({ liveWorktree: session.liveWorktree })).liveWorktree;
    const walksOutside =
      root === 'live-any' && !!liveWorktree?.outside && (await canWalkOutsideWorktree(liveWorktree.path));
    const walksInside =
      (root === 'live' || root === 'live-any') &&
      !!liveWorktree &&
      !liveWorktree.outside &&
      (await canWalkLiveWorktree(workingDir, liveWorktree.path));
    const walkRoot = liveWorktree && (walksOutside || walksInside) ? liveWorktree.path : workingDir;
    // Only `root=live-any` reports an outside worktree: it is the client that opted in to it.
    // A listing keeps reporting a worktree the guard refuses to walk, or the panel would reload on
    // every session update.
    const sessionWorktree = session.liveWorktree;
    const reportedWorktree =
      sessionWorktree && (!sessionWorktree.outside || root === 'live-any') ? sessionWorktree : undefined;
    const nodePath = (fullPath: string): string => (walksOutside ? fullPath : fullPath.slice(workingDir.length + 1));
    // null for an empty/whitespace query, which is what keeps the default
    // tree response byte-identical when no search is requested.
    const matcher = compileFileQuery(q ?? '');

    // Default excludes - large/generated directories
    const excludeDirs = new Set([
      '.git',
      'node_modules',
      'dist',
      'build',
      '__pycache__',
      '.cache',
      '.next',
      '.nuxt',
      'coverage',
      '.venv',
      'venv',
      '.tox',
      'target',
      'vendor',
    ]);

    interface FileTreeNode {
      name: string;
      path: string;
      type: 'file' | 'directory';
      size?: number;
      extension?: string;
      children?: FileTreeNode[];
      /** Set only on a folder the walk stopped short of or could not reach, so `children` is not all of it. */
      incomplete?: boolean;
    }

    let totalFiles = 0;
    let totalDirectories = 0;
    let truncated = false;
    const maxFiles = 5000;
    let entriesRead = 0;
    const isListed = (entry: Dirent): boolean =>
      (includeHidden || !entry.name.startsWith('.')) && !(entry.isDirectory() && excludeDirs.has(entry.name));

    // One folder at a time for the Files panel. Keep the legacy tree/search branches below
    // untouched: existing callers depend on their exact response shape and scan policy.
    if (lazy === '1' && !matcher && !session.remote) {
      const parsed = LazyFileListingQuerySchema.safeParse(req.query);
      if (!parsed.success) throwRouteError(400, ApiErrorCode.INVALID_INPUT, 'Invalid directory listing query');
      const { path: directoryPath, cursor } = parsed.data;
      const namedPath = directoryPath ? resolve(workingDir, directoryPath) : walkRoot;
      const lexical = validateSessionFilePathLexical(walkRoot, namedPath);
      if (!lexical) throwRouteError(403, ApiErrorCode.FORBIDDEN, 'Directory is outside the selected workspace');

      const checkKind = async (folder: string): Promise<void> => {
        const kind = await probePathKind(folder, { pastCap: true });
        if (kind === 'unknown') {
          throwRouteError(
            422,
            ApiErrorCode.OPERATION_FAILED,
            describeUnknownPath('The folder', folder, { pastCap: true })
          );
        }
        if (kind === 'absent') throwRouteError(404, ApiErrorCode.NOT_FOUND, 'Folder not found');
        if (kind !== 'directory') throwRouteError(400, ApiErrorCode.INVALID_INPUT, 'Path is not a directory');
      };
      // Probe before synchronous confinement and before readdir (#516), including a request
      // naming a directory on an unresponsive mount. Never turn unknown into an empty list.
      await checkKind(walkRoot);
      if (namedPath !== walkRoot) await checkKind(namedPath);
      const validated = validateLocalSessionFilePath({ workingDir, liveWorktree }, namedPath);
      const selected = validated && validateSessionFilePath(walkRoot, namedPath);
      if (!selected) throwRouteError(403, ApiErrorCode.FORBIDDEN, 'Directory is outside the selected workspace');
      const refusedSegment = (path: string): boolean =>
        path.split(sep).some((part) => excludeDirs.has(part) || (!includeHidden && part.startsWith('.')));
      // Both names matter: an alias may point at an excluded/hidden directory.
      if (refusedSegment(lexical.relativePath) || refusedSegment(selected.relativePath)) {
        throwRouteError(403, ApiErrorCode.FORBIDDEN, 'Directory is excluded or hidden');
      }

      const scope = createHash('sha256')
        .update(JSON.stringify([id, walkRoot, namedPath, includeHidden]))
        .digest('hex');
      let after: { name: string; directory: boolean } | undefined;
      if (cursor) {
        try {
          const decoded = FileListingCursorSchema.parse(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')));
          if (decoded.scope !== scope) throw new Error('Different listing');
          after = decoded;
        } catch {
          throwRouteError(400, ApiErrorCode.INVALID_INPUT, 'Invalid directory continuation; refresh files');
        }
      }
      const compare = (a: { name: string; directory: boolean }, b: { name: string; directory: boolean }): number =>
        Number(b.directory) - Number(a.directory) ||
        a.name.localeCompare(b.name) ||
        (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
      let entries: Dirent[];
      try {
        entries = await fs.readdir(namedPath, { withFileTypes: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT')
          throwRouteError(404, ApiErrorCode.NOT_FOUND, 'Folder not found');
        throwRouteError(422, ApiErrorCode.OPERATION_FAILED, 'Folder unavailable; retry or refresh files');
      }
      const listed = entries
        .filter(
          (entry) =>
            isListed(entry) && (!after || compare({ name: entry.name, directory: entry.isDirectory() }, after) > 0)
        )
        .sort((a, b) =>
          compare({ name: a.name, directory: a.isDirectory() }, { name: b.name, directory: b.isDirectory() })
        );
      // Bound both the response and metadata reads, independently for every folder/page.
      const page = listed.slice(0, 500);
      const data: LazyFileListingData = {
        root: walkRoot,
        ...(reportedWorktree && { worktree: reportedWorktree }),
        lazy: true,
        tree: [],
        totalFiles: 0,
        totalDirectories: 0,
        truncated: listed.length > page.length,
      };
      for (const entry of page) {
        const fullPath = join(namedPath, entry.name);
        if (entry.isDirectory()) {
          data.tree.push({ name: entry.name, path: nodePath(fullPath), type: 'directory' });
          data.totalDirectories++;
        } else {
          // Match legacy leaf rows, including symbolic links; directory links are not traversed.
          let size: number | undefined;
          try {
            size = (await fs.stat(fullPath)).size;
          } catch {
            /* A disappearing file is still a listed entry. */
          }
          const extension = entry.name.includes('.') ? entry.name.split('.').pop()?.toLowerCase() : undefined;
          data.tree.push({ name: entry.name, path: nodePath(fullPath), type: 'file', size, extension });
          data.totalFiles++;
        }
      }
      if (data.truncated) {
        const last = page[page.length - 1];
        data.nextCursor = Buffer.from(
          JSON.stringify({ scope, name: last.name, directory: last.isDirectory() })
        ).toString('base64url');
      }
      return { success: true, data };
    }

    // ===== Search mode =====
    // A query turns this endpoint into a FLAT match list rather than a nested
    // tree. It recurses past non-matching directories on purpose — the whole
    // point of searching is to reach a file whose ancestors do not match — so
    // it is bounded independently by maxMatches on top of the shared maxFiles
    // and maxDepth caps, and reports `truncated` when it stops early.
    if (matcher) {
      const matches: FileTreeNode[] = [];
      const maxMatches = 1000;

      const queue: WalkCursor[] = [{ dirPath: walkRoot, depth: 1, index: 0 }];
      // Folders the read ceiling kept shut or that did not answer. What was already read still gets its turns.
      const unread: WalkCursor[] = [];
      while (queue.length > 0 && totalFiles + totalDirectories < maxFiles && matches.length < maxMatches) {
        // Per-directory round-robin (breadth-first): each queued directory gets an equal share of what
        // is left before any of them gets more, so results arrive shallow-first. Fair per directory,
        // not per subtree: a folder of thousands of small subfolders queues thousands of directories
        // and can still take most of the budget one level down. Reading a folder costs the same
        // whatever its share, so this never bounds the reading: MAX_WALK_ENTRIES_READ does.
        const directoriesInRound = queue.length;
        const nodesPerDirectory = Math.max(
          1,
          Math.floor((maxFiles - totalFiles - totalDirectories) / directoriesInRound)
        );

        for (let directoryIndex = 0; directoryIndex < directoriesInRound; directoryIndex++) {
          // Spent part way through a round: the rest stay queued unread rather than sorted for nothing.
          if (totalFiles + totalDirectories >= maxFiles || matches.length >= maxMatches) break;
          const cursor = queue.shift();
          if (!cursor) break;
          if (cursor.depth > maxDepth) {
            truncated = true;
            continue;
          }
          if (!cursor.entries) {
            if (entriesRead >= MAX_WALK_ENTRIES_READ) {
              unread.push(cursor);
              continue;
            }
            entriesRead += await readWalkFolder(cursor, maxFiles - totalFiles - totalDirectories, isListed);
            if (cursor.unanswered) unread.push(cursor);
            if (!cursor.entries) continue;
          }

          const endIndex = walkTurnEnd(cursor.entries, cursor.index, nodesPerDirectory);
          while (cursor.index < endIndex && totalFiles + totalDirectories < maxFiles && matches.length < maxMatches) {
            const entry = cursor.entries[cursor.index++];
            const fullPath = join(cursor.dirPath, entry.name);
            const relativePath = walksOutside ? fullPath : relative(workingDir, fullPath);
            const listedPath = relative(walkRoot, fullPath);

            if (entry.isDirectory()) {
              totalDirectories++;
              if (matcher(entry.name, listedPath)) {
                matches.push({ name: entry.name, path: relativePath, type: 'directory' });
              }
              // Queued, not entered: it waits for a later round with every other directory found.
              queue.push({ dirPath: fullPath, depth: cursor.depth + 1, index: 0 });
            } else {
              totalFiles++;
              if (matcher(entry.name, listedPath)) {
                let size: number | undefined;
                try {
                  size = (await fs.stat(fullPath)).size;
                } catch {
                  // Skip size if we can't stat the match.
                }
                matches.push({
                  name: entry.name,
                  path: relativePath,
                  type: 'file',
                  size,
                  extension: entry.name.includes('.') ? entry.name.split('.').pop()?.toLowerCase() : undefined,
                });
              }
            }
          }
          if (cursor.index < cursor.entries.length || cursor.more) queue.push(cursor);
        }
      }
      if (queue.length > 0 || unread.length > 0) truncated = true;

      return {
        success: true,
        data: {
          root: walkRoot,
          ...(reportedWorktree && { worktree: reportedWorktree }),
          tree: [],
          matches,
          totalFiles,
          totalDirectories,
          truncated,
          matchCount: matches.length,
          query: (q ?? '').trim(),
          mode: 'search' as const,
        },
      };
    }

    interface TreeDirectoryCursor extends WalkCursor {
      /** This directory's node. The root of the walk has none: `tree` is its list of children. */
      node?: FileTreeNode;
      nodes: FileTreeNode[];
    }

    const tree: FileTreeNode[] = [];
    const queue: TreeDirectoryCursor[] = [{ dirPath: walkRoot, depth: 1, nodes: tree, index: 0 }];
    const unread: TreeDirectoryCursor[] = [];
    while (queue.length > 0 && totalFiles + totalDirectories < maxFiles) {
      // The same per-directory round-robin as the search walk above, with the same limits.
      const directoriesInRound = queue.length;
      const nodesPerDirectory = Math.max(
        1,
        Math.floor((maxFiles - totalFiles - totalDirectories) / directoriesInRound)
      );

      for (let directoryIndex = 0; directoryIndex < directoriesInRound; directoryIndex++) {
        // Before the shift, so a cursor this skips stays queued and is flagged below.
        if (totalFiles + totalDirectories >= maxFiles) break;
        const cursor = queue.shift();
        if (!cursor) break;
        if (cursor.depth > maxDepth) {
          truncated = true;
          continue;
        }
        if (!cursor.entries) {
          if (entriesRead >= MAX_WALK_ENTRIES_READ) {
            unread.push(cursor);
            continue;
          }
          entriesRead += await readWalkFolder(cursor, maxFiles - totalFiles - totalDirectories, isListed);
          if (cursor.unanswered) unread.push(cursor);
          if (!cursor.entries) continue;
        }

        const endIndex = walkTurnEnd(cursor.entries, cursor.index, nodesPerDirectory);
        while (cursor.index < endIndex && totalFiles + totalDirectories < maxFiles) {
          const entry = cursor.entries[cursor.index++];
          const fullPath = join(cursor.dirPath, entry.name);
          const relativePath = nodePath(fullPath);
          if (entry.isDirectory()) {
            totalDirectories++;
            const node: FileTreeNode = {
              name: entry.name,
              path: relativePath,
              type: 'directory',
              children: [],
            };
            cursor.nodes.push(node);
            queue.push({ dirPath: fullPath, depth: cursor.depth + 1, node, nodes: node.children!, index: 0 });
          } else {
            totalFiles++;
            const ext = entry.name.includes('.') ? entry.name.split('.').pop()?.toLowerCase() : undefined;
            let size: number | undefined;
            try {
              const stat = await fs.stat(fullPath);
              size = stat.size;
            } catch {
              // Skip if can't stat.
            }
            cursor.nodes.push({ name: entry.name, path: relativePath, type: 'file', size, extension: ext });
          }
        }
        if (cursor.index < cursor.entries.length || cursor.more) queue.push(cursor);
      }
    }
    // Every directory still queued is unread or half read, and an empty `children` would read as an
    // empty folder. The root has no node to flag: `truncated` says the same for it.
    for (const cursor of [...queue, ...unread]) {
      if (cursor.node) cursor.node.incomplete = true;
    }
    if (queue.length > 0 || unread.length > 0) truncated = true;

    return {
      success: true,
      data: {
        root: walkRoot,
        ...(reportedWorktree && { worktree: reportedWorktree }),
        tree,
        totalFiles,
        totalDirectories,
        truncated,
      },
    };
  });

  // The Files panel's delete button: remove ONE regular file from the session's workspace (or from
  // its outside worktree, for an absolute path inside it). A write surface like the edit route
  // above, so it takes that route's confinement and guards whole (ownership, realpath + workspace boundary, sensitive and blocked trees, `.git`), and adds
  // its own rule for links: a symbolic link is REFUSED, never followed. The confinement check
  // returns the link's realpath, which is its TARGET, so an `unlink` of that path deletes the file
  // the link points at and leaves the link dangling (#529's review: `AGENTS.md -> CLAUDE.md`
  // deleted CLAUDE.md). The final component is therefore read with `lstat` on the path as the
  // client named it, and only a path whose last part is a plain file goes on; `unlink` never
  // follows a final symlink, so a link swapped in after that check is removed rather than its
  // target, and the inode is compared again right before the unlink.
  app.delete('/api/sessions/:id/files', async (req): Promise<ApiResponse<FileDeleteData>> => {
    const { id } = req.params as { id: string };
    const { path: filePath } = req.query as { path?: string };
    const session = findSessionOrFail(ctx, id, req);
    // Ahead of any path check, as on the edit route: the validation below resolves against the
    // LOCAL filesystem, so a same-named local directory would take the delete.
    refuseNonLocalFileWrite(session, 'Deleting');
    // A repeated `?path=` arrives as an array.
    if (typeof filePath !== 'string' || !filePath) {
      throwRouteError(400, ApiErrorCode.INVALID_INPUT, 'Missing path parameter');
    }
    const scope = await probedFileWriteScope(session, filePath);
    const validated = validateLocalSessionFilePath(scope, filePath);
    if (!validated) {
      // Missing files, traversal and symlink escapes alike, as on every other file route.
      throwRouteError(404, ApiErrorCode.NOT_FOUND, 'File not found');
    }
    const { resolvedPath, relativePath } = validated;
    // The path as the client named it: `resolve` keeps an absolute (outside worktree) path as is.
    const namedPath = resolve(session.workingDir, filePath);
    const workspaceRoots = await realWorkspaceRoots(scope);
    refuseProtectedFilePath(
      session.workingDir,
      { resolvedPath, namedPath, relativePath },
      await loadAttachmentGuardConfig(),
      { blocked: 'Deleting this file is blocked', git: 'Files under .git cannot be deleted' },
      { foldCase: foldRoots(scope, workspaceRoots) }
    );
    // Codeman's data dir and Claude's config dirs: a workspace of `$HOME` reaches `~/.codeman/clis.json`.
    await refuseOccupiedFileTarget(
      ctx,
      req,
      { paths: [resolvedPath, namedPath], workspaceRoots },
      { verb: 'Deleting' }
    );
    await lstatNamedEntry(namedPath, resolvedPath, {
      symlink:
        'Symbolic links are not deleted from the Files panel (deleting one here would remove the file it points to)',
      type: 'Only regular files can be deleted',
      conflict: 'The file changed while it was being deleted; reload and try again',
    });
    try {
      await fs.unlink(resolvedPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') throwRouteError(404, ApiErrorCode.NOT_FOUND, 'File not found');
      // The errno text names the resolved path, so only its code goes back.
      throwRouteError(500, ApiErrorCode.OPERATION_FAILED, `Failed to delete the file (${code ?? 'error'})`);
    }
    return { success: true, data: { path: filePath } };
  });

  // The Files panel's rename: a new NAME for one file or folder, in the folder it is in. A write
  // surface like delete, so it takes delete's chain whole (ownership, remote and adopted refused,
  // the bounded probe, `validateLocalSessionFilePath()` behind the outside-worktree guard, the
  // sensitive/blocked/`.git` refusals on both spellings, a symbolic link refused and the inode
  // compared again) for the SOURCE, and judges the DESTINATION the same way: it is built on the
  // source's real parent folder, so it cannot leave the folder the source was confined to, and it
  // must not exist (`renameNoReplace()`: nothing is ever replaced). A move to another folder is
  // not offered: a name is one path segment (`FileRenameSchema`).
  app.post('/api/sessions/:id/files/rename', async (req): Promise<ApiResponse<FileEntryWriteData>> => {
    // `filesPanelManageEnabled` (synced, default ON), checked first like the upload's setting.
    if (!(await readFilesPanelManageEnabled())) {
      throwRouteError(403, ApiErrorCode.FORBIDDEN, FILES_PANEL_MANAGE_DISABLED_MESSAGE);
    }
    const { id } = req.params as { id: string };
    const session = findSessionOrFail(ctx, id, req);
    refuseNonLocalFileWrite(session, 'Renaming');
    if (!consumeFileManagerToken(`${req.ip}:${id}`)) {
      throwRouteError(429, ApiErrorCode.RATE_LIMITED, 'Too many file operations; wait a minute and try again');
    }
    const { path: filePath, name } = parseBody(FileRenameSchema, req.body);
    const scope = await probedFileWriteScope(session, filePath);
    const validated = validateLocalSessionFilePath(scope, filePath);
    if (!validated) {
      throwRouteError(404, ApiErrorCode.NOT_FOUND, 'File not found');
    }
    const { resolvedPath, relativePath } = validated;
    // The workspace folder (or the outside worktree's root) is the root of the panel, not an entry.
    if (relativePath === '') {
      throwRouteError(400, ApiErrorCode.INVALID_INPUT, 'The workspace folder itself cannot be renamed');
    }
    const namedPath = resolve(session.workingDir, filePath);
    const source = await lstatNamedEntry(
      namedPath,
      resolvedPath,
      {
        symlink: 'Symbolic links are not renamed from the Files panel',
        type: 'Only regular files and folders can be renamed',
        conflict: 'The file changed while it was being renamed; reload and try again',
      },
      { directory: true }
    );
    const folder = source.isDirectory();
    const guard = await loadAttachmentGuardConfig();
    const messages = { blocked: 'Renaming this file or folder is blocked', git: 'Files under .git cannot be renamed' };
    const workspaceRoots = await realWorkspaceRoots(scope);
    const foldCase = foldRoots(scope, workspaceRoots);
    refuseProtectedFilePath(session.workingDir, { resolvedPath, namedPath, relativePath }, guard, messages, {
      folder,
      foldCase,
    });
    // The last component is no link (refused above), so the real parent is the realpath's dirname.
    const target = {
      resolvedPath: join(dirname(resolvedPath), name),
      namedPath: join(dirname(namedPath), name),
      relativePath: pathPosix.join(pathPosix.dirname(relativePath.split(sep).join('/')), name),
    };
    refuseProtectedFilePath(session.workingDir, target, guard, messages, { folder, foldCase });
    if (target.resolvedPath === resolvedPath) {
      throwRouteError(400, ApiErrorCode.INVALID_INPUT, 'The new name is the same as the old one');
    }
    // Before the folder-in-use check, not after it: the scan can take a while, and a session that
    // starts in the folder meanwhile must still be seen.
    if (folder) await refuseLinkedWorktreeFolder(resolvedPath);
    // Host state and folders in use: the source (for a folder, also what is under it) and the
    // new name, so nothing moves out of or into Codeman's data dir or Claude's config dir.
    await refuseOccupiedFileTarget(
      ctx,
      req,
      { paths: [resolvedPath, namedPath], workspaceRoots },
      { verb: 'Renaming' },
      { movesFolder: folder }
    );
    await refuseOccupiedFileTarget(
      ctx,
      req,
      { paths: [target.resolvedPath, target.namedPath], workspaceRoots },
      { verb: 'Renaming' },
      { movesFolder: folder }
    );
    // The image watcher must not announce a user's rename as something the agent made.
    if (source.isFile()) await noteUserFile(resolvedPath, true);
    let outcome: 'renamed' | 'exists';
    try {
      outcome = await renameNoReplace(resolvedPath, target.resolvedPath, source);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') throwRouteError(404, ApiErrorCode.NOT_FOUND, 'File not found');
      if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
        throwRouteError(403, ApiErrorCode.FORBIDDEN, 'This folder is not writable');
      }
      if (code === 'ENOTEMPTY' || code === 'ENOTDIR' || code === 'EEXIST') {
        throwRouteError(409, ApiErrorCode.ALREADY_EXISTS, `"${name}" already exists in this folder`);
      }
      // The errno text names the resolved path, so only its code goes back.
      throwRouteError(500, ApiErrorCode.OPERATION_FAILED, `Failed to rename (${code ?? 'error'})`);
    }
    if (outcome === 'exists') {
      throwRouteError(409, ApiErrorCode.ALREADY_EXISTS, `"${name}" already exists in this folder`);
    }
    return { success: true, data: { path: siblingClientPath(filePath, name) } };
  });

  // The Files panel's new folder: ONE folder `name` directly inside an existing folder of the
  // session's workspace (or its outside worktree). The parent is confined like every file route
  // (realpath inside the workspace; a linked folder that stays inside is followed, as delete
  // follows `alias/b.txt`), the new folder is judged like a rename's destination, and `mkdir` is
  // NOT recursive, so no parent is created on the way and an existing name of any kind (a
  // dangling symlink included) is EEXIST, a 409, never reused.
  app.post('/api/sessions/:id/files/mkdir', async (req): Promise<ApiResponse<FileEntryWriteData>> => {
    if (!(await readFilesPanelManageEnabled())) {
      throwRouteError(403, ApiErrorCode.FORBIDDEN, FILES_PANEL_MANAGE_DISABLED_MESSAGE);
    }
    const { id } = req.params as { id: string };
    const session = findSessionOrFail(ctx, id, req);
    refuseNonLocalFileWrite(session, 'Creating folders');
    if (!consumeFileManagerToken(`${req.ip}:${id}`)) {
      throwRouteError(429, ApiErrorCode.RATE_LIMITED, 'Too many file operations; wait a minute and try again');
    }
    const { path: rawParent, name } = parseBody(FileMkdirSchema, req.body);
    const parentPath = rawParent || '.';
    const scope = await probedFileWriteScope(session, parentPath);
    const validated = validateLocalSessionFilePath(scope, parentPath);
    if (!validated) {
      throwRouteError(404, ApiErrorCode.NOT_FOUND, 'Folder not found');
    }
    const parentStat = await fs.stat(validated.resolvedPath).catch(() => undefined);
    if (!parentStat?.isDirectory()) {
      throwRouteError(400, ApiErrorCode.INVALID_INPUT, 'The folder to create in must be a directory');
    }
    const target = {
      resolvedPath: join(validated.resolvedPath, name),
      namedPath: join(resolve(session.workingDir, parentPath), name),
      relativePath: pathPosix.join(validated.relativePath.split(sep).join('/'), name),
    };
    const workspaceRoots = await realWorkspaceRoots(scope);
    refuseProtectedFilePath(
      session.workingDir,
      target,
      await loadAttachmentGuardConfig(),
      { blocked: 'Creating a folder here is blocked', git: 'Folders cannot be created under .git' },
      { folder: true, foldCase: foldRoots(scope, workspaceRoots) }
    );
    await refuseOccupiedFileTarget(
      ctx,
      req,
      { paths: [target.resolvedPath, target.namedPath], workspaceRoots },
      { verb: 'Creating a folder' }
    );
    try {
      await fs.mkdir(target.resolvedPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') {
        throwRouteError(409, ApiErrorCode.ALREADY_EXISTS, `"${name}" already exists in this folder`);
      }
      if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
        throwRouteError(403, ApiErrorCode.FORBIDDEN, 'This folder is not writable');
      }
      if (code === 'ENOENT') throwRouteError(404, ApiErrorCode.NOT_FOUND, 'Folder not found');
      if (code === 'ENAMETOOLONG') throwRouteError(400, ApiErrorCode.INVALID_INPUT, 'The name is too long');
      throwRouteError(500, ApiErrorCode.OPERATION_FAILED, `Could not create the folder (${code ?? 'error'})`);
    }
    return { success: true, data: { path: rawParent ? pathPosix.join(rawParent, name) : name } };
  });

  // Upload one file into a workspace folder (the Files panel's upload), opt-in behind
  // `filesPanelUploadEnabled`. The same checks as a new folder (a target in Codeman's data dir or
  // Claude's config dir is refused before the body is read), plus the prompt upload's: the
  // multipart CSRF check, its 50MB cap (server.ts registers multipart with MAX_PASTE_IMAGE_BYTES
  // and one file), its type list (images and the documents of ALLOWED_DOCUMENT_EXTS) and its byte
  // check. The folder and the name are the user's choice: the name must pass the same one-segment
  // rules as rename, and the protected-name checks; nothing that exists is replaced
  // (O_CREAT|O_EXCL|O_NOFOLLOW), and a failed write removes what it created.
  // The body is buffered under the cap, as paste-image buffers documents: a text file is judged
  // on all of its bytes (UTF-8, no NUL), and nothing is written before it passes.
  app.post('/api/sessions/:id/files/upload', async (req, reply): Promise<ApiResponse<FileEntryWriteData>> => {
    // Opt-in (`filesPanelUploadEnabled`, synced, default OFF), checked first: no body is read,
    // no session looked up and no rate spent while it is off.
    if (!(await readFilesPanelUploadEnabled())) {
      throwRouteError(403, ApiErrorCode.FORBIDDEN, FILES_PANEL_UPLOAD_DISABLED_MESSAGE);
    }
    if (!multipartUploadOriginOk(req.headers)) {
      throwRouteError(403, ApiErrorCode.INVALID_INPUT, 'CSRF check failed');
    }
    const { id } = req.params as { id: string };
    const session = findSessionOrFail(ctx, id, req);
    refuseNonLocalFileWrite(session, 'Uploading');
    if (!consumeFileManagerToken(`${req.ip}:${id}`)) {
      reply.header('Retry-After', '60');
      throwRouteError(429, ApiErrorCode.RATE_LIMITED, 'Too many file operations; wait a minute and try again');
    }
    // A repeated `?path=` arrives as an array, which the schema refuses (400).
    const { path: rawParent } = parseBody(FileUploadQuerySchema, req.query, 'Invalid path');
    const parentPath = rawParent || '.';
    const scope = await probedFileWriteScope(session, parentPath);
    const validated = validateLocalSessionFilePath(scope, parentPath);
    if (!validated) {
      throwRouteError(404, ApiErrorCode.NOT_FOUND, 'Folder not found');
    }
    const parentStat = await fs.stat(validated.resolvedPath).catch(() => undefined);
    if (!parentStat?.isDirectory()) {
      throwRouteError(400, ApiErrorCode.INVALID_INPUT, 'The folder to upload into must be a directory');
    }
    // Codeman's data dir and Claude's config dirs, before the body is read: a session whose folder
    // is the home directory would otherwise write `~/.codeman/clis.json` past mutateRegistryFile().
    const workspaceRoots = await realWorkspaceRoots(scope);
    const namedParent = resolve(session.workingDir, parentPath);
    await refuseOccupiedFileTarget(
      ctx,
      req,
      { paths: [validated.resolvedPath, namedParent], workspaceRoots },
      { verb: 'Uploading' }
    );
    if (!req.isMultipart()) {
      throwRouteError(400, ApiErrorCode.INVALID_INPUT, 'Expected multipart/form-data');
    }
    let data: Buffer;
    let name: string;
    try {
      const part = await req.file();
      if (!part) throwRouteError(400, ApiErrorCode.INVALID_INPUT, 'No file uploaded');
      if (part.fieldname !== 'file') {
        part.file.resume();
        throwRouteError(400, ApiErrorCode.INVALID_INPUT, `Unexpected field "${part.fieldname}", expected "file"`);
      }
      const checked = FileEntryNameSchema.safeParse(part.filename ?? '');
      if (!checked.success) {
        part.file.resume();
        throwRouteError(400, ApiErrorCode.INVALID_INPUT, checked.error.issues[0]?.message ?? 'Invalid file name');
      }
      name = checked.data;
      if (!FILE_UPLOAD_EXTS.has(extname(name).toLowerCase())) {
        part.file.resume();
        throwRouteError(
          400,
          ApiErrorCode.INVALID_INPUT,
          'This file type cannot be uploaded here (images and documents only)'
        );
      }
      data = await part.toBuffer();
    } catch (err) {
      // One of ours (throwRouteError) goes out as it is; anything else came from the multipart reader.
      if ((err as { body?: unknown }).body) throw err;
      const maxMb = Math.round(MAX_PASTE_IMAGE_BYTES / (1024 * 1024));
      const tooLarge = (err as { code?: string }).code === 'FST_REQ_FILE_TOO_LARGE';
      throwRouteError(
        413,
        ApiErrorCode.INVALID_INPUT,
        tooLarge ? `File too large (max ${maxMb}MB)` : getErrorMessage(err) || 'Invalid multipart payload'
      );
    }
    // As paste-image answers it: a 0-byte file has no bytes to judge, which is not a mismatch.
    if (data.length === 0) {
      throwRouteError(400, ApiErrorCode.INVALID_INPUT, 'Empty file');
    }
    if (!imageMagicMatchesExt(data, extname(name).toLowerCase())) {
      throwRouteError(400, ApiErrorCode.INVALID_INPUT, 'The file content does not match its extension');
    }
    const target = {
      resolvedPath: join(validated.resolvedPath, name),
      namedPath: join(namedParent, name),
      relativePath: pathPosix.join(validated.relativePath.split(sep).join('/'), name),
    };
    refuseProtectedFilePath(
      session.workingDir,
      target,
      await loadAttachmentGuardConfig(),
      { blocked: 'Uploading here is blocked', git: 'Files cannot be uploaded under .git' },
      { foldCase: foldRoots(scope, workspaceRoots) }
    );
    // The body took a while to arrive: resolve the folder again right before the open, so a folder
    // swapped for a symlink (or moved) while the bytes streamed in is refused, not written through.
    // O_NOFOLLOW guards only the last component; this guards the folder above it. The scope is
    // built again too: its probe answers 422 for a mount that stopped answering during the upload
    // (the confinement check is synchronous and would freeze the server, #516), and it holds only
    // the outside worktree the session is in now.
    const revalidated = validateLocalSessionFilePath(await probedFileWriteScope(session, parentPath), parentPath);
    if (!revalidated || revalidated.resolvedPath !== validated.resolvedPath) {
      throwRouteError(409, ApiErrorCode.CONFLICT, 'The folder changed while the file was uploading; try again');
    }
    let fh: import('node:fs/promises').FileHandle;
    try {
      fh = await fs.open(
        target.resolvedPath,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
        0o644
      );
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EEXIST' || code === 'ELOOP') {
        throwRouteError(409, ApiErrorCode.ALREADY_EXISTS, `"${name}" already exists in this folder`);
      }
      if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
        throwRouteError(403, ApiErrorCode.FORBIDDEN, 'This folder is not writable');
      }
      if (code === 'ENOENT') throwRouteError(404, ApiErrorCode.NOT_FOUND, 'Folder not found');
      if (code === 'ENAMETOOLONG') throwRouteError(400, ApiErrorCode.INVALID_INPUT, 'The name is too long');
      throwRouteError(500, ApiErrorCode.OPERATION_FAILED, `Could not save the file (${code ?? 'error'})`);
    }
    try {
      // Note before writing (covers a stalled write) and again once the bytes are in (records
      // size and mtime, so a rewrite by the agent before the watcher's add fires is announced).
      await noteUserFile(fh, false);
      await fh.writeFile(data);
      await noteUserFile(fh, true);
      await fh.close();
    } catch (err) {
      await forgetUserFile(fh);
      await fh.close().catch(() => undefined);
      // Ours: O_EXCL created it a moment ago.
      await fs.unlink(target.resolvedPath).catch(() => undefined);
      const code = (err as NodeJS.ErrnoException).code;
      throwRouteError(
        code === 'ENOSPC' || code === 'EDQUOT' ? 507 : 500,
        ApiErrorCode.OPERATION_FAILED,
        `Could not save the file (${code ?? 'error'})`
      );
    }
    return { success: true, data: { path: rawParent ? pathPosix.join(rawParent, name) : name } };
  });

  // Get file content for preview (File Browser)
  // Experimental File Preview history routes. The setting gates reads and writes.
  app.get('/api/sessions/:id/documents/versions', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const settings = await requireDocumentHistory();
    const { id } = req.params as { id: string };
    const session = findSessionOrFail(ctx, id, req);
    const { path } = parseBody(DocumentVersionsQuerySchema, req.query);
    const target = await resolveDocumentHistoryTarget(ctx, req, session, path);
    const snapshot = await readDocumentSnapshot(target);
    recordDocumentSnapshot(ctx, session, target.resolvedPath, snapshot);
    return {
      success: true,
      data: {
        versions: documentVersionStore.list(id, target.resolvedPath),
        canRollback: settings.filesPanelManageEnabled !== false,
      },
    };
  });

  app.get('/api/sessions/:id/documents/diff', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    await requireDocumentHistory();
    const { id } = req.params as { id: string };
    const session = findSessionOrFail(ctx, id, req);
    const { path, from, to } = parseBody(DocumentDiffQuerySchema, req.query);
    const target = await resolveDocumentHistoryTarget(ctx, req, session, path);
    const snapshot = await readDocumentSnapshot(target);
    recordDocumentSnapshot(ctx, session, target.resolvedPath, snapshot);
    const versions = documentVersionStore.list(id, target.resolvedPath);
    const fromVersion = documentVersionStore.get(
      id,
      target.resolvedPath,
      from ?? versions.at(-2)?.id ?? versions.at(-1)?.id ?? ''
    );
    const toVersion = documentVersionStore.get(id, target.resolvedPath, to ?? versions.at(-1)?.id ?? '');
    if (!fromVersion || !toVersion) {
      throwRouteError(404, ApiErrorCode.NOT_FOUND, 'Requested version not found');
    }
    return {
      success: true,
      data: {
        from: fromVersion.id,
        to: toVersion.id,
        ops: wordDiff(fromVersion.content, toVersion.content),
      },
    };
  });

  app.post('/api/sessions/:id/documents/rollback', async (req) => {
    const settings = await requireDocumentHistory();
    const { id } = req.params as { id: string };
    const session = findSessionOrFail(ctx, id, req);
    if (settings.filesPanelManageEnabled === false) {
      throwRouteError(403, ApiErrorCode.FORBIDDEN, DOCUMENT_ROLLBACK_DISABLED_MESSAGE);
    }
    const { path, versionId, currentVersionId } = parseBody(DocumentRollbackSchema, req.body);
    const target = await resolveDocumentHistoryTarget(ctx, req, session, path);
    const { resolvedPath } = target;
    if (activeDocumentRollbacks.has(resolvedPath)) {
      throwRouteError(409, ApiErrorCode.CONFLICT, 'A restore is already in progress for this file');
    }
    activeDocumentRollbacks.add(resolvedPath);
    try {
      const version = documentVersionStore.get(id, resolvedPath, versionId);
      if (!version) throwRouteError(404, ApiErrorCode.NOT_FOUND, 'Requested version not found');

      const snapshot = await readDocumentSnapshot(target);
      recordDocumentSnapshot(ctx, session, resolvedPath, snapshot);
      const current = documentVersionStore.list(id, resolvedPath).at(-1);
      if (currentVersionId && current?.id !== currentVersionId) {
        throwRouteError(409, ApiErrorCode.CONFLICT, DOCUMENT_CHANGED_MESSAGE);
      }
      if (snapshot.content !== version.content) {
        await replaceWorkspaceFile(resolvedPath, snapshot.stat, Buffer.from(version.content, 'utf8'), async () => {
          const saved = await requireDocumentHistory();
          if (saved.filesPanelManageEnabled === false) {
            throwRouteError(403, ApiErrorCode.FORBIDDEN, DOCUMENT_ROLLBACK_DISABLED_MESSAGE);
          }
          const checked = await resolveDocumentHistoryTarget(ctx, req, session, path);
          if (checked.resolvedPath !== resolvedPath || !sameDocumentFile(checked.stat, snapshot.stat)) {
            throwRouteError(409, ApiErrorCode.CONFLICT, DOCUMENT_CHANGED_MESSAGE);
          }
          if (ctx.sessions.get(id) !== session) throwRouteError(404, ApiErrorCode.NOT_FOUND, 'Session not found');
        });
        recordDocumentSnapshot(ctx, session, resolvedPath, { content: version.content, mtimeMs: Date.now() });
      }
      return { success: true, data: { path, versionId } };
    } finally {
      activeDocumentRollbacks.delete(resolvedPath);
    }
  });

  app.get('/api/sessions/:id/file-content', async (req) => {
    const { id } = req.params as { id: string };
    const {
      path: filePath,
      lines,
      raw,
      edit,
    } = req.query as { path?: string; lines?: string; raw?: string; edit?: string };
    const session = findSessionOrFail(ctx, id, req);

    if (!filePath) {
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Missing path parameter');
    }

    // Validate path is within working directory (security: resolve symlinks to prevent traversal)
    // For a remote (SSH) case the same boundary is resolved on the remote host (#415),
    // where the path actually lives.
    const resolution = await resolveFileTarget(
      { workingDir: session.workingDir, liveWorktree: session.liveWorktree, remote: session.remote },
      filePath
    );
    if (!resolution.ok) {
      // An unreachable remote is thrown so the shared handler answers a real 502 (and
      // the test can assert it); a refusal keeps this route's historical returned
      // envelope, which its existing tests pin as 200 + success:false.
      if (resolution.reason === 'unreachable') {
        throwRouteError(resolution.status, resolution.errorCode, resolution.message);
      }
      return createErrorResponse(resolution.errorCode, resolution.message);
    }
    const target = resolution.target;
    const { resolvedPath, relativePath } = target;

    // Remote WRITES are out of scope by design (docs/file-viewer-edit-plan.md §6: "do
    // not attempt an SFTP path"). Say so instead of returning the misleading 404 the
    // pre-#415 code produced, and never offer the editor: `editable` stays false below.
    if ((edit === '1' || edit === 'true') && target.kind === 'remote') {
      throwRouteError(400, ApiErrorCode.INVALID_INPUT, 'Editing is not supported for files in a remote (SSH) case');
    }

    // Read-for-edit: never truncated (a truncated buffer must never become an
    // edit buffer), tighter size cap, full editability gate, and the hash/eol
    // the client must echo back on PUT. Outside the shared try/catch below so
    // its structured errors keep their status codes instead of collapsing into
    // OPERATION_FAILED.
    if (edit === '1' || edit === 'true') {
      const guard = await loadAttachmentGuardConfig();
      assertEditableTarget(resolvedPath, relativePath, guard.blockedTrees);

      let editStat;
      try {
        editStat = await fs.stat(resolvedPath);
      } catch {
        throwFileEditError(404, ApiErrorCode.NOT_FOUND, 'File not found');
      }
      if (!editStat.isFile()) {
        throwFileEditError(400, ApiErrorCode.INVALID_INPUT, 'Only regular files can be edited');
      }
      if (editStat.size > MAX_EDITABLE_BYTES) {
        throwFileEditError(
          413,
          ApiErrorCode.INVALID_INPUT,
          `File too large to edit here (${Math.ceil(editStat.size / 1024)}KB > ${MAX_EDITABLE_BYTES / 1024}KB limit)`
        );
      }

      const editBuf = await fs.readFile(resolvedPath);
      const editText = decodeEditableText(editBuf);
      return {
        success: true,
        data: {
          path: filePath,
          content: editText,
          size: editBuf.length,
          mtimeMs: editStat.mtimeMs,
          totalLines: editText.split('\n').length,
          truncated: false,
          extension: filePath.split('.').pop()?.toLowerCase() || '',
          editable: true,
          hash: sha256Hex(editBuf),
          eol: detectEol(editText),
        },
      };
    }

    try {
      // Local: one stat. Remote: the resolution's probe already carries the size and
      // mtime, so the read path adds no second ssh round trip.
      const localStat = target.kind === 'local' ? await fs.stat(target.resolvedPath) : undefined;
      const stat = target.kind === 'local' ? localStat! : target.probe;

      // Classify by extension. Known media types render with a dedicated player;
      // other known-binary types are flagged so the client offers a download
      // affordance instead of trying to decode the bytes as text. Matches the
      // breadth of formats the attachments viewer renders (image/audio/video/pdf)
      // so the file viewer can open the same files.
      const ext = filePath.split('.').pop()?.toLowerCase() || '';
      const imageExts = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'svg', 'bmp', 'ico']);
      // Shared with the attachment registry so a video plays the same whether it
      // sits in the workspace or is reached by id from outside it.
      const videoExts = VIDEO_ATTACHMENT_EXTENSIONS;
      const audioExts = AUDIO_ATTACHMENT_EXTENSIONS;
      const otherBinaryExts = new Set([
        'pdf',
        'zip',
        'tar',
        'gz',
        'bz2',
        'xz',
        '7z',
        'rar',
        'exe',
        'dll',
        'so',
        'dylib',
        'bin',
        'wasm',
        'class',
        'o',
        'a',
        'woff',
        'woff2',
        'ttf',
        'eot',
        'otf',
        'xlsx',
        'xls',
        'doc',
        'docx',
        'ppt',
        'pptx',
        'odt',
        'ods',
        'odp',
        'avi',
        'mkv',
        'wmv',
        'flv',
      ]);

      const mediaType = imageExts.has(ext)
        ? 'image'
        : videoExts.has(ext)
          ? 'video'
          : audioExts.has(ext)
            ? 'audio'
            : null;

      const fileRawUrl = `/api/sessions/${id}/file-raw?path=${encodeURIComponent(filePath)}`;

      if (raw === 'true' || mediaType || otherBinaryExts.has(ext)) {
        // Return metadata for media/binary files (no text body). XLSX is still a
        // binary here (no text body); `spreadsheet` tells the overlay it can parse
        // it client-side from `url`. xls/ods stay plain binary (download only).
        return {
          success: true,
          data: {
            path: filePath,
            size: stat.size,
            type: mediaType ?? (ext === 'xlsx' ? 'spreadsheet' : 'binary'),
            extension: ext,
            url: fileRawUrl,
          },
        };
      }

      // Validate file size before reading (DoS protection - prevent memory exhaustion)
      const MAX_TEXT_FILE_SIZE = 10 * 1024 * 1024; // 10MB
      if (stat.size > MAX_TEXT_FILE_SIZE) {
        return createErrorResponse(
          ApiErrorCode.INVALID_INPUT,
          `File too large (${Math.round(stat.size / 1024 / 1024)}MB > ${MAX_TEXT_FILE_SIZE / 1024 / 1024}MB limit)`
        );
      }

      // Read as raw bytes so we can sniff for binary content before decoding. An
      // unrecognized extension (none at all, or a format not listed above) that
      // is actually binary would otherwise be dumped to the viewer as UTF-8
      // mojibake; a NUL byte in the first 8KB is a reliable binary signal that
      // (unlike a static extension list) catches arbitrary binary formats.
      const fileBuffer =
        target.kind === 'local'
          ? await fs.readFile(target.resolvedPath)
          : await remoteReadFile(target.remote, target.resolvedPath, MAX_TEXT_FILE_SIZE);
      const buf = Buffer.isBuffer(fileBuffer) ? fileBuffer : Buffer.from(String(fileBuffer));
      const sniffLength = Math.min(buf.length, 8192);
      let looksBinary = false;
      for (let i = 0; i < sniffLength; i++) {
        if (buf[i] === 0) {
          looksBinary = true;
          break;
        }
      }

      if (looksBinary) {
        return {
          success: true,
          data: {
            path: filePath,
            size: stat.size,
            type: 'binary',
            extension: ext,
            url: fileRawUrl,
          },
        };
      }

      // Read text file with line limit (bounded to prevent DoS)
      const MAX_LINES_LIMIT = 10000;
      const maxLines = Math.min(parseInt(lines || '500', 10) || 500, MAX_LINES_LIMIT);
      const content = buf.toString('utf-8');
      const allLines = content.split('\n');
      const truncatedContent = allLines.length > maxLines;
      const displayContent = truncatedContent ? allLines.slice(0, maxLines).join('\n') : content;

      // Additive edit-mode advertisement: whether an edit=1 re-fetch would
      // succeed. The UTF-8 round-trip compare is a cheap memcmp and mirrors
      // decodeEditableText; no hash here — the Edit action re-fetches with
      // edit=1, which is where the baseHash comes from.
      //
      // A remote case is false by construction: the advertisement is a promise the
      // PUT route cannot keep over ssh, and the viewer keys its Edit affordance off
      // this flag.
      let editable = false;
      if (target.kind === 'local') {
        const guard = await loadAttachmentGuardConfig();
        editable =
          isEditableFileName(pathBasename(target.resolvedPath)) &&
          !isDeniedEditRelativePath(relativePath) &&
          !isBlockedAttachmentPath(target.resolvedPath, guard.blockedTrees, { allowDotenv: true }) &&
          stat.size <= MAX_EDITABLE_BYTES &&
          Buffer.from(content, 'utf8').equals(buf);
      }

      let documentHistory: true | undefined;
      if (
        localStat &&
        !session.isAdopted &&
        isHistoryFileName(target.resolvedPath) &&
        buf.length <= documentVersionStore.maxVersionBytes &&
        (await readDocumentHistorySettings()).documentHistoryEnabled === true &&
        !buf.includes(0) &&
        Buffer.from(content, 'utf8').equals(buf)
      ) {
        try {
          const checked = await resolveDocumentHistoryTarget(ctx, req, session, filePath);
          if (checked.resolvedPath === target.resolvedPath && sameDocumentFile(checked.stat, localStat)) {
            recordDocumentSnapshot(ctx, session, checked.resolvedPath, { content, mtimeMs: checked.stat.mtimeMs });
            documentHistory = true;
          }
        } catch {
          // A file refused for history can still use the ordinary preview.
        }
      }

      return {
        success: true,
        data: {
          path: filePath,
          content: displayContent,
          size: stat.size,
          totalLines: allLines.length,
          truncated: truncatedContent,
          extension: ext,
          editable,
          ...(documentHistory && { documentHistory }),
        },
      };
    } catch (err) {
      return createErrorResponse(ApiErrorCode.OPERATION_FAILED, `Failed to read file: ${getErrorMessage(err)}`);
    }
  });

  // File Viewer edit mode: save a text file back into the session workspace.
  // Edit-in-place ONLY — there is deliberately no O_CREAT path in this handler,
  // so it can never create, and it never deletes. Confinement is identical to
  // the read path (realpath + workspace boundary + ownership via
  // findSessionOrFail), plus the sensitive-path/attachment-guard blocklists and
  // the extension allowlist. Concurrency is optimistic: the client echoes the
  // sha256 it loaded (baseHash) and a mismatch is a 409 unless force is set.
  // bodyLimit: JSON escaping can expand content up to ~6x (each control char
  // becomes \uXXXX), so the 512KB content cap needs headroom over Fastify's
  // 1MB default.
  app.put(
    '/api/sessions/:id/file-content',
    { bodyLimit: 4 * 1024 * 1024 },
    async (req): Promise<ApiResponse<FileWriteData>> => {
      const { id } = req.params as { id: string };
      const session = findSessionOrFail(ctx, id, req);
      // Remote WRITES are out of scope by design (docs/file-viewer-edit-plan.md §6),
      // and this guard must sit ahead of `validateSessionFilePath`: that helper
      // resolves against the LOCAL filesystem, so with a directory of the same
      // absolute name on this host (an sshfs mount of the remote tree, `/srv/case`,
      // a same-named home) the write would land on the local twin while the viewer
      // believes it edited the remote file. The read-remote/write-local split is
      // exactly what the no-local-fallback rule exists to prevent.
      if (session.remote) {
        throwFileEditError(
          400,
          ApiErrorCode.INVALID_INPUT,
          'Editing is not supported for files in a remote (SSH) case'
        );
      }
      const body = parseBody(FileWriteSchema, req.body);

      // Exact byte cap — the schema's .max() counts UTF-16 code units and is
      // only a coarse pre-filter.
      if (Buffer.byteLength(body.content, 'utf8') > MAX_EDITABLE_BYTES) {
        throwFileEditError(413, ApiErrorCode.INVALID_INPUT, `Content too large (${MAX_EDITABLE_BYTES / 1024}KB limit)`);
      }

      const validated = validateLocalSessionFilePath(
        await withGuardedOutsideWorktree({ workingDir: session.workingDir, liveWorktree: session.liveWorktree }),
        body.path
      );
      if (!validated) {
        // Covers missing files, traversal, and symlink escapes alike — a write
        // target that fails confinement is reported identically to a missing
        // one, matching the read route.
        throwFileEditError(404, ApiErrorCode.NOT_FOUND, 'File not found');
      }
      const { resolvedPath, relativePath } = validated;

      const guard = await loadAttachmentGuardConfig();
      assertEditableTarget(resolvedPath, relativePath, guard.blockedTrees);

      let stat;
      try {
        stat = await fs.stat(resolvedPath);
      } catch {
        throwFileEditError(404, ApiErrorCode.NOT_FOUND, 'File not found');
      }
      if (!stat.isFile()) {
        throwFileEditError(400, ApiErrorCode.INVALID_INPUT, 'Only regular files can be edited');
      }
      if (stat.size > MAX_EDITABLE_BYTES) {
        throwFileEditError(
          413,
          ApiErrorCode.INVALID_INPUT,
          `File too large to edit here (${MAX_EDITABLE_BYTES / 1024}KB limit)`
        );
      }

      const currentBuf = await fs.readFile(resolvedPath);
      const currentText = decodeEditableText(currentBuf);
      const currentHash = sha256Hex(currentBuf);
      if (currentHash !== body.baseHash && !body.force) {
        throwFileEditError(
          409,
          ApiErrorCode.CONFLICT,
          'File changed on disk since it was loaded — reload it or overwrite'
        );
      }

      // Re-apply the file's original line endings (a <textarea> normalizes to
      // LF; without this a two-line edit of a CRLF file rewrites every line).
      const eol = body.eol ?? detectEol(currentText);
      const outText = applyEol(body.content, eol);
      const outBuf = Buffer.from(outText, 'utf8');
      if (outBuf.length > MAX_EDITABLE_BYTES) {
        throwFileEditError(413, ApiErrorCode.INVALID_INPUT, `Content too large (${MAX_EDITABLE_BYTES / 1024}KB limit)`);
      }

      await replaceWorkspaceFile(resolvedPath, stat, outBuf);

      const newStat = await fs.stat(resolvedPath).catch(() => undefined);
      return {
        success: true,
        data: {
          path: body.path,
          size: outBuf.length,
          mtimeMs: newStat?.mtimeMs ?? Date.now(),
          hash: sha256Hex(outBuf),
          totalLines: outText.split('\n').length,
          eol,
        },
      };
    }
  );

  // Serve raw file content (for images/binary files)
  app.get('/api/sessions/:id/file-raw', async (req, reply) => {
    const { id } = req.params as { id: string };
    const { path: filePath, download, preview } = req.query as { path?: string; download?: string; preview?: string };
    const session = findSessionOrFail(ctx, id, req);

    if (!filePath) {
      reply.code(400).send(createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Missing path parameter'));
      return;
    }

    // Validate path is within working directory (security: resolve symlinks to prevent traversal)
    const resolution = await resolveFileTarget(
      { workingDir: session.workingDir, liveWorktree: session.liveWorktree, remote: session.remote },
      filePath
    );
    if (!resolution.ok) {
      reply.code(resolution.status).send(createErrorResponse(resolution.errorCode, resolution.message));
      return;
    }
    const target = resolution.target;
    if (target.kind === 'remote' && target.probe.kind !== 'file') {
      reply.code(400).send(createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Path is not a file'));
      return;
    }

    try {
      // Sanity bound only: the body below is streamed and Range-aware, so size
      // does not translate into resident memory. Configurable, 0 = unlimited.
      const size = target.kind === 'local' ? (await fs.stat(target.resolvedPath)).size : target.probe.size;
      if (exceedsDownloadLimit(size)) {
        reply.code(413).send(createErrorResponse(ApiErrorCode.INVALID_INPUT, downloadTooLargeMessage(size)));
        return;
      }

      const ext = filePath.split('.').pop()?.toLowerCase() || '';
      if (exceedsXlsxPreviewLimit(ext, { preview, download }, size)) {
        sendXlsxPreviewTooLarge(reply, size);
        return;
      }
      const mimeTypes: Record<string, string> = {
        png: 'image/png',
        jpg: 'image/jpeg',
        jpeg: 'image/jpeg',
        gif: 'image/gif',
        webp: 'image/webp',
        avif: 'image/avif',
        ico: 'image/x-icon',
        bmp: 'image/bmp',
        mp4: 'video/mp4',
        webm: 'video/webm',
        mov: 'video/quicktime',
        m4v: 'video/mp4',
        ogv: 'video/ogg',
        mp3: 'audio/mpeg',
        wav: 'audio/wav',
        ogg: 'audio/ogg',
        oga: 'audio/ogg',
        opus: 'audio/ogg',
        m4a: 'audio/mp4',
        aac: 'audio/aac',
        flac: 'audio/flac',
        pdf: 'application/pdf',
        json: 'application/json',
      };

      const rawBasename = filePath!.split('/').pop() || 'download';
      // Sanitize filename for Content-Disposition header (prevent header injection)
      const basename = rawBasename.replace(/["\\\r\n]/g, '_');
      if (download === 'true' || ext === 'svg') {
        reply.header(
          'Content-Type',
          ext === 'svg' ? 'application/octet-stream' : mimeTypes[ext] || 'application/octet-stream'
        );
        reply.header('Content-Disposition', `attachment; filename="${basename}"`);
        reply.header('X-Content-Type-Options', 'nosniff');
        sendFileBody(reply, size, req.headers.range, fileTargetSource(target));
        return;
      }
      reply.header('Content-Type', mimeTypes[ext] || 'application/octet-stream');
      reply.header('X-Content-Type-Options', 'nosniff');
      // Streamed, range-aware: this is the <video>/<audio> source the file
      // viewer points at, and a 200-only response makes the media unseekable.
      sendFileBody(reply, size, req.headers.range, fileTargetSource(target));
    } catch (err) {
      // A failure of the remote read is an infrastructure answer, not a 500 with a
      // stack: the case points at a host this server could not reach.
      reply
        .code(err instanceof RemoteFileAccessError ? 502 : 500)
        .send(createErrorResponse(ApiErrorCode.OPERATION_FAILED, `Failed to read file: ${getErrorMessage(err)}`));
    }
  });

  // ===== Live external attachments =====
  // Register an explicit, live external file (absolute host path) as an
  // attachment with a stable id so browser requests never carry arbitrary
  // paths. Registration enforces the COD-53 attachment-guard policy. Serving is
  // by id via the /raw route below; document previews/thumbnails and the
  // attachment-history list are layered on separately.
  app.post('/api/sessions/:id/attachments', async (req, reply) => {
    const { id } = req.params as { id: string };
    const session = findSessionOrFail(ctx, id, req);
    const body = (req.body || {}) as { path?: string; notify?: boolean };

    if (!body.path || typeof body.path !== 'string') {
      reply.code(400).send(createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Missing attachment path'));
      return;
    }
    if (session.docker && body.path.startsWith('~/')) {
      reply.code(400).send(createErrorResponse(ApiErrorCode.INVALID_INPUT, DOCKER_HOME_PATH_ERROR));
      return;
    }

    try {
      // A remote case registers a path that lives on the REMOTE host: the guard and
      // the reachability check happen there (#415 — this is the path a clicked
      // terminal link takes when the file is OUTSIDE the case directory).
      const event = await registerExternalAttachment(id, body.path, {
        sessionWorkingDir: session.workingDir,
        remote: session.remote,
      });
      // `notify: false` registers QUIETLY. The file-preview overlay uses it to
      // mint an id for a path the user just clicked (a terminal or response-viewer
      // link pointing outside the workspace): it is already opening the file, so
      // the attachment card + unread badge would be noise announcing what is
      // filling the screen. Default stays true — every other caller (the
      // `codeman attach` CLI, codeman-publish) wants the card.
      if (body.notify !== false) {
        ctx.broadcast(SseEvent.AttachmentDetected, event);
      }
      return { success: true, data: event };
    } catch (err) {
      if (err instanceof AttachmentRegistrationError) {
        reply.code(err.statusCode).send(createErrorResponse(ApiErrorCode.INVALID_INPUT, err.message));
        return;
      }
      return reply
        .code(500)
        .send(
          createErrorResponse(ApiErrorCode.OPERATION_FAILED, `Failed to register attachment: ${getErrorMessage(err)}`)
        );
    }
  });

  // List a session's attachment history (live session or persisted), resolving
  // each entry to current metadata + routes. External entries are re-registered.
  app.get('/api/sessions/:id/attachments', async (req, reply) => {
    const { id } = req.params as { id: string };
    const sessionHistory = getSessionAttachmentHistory(ctx, id, req);
    if (!sessionHistory) {
      reply.code(404).send(createErrorResponse(ApiErrorCode.NOT_FOUND, `Session ${id} not found`));
      return;
    }

    // Remote: every entry's realpath + stat in one batched probe, never one ssh per
    // item (see probeRemoteAttachmentHistory). Local: undefined, each item stats itself.
    const batch = await probeRemoteAttachmentHistory(sessionHistory.scope, sessionHistory.history);
    const items = await Promise.all(
      sessionHistory.history.map((item) =>
        (item.source === 'external'
          ? buildExternalAttachmentRouteItem(id, item, sessionHistory.scope, batch)
          : buildDetectedAttachmentRouteItem(id, sessionHistory.scope, item, batch)
        ).catch(() => ({ ...sanitizeAttachmentHistoryItem(item), missing: true }))
      )
    );

    return {
      success: true,
      data: {
        items,
        count: items.length,
      },
    };
  });

  // Metadata poll for a single registered attachment (re-stats for live
  // size/mtime as the underlying file is rewritten).
  app.get('/api/sessions/:id/attachments/:attachmentId', async (req, reply) => {
    const { id, attachmentId } = req.params as { id: string; attachmentId: string };
    const scope = getKnownSessionFileScope(ctx, id, reply, req);
    if (!scope) return;
    const record = getAttachmentOr404(reply, id, attachmentId);
    if (!record) return;
    const servable = await resolveServableAttachmentPath(reply, record, scope);
    if (!servable) return;
    const event = attachmentRecordToEvent(record);
    let size = record.size;
    let mtimeMs = record.mtimeMs;
    if (servable.probe) {
      // Remote: the guard re-probe already stat'ed it over ssh — no second round trip.
      size = servable.probe.size || record.size;
      mtimeMs = servable.probe.mtimeMs || mtimeMs;
    } else {
      try {
        const stat = await fs.stat(record.filePath);
        size = stat.size;
        mtimeMs = stat.mtimeMs ?? mtimeMs;
      } catch {
        // File temporarily unavailable mid-write — keep cached values.
      }
    }
    return {
      success: true,
      data: {
        path: record.fileName,
        size,
        mtimeMs,
        type: record.attachmentType,
        extension: record.extension,
        url: event.rawUrl,
        previewUrl: event.previewUrl,
        thumbnailUrl: event.thumbnailUrl,
        attachmentId: record.attachmentId,
        fileName: record.fileName,
      },
    };
  });

  // Serve the raw bytes of a registered attachment by id. Re-checks the
  // attachment-guard policy on every request (defense-in-depth) before streaming.
  app.get('/api/sessions/:id/attachments/:attachmentId/raw', async (req, reply) => {
    const { id, attachmentId } = req.params as { id: string; attachmentId: string };
    const { download, preview } = req.query as { download?: string; preview?: string };
    const session = findSessionOrFail(ctx, id, req);
    const record = getAttachmentOr404(reply, id, attachmentId);
    if (!record) return;
    const servable = await resolveServableAttachmentPath(reply, record, {
      workingDir: session.workingDir,
      remote: session.remote,
    });
    if (!servable) return;

    await serveServableRaw(reply, servable, session.remote, record.fileName, record.extension, {
      download,
      preview,
      range: req.headers.range,
    });
  });

  // Serve a converted PDF preview of a registered attachment by id. Office docs
  // convert server-side; PDF/PNG/text redirect to the raw route.
  app.get('/api/sessions/:id/attachments/:attachmentId/preview', async (req, reply) => {
    const { id, attachmentId } = req.params as { id: string; attachmentId: string };
    const scope = getKnownSessionFileScope(ctx, id, reply, req);
    if (!scope) return;
    const record = getAttachmentOr404(reply, id, attachmentId);
    if (!record) return;
    const servable = await resolveServableAttachmentPath(reply, record, scope);
    if (!servable) return;

    // Only Office formats need server-side conversion; PDF/PNG and text formats
    // (md/txt) preview directly from their raw bytes.
    if (record.extension !== 'docx' && record.extension !== 'pptx') {
      reply.redirect(`/api/sessions/${id}/attachments/${encodeURIComponent(attachmentId)}/raw`);
      return;
    }

    if (servable.probe) {
      // Conversion needs LibreOffice reading the bytes off THIS host's disk, and a
      // remote read must never spill remote bytes onto the server (see file-preview).
      reply
        .code(400)
        .send(
          createErrorResponse(
            ApiErrorCode.INVALID_INPUT,
            'Office document preview is not available for files in a remote (SSH) case'
          )
        );
      return;
    }

    await serveConvertedPreview(reply, servable.path, record.fileName, record.extension);
  });

  // Serve a first-page thumbnail of a registered attachment by id.
  app.get('/api/sessions/:id/attachments/:attachmentId/thumbnail', async (req, reply) => {
    const { id, attachmentId } = req.params as { id: string; attachmentId: string };
    const scope = getKnownSessionFileScope(ctx, id, reply, req);
    if (!scope) return;
    const record = getAttachmentOr404(reply, id, attachmentId);
    if (!record) return;
    const servable = await resolveServableAttachmentPath(reply, record, scope);
    if (!servable) return;

    if (servable.probe) {
      // Same reason as the office preview: rendering needs the bytes locally.
      reply
        .code(400)
        .send(
          createErrorResponse(
            ApiErrorCode.INVALID_INPUT,
            'Thumbnails are not available for files in a remote (SSH) case'
          )
        );
      return;
    }

    await serveThumbnail(reply, servable.path, record.extension);
  });

  // ===== Folder grid =====
  // Grant + list a folder (absolute or `~/` on the session's host) for the preview
  // grid. Same guard as a single external attachment; the grid then fetches files by
  // `folderId + name`, so no browser request carries a path. See folder-listing.ts.
  app.post('/api/sessions/:id/folders', async (req, reply) => {
    const { id } = req.params as { id: string };
    const scope = getKnownSessionFileScope(ctx, id, reply, req);
    if (!scope) return;
    const body = (req.body || {}) as { path?: unknown };
    if (!body.path || typeof body.path !== 'string') {
      reply.code(400).send(createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Missing folder path'));
      return;
    }
    // A bare `~` expands to this host's home too, not the container's.
    if (scope.docker && (body.path === '~' || body.path.startsWith('~/'))) {
      reply.code(400).send(createErrorResponse(ApiErrorCode.INVALID_INPUT, DOCKER_HOME_PATH_ERROR));
      return;
    }
    try {
      const listing = await listFolder(id, body.path, {
        sessionWorkingDir: scope.workingDir,
        remote: scope.remote,
        user: getAuthUser(req),
      });
      return { success: true, data: listing };
    } catch (err) {
      if (err instanceof FolderListingError) {
        const code =
          err.statusCode === 404
            ? ApiErrorCode.NOT_FOUND
            : err.statusCode >= 500
              ? ApiErrorCode.OPERATION_FAILED
              : ApiErrorCode.INVALID_INPUT;
        reply.code(err.statusCode).send(createErrorResponse(code, err.message));
        return;
      }
      return reply
        .code(500)
        .send(createErrorResponse(ApiErrorCode.OPERATION_FAILED, `Failed to list folder: ${getErrorMessage(err)}`));
    }
  });

  /**
   * One file of a granted folder, guard-checked like an attachment: the name is a
   * bare file name of a supported type, and the joined path goes through the same
   * {@link resolveServableAttachmentPath} (blocklist, workspace confinement, symlink
   * re-resolution, remote re-probe) an attachment by id does. The multi-user rule
   * ({@link folderAllowedForUser}) runs again on the resolved file: a symlink inside
   * the granted folder must not lead into another user's space.
   */
  async function resolveFolderFile(
    req: FastifyRequest,
    reply: FastifyReply
  ): Promise<{ scope: SessionFileScope; servable: ServableAttachment; name: string; extension: string } | null> {
    const { id, folderId, name } = req.params as { id: string; folderId: string; name: string };
    const scope = getKnownSessionFileScope(ctx, id, reply, req);
    if (!scope) return null;
    const grant = folderGrants.get(id, folderId);
    if (!grant) {
      reply.code(404).send(createErrorResponse(ApiErrorCode.NOT_FOUND, 'Folder not found'));
      return null;
    }
    const fileName = validFolderFileName(name);
    if (!fileName) {
      reply.code(400).send(createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Invalid file name'));
      return null;
    }
    const filePath = folderFilePath(grant.dir, fileName);
    if (!scope.remote) {
      // Bounded, like the folder itself: the grant may point at a mount that has stopped answering since.
      const kind = await probePathKind(filePath, { pastCap: true });
      if (kind === 'unknown') {
        reply
          .code(503)
          .send(
            createErrorResponse(ApiErrorCode.OPERATION_FAILED, describeUnknownPath('File', filePath, { pastCap: true }))
          );
        return null;
      }
      if (kind !== 'file') {
        reply.code(404).send(createErrorResponse(ApiErrorCode.NOT_FOUND, 'File not found'));
        return null;
      }
    }
    const extension = extname(fileName).toLowerCase().replace(/^\./, '');
    const record: AttachmentRecord = {
      attachmentId: '',
      sessionId: id,
      filePath,
      fileName,
      extension,
      attachmentType: getAttachmentType(extension),
      size: 0,
      mtimeMs: 0,
      timestamp: 0,
      source: 'external',
    };
    const servable = await resolveServableAttachmentPath(reply, record, scope);
    if (!servable) return null;
    // The requested NAME only opens the door; registration judges the file a
    // symlink resolves to (supported extension, regular file) and so does this.
    // Without it `shot.png -> ../secret.bin` is served, and a FIFO or a device
    // behind a supported name parks a worker on an open that never returns.
    if (!isSupportedAttachmentExtension(extname(servable.path))) {
      reply.code(400).send(createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Unsupported attachment type'));
      return null;
    }
    const isRegularFile = scope.remote
      ? servable.probe?.kind === 'file'
      : await fs.stat(servable.path).then(
          (stat) => stat.isFile(),
          () => false
        );
    if (!isRegularFile) {
      reply.code(400).send(createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Attachment path is not a file'));
      return null;
    }
    if (!folderAllowedForUser(servable.path, getAuthUser(req), scope)) {
      reply.code(403).send(createErrorResponse(ApiErrorCode.INVALID_INPUT, 'File is outside your space'));
      return null;
    }
    return { scope, servable, name: fileName, extension };
  }

  app.get('/api/sessions/:id/folders/:folderId/files/:name/raw', async (req, reply) => {
    const file = await resolveFolderFile(req, reply);
    if (!file) return;
    const { download, preview } = req.query as { download?: string; preview?: string };
    await serveServableRaw(reply, file.servable, file.scope.remote, file.name, file.extension, {
      download,
      preview,
      range: req.headers.range,
    });
  });

  app.get('/api/sessions/:id/folders/:folderId/files/:name/preview', async (req, reply) => {
    const file = await resolveFolderFile(req, reply);
    if (!file) return;
    if (file.extension !== 'docx' && file.extension !== 'pptx') {
      const { id, folderId } = req.params as { id: string; folderId: string };
      reply.redirect(
        `/api/sessions/${encodeURIComponent(id)}/folders/${encodeURIComponent(folderId)}/files/${encodeURIComponent(file.name)}/raw`
      );
      return;
    }
    if (file.servable.probe) {
      reply
        .code(400)
        .send(
          createErrorResponse(
            ApiErrorCode.INVALID_INPUT,
            'Office document preview is not available for files in a remote (SSH) case'
          )
        );
      return;
    }
    await serveConvertedPreview(reply, file.servable.path, file.name, file.extension);
  });

  app.get('/api/sessions/:id/folders/:folderId/files/:name/thumbnail', async (req, reply) => {
    const file = await resolveFolderFile(req, reply);
    if (!file) return;
    if (file.servable.probe) {
      reply
        .code(400)
        .send(
          createErrorResponse(
            ApiErrorCode.INVALID_INPUT,
            'Thumbnails are not available for files in a remote (SSH) case'
          )
        );
      return;
    }
    await serveThumbnail(reply, file.servable.path, file.extension);
  });

  // Serve converted document previews for a workspace-relative path. DOCX/PPTX
  // are converted to PDF via LibreOffice; PDF/PNG/text preview through file-raw.
  app.get('/api/sessions/:id/file-preview', async (req, reply) => {
    const { id } = req.params as { id: string };
    const { path: filePath } = req.query as { path?: string };
    const scope = getKnownSessionFileScope(ctx, id, reply, req);
    if (!scope) return;

    if (!filePath) {
      reply.code(400).send(createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Missing path parameter'));
      return;
    }

    const resolution = await resolveFileTarget(scope, filePath);
    if (!resolution.ok) {
      reply.code(resolution.status).send(createErrorResponse(resolution.errorCode, resolution.message));
      return;
    }
    const ext = filePath.split('.').pop()?.toLowerCase() || '';

    if (ext !== 'docx' && ext !== 'pptx') {
      // Everything that is not an office document IS the raw route (PDF, images,
      // text), which is now remote-aware too — so this redirect works for both kinds
      // of case with no extra branching here.
      reply.redirect(`/api/sessions/${id}/file-raw?path=${encodeURIComponent(filePath)}`);
      return;
    }

    if (resolution.target.kind === 'remote') {
      // Converting requires LibreOffice reading the bytes off THIS host's disk, so it
      // needs a local temp copy first — deliberately not part of the read-only remote
      // path (a remote preview must not spill remote bytes onto the server). Say what
      // to do instead of 404-ing like the pre-#415 code did.
      reply
        .code(400)
        .send(
          createErrorResponse(
            ApiErrorCode.INVALID_INPUT,
            'Office document preview is not available for files in a remote (SSH) case'
          )
        );
      return;
    }

    await serveConvertedPreview(reply, resolution.target.resolvedPath, filePath, ext);
  });

  // Serve a first-page thumbnail for a workspace-relative path.
  app.get('/api/sessions/:id/file-thumbnail', async (req, reply) => {
    const { id } = req.params as { id: string };
    const { path: filePath } = req.query as { path?: string };
    const scope = getKnownSessionFileScope(ctx, id, reply, req);
    if (!scope) return;

    if (!filePath) {
      reply.code(400).send(createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Missing path parameter'));
      return;
    }

    const resolution = await resolveFileTarget(scope, filePath);
    if (!resolution.ok) {
      reply.code(resolution.status).send(createErrorResponse(resolution.errorCode, resolution.message));
      return;
    }

    const ext = filePath.split('.').pop()?.toLowerCase() || '';
    if (!isSupportedAttachmentExtension(ext)) {
      reply
        .code(400)
        .send(createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Thumbnail is not supported for this file type'));
      return;
    }

    if (resolution.target.kind === 'remote') {
      // Same reason as the office preview above: rendering needs the bytes locally.
      reply
        .code(400)
        .send(
          createErrorResponse(
            ApiErrorCode.INVALID_INPUT,
            'Thumbnails are not available for files in a remote (SSH) case'
          )
        );
      return;
    }

    await serveThumbnail(reply, resolution.target.resolvedPath, ext);
  });

  // Stream file content via tail -f (SSE endpoint)
  app.get('/api/sessions/:id/tail-file', async (req, reply) => {
    const { id } = req.params as { id: string };
    const { path: filePath, lines } = req.query as { path?: string; lines?: string };
    const session = findSessionOrFail(ctx, id, req);

    if (!filePath) {
      reply.code(400).send(createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Missing path parameter'));
      return;
    }

    // Set up SSE headers
    reply.raw.writeHead(200, {
      ...inheritedHeaders(reply),
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    // Track stream for cleanup
    const streamRef: { id?: string } = {};

    // Create the file stream
    const result = await fileStreamManager.createStream({
      sessionId: id,
      filePath,
      workingDir: session.workingDir,
      lines: lines ? parseInt(lines, 10) : undefined,
      onData: (data) => {
        // Send data as SSE event
        reply.raw.write(`data: ${JSON.stringify({ type: 'data', content: data })}\n\n`);
      },
      onEnd: () => {
        reply.raw.write(`data: ${JSON.stringify({ type: 'end' })}\n\n`);
        reply.raw.end();
      },
      onError: (error) => {
        reply.raw.write(`data: ${JSON.stringify({ type: 'error', error })}\n\n`);
      },
    });

    if (!result.success) {
      reply.raw.write(`data: ${JSON.stringify({ type: 'error', error: result.error })}\n\n`);
      reply.raw.end();
      return;
    }

    streamRef.id = result.streamId;

    // Notify client of successful connection
    reply.raw.write(`data: ${JSON.stringify({ type: 'connected', streamId: result.streamId, filePath })}\n\n`);

    // Handle client disconnect
    req.raw.on('close', () => {
      if (streamRef.id) {
        fileStreamManager.closeStream(streamRef.id);
      }
    });
  });

  // Close a file stream. Returns { closed } rather than { success: closed } —
  // a top-level `success` key would collide with the envelope discriminator
  // (the preSerialization hook would pass `{success:false}` through as a
  // malformed error envelope instead of wrapping it).
  app.delete('/api/sessions/:id/tail-file/:streamId', async (req) => {
    const { id, streamId } = req.params as { id: string; streamId: string };
    findSessionOrFail(ctx, id, req); // Validates session exists
    const closed = fileStreamManager.closeStream(streamId);
    return { closed };
  });
  // Session-scoped file download.
  // Uses the same realpath-based workspace boundary as file preview/raw routes;
  // the shared sensitive-path blocklist (../sensitive-path.js, also used by the
  // attachment guard) remains defense-in-depth, not the primary boundary.
  app.get('/api/download', async (req, reply) => {
    const { path: filePath, sessionId } = req.query as { path?: string; sessionId?: string };

    if (!filePath) {
      reply.code(400).send(createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Missing path parameter'));
      return;
    }

    if (!sessionId) {
      reply.code(400).send(createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Missing sessionId parameter'));
      return;
    }

    const session = findSessionOrFail(ctx, sessionId, req);
    const validated = validateLocalSessionFilePath(
      await withGuardedOutsideWorktree({ workingDir: session.workingDir, liveWorktree: session.liveWorktree }),
      filePath
    );
    if (!validated) {
      reply.code(404).send(createErrorResponse(ApiErrorCode.NOT_FOUND, 'File not found'));
      return;
    }
    const { resolvedPath } = validated;

    // Check sensitive path blocklist
    if (isSensitivePath(resolvedPath)) {
      reply.code(403).send(createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Access to this file is blocked'));
      return;
    }

    try {
      const stat = await fs.stat(resolvedPath);

      if (!stat.isFile()) {
        reply.code(400).send(createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Path is not a file'));
        return;
      }

      if (exceedsDownloadLimit(stat.size)) {
        reply.code(413).send(createErrorResponse(ApiErrorCode.INVALID_INPUT, downloadTooLargeMessage(stat.size)));
        return;
      }

      const ext = filePath.split('.').pop()?.toLowerCase() || '';
      const mimeTypes: Record<string, string> = {
        png: 'image/png',
        jpg: 'image/jpeg',
        jpeg: 'image/jpeg',
        gif: 'image/gif',
        webp: 'image/webp',
        svg: 'image/svg+xml',
        pdf: 'application/pdf',
        json: 'application/json',
        txt: 'text/plain',
        md: 'text/markdown',
        csv: 'text/csv',
        xml: 'application/xml',
        zip: 'application/zip',
        gz: 'application/gzip',
        tar: 'application/x-tar',
      };

      const filename = pathBasename(resolvedPath);
      // Streamed rather than read into memory, and Range-aware, so a multi-GB
      // artifact costs one read stream and can be resumed. sendFileBody()
      // hijacks the reply, which also keeps Fastify's compression out of it.
      reply.header('Content-Type', mimeTypes[ext] || 'application/octet-stream');
      reply.header('Content-Disposition', buildContentDisposition('attachment', filename));
      reply.header('X-Content-Type-Options', 'nosniff');
      sendFileBody(reply, stat.size, req.headers.range, localFileSource(resolvedPath));
      return;
    } catch (err) {
      reply
        .code(500)
        .send(createErrorResponse(ApiErrorCode.OPERATION_FAILED, `Failed to read file: ${getErrorMessage(err)}`));
    }
  });
}
