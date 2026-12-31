/**
 * @fileoverview System, config, settings, subagent, and debug routes.
 * Covers status, stats, config CRUD, settings, subagent monitoring,
 * debug/memory, lifecycle logs, screenshots, and various persistence endpoints.
 */

import { FastifyInstance } from 'fastify';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import fs from 'node:fs/promises';
import { totalmem, freemem, loadavg, cpus } from 'node:os';
import { execSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { dataPath } from '../../config/instance.js';
import { readHostSensors } from '../../host-sensors.js';
import { createCpuUsageMeter } from '../../cpu-usage.js';
import { ApiErrorCode, createErrorResponse, getErrorMessage, type NiceConfig } from '../../types.js';
import { isExplicitlyEnabled, isUnauthenticatedTunnelAcknowledged } from '../network-auth-policy.js';
import { isMultiUserMode } from '../../config/multiuser.js';
import { findUser, canUsernameRunPrivilegedCommands } from '../../user-store.js';
import { getAuthUser, isAdmin, requireAdmin, canAccessOwned, revokeAuthSessions, ownerFor } from '../route-helpers.js';
import {
  authSessionId,
  authSessionKey,
  computeUserPasswordDigest,
  PersistentAuthSessionStore,
} from '../auth-session-store.js';
import { leadsToServerLockFile } from '../../server-lock.js';
import {
  ConfigUpdateSchema,
  SettingsUpdateSchema,
  ModelConfigUpdateSchema,
  CpuLimitSchema,
  SubagentWindowStatesSchema,
  SubagentParentMapSchema,
  RevokeSessionSchema,
  DeepSeekInstallProfileSchema,
  DeepSeekWebStartSchema,
} from '../schemas.js';
import { subagentWatcher } from '../../subagent-watcher.js';
import { imageWatcher } from '../../image-watcher.js';
import { workflowRunWatcher } from '../../workflow-run-watcher.js';
import { getLifecycleLog } from '../../session-lifecycle-log.js';
import {
  buildAwayDigest,
  resolveAwayDigestRange,
  type AwayDigestSession,
  type AwayDigestSubagent,
} from '../away-digest.js';
import {
  findSessionOrFail,
  formatUptime,
  parseBody,
  readJsonConfig,
  toggleService,
  SETTINGS_PATH,
} from '../route-helpers.js';
import { mutateSettingsFile, settingsWriteErrorResponse } from '../settings-writer.js';
import { mergeCaseSettings, SharedCaseLimitError } from '../case-state-sync.js';
import { SseEvent } from '../sse-events.js';
import { getInstallInfo, checkForUpdate, startUpdate, getUpdateStatusForApi } from '../self-update.js';

import { getRepositoryStatus } from '../repo-status.js';
import type {
  SessionPort,
  EventPort,
  ConfigPort,
  InfraPort,
  AuthPort,
  TabLayoutPort,
  KeepWarmPort,
} from '../ports/index.js';
import { AUTH_COOKIE_NAME } from '../middleware/auth.js';
import { QR_AUTH_FAILURE_MAX } from '../../config/tunnel-config.js';
import { AUTH_SESSION_TTL_MS } from '../../config/auth-config.js';
import { resolveTerminalHistoryConfig } from '../../config/terminal-history.js';
import { agentInboxPersistence } from '../agent-inbox-persistence.js';
import { agentInbox } from '../agent-inbox.js';
import { intentStore } from '../../intent-store.js';

/**
 * Defaults for `POST /api/deepseek/install-profile`.
 *
 * The package is the community terminal front door with by far the widest use
 * (~27.5k weekly downloads at time of writing, roughly 4x the next), MIT, and
 * the one whose supervisor-reporting contract Codeman's status bridge speaks.
 * It is a DEFAULT, not a hardcoding: the endpoint accepts any npm name, and the
 * resolver never assumes this profile exists.
 */
const DEEPSEEK_DEFAULT_TUI_PACKAGE = '@deepseek-harness-tui/dsh-tui';
const DEEPSEEK_DEFAULT_PROFILE = 'dsh-tui';

/** A plugin install compiles and links a dependency tree; npm-scale, not curl-scale. */
const DEEPSEEK_INSTALL_TIMEOUT_MS = 300_000;

// Maximum screenshot upload size (10MB)
const MAX_SCREENSHOT_SIZE = 10 * 1024 * 1024;
// Screenshots directory
const SCREENSHOTS_DIR = dataPath('screenshots');

/** Cached CPU count — doesn't change at runtime */
const CPU_COUNT = cpus().length;

/** Header CPU use; the 1-minute load average per core only when the platform reports no core times. */
const cpuUsagePercent = createCpuUsageMeter(
  cpus,
  () => performance.now(),
  () =>
    // That is also the platform where cpus() is empty, so CPU_COUNT can be 0 here.
    CPU_COUNT > 0 ? Math.min(100, Math.round((loadavg()[0] / CPU_COUNT) * 100)) : 0
);

function parseOptionalNumber(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

/** Get system CPU and memory usage */
function getSystemStats(): {
  cpu: number;
  memory: { usedMB: number; totalMB: number; percent: number };
} {
  try {
    const totalMem = totalmem();

    // macOS: os.freemem() only returns truly free pages, not cached/purgeable memory.
    // Use vm_stat to get accurate used memory (wired + active + compressed).
    let usedMem: number;
    if (process.platform === 'darwin') {
      try {
        const vmstat = execSync('vm_stat', { encoding: 'utf-8', timeout: 2000 });
        const pageSize = parseInt(vmstat.match(/page size of (\d+)/)?.[1] || '4096', 10);
        const wired = parseInt(vmstat.match(/Pages wired down:\s+(\d+)/)?.[1] || '0', 10);
        const active = parseInt(vmstat.match(/Pages active:\s+(\d+)/)?.[1] || '0', 10);
        const compressed = parseInt(vmstat.match(/Pages occupied by compressor:\s+(\d+)/)?.[1] || '0', 10);
        usedMem = (wired + active + compressed) * pageSize;
      } catch {
        usedMem = totalMem - freemem();
      }
    } else {
      usedMem = totalMem - freemem();
    }

    const cpuPercent = cpuUsagePercent();

    return {
      cpu: cpuPercent,
      memory: {
        usedMB: Math.round(usedMem / (1024 * 1024)),
        totalMB: Math.round(totalMem / (1024 * 1024)),
        percent: Math.round((usedMem / totalMem) * 100),
      },
    };
  } catch {
    return {
      cpu: 0,
      memory: { usedMB: 0, totalMB: 0, percent: 0 },
    };
  }
}

/**
 * Build the URL the spanning browser window should open, pinned to localhost.
 * Takes only a digits-only port from the (untrusted) Host header so nothing
 * attacker-controllable reaches the launched browser; falls back to the default
 * port when the header is absent/odd. Exported for unit testing.
 */
export function resolveSpanUrl(hostHeader: string | undefined, fallbackPort = '3000'): string {
  const hostPort = String(hostHeader ?? '').split(':')[1] ?? '';
  const port = /^\d+$/.test(hostPort) ? hostPort : fallbackPort;
  return `http://localhost:${port}`;
}

/**
 * What GET /api/settings answers a NON-ADMIN in multi-user mode: settings.json minus what
 * belongs to the server's admin rather than to the reader. `voiceSettings.apiKey` is the
 * Deepgram key an admin saved, a credential (the reader's browser seeded it into its own
 * voice config and dictated on the admin's account); `caseOrder`, `lastUsedCase`, `lastPickedCase` and `caseSettings` name
 * the admin's cases. Everything else stays readable, because the page reads the synced feature
 * switches from it. Writes are admin-only there (PUT /api/settings). Exported for unit testing.
 */
export function settingsForNonAdmin(settings: unknown): unknown {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return settings;
  const out: Record<string, unknown> = { ...(settings as Record<string, unknown>) };
  delete out.caseOrder;
  delete out.lastUsedCase;
  delete out.lastPickedCase;
  delete out.caseSettings;
  const voice = out.voiceSettings;
  if (voice && typeof voice === 'object' && !Array.isArray(voice) && 'apiKey' in voice) {
    const voiceOut: Record<string, unknown> = { ...(voice as Record<string, unknown>) };
    delete voiceOut.apiKey;
    out.voiceSettings = voiceOut;
  }
  return out;
}

/**
 * True when a login protects the server: CODEMAN_PASSWORD is set, or multi-user mode is
 * on (every person has their own credential). The tunnel guard and the `loginConfigured`
 * field of GET /api/tunnel/status both read this, so the page's answer mirrors the guard.
 */
function isLoginConfigured(): boolean {
  return !!process.env.CODEMAN_PASSWORD || isMultiUserMode();
}

/**
 * The refusal of a tunnel enable with no login and no tunnel opt-in or acknowledgement: logs
 * the diagnostic line and returns the message for the 403. `late` is the case where the tunnel
 * was running when the request arrived and had stopped by the time it would be started; the
 * request's other settings were saved by then.
 */
function unauthenticatedTunnelRefusal(late: boolean): string {
  // Someone who set the network variable to get here before #706 is told why it stopped working.
  const networkAcknowledged = isExplicitlyEnabled(process.env.CODEMAN_ALLOW_UNAUTHENTICATED_NETWORK);
  console.warn(
    `[tunnel] Refused an unauthenticated tunnel ${late ? 'restart after a concurrent stop' : 'enable'} (no login, no tunnel opt-in, no acknowledgement${networkAcknowledged ? '; CODEMAN_ALLOW_UNAUTHENTICATED_NETWORK does not cover the tunnel' : ''})`
  );
  return (
    (late
      ? 'The Cloudflare tunnel stopped while these settings were being saved and was not restarted; ' +
        'the other settings were saved. '
      : '') +
    'Refusing to start the Cloudflare tunnel without authentication: it would publish ' +
    'full terminal control to a public URL with no password. Set CODEMAN_PASSWORD to ' +
    'require login, set CODEMAN_ALLOW_UNAUTHENTICATED_TUNNEL=1, or resend with ' +
    'acknowledgeUnauthTunnel:true to acknowledge an unauthenticated public tunnel.' +
    (networkAcknowledged
      ? ' CODEMAN_ALLOW_UNAUTHENTICATED_NETWORK is set, but it only acknowledges the network ' +
        'bind and no longer covers the tunnel.'
      : '')
  );
}

export function registerSystemRoutes(
  app: FastifyInstance,
  ctx: SessionPort & EventPort & ConfigPort & InfraPort & AuthPort & TabLayoutPort & KeepWarmPort
): void {
  const windowStatesPath = dataPath('subagent-window-states.json');
  const parentMapPath = dataPath('subagent-parents.json');

  // ═══════════════════════════════════════════════════════════════
  // System Status & Health
  // ═══════════════════════════════════════════════════════════════

  // ========== Status ==========

  app.get('/api/status', async (req) => ctx.getLightState(req.authUser));

  // ========== Tunnel ==========

  // `loginConfigured` (#706) tells the page whether a tunnel would have a login in front
  // of it, so it can ask before an enable even when the server would accept one. It is
  // the guard's own login test (isLoginConfigured above), never TunnelManager's, which
  // knows nothing about auth.
  app.get('/api/tunnel/status', async () => ({
    ...ctx.tunnelManager.getStatus(),
    loginConfigured: isLoginConfigured(),
  }));

  app.get('/api/tunnel/info', async (req) => {
    const status = ctx.tunnelManager.getStatus();
    const sseClients = ctx.getSseClientCount();
    const sessions: Array<{ ip: string; ua: string; createdAt: number; method: string }> = [];
    // Multi-user mode: a non-admin is shown only their own logins (address and browser of
    // every other user's sessions are not theirs to read), matching what their Revoke All
    // can revoke (POST /api/auth/revoke). null = everyone's (admin, single-user mode).
    const onlyUser = isMultiUserMode() && !isAdmin(req) ? getAuthUser(req).username : null;
    if (ctx.authSessions) {
      for (const [, record] of ctx.authSessions) {
        if (onlyUser !== null && record.username !== onlyUser) continue;
        sessions.push({ ip: record.ip, ua: record.ua, createdAt: record.createdAt, method: record.method });
      }
    }
    return {
      ...status,
      sseClients,
      authEnabled: isLoginConfigured(),
      authSessions: sessions,
    };
  });

  app.get('/api/tunnel/qr', async (req, reply) => {
    const url = ctx.tunnelManager.getUrl();
    if (!url) {
      return reply.code(404).send(createErrorResponse(ApiErrorCode.NOT_FOUND, 'Tunnel not running'));
    }
    try {
      if (isMultiUserMode()) {
        // A rotating global token cannot carry identity — mint a single-use token
        // bound to the requesting user so the scanned code logs THEM in.
        const shortCode = ctx.tunnelManager.mintUserToken(getAuthUser(req).username);
        const svg = await ctx.tunnelManager.getQrSvgForCode(url, shortCode);
        return { svg, authEnabled: true };
      }
      const authPassword = process.env.CODEMAN_PASSWORD;
      if (authPassword) {
        // Auth enabled — use cached SVG with embedded short code
        const svg = await ctx.tunnelManager.getQrSvg(url);
        return { svg, authEnabled: true };
      }
      // No auth — just encode the raw tunnel URL
      const QRCode = await import('qrcode');
      const svg: string = await QRCode.toString(url, { type: 'svg', margin: 2, width: 256 });
      return { svg, authEnabled: false };
    } catch (err) {
      return reply.code(500).send(createErrorResponse(ApiErrorCode.OPERATION_FAILED, getErrorMessage(err)));
    }
  });

  // ═══════════════════════════════════════════════════════════════
  // Authentication (QR auth, session revocation)
  // ═══════════════════════════════════════════════════════════════

  // ========== QR Auth Route ==========

  app.get('/q/:code', async (req, reply) => {
    const shortCode = (req.params as { code: string }).code;
    const multiUser = isMultiUserMode();
    const authPassword = process.env.CODEMAN_PASSWORD;

    // No point if auth isn't enabled — just redirect. Multi-user is always "enabled".
    if (!multiUser && !authPassword) {
      return reply.redirect('/');
    }

    const clientIp = req.ip;

    // Per-IP rate limit (separate counter from Basic Auth failures)
    const qrFailures = ctx.qrAuthFailures?.get(clientIp) ?? 0;
    if (qrFailures >= QR_AUTH_FAILURE_MAX) {
      return reply.code(429).send('Too Many Requests');
    }

    // Validate and atomically consume the token (with any bound identity).
    const consumed = shortCode ? ctx.tunnelManager.consumeTokenWithIdentity(shortCode) : { ok: false };
    // In multi-user mode a token MUST carry an identity (an identity-less rotating
    // token can't create a scoped session), so reject those too.
    if (!consumed.ok || (multiUser && !consumed.username)) {
      ctx.qrAuthFailures?.set(clientIp, qrFailures + 1);
      return reply.code(401).send('Invalid or expired QR code');
    }

    // Resolve the role for the bound user (disabled/deleted users fail closed).
    // Carry the bound user's real mustChangePassword flag out of this block so the
    // minted cookie enforces the lockbox instead of hardcoding false.
    let identity:
      | { username: string; role: 'admin' | 'user'; mustChangePassword: boolean; passwordHashDigest: string }
      | undefined;
    if (multiUser && consumed.username) {
      const user = await findUser(consumed.username);
      if (!user || user.disabled) {
        ctx.qrAuthFailures?.set(clientIp, qrFailures + 1);
        return reply.code(401).send('Invalid or expired QR code');
      }
      identity = {
        username: user.username,
        role: user.role,
        mustChangePassword: !!user.mustChangePassword,
        passwordHashDigest: computeUserPasswordDigest(user.password),
      };
    }

    // Issue session cookie (same pattern as Basic Auth success path)
    const sessionToken = randomBytes(32).toString('hex');
    const clientUA = req.headers['user-agent'] ?? '';
    ctx.authSessions?.set(sessionToken, {
      ip: clientIp,
      ua: clientUA,
      createdAt: Date.now(),
      method: 'qr',
      username: identity?.username,
      role: identity?.role,
      mustChangePassword: !!identity?.mustChangePassword,
      passwordHashDigest: identity?.passwordHashDigest,
    });
    if (ctx.authSessions && !ctx.authSessions.has(sessionToken)) {
      return reply.code(503).send('Browser sign-in capacity reached');
    }
    ctx.qrAuthFailures?.delete(clientIp);

    // Audit log
    const lifecycleLog = getLifecycleLog();
    lifecycleLog.log({
      event: 'qr_auth',
      sessionId: 'system',
      extra: {
        ip: clientIp,
        ua: clientUA,
        shortCodePrefix: shortCode.slice(0, 3) + '***',
      },
    });

    reply.setCookie(AUTH_COOKIE_NAME, sessionToken, {
      httpOnly: true,
      secure: ctx.https,
      sameSite: 'lax',
      maxAge: AUTH_SESSION_TTL_MS / 1000,
      path: '/',
    });

    // Broadcast auth notification — desktop sees who authenticated
    ctx.broadcast(SseEvent.TunnelQrAuthUsed, {
      ip: clientIp,
      ua: clientUA,
      timestamp: Date.now(),
    });

    return reply.redirect('/');
  });

  // ========== QR Regeneration ==========

  app.post('/api/tunnel/qr/regenerate', async (req, reply) => {
    // Clears EVERY outstanding QR login code (each user's minted one too) and rotates the
    // server's token: admin-only in multi-user mode, like the other tunnel controls.
    if (isMultiUserMode() && !requireAdmin(req, reply)) return;
    ctx.tunnelManager.regenerateQrToken();
    return {};
  });

  // ========== Auth Session Management ==========

  app.get('/api/auth/sessions', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const onlyUser = isAdmin(req) ? undefined : getAuthUser(req).username;
    const { authSessions } = ctx;
    const currentKey = req.authSessionToken ? authSessionKey(authSessions, req.authSessionToken) : undefined;
    const sessions = Array.from(authSessions ?? [])
      .filter(([, record]) => onlyUser === undefined || record.username === onlyUser)
      .map(([key, record]) => ({
        id: authSessionId(key, authSessions),
        ip: record.ip,
        ua: record.ua,
        createdAt: record.createdAt,
        remainingTtlMs:
          (authSessions instanceof PersistentAuthSessionStore
            ? authSessions.getRemainingTtlForKey(key)
            : authSessions?.getRemainingTtl(key)) ?? 0,
        method: record.method,
        ...(record.username ? { username: record.username } : {}),
        current: key === currentKey,
      }))
      .filter((session) => session.remainingTtlMs > 0)
      .sort((a, b) => b.createdAt - a.createdAt);
    return { authEnabled: isLoginConfigured(), multiUser: isMultiUserMode(), sessions };
  });

  app.post('/api/auth/revoke', async (req, reply) => {
    const result = RevokeSessionSchema.safeParse(req.body ?? {});
    if (!result.success) {
      return reply.code(400).send(createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Invalid session selector'));
    }
    const onlyUser = isAdmin(req) ? undefined : getAuthUser(req).username;
    const { sessionToken, sessionId, othersOnly } = result.data;
    const id = sessionId?.toLowerCase();
    const { authSessions } = ctx;
    const currentKey = req.authSessionToken ? authSessionKey(authSessions, req.authSessionToken) : undefined;
    const selectedKey = sessionToken ? authSessionKey(authSessions, sessionToken) : undefined;
    let revokedCurrent = false;
    let revoked: number;
    try {
      revoked = revokeAuthSessions(authSessions, (key, record) => {
        if (onlyUser !== undefined && record.username !== onlyUser) return false;
        if (selectedKey && key !== selectedKey) return false;
        if (id && authSessionId(key, authSessions) !== id) return false;
        if (key === currentKey) {
          if (othersOnly) return false;
          revokedCurrent = true;
        }
        return true;
      });
    } catch (error) {
      console.warn('[auth] Could not persist session revocation:', getErrorMessage(error));
      if (revokedCurrent) reply.clearCookie(AUTH_COOKIE_NAME, { path: '/' });
      return reply
        .code(500)
        .send(createErrorResponse(ApiErrorCode.OPERATION_FAILED, 'Could not persist session revocation'));
    }
    if (id && revoked === 0) {
      return reply.code(404).send(createErrorResponse(ApiErrorCode.NOT_FOUND, 'Auth session not found'));
    }
    if (revokedCurrent) reply.clearCookie(AUTH_COOKIE_NAME, { path: '/' });
    return {};
  });

  // ═══════════════════════════════════════════════════════════════
  // Multi-monitor: span Codeman across all displays
  // ═══════════════════════════════════════════════════════════════

  // Spawn scripts/span-codeman.sh, which opens a fresh, maximized browser --app
  // window sized to the union of all displays — so in-page floating session
  // panels can be dragged across the physical monitor seam. macOS only; needs
  // the one-time "Displays have separate Spaces" OFF prerequisite (see script).
  app.post('/api/system/span-displays', async (req, reply) => {
    // Launches a browser window on the SERVER's desktop: admin-only in multi-user mode.
    if (isMultiUserMode() && !requireAdmin(req, reply)) return;
    // macOS only: the launcher uses osascript + Finder desktop bounds and Chrome
    // --app geometry flags. Fail clearly elsewhere instead of spawning a bash
    // that errors out invisibly (the toast would otherwise lie "Opening…").
    if (process.platform !== 'darwin') {
      return reply
        .code(400)
        .send(
          createErrorResponse(
            ApiErrorCode.INVALID_INPUT,
            'Multi-monitor spanning runs on the Codeman server, which is not macOS. ' +
              'If your monitors are on a remote Mac, run scripts/span-codeman.sh locally on that Mac with this server URL — see the script header for details.'
          )
        );
    }
    // Resolve the bundled launcher relative to this module (works from src/ and dist/).
    const scriptPath = join(dirname(fileURLToPath(import.meta.url)), '../../../scripts/span-codeman.sh');
    if (!existsSync(scriptPath)) {
      return reply.code(500).send(createErrorResponse(ApiErrorCode.INTERNAL_ERROR, 'span-codeman.sh not found'));
    }
    // Point the spanning window at THIS server (localhost + sanitized port).
    const url = resolveSpanUrl(req.headers.host);
    try {
      const child = spawn('bash', [scriptPath, url], { detached: true, stdio: 'ignore' });
      child.on('error', (err) => app.log.error({ err }, 'span-displays launch failed'));
      child.unref();
      return { url };
    } catch (err) {
      return reply.code(500).send(createErrorResponse(ApiErrorCode.INTERNAL_ERROR, getErrorMessage(err)));
    }
  });

  // ═══════════════════════════════════════════════════════════════
  // Self-Update (App Settings → Updates)
  // ═══════════════════════════════════════════════════════════════

  // Install info + whether a newer release exists. Manual, user-triggered.
  app.get('/api/system/update/check', async () => {
    const check = await checkForUpdate();
    const info = getInstallInfo();
    return { ...info, ...check };
  });

  // Poll target for update progress — survives the restart the update triggers.
  app.get('/api/system/update/status', async () => getUpdateStatusForApi());

  // Informational companion to the release-tag updater above: what this CHECKOUT
  // looks like against its own remotes (ahead/behind, incoming commits), which a
  // release tag cannot answer for a git install tracking a branch.
  app.get('/api/system/repo-status', async () => getRepositoryStatus());

  // Kick off a detached update to the latest release. Returns immediately; the
  // browser then polls /api/system/update/status across the service restart.
  app.post('/api/system/update', async (req, reply) => {
    // Updates and restarts the server under every user: admin-only in multi-user mode.
    if (isMultiUserMode() && !requireAdmin(req, reply)) return;
    const result = await startUpdate();
    if (result.ok) {
      return { updateId: result.updateId, toTag: result.toTag, toVersion: result.toVersion };
    }
    const map = {
      'in-flight': { http: 409, api: ApiErrorCode.ALREADY_EXISTS },
      'up-to-date': { http: 409, api: ApiErrorCode.ALREADY_EXISTS },
      'not-git': { http: 400, api: ApiErrorCode.INVALID_INPUT },
      // A container release that changes the ENVIRONMENT: not a client error to
      // retry, it needs a host-side rebuild (docs/docker-self-update.md).
      'env-blocked': { http: 409, api: ApiErrorCode.INVALID_INPUT },
      disabled: { http: 403, api: ApiErrorCode.INVALID_INPUT },
      'bad-tag': { http: 400, api: ApiErrorCode.INVALID_INPUT },
      error: { http: 500, api: ApiErrorCode.INTERNAL_ERROR },
    } as const;
    const m = map[result.code];
    return reply.code(m.http).send(createErrorResponse(m.api, result.message));
  });

  // ═══════════════════════════════════════════════════════════════
  // CLI Integrations (Claude, OpenCode, Codex, Gemini, Antigravity, Pi, Grok)
  // ═══════════════════════════════════════════════════════════════

  // ========== Claude ==========

  app.get('/api/claude/status', async () => {
    const { isClaudeAvailable, findClaudeDir } = await import('../../utils/claude-cli-resolver.js');
    return {
      available: isClaudeAvailable(),
      path: findClaudeDir(),
    };
  });

  // ========== OpenCode ==========

  app.get('/api/opencode/status', async () => {
    const { isOpenCodeAvailable, resolveOpenCodeDir } = await import('../../utils/opencode-cli-resolver.js');
    return {
      available: isOpenCodeAvailable(),
      path: resolveOpenCodeDir(),
    };
  });

  app.get('/api/codex/status', async () => {
    const { isCodexAvailable, resolveCodexDir } = await import('../../utils/codex-cli-resolver.js');
    return {
      available: isCodexAvailable(),
      path: resolveCodexDir(),
    };
  });

  // ========== Gemini ==========

  app.get('/api/gemini/status', async () => {
    const { isGeminiAvailable, resolveGeminiDir } = await import('../../utils/gemini-cli-resolver.js');
    return {
      available: isGeminiAvailable(),
      path: resolveGeminiDir(),
    };
  });

  // ========== Antigravity ==========

  app.get('/api/antigravity/status', async () => {
    const { isAntigravityAvailable, resolveAntigravityDir } = await import('../../utils/antigravity-cli-resolver.js');
    return {
      available: isAntigravityAvailable(),
      path: resolveAntigravityDir(),
    };
  });

  // ========== Pi ==========

  // Carries `version` on top of the sibling shape: `pi` is a short, generic binary
  // name, so the resolver sanity-probes `pi --version` and rejects anything that
  // is not the coding agent. Surfacing path + version makes a misresolution
  // diagnosable from the UI instead of presenting as "the mode just doesn't work".
  app.get('/api/pi/status', async () => {
    const { isPiAvailable, resolvePiDir, getPiCliVersion } = await import('../../utils/pi-cli-resolver.js');
    return {
      available: isPiAvailable(),
      path: resolvePiDir(),
      version: getPiCliVersion(),
    };
  });

  // ========== Grok ==========

  // Carries `version` on top of the sibling shape, same reason as pi: `grok` is a
  // binary name with known squatters, so the resolver version-probes candidates and
  // this endpoint is where a misresolution shows up (path + version) instead of
  // presenting as "the mode just doesn't work".
  app.get('/api/grok/status', async () => {
    const { isGrokAvailable, resolveGrokDir, getGrokCliVersion } = await import('../../utils/grok-cli-resolver.js');
    return {
      available: isGrokAvailable(),
      path: resolveGrokDir(),
      version: getGrokCliVersion(),
    };
  });

  // ========== jcode ==========

  // The sibling shape (path + version), answered by the GENERIC registry resolver rather than a
  // module of its own: it is what a jcode spawn resolves the binary with, and it already applies
  // the entry's `jcode v<semver>` version anchor (npm carries an unrelated `jcode` package).
  app.get('/api/jcode/status', async () => {
    const { isCliAvailable, resolveCliBinDir, resolveCliVersion } = await import('../../utils/cli-resolver.js');
    return {
      available: isCliAvailable('jcode'),
      path: resolveCliBinDir('jcode'),
      version: resolveCliVersion('jcode'),
    };
  });

  // ========== DeepSeek Harness ==========

  // The widest of the per-CLI status shapes, because this mode has the widest
  // failure surface. Three fields beyond the sibling `available`/`path`:
  //
  // - `version`, like pi/grok, so a misresolution is diagnosable — and here the
  //   stakes are higher, since `dsh` is also an existing Debian program
  //   (dancer's shell) rather than merely a squattable npm name.
  // - `profiles`, because `dsh` is a LAUNCHER: a perfectly installed binary with
  //   no pane-capable profile cannot start a session, and the UI has to be able
  //   to say which of the two halves is missing.
  // - `runnable` + `defaultProfile`, the answer the Run button actually needs,
  //   so no caller has to re-derive it from the parts and get it subtly wrong.
  app.get('/api/deepseek/status', async () => {
    const {
      isDeepSeekAvailable,
      isDeepSeekRunnable,
      resolveDeepSeekDir,
      getDeepSeekCliVersion,
      listDeepSeekProfiles,
      resolveDefaultDeepSeekProfile,
      resolveDshHome,
    } = await import('../../utils/deepseek-cli-resolver.js');
    return {
      available: isDeepSeekAvailable(),
      runnable: isDeepSeekRunnable(),
      path: resolveDeepSeekDir(),
      version: getDeepSeekCliVersion(),
      dshHome: resolveDshHome(),
      defaultProfile: resolveDefaultDeepSeekProfile(),
      profiles: listDeepSeekProfiles(),
    };
  });

  // Start (or reuse) the background `dsh web` behind the Run menu shortcut.
  //
  // This runs as a plain child process rather than a shell SESSION on purpose.
  // The session version worked, but it put a terminal tab on screen next to the
  // web tab the user actually asked for, every single time. Nothing about a
  // long-lived HTTP server needs to be a tab.
  //
  // Fenced at the same bar as the profile installer, and for the same reason:
  // booting a dsh profile executes the plugin code in it, so this is a
  // privileged action even though it reads as "open a page".
  app.post('/api/deepseek/web', async (req) => {
    const { authority } = parseBody(DeepSeekWebStartSchema, req.body);
    if (isMultiUserMode() && !(await canUsernameRunPrivilegedCommands(getAuthUser(req).username))) {
      return createErrorResponse(
        ApiErrorCode.FORBIDDEN,
        'Starting the DeepSeek web UI requires the can-bypass-permissions grant'
      );
    }

    const { resolveDeepSeekDir, getDeepSeekNotFoundMessage } = await import('../../utils/deepseek-cli-resolver.js');
    const dir = resolveDeepSeekDir();
    if (!dir) return createErrorResponse(ApiErrorCode.OPERATION_FAILED, getDeepSeekNotFoundMessage());

    const { startDeepSeekWeb } = await import('../../deepseek-web-server.js');
    // The launch cookie is bound to the identity whose request started the
    // process, so `ownerFor` (undefined in single-user) is recorded here rather
    // than the synthetic admin `getAuthUser` would report.
    const result = await startDeepSeekWeb(dir, authority, ownerFor(req));
    if (!result.ok) return createErrorResponse(ApiErrorCode.OPERATION_FAILED, result.error);
    return { success: true, data: { port: result.port, url: result.url, reused: result.reused } };
  });

  app.get('/api/deepseek/web', async () => {
    const { getDeepSeekWebStatus } = await import('../../deepseek-web-server.js');
    return { success: true, data: getDeepSeekWebStatus() };
  });

  app.delete('/api/deepseek/web', async (req) => {
    // Same bar as POST: the server is a single shared instance, so in
    // multi-user mode stopping it out from under other users' tabs is a
    // privileged act (single-user and granted owners are unaffected).
    if (isMultiUserMode() && !(await canUsernameRunPrivilegedCommands(getAuthUser(req).username))) {
      return createErrorResponse(
        ApiErrorCode.FORBIDDEN,
        'Stopping the DeepSeek web UI requires the can-bypass-permissions grant'
      );
    }
    const { stopDeepSeekWeb } = await import('../../deepseek-web-server.js');
    await stopDeepSeekWeb();
    return { success: true, data: { stopped: true } };
  });

  // Bootstrap an interactive profile so the mode becomes usable.
  //
  // This exists because DeepSeek ships NO terminal front door: `dsh` on its own
  // can only serve a browser UI or answer one headless task, and the agent a
  // Codeman pane runs is always a plugin the user installed. Without this the
  // mode's first-run experience is a dead Run button and a paragraph of shell
  // instructions.
  //
  // It is the only endpoint in Codeman that installs third-party code, so it is
  // fenced accordingly:
  //   - the privileged grant is required in multi-user mode (same bar as a
  //     `shell` session, which can already do strictly more);
  //   - the specifier is regex-confined to an npm name at the schema boundary —
  //     no path, URL, git spec, or leading dash;
  //   - the spawn is an argv ARRAY through the resolved `dsh`, never a shell
  //     string, so even a specifier that slipped the regex could not become a
  //     second command;
  //   - the request is held open with a bounded timeout, mirroring the
  //     synchronous-clone precedent in `POST /api/cases/clone` rather than
  //     introducing a job store for a once-per-install action — and the bound is
  //     real, because the install runs in its own process GROUP and the timeout
  //     kills the whole tree (see the spawn below for why the built-in one is
  //     not enough).
  app.post('/api/deepseek/install-profile', async (req) => {
    const body = parseBody(DeepSeekInstallProfileSchema, req.body);
    if (isMultiUserMode() && !(await canUsernameRunPrivilegedCommands(getAuthUser(req).username))) {
      return createErrorResponse(
        ApiErrorCode.FORBIDDEN,
        'Installing a DeepSeek Harness profile requires the can-bypass-permissions grant'
      );
    }

    const { resolveDeepSeekDir, getDeepSeekNotFoundMessage } = await import('../../utils/deepseek-cli-resolver.js');
    const dir = resolveDeepSeekDir();
    if (!dir) return createErrorResponse(ApiErrorCode.OPERATION_FAILED, getDeepSeekNotFoundMessage());

    const profile = body.profile || DEEPSEEK_DEFAULT_PROFILE;
    const pkg = body.package || DEEPSEEK_DEFAULT_TUI_PACKAGE;
    const result = await new Promise<{ code: number | null; output: string; timedOut: boolean }>((resolve) => {
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(join(dir, 'dsh'), ['plugin', '--profile', profile, 'add', pkg], {
          stdio: ['ignore', 'pipe', 'pipe'],
          // Own process group, and the timeout enforced by hand rather than by
          // spawn's `timeout` option. A plugin install fans out into
          // package-manager resolver/build children, and spawn's own timeout
          // signals ONLY the direct child: the survivors keep the inherited stdio
          // pipes open, `close` never fires, and this request hangs forever with
          // no route-level deadline behind it. Same fan-out, same escalation and
          // same negative-pid signal as runGit() in git-clone.ts, which is the
          // synchronous-spawn precedent this endpoint is modelled on.
          detached: true,
          // Inherit the environment: this needs a HOME to resolve $DSH_HOME
          // against, and a PATH carrying `pnpm` (see the PATH below). ⚠️ `dsh plugin` does NOT bundle a
          // package manager — it `spawnSync`s a literal `pnpm` with no npm
          // fallback, so on a host without one this exits 127 and dsh's own
          // stderr ("pnpm not found on PATH") is what reaches the caller through
          // the OPERATION_FAILED detail below. That is the same missing
          // dependency that broke the docker agent image in issue #352.
          // PATH leads with the directory `dsh` itself resolved to: CLI management installs
          // `dsh` and `pnpm` into the user prefix (`~/.local/bin`), which a service's own PATH
          // usually lacks, so `dsh plugin` could not find the `pnpm` sitting next to it.
          env: { ...process.env, PATH: [dir, process.env.PATH].filter(Boolean).join(':') },
        });
      } catch (err) {
        resolve({ code: null, output: `spawn failed: ${getErrorMessage(err)}`, timedOut: false });
        return;
      }

      let output = '';
      let timedOut = false;
      let settled = false;
      let killTimer: NodeJS.Timeout | undefined;
      let reapTimer: NodeJS.Timeout | undefined;

      const capture = (chunk: Buffer) => {
        // Bounded: a package manager can emit megabytes of progress.
        if (output.length < 16_384) output += chunk.toString('utf-8');
      };
      child.stdout?.on('data', capture);
      child.stderr?.on('data', capture);

      const killTree = (signal: NodeJS.Signals) => {
        try {
          if (child.pid) process.kill(-child.pid, signal);
        } catch {
          try {
            child.kill(signal);
          } catch {
            /* already gone */
          }
        }
      };

      const finish = (code: number | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        if (reapTimer) clearTimeout(reapTimer);
        resolve({ code, output, timedOut });
      };

      const timer = setTimeout(() => {
        timedOut = true;
        killTree('SIGTERM');
        killTimer = setTimeout(() => killTree('SIGKILL'), 3_000);
        // Last resort: a grandchild that escaped the group (double-fork/setsid)
        // can hold the pipes open past SIGKILL, and `close` would still never
        // arrive. Answer the caller anyway rather than leaking the request.
        reapTimer = setTimeout(() => finish(null), 8_000);
      }, DEEPSEEK_INSTALL_TIMEOUT_MS);

      child.on('error', (err) => {
        output = `${output}\n${err.message}`;
        finish(null);
      });
      child.on('close', (code) => finish(code));
    });

    if (result.code !== 0) {
      const detail = result.timedOut
        ? `timed out after ${Math.round(DEEPSEEK_INSTALL_TIMEOUT_MS / 1000)}s`
        : result.output.slice(-1000).trim() || 'no output';
      return createErrorResponse(
        ApiErrorCode.OPERATION_FAILED,
        `Installing ${pkg} into profile "${profile}" failed: ${detail}`
      );
    }
    const { listDeepSeekProfiles, resolveDefaultDeepSeekProfile, isDeepSeekRunnable } =
      await import('../../utils/deepseek-cli-resolver.js');
    return {
      profile,
      package: pkg,
      runnable: isDeepSeekRunnable(),
      defaultProfile: resolveDefaultDeepSeekProfile(),
      profiles: listDeepSeekProfiles(),
    };
  });

  // ========== OMP ==========

  app.get('/api/omp/status', async () => {
    const { isOmpAvailable, resolveOmpDir, getOmpCliVersion } = await import('../../utils/omp-cli-resolver.js');
    return {
      available: isOmpAvailable(),
      path: resolveOmpDir(),
      version: getOmpCliVersion(),
    };
  });

  // ========== GitHub Copilot ==========

  // Carries `version` like pi/grok/omp: `copilot` is a generic binary name, so the resolver
  // only accepts one whose `--version` says "GitHub Copilot CLI".
  app.get('/api/copilot/status', async () => {
    const { isCopilotAvailable, resolveCopilotDir, getCopilotCliVersion } =
      await import('../../utils/copilot-cli-resolver.js');
    return {
      available: isCopilotAvailable(),
      path: resolveCopilotDir(),
      version: getCopilotCliVersion(),
    };
  });

  // ═══════════════════════════════════════════════════════════════
  // State & Lifecycle (cleanup, lifecycle log, stats)
  // ═══════════════════════════════════════════════════════════════

  // ========== State & Lifecycle ==========

  app.post('/api/cleanup-state', async (req, reply) => {
    // Drops every user's stale session records (and their tab-layout entries): admin-only
    // in multi-user mode, like the other server-wide maintenance operations.
    if (isMultiUserMode() && !requireAdmin(req, reply)) return;
    const activeSessionIds = new Set(ctx.sessions.keys());
    const result = await ctx.tabLayouts.runStaleSessionCleanup(activeSessionIds, (ids) =>
      ctx.store.cleanupSessionsByIds(ids)
    );
    const lifecycleLog = getLifecycleLog();
    for (const s of result.cleaned) {
      lifecycleLog.log({ event: 'stale_cleaned', sessionId: s.id, name: s.name });
      // A detached session kept its agent inbox. Its record going is the delete only
      // when no tmux session stands behind it: a detached pane the multiplexer still
      // lists is re-adopted under the same id at the next boot (restoreMuxSessions,
      // with or without a state.json record), and its mail must come back with it.
      // Keeping a pane that died while detached errs toward the 12 h TTL and the boot
      // prune, the same trade the boot keep set makes.
      if (!ctx.mux.getSession(s.id)) agentInbox.drop(s.id);
      ctx.forgetEditHistory(s.id);
    }
    return { cleanedSessions: result.count };
  });

  app.get('/api/session-lifecycle', async (req) => {
    const query = req.query as {
      sessionId?: string;
      event?: string;
      since?: string;
      limit?: string;
    };
    const lifecycleLog = getLifecycleLog();
    const entries = await lifecycleLog.query({
      sessionId: query.sessionId,
      event: query.event as import('../../types.js').LifecycleEventType,
      since: query.since ? Number(query.since) : undefined,
      limit: query.limit ? Math.min(Number(query.limit), 1000) : 200,
    });
    return { entries };
  });

  // ========== Stats ==========

  function collectActiveTokens(): Record<string, { inputTokens?: number; outputTokens?: number; totalCost?: number }> {
    const tokens: Record<string, { inputTokens?: number; outputTokens?: number; totalCost?: number }> = {};
    for (const [sessionId, session] of ctx.sessions) {
      tokens[sessionId] = {
        inputTokens: session.inputTokens,
        outputTokens: session.outputTokens,
        totalCost: session.totalCost,
      };
    }
    return tokens;
  }

  app.get('/api/stats', async () => {
    const activeSessionTokens = collectActiveTokens();
    return {
      stats: ctx.store.getAggregateStats(activeSessionTokens),
      raw: ctx.store.getGlobalStats(),
    };
  });

  app.get('/api/token-stats', async () => {
    const activeSessionTokens = collectActiveTokens();
    return {
      daily: ctx.store.getDailyStats(30),
      totals: ctx.store.getAggregateStats(activeSessionTokens),
    };
  });

  app.get('/api/away-digest', async (req, reply) => {
    const query = req.query as {
      range?: string;
      since?: string;
      until?: string;
      lastViewed?: string;
    };

    let range;
    try {
      range = resolveAwayDigestRange({
        range: query.range,
        since: parseOptionalNumber(query.since),
        until: parseOptionalNumber(query.until),
        lastViewed: parseOptionalNumber(query.lastViewed),
      });
    } catch (err) {
      reply.code(400);
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, getErrorMessage(err));
    }

    const lifecycleLog = getLifecycleLog();
    const lifecycleEntries = await lifecycleLog.query({
      since: range.since,
      limit: 1000,
    });

    // Multi-user: scope the digest's aggregated activity to sessions the caller
    // owns (canAccessOwned is a no-op allow-all for admins/single-user).
    const user = getAuthUser(req);
    const sessions: AwayDigestSession[] = Array.from(ctx.sessions.values())
      .filter((session) => canAccessOwned(user, session.owner))
      .map((session) => ({
        id: session.id,
        name: session.name,
        status: session.status,
        inputTokens: session.inputTokens,
        outputTokens: session.outputTokens,
        totalCost: session.totalCost,
      }));

    // Run-summary trackers are keyed by Codeman session id → filter by that session's owner.
    const runSummaries = Array.from(ctx.runSummaryTrackers.entries())
      .filter(([id]) => canAccessOwned(user, ctx.sessions.get(id)?.owner))
      .map(([, tracker]) => tracker.getSummary());

    // Map each subagent's Claude conversation id back to its owning session so the
    // recent-subagent lookback is owner-scoped too (fails closed when unattributable).
    const ownerByClaudeSessionId = new Map<string, string | undefined>();
    for (const s of ctx.sessions.values()) {
      if (s.claudeSessionId) ownerByClaudeSessionId.set(s.claudeSessionId, s.owner);
    }
    const subagents = subagentWatcher
      .getRecentSubagents(60)
      .filter((sa) => canAccessOwned(user, ownerByClaudeSessionId.get(sa.sessionId))) as AwayDigestSubagent[];

    // Multi-user: the lifecycle log and daily token stats carry no owner, so scope them
    // for a non-admin: keep only lifecycle entries attributable to an owned LIVE session
    // (fail closed — an ended session's owner can't be resolved, so it is dropped rather
    // than leaked), and withhold the machine-wide daily token totals entirely (they can't
    // be per-user attributed, same as globalStats in #29). Admins/single-user keep all
    // (canAccessOwned allow-all, role check false → byte-identical).
    const scopedLifecycle = lifecycleEntries.filter((e) =>
      canAccessOwned(user, ctx.sessions.get(e.sessionId ?? '')?.owner)
    );
    const nonAdminScoped = isMultiUserMode() && user.role !== 'admin';
    const digest = buildAwayDigest({
      range,
      lifecycleEntries: scopedLifecycle,
      runSummaries,
      sessions,
      dailyTokenStats: nonAdminScoped ? [] : ctx.store.getDailyStats(30),
      subagents,
      now: range.until,
    });

    return { success: true, digest };
  });

  // ═══════════════════════════════════════════════════════════════
  // Configuration & Settings (config, settings, model config, CPU priority)
  // ═══════════════════════════════════════════════════════════════

  // ========== Config ==========

  app.get('/api/config', async () => {
    return { config: ctx.store.getConfig() };
  });

  app.put('/api/config', async (req, reply) => {
    // Process-wide app config in state.json (poll interval, timeouts, the session cap,
    // respawn defaults): admin-only in multi-user mode, like PUT /api/settings.
    if (isMultiUserMode() && !requireAdmin(req, reply)) return;
    const configData = parseBody(ConfigUpdateSchema, req.body, 'Invalid config');
    ctx.store.setConfig(configData as Partial<ReturnType<typeof ctx.store.getConfig>>);
    return { config: ctx.store.getConfig() };
  });

  // ========== Debug/Memory ==========

  app.get('/api/debug/memory', async () => {
    const mem = process.memoryUsage();
    const subagentStats = subagentWatcher.getStats();

    const serverMapSizes = {
      sessions: ctx.sessions.size,
      runSummaryTrackers: ctx.runSummaryTrackers.size,
      scheduledRuns: ctx.scheduledRuns.size,
      activePlanOrchestrators: ctx.activePlanOrchestrators.size,
    };

    const totalServerMapEntries = Object.values(serverMapSizes).reduce((a, b) => a + b, 0);
    const totalSubagentMapEntries = Object.values(subagentStats).reduce((a, b) => a + b, 0);

    return {
      memory: {
        rss: mem.rss,
        rssMB: Math.round((mem.rss / 1024 / 1024) * 10) / 10,
        heapUsed: mem.heapUsed,
        heapUsedMB: Math.round((mem.heapUsed / 1024 / 1024) * 10) / 10,
        heapTotal: mem.heapTotal,
        heapTotalMB: Math.round((mem.heapTotal / 1024 / 1024) * 10) / 10,
        external: mem.external,
        externalMB: Math.round((mem.external / 1024 / 1024) * 10) / 10,
        arrayBuffers: mem.arrayBuffers,
        arrayBuffersMB: Math.round((mem.arrayBuffers / 1024 / 1024) * 10) / 10,
      },
      mapSizes: {
        server: serverMapSizes,
        subagentWatcher: subagentStats,
        totals: {
          serverEntries: totalServerMapEntries,
          subagentEntries: totalSubagentMapEntries,
          allEntries: totalServerMapEntries + totalSubagentMapEntries,
        },
      },
      watchers: {
        fileDebouncers: subagentStats.fileDebouncerCount,
        dirWatchers: subagentStats.dirWatcherCount,
        total: subagentStats.fileDebouncerCount + subagentStats.dirWatcherCount,
      },
      timers: {
        subagentIdleTimers: subagentStats.idleTimerCount,
        total: subagentStats.idleTimerCount,
      },
      uptime: {
        seconds: Math.round(process.uptime()),
        formatted: formatUptime(process.uptime()),
      },
      timestamp: Date.now(),
    };
  });

  // ========== System Stats ==========

  // GPU (load, memory, clock) and CPU clock readings are opt-in: the browser adds ?gpu=1 and ?cpumhz=1 only while
  // the matching header setting is on, so a default install never runs nvidia-smi or reads sysfs.
  app.get('/api/system/stats', async (req) => {
    const query = req.query as { gpu?: string; cpumhz?: string };
    const sensors = await readHostSensors({
      gpu: query.gpu === '1',
      cpuMhz: query.cpumhz === '1',
    });
    return { ...getSystemStats(), ...sensors };
  });

  // ========== Settings ==========

  app.get('/api/settings', async (req) => {
    // A plain read. This route must NEVER write settings.json: readJsonConfig()
    // answers `{}` for ANY read failure (a parse error, EACCES, EMFILE), not
    // only for a missing file, and every page load calls this route, so a
    // "persist the default when the key is absent" reconcile here replaced a
    // whole settings file with one key on the first unlucky read. The plan-usage default is resolved by the
    // READERS instead: an absent `showPlanUsageLimits` means ON to
    // readPlanUsageTelemetryEnabled() (hooks-config.ts), the same way an absent
    // `workspaceHooksEnabled` means ON, and the client resolves its own display
    // default through planUsageChipEnabled(). Pinned by
    // test/routes/system-routes-settings-get-plan-usage-default.test.ts.
    const settings = await readJsonConfig<unknown>(SETTINGS_PATH, 'settings', {});
    // Readable by every signed-in user, but a non-admin in multi-user mode gets it without
    // the admin's credential and case names (settingsForNonAdmin). isAdmin is always true in
    // single-user mode, so that answer is the file as it is.
    return isAdmin(req) ? settings : settingsForNonAdmin(settings);
  });

  app.put('/api/settings', async (req, reply) => {
    // Multi-user mode: settings.json is ONE file for the whole server (feature switches,
    // the plan-usage collection switch, run mode, respawn presets, the tunnel), so a write
    // is admin-only, like every other server-wide setting (docs/multi-user-plan.md,
    // Settings row). Refused FIRST: nothing is parsed, written, toggled or started for a
    // non-admin. GET above stays readable by everyone. No-op in single-user mode.
    if (isMultiUserMode() && !requireAdmin(req, reply)) return;
    const settings = parseBody(SettingsUpdateSchema, req.body, 'Invalid settings') as Record<string, unknown>;

    // COD-55: enabling the Cloudflare tunnel publishes the whole app (full terminal
    // control = effectively RCE) to a public *.trycloudflare.com URL. Because the
    // tunnel binds to loopback, server.ts's non-loopback bind guard never trips, and
    // with no CODEMAN_PASSWORD the auth middleware is inactive — so the tunnel URL is
    // unauthenticated. Refuse to start a tunnel unless auth is configured OR exposure
    // is acknowledged: either the CODEMAN_ALLOW_UNAUTHENTICATED_TUNNEL opt-in, or an
    // explicit per-request `acknowledgeUnauthTunnel:true` (the UI sends this after a
    // confirm dialog). This keeps curl/API/CLI callers protected by default while
    // letting an operator opt in from the browser without setting the env var.
    // Guard runs BEFORE persisting so a refused tunnelEnabled:true is not saved.
    // The tunnel opt-in is CODEMAN_ALLOW_UNAUTHENTICATED_TUNNEL / --allow-unauthenticated-tunnel,
    // never the network one (#706): install.sh writes CODEMAN_ALLOW_UNAUTHENTICATED_NETWORK
    // for every passwordless LAN install, and that acknowledges the LAN bind only.
    // Decided ONCE per request, whether or not the tunnel is running now, and required again
    // where the tunnel is really started below: the settings file awaits in between leave room
    // for a concurrent stop, and a save that found the tunnel running (so nothing was refused
    // here) must not then restart it unguarded.
    const tunnelEnableAuthorized =
      settings.tunnelEnabled === true &&
      (isLoginConfigured() ||
        isUnauthenticatedTunnelAcknowledged(ctx.allowUnauthenticatedTunnel) ||
        settings.acknowledgeUnauthTunnel === true);
    if (settings.tunnelEnabled === true && !tunnelEnableAuthorized && !ctx.tunnelManager.isRunning()) {
      const msg = unauthenticatedTunnelRefusal(false);
      throw Object.assign(new Error(msg), {
        statusCode: 403,
        body: createErrorResponse(ApiErrorCode.OPERATION_FAILED, msg),
      });
    }

    try {
      // acknowledgeUnauthTunnel is an ACTION field (not a stored setting) — strip
      // it before persisting so settings.json stays clean.
      const { acknowledgeUnauthTunnel, ...settingsToStore } = settings;
      // An enable that is not authorized only got this far because the tunnel was running.
      // It must never write tunnelEnabled:true: a concurrent stop has written false by now,
      // and true on disk would show a stopped tunnel as on. The stored value stays as it is.
      if (settings.tunnelEnabled === true && !tunnelEnableAuthorized) delete settingsToStore.tunnelEnabled;
      // caseSettings merges per case inside the serialised writer, so two devices saving different cases both land.
      const { caseSettings: incomingCases, ...plainSettings } = settingsToStore;
      // The map is read and written only while syncCaseState is on, so a PUT that carries it with the setting off
      // (as stored, or as this same PUT sets it) leaves the stored map alone.
      const { before: existing, after } = await mutateSettingsFile((current) => ({
        ...current,
        ...plainSettings,
        ...(incomingCases && (plainSettings.syncCaseState ?? current.syncCaseState) === true
          ? { caseSettings: mergeCaseSettings(current.caseSettings, incomingCases as never) }
          : {}),
      }));
      const merged = after ?? { ...existing, ...plainSettings };

      // tmux 3.7+ resizes tracked panes; older versions apply this to new panes.
      // Already-evicted history cannot be recovered on either version.
      if (settings.tmuxHistoryLimit !== undefined) {
        await ctx.mux.setHistoryLimit(resolveTerminalHistoryConfig(merged).tmuxHistoryLimit);
      }

      // Service toggles resolve from `merged` (existing + incoming), NEVER from the
      // raw request body. A PARTIAL PUT omits keys it does not intend to change, and
      // reading the body directly turned every omission into "apply the default":
      // a body of just `{showPlanUsageLimits:true}` would START the subagent watcher
      // (`?? true`) and STOP the workflow + image watchers (`?? false`), silently
      // undoing the user's persisted config. Reading `merged` makes any PUT reconcile
      // services to the effective stored settings instead, which also self-heals
      // drift. Same convention as the tmuxHistoryLimit block above.
      // Handle subagent tracking toggle dynamically
      toggleService((merged.subagentTrackingEnabled as boolean) ?? true, subagentWatcher, 'Subagent watcher');
      // The prompt-cache keep-warm keeps its default and cap in memory; a changed default or cap
      // makes it re-read them and re-evaluate every session now rather than at its next cache report.
      // Compared on `merged`, not tested for in the body: the browser sends both keys on every save.
      if (
        merged.promptCacheKeepWarm !== existing.promptCacheKeepWarm ||
        merged.promptCacheKeepWarmMaxHours !== existing.promptCacheKeepWarmMaxHours
      ) {
        ctx.keepWarm.rescheduleAll();
      }

      // Handle ultracode/workflow run watcher toggle dynamically (default OFF).
      // Either the docked panel OR the floating windows keep the watcher running.
      toggleService(
        ((merged.showUltracodeAgents as boolean) ?? false) || ((merged.ultracodeFloatingWindows as boolean) ?? false),
        workflowRunWatcher,
        'Workflow run watcher'
      );

      // Agent inbox snapshot (default OFF). From `merged` like the toggles above: a
      // partial PUT that omits the key must not switch it off and delete the file.
      agentInboxPersistence.setEnabled(merged.agentInboxPersistEnabled === true);

      // Read My Mind capture is never retroactive: turning it on stamps the moment, turning it
      // off clears it (intent-store.ts). From `merged`, compared with the stored value before
      // this PUT, so a partial PUT that omits the key changes nothing.
      intentStore.noteCaptureSetting(merged.readMyMindEnabled === true, existing.readMyMindEnabled === true);

      // Handle image watcher toggle dynamically
      toggleService((merged.imageWatcherEnabled as boolean) ?? false, imageWatcher, 'Image watcher', () => {
        // Re-watch all active sessions that have image watcher enabled (never a remote session: its
        // workingDir is a path on the remote host, not on this disk; nor an adopted one, whose folder
        // is the neutral wrapper folder and not the foreign pane's work)
        for (const session of ctx.sessions.values()) {
          if (session.imageWatcherEnabled && !session.remote && !session.isAdopted) {
            imageWatcher.watchSession(session.id, session.workingDir);
          }
        }
      });

      // Plan-usage chip: its DISPLAY is per-device (client-side, see settings-ui.js),
      // but `showPlanUsageLimits` ALSO doubles as the telemetry COLLECTION switch,
      // persisted here in settingsToStore like any other setting (no special-casing
      // needed — see readPlanUsageTelemetryEnabled's doc comment in hooks-config.ts).
      // Telemetry COLLECTION used to be a SEPARATE, action-only, sticky mechanism
      // here: toggling the chip ON re-injected a statusLine.command into every
      // ACTIVE Claude session's settings.local.json so live % started flowing
      // without a new session. That disk write was the bug fixed 2026-08-31 (it
      // took precedence over the user's own statusline for ANY `claude` run in
      // that directory, including outside Codeman, with no way to undo it).
      // Collection is now decided by TmuxManager.createSession/respawnPane reading
      // `showPlanUsageLimits` FRESH from settings.json at spawn time — no
      // per-session field, no per-request threading through cron/Ralph-loop/
      // quick-start/interactive-create (they all reach the same read), and no
      // (re)injection into an already-running session needed here: the NEXT
      // respawn (a Ralph cycle, `/clear`, a PTY-exit restart) already picks up
      // whatever this PUT just persisted.

      // Handle tunnel toggle dynamically
      if ('tunnelEnabled' in settings) {
        const tunnelEnabled = settings.tunnelEnabled as boolean;
        if (tunnelEnabled && !ctx.tunnelManager.isRunning()) {
          // The tunnel stopped since the guard above saw it running: the same authorization applies.
          if (!tunnelEnableAuthorized) {
            reply.code(403);
            return createErrorResponse(ApiErrorCode.OPERATION_FAILED, unauthenticatedTunnelRefusal(true));
          }
          // Loud warning whenever a public tunnel is started with no login in front of it, whether
          // acknowledged via the tunnel opt-in or the per-request UI confirmation.
          if (!isLoginConfigured()) {
            console.warn(
              '⚠️  [tunnel] Starting an UNAUTHENTICATED public Cloudflare tunnel — no CODEMAN_PASSWORD set. ' +
                'Anyone with the tunnel URL gets full terminal control (effectively RCE). ' +
                'Set CODEMAN_PASSWORD to require login.'
            );
          }
          ctx.tunnelManager.start(ctx.port, ctx.https);
          console.log('Tunnel started via settings change');
        } else if (tunnelEnabled && ctx.tunnelManager.isRunning() && ctx.tunnelManager.getUrl()) {
          // Tunnel already running — re-emit so the client gets the URL
          ctx.broadcast(SseEvent.TunnelStarted, { url: ctx.tunnelManager.getUrl() });
          console.log('Tunnel already running, re-broadcast URL to client');
        } else if (!tunnelEnabled && ctx.tunnelManager.isRunning()) {
          ctx.tunnelManager.stop();
          console.log('Tunnel stopped via settings change');
        }
      }

      return {};
    } catch (err) {
      if (err instanceof SharedCaseLimitError) {
        throw Object.assign(err, {
          statusCode: 400,
          body: createErrorResponse(ApiErrorCode.INVALID_INPUT, err.message),
        });
      }
      return settingsWriteErrorResponse(err);
    }
  });

  // ========== Model Configuration ==========

  app.get('/api/execution/model-config', async () => {
    const settings = await readJsonConfig<Record<string, unknown>>(SETTINGS_PATH, 'model config', {});
    return { success: true, data: settings.modelConfig || {} };
  });

  app.put('/api/execution/model-config', async (req, reply) => {
    // The `modelConfig` key of the server-wide settings.json (cron's and the plan
    // orchestrator's default model): admin-only in multi-user mode, like PUT /api/settings.
    if (isMultiUserMode() && !requireAdmin(req, reply)) return;
    const modelConfig = parseBody(ModelConfigUpdateSchema, req.body, 'Invalid model config') as Record<string, unknown>;

    try {
      await mutateSettingsFile((current) => ({ ...current, modelConfig }));
      return {};
    } catch (err) {
      return settingsWriteErrorResponse(err);
    }
  });

  // ========== CPU Priority ==========

  app.get('/api/sessions/:id/cpu-limit', async (req) => {
    const { id } = req.params as { id: string };
    const session = findSessionOrFail(ctx, id, req);
    return {
      nice: session.niceConfig,
    };
  });

  app.post('/api/sessions/:id/cpu-limit', async (req) => {
    const { id } = req.params as { id: string };
    const session = findSessionOrFail(ctx, id, req);

    const body = parseBody(CpuLimitSchema, req.body, 'Invalid request body') as Partial<NiceConfig>;

    session.setNice(body);
    ctx.persistSessionState(session);
    ctx.broadcast(SseEvent.SessionUpdated, { session: ctx.getSessionStateWithRespawn(session) });

    return {
      nice: session.niceConfig,
      note: 'Nice priority only affects newly created mux sessions, not currently running ones.',
    };
  });

  // ═══════════════════════════════════════════════════════════════
  // Subagent Management (window states, parents, monitoring, transcripts)
  // ═══════════════════════════════════════════════════════════════

  // ========== Subagent Window State Persistence ==========

  app.get('/api/subagent-window-states', async () => {
    return readJsonConfig(windowStatesPath, 'subagent window states', { minimized: {}, open: [] });
  });

  app.put('/api/subagent-window-states', async (req) => {
    const states = parseBody(SubagentWindowStatesSchema, req.body, 'Invalid window states') as Record<string, unknown>;
    try {
      const dir = dirname(windowStatesPath);
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
      }
      await fs.writeFile(windowStatesPath, JSON.stringify(states, null, 2));
      return {};
    } catch (err) {
      return createErrorResponse(ApiErrorCode.OPERATION_FAILED, getErrorMessage(err));
    }
  });

  // ========== Subagent Parent Associations ==========

  app.get('/api/subagent-parents', async () => {
    return readJsonConfig(parentMapPath, 'subagent parent map', {});
  });

  app.put('/api/subagent-parents', async (req) => {
    const parentMap = parseBody(SubagentParentMapSchema, req.body, 'Invalid parent map');
    try {
      const dir = dirname(parentMapPath);
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
      }
      await fs.writeFile(parentMapPath, JSON.stringify(parentMap, null, 2));
      return {};
    } catch (err) {
      return createErrorResponse(ApiErrorCode.OPERATION_FAILED, getErrorMessage(err));
    }
  });

  // ========== Workflow Run Monitoring (ultracode) ==========

  // LEFT-pane list: lightweight run summaries (no agents[]).
  app.get('/api/workflows', async (req, reply) => {
    // Multi-user stopgap: these aggregates are process-wide (no owner concept), so
    // restrict cross-user reads to admins (no-op allow-all in single-user mode).
    if (isMultiUserMode() && !requireAdmin(req, reply)) return;
    const { minutes } = req.query as { minutes?: string };
    const runs = minutes
      ? workflowRunWatcher.getRecentRunSummaries(parseInt(minutes, 10))
      : workflowRunWatcher.getAllRunSummaries();
    return { success: true, data: runs };
  });

  // RIGHT-pane detail: full run incl. agents[] (tokens/toolCalls/state per agent).
  app.get('/api/workflows/:runId', async (req, reply) => {
    // Multi-user stopgap: cross-user run detail is admin-only (no-op in single-user).
    if (isMultiUserMode() && !requireAdmin(req, reply)) return;
    const { runId } = req.params as { runId: string };
    const run = workflowRunWatcher.getRun(runId);
    if (!run) {
      return createErrorResponse(ApiErrorCode.NOT_FOUND, `Workflow run ${runId} not found`);
    }
    return { success: true, data: run };
  });

  // ========== Subagent Monitoring ==========

  app.get('/api/subagents', async (req, reply) => {
    // Multi-user stopgap: the global subagent list spans all users → admin-only
    // (no-op allow-all in single-user mode). Per-session variant below stays scoped.
    if (isMultiUserMode() && !requireAdmin(req, reply)) return;
    const { minutes } = req.query as { minutes?: string };
    const subagents = minutes
      ? subagentWatcher.getRecentSubagents(parseInt(minutes, 10))
      : subagentWatcher.getSubagents();
    return { success: true, data: subagents };
  });

  app.get('/api/sessions/:id/subagents', async (req) => {
    const { id } = req.params as { id: string };
    const session = findSessionOrFail(ctx, id, req);
    const subagents = subagentWatcher.getSubagentsForSession(session.workingDir);
    return { success: true, data: subagents };
  });

  app.get('/api/subagents/:agentId', async (req, reply) => {
    // Multi-user stopgap: cross-user subagent metadata is admin-only (no-op single-user).
    if (isMultiUserMode() && !requireAdmin(req, reply)) return;
    const { agentId } = req.params as { agentId: string };
    const info = subagentWatcher.getSubagent(agentId);
    if (!info) {
      return createErrorResponse(ApiErrorCode.NOT_FOUND, `Subagent ${agentId} not found`);
    }
    return { success: true, data: info };
  });

  app.get('/api/subagents/:agentId/transcript', async (req, reply) => {
    // Multi-user stopgap: transcript CONTENT of any user's subagent is admin-only
    // (no-op allow-all in single-user mode).
    if (isMultiUserMode() && !requireAdmin(req, reply)) return;
    const { agentId } = req.params as { agentId: string };
    const { limit, format } = req.query as { limit?: string; format?: 'raw' | 'formatted' };
    const limitNum = limit ? parseInt(limit, 10) : undefined;
    const transcript = await subagentWatcher.getTranscript(agentId, limitNum);

    if (format === 'formatted') {
      const formatted = subagentWatcher.formatTranscript(transcript);
      return { success: true, data: { formatted, entryCount: transcript.length } };
    }

    return { success: true, data: transcript };
  });

  app.delete('/api/subagents/:agentId', async (req, reply) => {
    // Multi-user stopgap: killing any user's subagent is a cross-user write → admin-only
    // (no-op allow-all in single-user mode).
    if (isMultiUserMode() && !requireAdmin(req, reply)) return;
    const { agentId } = req.params as { agentId: string };
    const info = subagentWatcher.getSubagent(agentId);
    if (!info) {
      return createErrorResponse(ApiErrorCode.NOT_FOUND, 'Subagent not found');
    }

    const killed = await subagentWatcher.killSubagent(agentId);
    if (killed) {
      return { success: true, data: { agentId, status: 'killed' } };
    }
    return createErrorResponse(ApiErrorCode.OPERATION_FAILED, 'Subagent not found or already completed');
  });

  app.post('/api/subagents/cleanup', async (req, reply) => {
    // Multi-user stopgap: process-wide cleanup affects every user → admin-only (no-op single-user).
    if (isMultiUserMode() && !requireAdmin(req, reply)) return;
    const removed = subagentWatcher.cleanupNow();
    return { success: true, data: { removed, remaining: subagentWatcher.getSubagents().length } };
  });

  app.delete('/api/subagents', async (req, reply) => {
    // Multi-user stopgap: clearing ALL users' subagents is a cross-user write → admin-only (no-op single-user).
    if (isMultiUserMode() && !requireAdmin(req, reply)) return;
    const cleared = subagentWatcher.clearAll();
    return { success: true, data: { cleared } };
  });

  // ═══════════════════════════════════════════════════════════════
  // Screenshots (upload, list, serve)
  // ═══════════════════════════════════════════════════════════════

  // ========== Screenshots ==========
  // Deprecated (the upload page is gone): removed in a later MAJOR per
  // docs/versioning-policy.md. Warns once per process on first use.
  let screenshotsDeprecationWarned = false;
  const warnScreenshotsDeprecated = (): void => {
    if (screenshotsDeprecationWarned) return;
    screenshotsDeprecationWarned = true;
    console.warn(
      '[deprecated] /api/screenshots is deprecated and will be removed in a future major release. ' +
        'Use POST /api/sessions/:id/paste-image to hand a file to a session.'
    );
  };

  app.post('/api/screenshots', async (req, reply) => {
    warnScreenshotsDeprecated();
    const contentType = req.headers['content-type'] ?? '';
    if (!contentType.includes('multipart/form-data')) {
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Expected multipart/form-data');
    }

    // Parse multipart boundary
    const boundaryMatch = contentType.match(/boundary=(.+?)(?:;|$)/);
    if (!boundaryMatch) {
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Missing boundary');
    }

    // Collect raw body
    const chunks: Buffer[] = [];
    let totalSize = 0;
    for await (const chunk of req.raw) {
      totalSize += chunk.length;
      if (totalSize > MAX_SCREENSHOT_SIZE) {
        reply.code(413);
        return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'File too large (max 10MB)');
      }
      chunks.push(chunk as Buffer);
    }
    const body = Buffer.concat(chunks);

    // Extract file from multipart body
    const boundary = '--' + boundaryMatch[1];
    const boundaryBuf = Buffer.from(boundary);
    const parts: { headers: string; data: Buffer }[] = [];
    let pos = 0;

    // Find each part between boundaries
    while (pos < body.length) {
      const start = body.indexOf(boundaryBuf, pos);
      if (start === -1) break;
      const afterBoundary = start + boundaryBuf.length;
      // Check for closing boundary (--)
      if (body[afterBoundary] === 0x2d && body[afterBoundary + 1] === 0x2d) break;
      // Skip \r\n after boundary
      const headerStart = afterBoundary + 2;
      const headerEnd = body.indexOf(Buffer.from('\r\n\r\n'), headerStart);
      if (headerEnd === -1) break;
      const headers = body.subarray(headerStart, headerEnd).toString();
      const dataStart = headerEnd + 4;
      const nextBoundary = body.indexOf(boundaryBuf, dataStart);
      // Data ends 2 bytes before next boundary (\r\n)
      const dataEnd = nextBoundary === -1 ? body.length : nextBoundary - 2;
      parts.push({ headers, data: body.subarray(dataStart, dataEnd) });
      pos = nextBoundary === -1 ? body.length : nextBoundary;
    }

    const filePart = parts.find((p) => p.headers.includes('name="file"'));
    if (!filePart || filePart.data.length === 0) {
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'No file uploaded');
    }

    // Determine extension from Content-Type or filename
    let ext = '.png';
    const filenameMatch = filePart.headers.match(/filename="(.+?)"/);
    if (filenameMatch) {
      const origExt = filenameMatch[1].match(/\.(png|jpg|jpeg|webp|gif)$/i);
      if (origExt) ext = origExt[0].toLowerCase();
    }
    const ctMatch = filePart.headers.match(/Content-Type:\s*image\/(png|jpeg|webp|gif)/i);
    if (ctMatch) {
      const map: Record<string, string> = {
        png: '.png',
        jpeg: '.jpg',
        webp: '.webp',
        gif: '.gif',
      };
      ext = map[ctMatch[1].toLowerCase()] ?? ext;
    }

    // Save to ~/.codeman/screenshots/
    if (!existsSync(SCREENSHOTS_DIR)) {
      mkdirSync(SCREENSHOTS_DIR, { recursive: true });
    }
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19);
    const filename = `screenshot_${timestamp}${ext}`;
    const filepath = join(SCREENSHOTS_DIR, filename);
    await fs.writeFile(filepath, filePart.data);

    return { path: filepath, filename };
  });

  app.get('/api/screenshots', async () => {
    warnScreenshotsDeprecated();
    if (!existsSync(SCREENSHOTS_DIR)) {
      return { files: [] };
    }
    const files = readdirSync(SCREENSHOTS_DIR)
      .filter((f) => /\.(png|jpg|jpeg|webp|gif)$/i.test(f))
      .sort()
      .reverse()
      .slice(0, 50)
      .map((name) => ({ name, path: join(SCREENSHOTS_DIR, name) }));
    return { files };
  });

  app.get('/api/screenshots/:name', async (req, reply) => {
    warnScreenshotsDeprecated();
    const { name } = req.params as { name: string };
    // Prevent path traversal
    if (name.includes('/') || name.includes('\\') || name.includes('..')) {
      reply.code(400);
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Invalid filename');
    }
    const filepath = join(SCREENSHOTS_DIR, name);
    if (!existsSync(filepath)) {
      reply.code(404);
      return createErrorResponse(ApiErrorCode.NOT_FOUND, 'Screenshot not found');
    }
    if (await leadsToServerLockFile(filepath)) {
      reply.code(400);
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Invalid filename');
    }
    const ext = name.match(/\.(png|jpg|jpeg|webp|gif)$/i)?.[1]?.toLowerCase() ?? 'png';
    const mimeMap: Record<string, string> = {
      png: 'image/png',
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      webp: 'image/webp',
      gif: 'image/gif',
    };
    reply.type(mimeMap[ext] ?? 'image/png');
    return fs.readFile(filepath);
  });
}
