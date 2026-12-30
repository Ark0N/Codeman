/**
 * @fileoverview Authentication and security middleware.
 *
 * Extracted from server.ts setupRoutes() — handles:
 * - HTTP Basic Auth with session cookies
 * - Rate limiting (per-IP failure tracking)
 * - Security headers (CSP, X-Frame-Options, HSTS)
 * - CORS (localhost only)
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { posix } from 'node:path';
import { StaleExpirationMap } from '../../utils/index.js';
import type { AuthSessionRecord } from '../ports/auth-port.js';
import { isAllowedRequestHost, isAllowedRequestOrigin, type HostPolicy } from '../network-auth-policy.js';
import {
  AUTH_SESSION_TTL_MS,
  MAX_AUTH_SESSIONS,
  AUTH_FAILURE_MAX,
  AUTH_IP_FAILURE_MAX,
  AUTH_FAILURE_WINDOW_MS,
} from '../../config/auth-config.js';
import { getHookSecret, HOOK_SECRET_HEADER } from '../../config/hook-secret.js';
import { isMultiUserMode } from '../../config/multiuser.js';
import {
  getTrustedProxyConfig,
  initTrustedProxySecret,
  resolveTrustedProxyUserHeader,
  takeTrustedProxyHeaders,
  type PresentedProxyHeaders,
  type TrustedProxyConfig,
} from '../../config/trusted-proxy.js';
import {
  findUser,
  isValidUsername,
  normalizeUsername,
  setPassword,
  touchLastLogin,
  verifyPassword,
} from '../../user-store.js';
import { webviewCapabilities } from '../../webview-capabilities.js';
import { capabilityFromHtmlViewPath, HTML_VIEW_PREFIX, htmlViewCapabilities } from '../../html-view-capabilities.js';
import { WEBVIEW_PROXY_PREFIX } from '../../config/webview-limits.js';
import {
  capabilityFromProxyPath,
  capabilityFromReferer,
  carriesAuthCredentials,
  isLostWebviewFrameNavigation,
  lostWebviewFramePage,
  LOST_FRAME_PAGE_CSP,
} from '../webview-proxy.js';
import { ApiErrorCode, createErrorResponse, type AuthUser, type UserRecord } from '../../types.js';

// Request-scoped identity (multi-user). Single-user leaves it undefined and the
// ownership helpers default to a synthetic admin (see route-helpers).
declare module 'fastify' {
  interface FastifyRequest {
    authUser?: AuthUser;
  }
}

// Auth session cookie name
export const AUTH_COOKIE_NAME = 'codeman_session';

/** State returned from registerAuthMiddleware for cleanup in server stop() */
interface AuthState {
  authSessions: StaleExpirationMap<string, AuthSessionRecord> | null;
  authFailures: StaleExpirationMap<string, number> | null;
  qrAuthFailures: StaleExpirationMap<string, number> | null;
  hookSecretFailures: StaleExpirationMap<string, number> | null;
  /** Per-username Basic-auth failure bucket (multi-user only). */
  userFailures: StaleExpirationMap<string, number> | null;
  /** Per-(username, client IP) Basic-auth failure bucket (multi-user only). */
  userIpFailures: StaleExpirationMap<string, number> | null;
  /** Wrong trusted-proxy secret presentations, per client IP (multi-user + proxy secret only). */
  proxySecretFailures: StaleExpirationMap<string, number> | null;
}

/** What the login check decided: continue to the route, or a reply was already sent. */
type AuthDecision = 'allow' | 'replied';

/** Rate-limit response for a client that exceeded the failure cap. */
function sendAuthRateLimit(reply: FastifyReply, failures: StaleExpirationMap<string, number>, key: string): void {
  const remainingMs = failures.getRemainingTtl(key) ?? AUTH_FAILURE_WINDOW_MS;
  const retryAfterSeconds = Math.max(1, Math.ceil(remainingMs / 1000));
  reply.header('Retry-After', String(retryAfterSeconds));
  reply.code(429).send('Too Many Requests — try again later');
}

function headerValues(value: string | string[] | undefined): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string');
  return [];
}

/**
 * Whether a 401 should include `WWW-Authenticate: Basic realm="Codeman"`.
 *
 * Suppresses the native Basic Auth dialog challenge on browser background requests
 * (fetch / EventSource / XHR) so an expired cookie does not trigger repeated browser
 * credential prompts. Top-level document navigations (`Sec-Fetch-Mode: navigate`) and
 * clients that send none of those headers (curl, the CLI) still receive the Basic
 * challenge. Node's own `fetch` sends `Sec-Fetch-Mode: cors`, so it does not.
 */
export function shouldSendBasicChallenge(req: Pick<FastifyRequest, 'headers'>): boolean {
  const secFetchModes = headerValues(req.headers['sec-fetch-mode']);
  if (
    secFetchModes.some((value) => {
      const mode = value.trim().toLowerCase();
      return mode !== '' && mode !== 'navigate';
    })
  ) {
    return false;
  }
  const xRequestedWith = headerValues(req.headers['x-requested-with']);
  if (xRequestedWith.some((value) => value.trim() !== '')) {
    return false;
  }
  const accepts = headerValues(req.headers.accept);
  if (accepts.some((value) => value.toLowerCase().includes('text/event-stream'))) {
    return false;
  }
  return true;
}

/** 401 with a Basic challenge for navigations/CLI clients, plain 401 for browser background calls. */
function challengeBasicAuth(req: FastifyRequest, reply: FastifyReply): void {
  if (shouldSendBasicChallenge(req)) {
    reply.header('WWW-Authenticate', 'Basic realm="Codeman"');
  }
  reply.code(401).send('Unauthorized');
}

/** Parse a `Basic base64(user:pass)` header into its parts, or null if malformed. */
function parseBasicAuth(header?: string): { username: string; password: string } | null {
  if (!header || !header.startsWith('Basic ')) return null;
  try {
    const decoded = Buffer.from(header.slice(6), 'base64').toString('utf-8');
    const idx = decoded.indexOf(':');
    if (idx < 0) return null;
    return { username: decoded.slice(0, idx), password: decoded.slice(idx + 1) };
  } catch {
    return null;
  }
}

/**
 * Key of the multi-user in-flight verify map: a SHA-256 digest of (client IP,
 * normalized username, password), so the plaintext password is never held as a key.
 * The JSON array keeps the three parts unambiguous for any strings (a NUL-joined
 * string is not, since a username may carry a NUL). Never logged or persisted, and
 * gone from the map once its verify settles.
 */
function verifyFlightKey(clientIp: string, normUser: string, password: string): string {
  return createHash('sha256')
    .update(JSON.stringify([clientIp, normUser, password]))
    .digest('hex');
}

/** What one Basic verify decided, shared by the request that ran it and every joiner. */
type BasicVerifyOutcome = { user: UserRecord } | { user: null; limited: boolean };

/**
 * The `/api/hook-event` + `/api/status-telemetry` localhost bypass, shared by the
 * single-user and multi-user auth hooks so the security-critical logic has ONE
 * source of truth. Returns:
 *  - 'bypass'   : loopback + valid hook secret; the caller should allow the request
 *  - 'rejected' : a reply was already sent (wrong secret rate-limited / 401)
 *  - 'continue' : not a hook request (or non-loopback); fall through to normal auth
 *
 * COD-91: the shared hook secret is required UNCONDITIONALLY on the loopback bypass
 * (a user's own loopback reverse proxy is indistinguishable from a real local hook).
 */
function checkHookSecretBypass(
  req: FastifyRequest,
  reply: FastifyReply,
  hookSecretFailures: StaleExpirationMap<string, number>
): 'bypass' | 'rejected' | 'continue' {
  if ((req.url === '/api/hook-event' || req.url === '/api/status-telemetry') && req.method === 'POST') {
    if (isLoopbackIp(req.ip)) {
      const presented = Buffer.from(req.headers[HOOK_SECRET_HEADER.toLowerCase()]?.toString() ?? '');
      const expected = Buffer.from(getHookSecret());
      if (presented.length === expected.length && timingSafeEqual(presented, expected)) {
        return 'bypass';
      }
      const hookIp = req.ip;
      const hookFailures = hookSecretFailures.get(hookIp) ?? 0;
      if (hookFailures >= AUTH_FAILURE_MAX) {
        sendAuthRateLimit(reply, hookSecretFailures, hookIp);
        return 'rejected';
      }
      hookSecretFailures.set(hookIp, hookFailures + 1);
      reply.code(401).send('Unauthorized: hook secret required');
      return 'rejected';
    }
    // Non-localhost hook requests fall through to normal auth
  }
  return 'continue';
}

/** Whether a socket address is loopback. The one test both secret-gated paths (hook, proxy) use. */
function isLoopbackIp(ip: string): boolean {
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

/**
 * The trusted-proxy headers each request presented, keyed by request. Filled by the first
 * auth hook (`registerTrustedProxyHeaderStrip`), which also deletes the headers from the
 * request; read by `checkTrustedProxyIdentity`. A WeakMap, so nothing outlives the request.
 */
const presentedProxyHeaders = new WeakMap<FastifyRequest, PresentedProxyHeaders>();

/** Minimum interval between `touchLastLogin` writes for proxy sign-ins, per user. */
const PROXY_LAST_LOGIN_INTERVAL_MS = 15 * 60 * 1000;

/**
 * Take the trusted-proxy headers off EVERY request before any other auth logic, route or
 * exemption (web-tab relay, HTML view, QR) can see them, in every auth mode. Registered
 * first in `registerAuthMiddleware`, i.e. right after the Host guard.
 */
function registerTrustedProxyHeaderStrip(app: FastifyInstance): void {
  const userHeader = resolveTrustedProxyUserHeader();
  app.addHook('onRequest', (req, _reply, done) => {
    presentedProxyHeaders.set(req, takeTrustedProxyHeaders(req.headers, userHeader, req.raw));
    done();
  });
}

/**
 * Trusted reverse-proxy identity (see src/config/trusted-proxy.ts). Returns:
 *  - 'continue'      : no proxy secret header; fall through to cookie / Basic auth
 *  - 'authenticated' : req.authUser is set from the proxy's username header
 *  - 'rejected'      : a reply was already sent
 *
 * Fails CLOSED once the secret header is present at all, even empty: a wrong secret or a
 * non-loopback source (401), or a missing username, one the user store's rule rejects,
 * or one with no enabled account (403, no challenge) is refused outright and never falls
 * through to the cookie or Basic paths, so a misconfigured proxy cannot silently degrade
 * into some other identity. A username header WITHOUT the secret header is ignored
 * (normal auth applies).
 *
 * The username is matched exactly, by the store's own rule (`normalizeUsername`, then
 * `isValidUsername`): no cutting at `@`, no character replacement. A duplicated header
 * arrives joined ("alice, bob") and fails that rule.
 *
 * The secret is compared BEFORE the failure bucket is consulted, like the hook secret:
 * a correct secret always passes, so local junk requests (which share 127.0.0.1 with
 * the proxy) cannot lock sign-in out. Only failures are counted and throttled, in their
 * own per-IP bucket, so a broken proxy cannot lock out the Basic or hook paths either.
 */
async function checkTrustedProxyIdentity(
  req: FastifyRequest,
  reply: FastifyReply,
  config: TrustedProxyConfig,
  proxySecretFailures: StaleExpirationMap<string, number>,
  lastLoginTouched: Map<string, number>
): Promise<'continue' | 'authenticated' | 'rejected'> {
  const presented = presentedProxyHeaders.get(req);
  if (!presented?.secretPresent) return 'continue';

  const clientIp = req.ip;
  const given = Buffer.from(presented.secret);
  const expected = Buffer.from(config.secret);
  const secretOk = isLoopbackIp(clientIp) && given.length === expected.length && timingSafeEqual(given, expected);
  if (!secretOk) {
    const failures = proxySecretFailures.get(clientIp) ?? 0;
    if (failures >= AUTH_FAILURE_MAX) {
      sendAuthRateLimit(reply, proxySecretFailures, clientIp);
      return 'rejected';
    }
    proxySecretFailures.set(clientIp, failures + 1);
    reply.code(401).send('Unauthorized: trusted proxy secret rejected');
    return 'rejected';
  }

  // The proxy vouched for the request, so none of the refusals below is a failed guess:
  // 403, no challenge, no bucket.
  const username = normalizeUsername(presented.user);
  if (!username) {
    reply.code(403).send('Forbidden: trusted proxy sent no username');
    return 'rejected';
  }
  let user: Awaited<ReturnType<typeof findUser>>;
  try {
    user = isValidUsername(username) ? await findUser(username) : undefined;
  } catch {
    reply.code(503).send('Service Unavailable: user store unreadable');
    return 'rejected';
  }
  if (!user || user.disabled) {
    reply.code(403).send('Forbidden: no enabled Codeman account for this user');
    return 'rejected';
  }
  // No mustChangePassword lockbox: the person did not sign in with a Codeman password,
  // so a pending one-time password has nothing to do with this request.
  req.authUser = { username: user.username, role: user.role, viaTrustedProxy: true };
  // Keep "last login" meaningful for proxy sign-ins, without a store write per request.
  const now = Date.now();
  if (now - (lastLoginTouched.get(user.username) ?? 0) >= PROXY_LAST_LOGIN_INTERVAL_MS) {
    lastLoginTouched.set(user.username, now);
    void touchLastLogin(user.username).catch(() => {});
  }
  return 'authenticated';
}

/**
 * Requests that a `mustChangePassword` user may still reach: the identity probe,
 * the password-change endpoint, and any non-API path (static assets / index.html,
 * so the browser can load the app and render the change-password modal).
 */
function isPasswordChangeExempt(req: FastifyRequest): boolean {
  const url = (req.url ?? '').split('?')[0];
  if (url === '/api/me' || url === '/api/me/password') return true;
  // Security: the WebSocket terminal (/ws/...) is a functional channel, not a static
  // asset, so it must NOT be exempt, or a locked user keeps a working terminal.
  if (url.startsWith('/ws/')) return false;
  return !url.startsWith('/api/');
}

/**
 * Whether this request carries a VALID web-tab proxy capability.
 *
 * Requests under `/webview/<cap>/` cannot authenticate the normal way. The iframe
 * rendering a dashboard is sandboxed without `allow-same-origin`, so it runs in an
 * opaque origin: every request it makes is cross-site, meaning the `SameSite=lax`
 * `codeman_session` cookie is never attached, and non-GET requests and WebSocket
 * upgrades arrive with `Origin: null`. Both the cookie check and the CSRF Origin
 * guard would therefore reject a perfectly legitimate dashboard asset load.
 *
 * The capability in the path is the credential instead: 192 bits of entropy, held
 * in memory only (a restart invalidates it), rolling TTL, bound to the user who
 * minted it through an already-authenticated `POST /api/webviews/:id/open`, and
 * granting nothing but "relay bytes to this one saved URL".
 *
 * The exemption is deliberately narrow: it requires the capability to RESOLVE, so
 * a bare `/webview/anything` reaches nothing, and a `/webviewfoo` path does not
 * match the prefix at all. The Host allowlist is NOT bypassed, so DNS-rebinding
 * protection still applies to these requests.
 */
function hasValidWebviewCapability(req: FastifyRequest, basePath = ''): boolean {
  // req.url is already base-stripped by the server's rewriteUrl, so the path form
  // needs no base; the Referer form below is browser-supplied and does.
  const url = (req.url ?? '').split('?')[0];

  const fromPath = capabilityFromProxyPath(url);
  if (fromPath) return webviewCapabilities.resolve(fromPath) !== undefined;

  // Referer form: a dashboard subresource requested with a ROOT-ABSOLUTE URL, which
  // lands on Codeman's root and is relayed by the 404 fallback. Without this the
  // asset would be rejected here, before the fallback ever runs.
  //
  // This is the only exemption decided by a header the request itself supplies, so
  // it is fenced in hard: safe methods only, and never for Codeman's own functional
  // surfaces. Without those fences a page could present a webview Referer and skip
  // auth on /api. It is not a privilege escalation even so, holding a live
  // capability already implies an authenticated `POST /api/webviews/:id/open`, but
  // the exemption should stay no wider than the problem it solves.
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  if (url.startsWith('/ws/') || url.startsWith('/q/')) return false;
  // Anything that resolves to a REAL Codeman route is refused, which is the fence
  // that keeps this from being an auth bypass. `/api/` used to be refused by prefix
  // instead, but dashboards legitimately serve assets from their own `/api/...`
  // namespace (`<img src="/api/hero?slug=x">`), and those requests were the one
  // class the 404 relay could never rescue. See matchesRegisteredRoute.
  if (matchesRegisteredRoute(req, url)) return false;

  const fromReferer = capabilityFromReferer(
    typeof req.headers.referer === 'string' ? req.headers.referer : undefined,
    basePath
  );
  return !!fromReferer && webviewCapabilities.resolve(fromReferer) !== undefined;
}

/**
 * Whether a request is a GET for a rendered HTML file (`/html-view/<cap>/...`) with
 * a live capability. Same reasoning as the web-tab proxy: the page is sandboxed into
 * an opaque origin, so its asset requests carry no session cookie. Read-only by
 * construction (safe methods only), and the Host allowlist still applies. OPTIONS
 * is the page's CORS preflight, which registerSecurityHeaders answers itself and
 * never hands to a route.
 */
function hasValidHtmlViewCapability(req: FastifyRequest): boolean {
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') return false;
  const cap = capabilityFromHtmlViewPath((req.url ?? '').split('?')[0]);
  return !!cap && htmlViewCapabilities.resolve(cap) !== undefined;
}

/**
 * A web-tab frame that navigated itself off the proxy prefix (see
 * isLostWebviewFrameNavigation). It cannot authenticate: opaque origin, no cookie,
 * no capability left in the URL. Answer with the static recovery page here, BEFORE
 * the credential checks, so the reload of a proxied dashboard neither shows a
 * login challenge inside the tab nor counts as a failed attempt against the
 * caller's IP — a dev server that full-reloads on every save would otherwise
 * rate-limit its own user out of Codeman. Fenced like the Referer exemption: a
 * path that resolves to a real route (/api, /q, a registered handler) is never
 * answered this way, so a genuine unauthenticated navigation still gets the 401.
 *
 * `/` is the one registered route that IS answered here, and only when the
 * request carries neither the session cookie nor an Authorization header. The
 * shim maps `/webview/<cap>/` to exactly `/`, so a dashboard that reloads on its
 * landing page (a Vite dev server on a config change) asks for Codeman's root
 * as an iframe navigation; answering that with the app shell put Codeman inside
 * its own web tab, and with a password it was a 401 in the frame. Nothing in
 * Codeman frames its own root and the sandboxed frame has no credentials, so the
 * credential-free form can only be that frame; a framed `/` WITH credentials is
 * still the shell. Property worth knowing: a non-browser client can set these
 * headers too, so an unauthenticated caller can tell a registered route (401)
 * from a non-route (200) and enumerate the route table. Accepted, because the
 * routes are public in docs/api-reference.md.
 *
 * @returns true when the reply was sent.
 */
function serveLostWebviewFrame(req: FastifyRequest, reply: FastifyReply): boolean {
  if (!isLostWebviewFrameNavigation(req)) return false;
  const url = (req.url ?? '').split('?')[0];
  if (url.startsWith('/api/') || url.startsWith('/ws/') || url.startsWith('/q/')) return false;
  if (url === '/') {
    if (carriesAuthCredentials(req.headers, AUTH_COOKIE_NAME)) return false;
  } else if (matchesRegisteredRoute(req, url)) {
    return false;
  }
  sendLostWebviewFramePage(reply);
  return true;
}

/**
 * The landing-page case of serveLostWebviewFrame, for the index route. Without
 * CODEMAN_PASSWORD no auth hook runs at all, so a lost frame's reload of `/`
 * reaches `GET /` directly and the route asks this before rendering the shell.
 * Under a password the hook has already answered a credential-free lost frame,
 * so here it only ever sees the credentialed form, which stays the shell.
 */
export function isLostWebviewRootFrame(req: FastifyRequest): boolean {
  if (!isLostWebviewFrameNavigation(req)) return false;
  if ((req.url ?? '').split('?')[0] !== '/') return false;
  return !carriesAuthCredentials(req.headers, AUTH_COOKIE_NAME);
}

/**
 * Which capability prefix a request falls under, judged the way a reverse proxy's path
 * matcher does: query dropped, percent-decoded once, dot segments and doubled slashes
 * resolved, case-insensitive. A proxy forwards everything it matches this way WITHOUT its
 * sign-in, so the refusal below must recognise every such spelling, not only the literal
 * one Codeman's own routes use. Any token shape counts: a malformed token is still a
 * request the proxy let through.
 *
 * `rawUrl` has been through `stripBasePath()`, which removes the mount prefix only in its
 * literal spelling, so under `basePath` a re-spelled prefix (`/CODEMAN/webview/x`,
 * `/%63odeman/...`, `//codeman/...`, `/x/../codeman/...`) is still in front. So the
 * normalised path is judged as it is first, and only when that is no capability path and
 * it starts with the lower-cased base path, once more with the base path removed once.
 * Either match counts. As it is comes first because the literal prefix may already be
 * gone: under a mount named `/webview`, `/webview/webview/x` arrives as `/webview/x`, and
 * removing the base again would lose the capability prefix itself.
 */
export function capabilityPrefixOf(rawUrl: string, basePath = ''): 'webview' | 'html-view' | null {
  let path = rawUrl.split('?')[0];
  try {
    path = decodeURIComponent(path);
  } catch {
    // Malformed escape: judge the raw path.
  }
  // Fold U+0130 (capital I with dot above) to a plain "i" first: Go's lowercasing, which
  // Caddy's matcher uses, does that, while toLowerCase() yields "i" + U+0307 and would miss
  // the prefix. Written as an escape so Unicode normalisation can't split it.
  path = posix
    .normalize(path)
    .replace(/\u0130/g, 'i')
    .toLowerCase();
  const asIs = capabilityPrefixOfNormalised(path);
  if (asIs) return asIs;
  const base = basePath.toLowerCase();
  return base && path.startsWith(`${base}/`) ? capabilityPrefixOfNormalised(path.slice(base.length)) : null;
}

function capabilityPrefixOfNormalised(path: string): 'webview' | 'html-view' | null {
  if (path.startsWith(`${WEBVIEW_PROXY_PREFIX}/`)) return 'webview';
  if (path.startsWith(`${HTML_VIEW_PREFIX}/`)) return 'html-view';
  return null;
}

/**
 * A request under a capability prefix (`/webview/...`, `/html-view/...`, judged by
 * `capabilityPrefixOf`) that the capability exemptions above did NOT let through: no live
 * capability, whatever the token looks like (or a method the exemption never covers).
 * Refused here with what the route answers an authenticated caller for an unknown
 * capability (403 for a web tab, 404 for an HTML view), WITHOUT a Basic challenge and
 * WITHOUT counting a failure.
 *
 * Only used when trusted-proxy sign-in is configured. There, these paths reach Codeman
 * WITHOUT the proxy's own sign-in (their sandboxed frames carry no credentials, so the
 * proxy has to let them through; see the trusted-proxy docs). Falling through to the
 * credential checks would expose the password check and a `WWW-Authenticate` prompt to
 * anyone who can reach the proxy, and let anonymous requests fill the per-IP failure
 * bucket, which behind the proxy is always 127.0.0.1, locking out Basic sign-in from
 * loopback. Without a proxy, these paths keep the normal 401 challenge.
 *
 * @returns true when the reply was sent.
 */
function serveRefusedCapabilityPath(req: FastifyRequest, reply: FastifyReply, basePath = ''): boolean {
  const kind = capabilityPrefixOf(req.url ?? '', basePath);
  if (kind === 'webview') {
    reply.code(403).type('text/plain').send('Forbidden: unknown or expired webview capability');
    return true;
  }
  if (kind === 'html-view') {
    reply.code(404).header('Content-Type', 'text/plain; charset=utf-8').send('Not found');
    return true;
  }
  return false;
}

/** Send the static recovery page (lostWebviewFramePage) with its own CSP, uncached. */
export function sendLostWebviewFramePage(reply: FastifyReply): FastifyReply {
  reply.header('content-security-policy', LOST_FRAME_PAGE_CSP);
  reply.header('cache-control', 'no-store');
  return reply.type('text/html; charset=utf-8').send(lostWebviewFramePage());
}

/**
 * Whether `url` resolves to a route Codeman actually registered.
 *
 * `hasRoute()` is the wrong tool: it matches the registered PATTERN literally, so
 * `/api/sessions/abc` reports false against a registered `/api/sessions/:id` and
 * would hand out an exemption on a live API route. `findRoute()` performs the real
 * radix-tree lookup and fills in `params`, which is what this needs.
 *
 * The one complication is `@fastify/static`, mounted at `/`, which registers a
 * root-level catch-all that matches EVERY path. A match on that means "no real
 * route, this is heading for the 404 handler", and it is distinguishable because a
 * root catch-all is the only route whose `*` param comes back equal to the entire
 * request path. `test/webview-auth-exemption.test.ts` pins both halves of that.
 *
 * Fails CLOSED: anything unexpected counts as a real route, which merely denies the
 * exemption and restores the previous behavior.
 */
function matchesRegisteredRoute(req: FastifyRequest, url: string): boolean {
  try {
    const found = req.server.findRoute({ method: req.method as 'GET' | 'HEAD', url });
    if (!found) return false;
    const params = found.params ?? {};
    const keys = Object.keys(params);
    const isRootCatchAll = keys.length === 1 && keys[0] === '*' && `/${params['*']}` === url;
    return !isRootCatchAll;
  } catch {
    return true;
  }
}

/**
 * Register HTTP Basic Auth middleware with session cookies and rate limiting.
 * Only active when CODEMAN_PASSWORD is set.
 *
 * The `/api/hook-event` + `/api/status-telemetry` localhost bypass requires the
 * shared hook secret unconditionally (COD-91) — see the onRequest hook below.
 *
 * @returns AuthState for lifecycle management (dispose on server stop)
 */
export function registerAuthMiddleware(app: FastifyInstance, https: boolean, basePath = ''): AuthState {
  const state: AuthState = {
    authSessions: null,
    authFailures: null,
    qrAuthFailures: null,
    hookSecretFailures: null,
    userFailures: null,
    userIpFailures: null,
    proxySecretFailures: null,
  };

  // Always declare req.authUser so downstream reads are safe (single-user leaves it
  // undefined; the ownership helpers then default to a synthetic admin).
  if (!app.hasRequestDecorator('authUser')) app.decorateRequest('authUser', undefined);

  // First, in every auth mode: take the trusted-proxy headers off the request, so no
  // later hook, exemption or route (e.g. the web-tab relay) can forward the secret.
  registerTrustedProxyHeaderStrip(app);
  initTrustedProxySecret();

  const multiUser = isMultiUserMode();
  const authPassword = process.env.CODEMAN_PASSWORD;

  // No auth at all: single-user with no password (byte-identical to legacy). In
  // multi-user mode auth is ALWAYS active (users authenticate individually), even
  // without CODEMAN_PASSWORD.
  if (!multiUser && !authPassword) return state;

  // Session token store — active sessions extend TTL on access
  state.authSessions = new StaleExpirationMap<string, AuthSessionRecord>({
    ttlMs: AUTH_SESSION_TTL_MS,
    refreshOnGet: true,
  });

  // Failure counter per IP — decay naturally after 15 minutes
  state.authFailures = new StaleExpirationMap<string, number>({
    ttlMs: AUTH_FAILURE_WINDOW_MS,
    refreshOnGet: false,
  });

  // Separate QR auth failure counter — independent from Basic Auth failures
  state.qrAuthFailures = new StaleExpirationMap<string, number>({
    ttlMs: AUTH_FAILURE_WINDOW_MS,
    refreshOnGet: false,
  });

  // Separate hook-secret failure counter (COD-54). MUST NOT share authFailures:
  // legacy (pre-secret) hook configs fire constantly from 127.0.0.1, and counting
  // their 401s against the shared bucket would fill it for loopback: every wrong or
  // malformed login from there would get a 429 (and in multi-user mode a correct
  // password too, once the pre-verify gate is full), locking out the Basic-Auth login
  // path and, through a tunnel, every client, since tunneled traffic also arrives as
  // 127.0.0.1. A request with no Authorization header is never counted or refused.
  state.hookSecretFailures = new StaleExpirationMap<string, number>({
    ttlMs: AUTH_FAILURE_WINDOW_MS,
    refreshOnGet: false,
  });

  const authSessions = state.authSessions;
  const authFailures = state.authFailures;
  const hookSecretFailures = state.hookSecretFailures;

  if (multiUser) {
    // Per-username failure bucket: failed guesses against one account answer 429
    // from any IP once it fills, and one user behind a NAT can't lock out everyone
    // else. Checked after the verify, so it never denies a correct password.
    state.userFailures = new StaleExpirationMap<string, number>({
      ttlMs: AUTH_FAILURE_WINDOW_MS,
      refreshOnGet: false,
    });
    // Per-(username, IP) failure bucket: checked BEFORE the verify, so it is what
    // caps verified guesses against one account from one source. Keyed on the pair,
    // so other IPs can't lock the account out and two users behind one shared IP
    // don't lock each other out. Same decay as the other buckets: it holds one key
    // per (IP, username) pair whose verify failed or is still in flight, swept by
    // the same TTL, so like them it grows only with scrypt verifies.
    state.userIpFailures = new StaleExpirationMap<string, number>({
      ttlMs: AUTH_FAILURE_WINDOW_MS,
      refreshOnGet: false,
    });
    // Trusted reverse-proxy identity (opt-in). Its own failure bucket, like the hook
    // secret's, so wrong proxy secrets never count against the Basic login path.
    const trustedProxy = getTrustedProxyConfig(true);
    if (trustedProxy) {
      state.proxySecretFailures = new StaleExpirationMap<string, number>({
        ttlMs: AUTH_FAILURE_WINDOW_MS,
        refreshOnGet: false,
      });
    }
    registerMultiUserAuthHook(
      app,
      https,
      authSessions,
      authFailures,
      hookSecretFailures,
      state.userFailures,
      state.userIpFailures,
      basePath,
      trustedProxy && state.proxySecretFailures
        ? { config: trustedProxy, failures: state.proxySecretFailures, lastLoginTouched: new Map<string, number>() }
        : null
    );
    return state;
  }

  // ── Single-user Basic Auth (unchanged behavior; CODEMAN_PASSWORD required) ──
  const authUsername = process.env.CODEMAN_USERNAME || 'admin';
  const expectedHeader = 'Basic ' + Buffer.from(`${authUsername}:${authPassword}`).toString('base64');

  app.addHook('onRequest', (req, reply, done) => {
    const bypass = checkHookSecretBypass(req, reply, hookSecretFailures);
    if (bypass === 'bypass') {
      done();
      return;
    }
    if (bypass === 'rejected') return;

    // QR auth path — handled by the route itself (token validation + rate limiting)
    if (req.url?.startsWith('/q/')) {
      done();
      return;
    }

    // Web-tab proxy, authenticated by the capability in the path, not the cookie.
    if (hasValidWebviewCapability(req, basePath)) {
      done();
      return;
    }
    // Rendered HTML file, likewise authenticated by its capability.
    if (hasValidHtmlViewCapability(req)) {
      done();
      return;
    }
    // A web-tab frame that lost its prefix: hand it back to its tab, no credentials involved.
    if (serveLostWebviewFrame(req, reply)) return;

    const clientIp = req.ip;

    // Check session cookie first (avoids re-sending credentials on every request)
    // Use get() instead of has() so refreshOnGet extends the TTL on active sessions
    const sessionToken = req.cookies[AUTH_COOKIE_NAME];
    if (sessionToken && authSessions.get(sessionToken) !== undefined) {
      // Sliding cookie: re-issue on every authenticated request so the browser
      // cookie lifetime tracks the server-side sliding TTL (refreshOnGet above).
      reply.setCookie(AUTH_COOKIE_NAME, sessionToken, {
        httpOnly: true,
        secure: https,
        sameSite: 'lax',
        maxAge: AUTH_SESSION_TTL_MS / 1000, // seconds
        path: '/',
      });
      done();
      return;
    }

    // Check Basic Auth header (timing-safe comparison to prevent side-channel attacks)
    const auth = req.headers.authorization;
    const authBuf = Buffer.from(auth ?? '');
    const expectedBuf = Buffer.from(expectedHeader);
    if (authBuf.length === expectedBuf.length && timingSafeEqual(authBuf, expectedBuf)) {
      // Issue session token cookie so browser doesn't need to re-send credentials
      const token = randomBytes(32).toString('hex');

      // Evict oldest if at capacity (prevent unbounded growth)
      if (authSessions.size >= MAX_AUTH_SESSIONS) {
        const oldestKey = authSessions.keys().next().value;
        if (oldestKey !== undefined) authSessions.delete(oldestKey);
      }

      authSessions.set(token, {
        ip: clientIp,
        ua: req.headers['user-agent'] ?? '',
        createdAt: Date.now(),
        method: 'basic',
      });

      // Reset failure count on successful auth
      authFailures.delete(clientIp);

      reply.setCookie(AUTH_COOKIE_NAME, token, {
        httpOnly: true,
        secure: https,
        sameSite: 'lax',
        maxAge: AUTH_SESSION_TTL_MS / 1000, // seconds
        path: '/',
      });
      done();
      return;
    }

    // No credentials at all is not a guess: challenge it without counting or limiting.
    // Counting it locked users out after every server restart (cookie sessions live in
    // memory): an open tab's background requests carry only the dead cookie, ten of them
    // filled the bucket within seconds, and the 429 that followed never re-prompted the
    // browser for a password, so reloading could not recover until the window expired.
    if (!auth) {
      challengeBasicAuth(req, reply);
      return;
    }

    // Rate limit only requests that failed to authenticate on this attempt.
    const failures = authFailures.get(clientIp) ?? 0;
    if (failures >= AUTH_FAILURE_MAX) {
      sendAuthRateLimit(reply, authFailures, clientIp);
      return;
    }

    // Auth failed — track failure count
    authFailures.set(clientIp, failures + 1);

    challengeBasicAuth(req, reply);
  });

  return state;
}

/**
 * Multi-user auth hook: a callback hook around an async check (password verification
 * runs scrypt), never an async hook itself; see the note at its `addHook`. Verifies
 * `username:password` against the user store, mints an identity-carrying cookie,
 * decorates `req.authUser`, enforces the per-IP, per-(username, IP) and per-username
 * rate limits, and the `mustChangePassword` lockbox. Identical logins in flight at once
 * share one verify. The single-user hook above is left untouched.
 */
function registerMultiUserAuthHook(
  app: FastifyInstance,
  https: boolean,
  authSessions: StaleExpirationMap<string, AuthSessionRecord>,
  authFailures: StaleExpirationMap<string, number>,
  hookSecretFailures: StaleExpirationMap<string, number>,
  userFailures: StaleExpirationMap<string, number>,
  userIpFailures: StaleExpirationMap<string, number>,
  basePath = '',
  trustedProxy: {
    config: TrustedProxyConfig;
    failures: StaleExpirationMap<string, number>;
    lastLoginTouched: Map<string, number>;
  } | null = null
): void {
  const setSessionCookie = (reply: FastifyReply, token: string) =>
    reply.setCookie(AUTH_COOKIE_NAME, token, {
      httpOnly: true,
      secure: https,
      sameSite: 'lax',
      maxAge: AUTH_SESSION_TTL_MS / 1000,
      path: '/',
    });

  // Evict the oldest cookie session of the SAME user first (so one user logging in
  // 100 times cannot flush everyone else's sessions), falling back to global-oldest.
  const evictForCapacity = (username: string) => {
    let userKey: string | undefined;
    let userTs = Infinity;
    let globalKey: string | undefined;
    let globalTs = Infinity;
    for (const [k, v] of authSessions) {
      if (v.createdAt < globalTs) {
        globalTs = v.createdAt;
        globalKey = k;
      }
      if (v.username === username && v.createdAt < userTs) {
        userTs = v.createdAt;
        userKey = k;
      }
    }
    const key = userKey ?? globalKey;
    if (key !== undefined) authSessions.delete(key);
  };

  const enforcePasswordChange = (req: FastifyRequest, reply: FastifyReply, mustChange: boolean): boolean => {
    if (mustChange && !isPasswordChangeExempt(req)) {
      reply.code(403).send(createErrorResponse(ApiErrorCode.PASSWORD_CHANGE_REQUIRED));
      return true;
    }
    return false;
  };

  // Basic verifies in flight, by verifyFlightKey(). A request whose identical
  // credentials from the same IP are already being verified awaits that verify
  // instead of starting its own. Each entry is removed when its verify settles, so the
  // map never holds more than the distinct verifies in flight.
  const verifiesInFlight = new Map<string, Promise<BasicVerifyOutcome>>();

  // The verify plus its once-only side effects, run by the first request for a key.
  // A success clears the three buckets and records the login; a failure is counted
  // here once (the per-IP and pair buckets already hold it: the caller reserved them).
  const verifyOnce = async (
    username: string,
    password: string,
    normUser: string,
    clientIp: string,
    pairKey: string
  ): Promise<BasicVerifyOutcome> => {
    const result = await verifyPassword(username, password);
    if (result) {
      const { user, needsRehash: rehash } = result;
      if (rehash) void setPassword(user.username, password).catch(() => {});
      void touchLastLogin(user.username).catch(() => {});
      authFailures.delete(clientIp);
      userFailures.delete(normUser);
      userIpFailures.delete(pairKey);
      return { user };
    }
    // Failed guess: only the per-username bucket counts it here. Once that bucket
    // reaches the cap, further FAILED attempts get 429 from any IP, but this path is
    // only reached on a wrong password, so it can never deny a correct one. Its count
    // is re-read after the await, so concurrent failures against one account each add one.
    const uFail = (userFailures.get(normUser) ?? 0) + 1;
    userFailures.set(normUser, uFail);
    return { user: null, limited: uFail >= AUTH_FAILURE_MAX };
  };

  // Answer one request from a shared outcome. Every successful request, joiners
  // included, gets its own cookie session under the usual capacity rules.
  const sendBasicOutcome = (
    req: FastifyRequest,
    reply: FastifyReply,
    outcome: BasicVerifyOutcome,
    normUser: string
  ): AuthDecision => {
    if (outcome.user) {
      const { user } = outcome;
      const token = randomBytes(32).toString('hex');
      if (authSessions.size >= MAX_AUTH_SESSIONS) evictForCapacity(user.username);
      authSessions.set(token, {
        ip: req.ip,
        ua: req.headers['user-agent'] ?? '',
        createdAt: Date.now(),
        method: 'basic',
        username: user.username,
        role: user.role,
        mustChangePassword: !!user.mustChangePassword,
      });
      req.authUser = { username: user.username, role: user.role };
      setSessionCookie(reply, token);
      return enforcePasswordChange(req, reply, !!user.mustChangePassword) ? 'replied' : 'allow';
    }
    if (outcome.limited) {
      sendAuthRateLimit(reply, userFailures, normUser);
      return 'replied';
    }
    challengeBasicAuth(req, reply);
    return 'replied';
  };

  const authenticate = async (req: FastifyRequest, reply: FastifyReply): Promise<AuthDecision> => {
    const bypass = checkHookSecretBypass(req, reply, hookSecretFailures);
    if (bypass === 'bypass') return 'allow';
    if (bypass === 'rejected') return 'replied';

    // QR redemption path — handled by the route itself.
    if (req.url?.startsWith('/q/')) return 'allow';

    // Web-tab proxy, authenticated by the capability in the path, not the cookie.
    // `req.authUser` stays undefined here on purpose: the proxy handler enforces
    // ownership against the identity BOUND TO THE CAPABILITY, which is stricter
    // than re-deriving it from a request that carries no credentials.
    if (hasValidWebviewCapability(req, basePath)) return 'allow';
    // Rendered HTML file, likewise authenticated by its capability.
    if (hasValidHtmlViewCapability(req)) return 'allow';
    // A web-tab frame that lost its prefix: hand it back to its tab, no credentials involved.
    if (serveLostWebviewFrame(req, reply)) return 'replied';
    // Behind an authenticating proxy, capability paths reach Codeman without the proxy's
    // sign-in: refuse a non-exempt one with the route's own answer, no challenge, no count.
    if (trustedProxy && serveRefusedCapabilityPath(req, reply, basePath)) return 'replied';

    // 0. Trusted reverse-proxy identity, checked BEFORE the cookie: when the proxy
    // vouches for a person on this request, that is authoritative, and a stale cookie
    // from an earlier Basic login in the same browser must not override it. No cookie
    // is minted: the proxy presents the identity on every new request and WebSocket
    // upgrade. A stream that is already open is not re-checked.
    if (trustedProxy) {
      const proxied = await checkTrustedProxyIdentity(
        req,
        reply,
        trustedProxy.config,
        trustedProxy.failures,
        trustedProxy.lastLoginTouched
      );
      if (proxied === 'authenticated') return 'allow';
      if (proxied === 'rejected') return 'replied';
    }

    const clientIp = req.ip;

    // 1. Cookie session (carries identity + mustChangePassword snapshot).
    const sessionToken = req.cookies[AUTH_COOKIE_NAME];
    const record = sessionToken ? authSessions.get(sessionToken) : undefined;
    if (record && record.username) {
      // Security: re-validate the cookie identity against the store on every request so
      // an out-of-band mutation the in-memory map can't see (the `codeman users` CLI,
      // a separate process, deleting/disabling/demoting a user) takes effect promptly
      // instead of riding the 24h cookie. findUser is cached ~1s, so this is cheap.
      let live: Awaited<ReturnType<typeof findUser>>;
      try {
        live = await findUser(record.username);
      } catch {
        // The store is transiently unreadable/corrupt (readUsers throws on a non-ENOENT
        // read, #23). Fall back to the cookie's snapshot for THIS request rather than
        // 500-ing an already-authenticated client (pre-#24 behaviour); a persistently
        // corrupt store still fails all WRITES loudly at the mutator/bootstrap layer.
        req.authUser = { username: record.username, role: record.role ?? 'user' };
        setSessionCookie(reply, sessionToken!);
        return enforcePasswordChange(req, reply, !!record.mustChangePassword) ? 'replied' : 'allow';
      }
      if (!live || live.disabled) {
        authSessions.delete(sessionToken!);
        reply.clearCookie(AUTH_COOKIE_NAME, { path: '/' });
        reply.code(401).send('Unauthorized');
        return 'replied';
      }
      // Trust the LIVE role/mustChangePassword, not the (possibly stale) cookie snapshot
      // (also defends #9/#13: a CLI demotion is reflected without a revoke).
      req.authUser = { username: live.username, role: live.role };
      setSessionCookie(reply, sessionToken!); // sliding re-issue
      return enforcePasswordChange(req, reply, !!live.mustChangePassword) ? 'replied' : 'allow';
    }

    // 2. Basic Auth against the user store (scrypt verify). Three failure buckets:
    //  - per IP (AUTH_IP_FAILURE_MAX), checked first: bounds scrypt CPU cost from one
    //    source. It refuses even a correct password, so it is wider than
    //    AUTH_FAILURE_MAX: behind a shared egress IP (NAT, a tunnel) a narrow cap
    //    would let a few wrong guesses lock everyone out.
    //  - per (username, IP) (AUTH_FAILURE_MAX), checked BEFORE the verify: caps
    //    verified guesses against one account from one source. Only that IP is
    //    refused for that account; the same account from another IP still logs in.
    //  - per username (AUTH_FAILURE_MAX), checked AFTER the verify; see below.
    // Neither pre-verify refusal is counted, since nothing was verified (and counting
    // a locked pair's retries would fill the shared per-IP bucket for everyone).
    // A request that passes both gates RESERVES its slot in both buckets before the
    // scrypt await, as if it had already failed. Counting only after the verify let a
    // concurrent burst pass the gates on the same stale read: 29 wrong guesses plus the
    // right password, all in flight at once from one IP, logged in. A success deletes
    // the reservation with the rest of the buckets; a failure is not counted again.
    // A request whose IDENTICAL credentials from the same IP are already being verified
    // joins that verify instead: it skips both gates, takes no slot, runs no scrypt and
    // gets the same outcome, since it adds no guess and no CPU. Reserving for each of
    // them refused a correct password with the slots that password itself had filled,
    // which is every reload after a restart: cookie sessions live in memory, so the
    // browser replays its cached Basic header on many parallel requests at once. A
    // request with no verify in flight for its credentials is gated as normal.
    //
    // No Authorization header at all is not a guess and runs no scrypt: challenge it
    // before the gates, without counting. Counting it let an open tab's background
    // requests after a restart (cookie sessions live in memory) fill the per-IP bucket,
    // which then refused even the correct password, and a 429 never re-prompts a browser.
    if (!req.headers.authorization) {
      challengeBasicAuth(req, reply);
      return 'replied';
    }
    const creds = parseBasicAuth(req.headers.authorization);
    const normUser = creds ? creds.username.trim().toLowerCase() : '';
    const flightKey = creds ? verifyFlightKey(clientIp, normUser, creds.password) : '';
    const shared = creds ? verifiesInFlight.get(flightKey) : undefined;
    if (shared) {
      return sendBasicOutcome(req, reply, await shared, normUser);
    }
    const ipFail = authFailures.get(clientIp) ?? 0;
    if (ipFail >= AUTH_IP_FAILURE_MAX) {
      sendAuthRateLimit(reply, authFailures, clientIp);
      return 'replied';
    }
    if (creds) {
      // IPs never contain a newline, so this key is unambiguous for any username.
      const pairKey = `${clientIp}\n${normUser}`;
      const pairFail = userIpFailures.get(pairKey) ?? 0;
      if (pairFail >= AUTH_FAILURE_MAX) {
        sendAuthRateLimit(reply, userIpFailures, pairKey);
        return 'replied';
      }
      // Reserve both slots and publish this verify for joiners, from the values the
      // gates just read. Correct only while nothing between those reads and these
      // writes awaits: keep it that way.
      authFailures.set(clientIp, ipFail + 1);
      userIpFailures.set(pairKey, pairFail + 1);
      // Security: the per-username bucket is consulted only AFTER the verify, and only
      // FAILED attempts are throttled by it. Consulting it before verifying let
      // throwaway IPs lock out a known account (incl. admin) even with the correct
      // password. A correct password that passes the two gates above always wins and
      // self-heals the per-IP, per-username and this pair's buckets.
      const verify = verifyOnce(creds.username, creds.password, normUser, clientIp, pairKey);
      verifiesInFlight.set(flightKey, verify);
      let outcome: BasicVerifyOutcome;
      try {
        outcome = await verify;
      } finally {
        verifiesInFlight.delete(flightKey);
      }
      return sendBasicOutcome(req, reply, outcome, normUser);
    }

    // A malformed Authorization header: count against the per-IP bucket and challenge.
    authFailures.set(clientIp, ipFail + 1);
    challengeBasicAuth(req, reply);
    return 'replied';
  };

  // Callback hook on purpose, matching single-user auth: after an async onRequest
  // hook resolves, Fastify continues to the route unless reply.sent is already true.
  // If any async onSend hook yields before the reply finishes, a refused request still
  // reaches preHandler and the route handler. Calling done() only on 'allow' stops
  // every refusal path deterministically. Fastify reads done(undefined) as "continue",
  // so a rejection without a value gets an Error of its own.
  app.addHook('onRequest', (req, reply, done) => {
    authenticate(req, reply).then(
      (decision) => {
        if (decision === 'allow') done();
      },
      (err) => done(err || new Error('Authentication check failed'))
    );
  });
}

/** Methods that don't change server state and so skip the cross-site Origin check. */
const SAFE_HTTP_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Register the anti-DNS-rebinding Host allowlist + cross-site (CSRF) Origin guard.
 *
 * This protects the API even on the default no-password install, where there is no
 * cookie/credential to gate on. It must be registered BEFORE the auth middleware so
 * forged cross-site or DNS-rebound requests are rejected up front. `getPolicy` is
 * evaluated per request so a tunnel started at runtime is reflected immediately.
 *
 * - Every request: the `Host` header must be in the allowlist (blocks DNS rebinding,
 *   where a custom domain is rebound to 127.0.0.1 but still sends its own name).
 * - State-changing methods: the `Origin` (when the client sends one — i.e. a browser)
 *   must be same-site (blocks cross-site CSRF, including the text/plain simple-request
 *   trick). Non-browser clients (curl, Claude Code hooks) omit Origin and pass.
 *
 * WebSocket upgrades are validated separately in the ws route handler.
 */
export function registerHostGuard(app: FastifyInstance, getPolicy: () => HostPolicy, basePath = ''): void {
  app.addHook('onRequest', (req, reply, done) => {
    const policy = getPolicy();
    if (!isAllowedRequestHost(req.headers.host, policy)) {
      reply.code(403).send('Forbidden: host not allowed');
      return;
    }
    // The Host allowlist above is NEVER bypassed. The Origin (CSRF) check is,
    // but only for a request carrying a valid web-tab capability: a sandboxed
    // dashboard is opaque-origin, so its form posts and uploads arrive with
    // `Origin: null`, which this guard rejects by design. The capability is the
    // credential in that case, and it is unguessable, see
    // hasValidWebviewCapability.
    if (
      !SAFE_HTTP_METHODS.has(req.method) &&
      !isAllowedRequestOrigin(req.headers.origin, policy) &&
      !hasValidWebviewCapability(req, basePath)
    ) {
      reply.code(403).send('Forbidden: cross-site request blocked');
      return;
    }
    done();
  });
}

/**
 * Register security headers and CORS middleware on every response.
 */
export function registerSecurityHeaders(app: FastifyInstance, https: boolean, basePath = ''): void {
  // Gesture-control overlay (opt-in via CODEMAN_GESTURE=1) runs MediaPipe, which
  // needs WebAssembly eval (script-src) and blob workers (worker-src). Its wasm
  // runtime + model are self-hosted under /gesture/ (same-origin, covered by
  // 'self'), so no CDN connect-src entries are needed. OFF by default so the
  // production CSP is byte-for-byte unchanged.
  const gesture = process.env.CODEMAN_GESTURE === '1';
  const scriptSrc =
    "script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net" + (gesture ? " 'wasm-unsafe-eval'" : '');
  const connectSrc = "connect-src 'self' wss://api.deepgram.com";
  // blob: workers are needed unconditionally: terminal-ui's _safeYield tick
  // worker (throttling escape) is created from a Blob URL. Without this, every
  // page load logs a CSP violation and the worker leg of _safeYield is dead.
  // Risk is minimal — only same-origin scripts (already governed by script-src)
  // can construct blob workers.
  const workerSrc = "; worker-src 'self' blob:";
  const csp =
    `default-src 'self'; ${scriptSrc}; style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net; ` +
    `img-src 'self' data: blob:; ${connectSrc}; font-src 'self' https://cdn.jsdelivr.net; frame-ancestors 'self'${workerSrc}`;

  app.addHook('onRequest', (req, reply, done) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'SAMEORIGIN');
    reply.header('Content-Security-Policy', csp);
    if (https) {
      reply.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }

    // CORS: restrict to same-origin (localhost) only
    const origin = req.headers.origin;
    if (origin) {
      try {
        const url = new URL(origin);
        if (url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '::1') {
          reply.header('Access-Control-Allow-Origin', origin);
          reply.header('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
          reply.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
          reply.header('Access-Control-Max-Age', '86400');
        }
      } catch {
        // Invalid origin header — do not set CORS headers
      }
    }

    // Handle CORS preflight.
    //
    // EXCEPT for the web-tab proxy, which must answer its own preflight. A
    // sandboxed dashboard iframe is opaque-origin, so it sends `Origin: null`;
    // the CORS block above only emits headers for localhost origins, so a bare
    // 204 from here carries no `Access-Control-Allow-Origin` and the browser
    // rejects the preflight. Every dashboard fetch then fails with an opaque
    // net::ERR_FAILED while the page itself renders fine (script/css/img loads
    // are not CORS-checked). Falling through lets the proxy route reply with the
    // right headers.
    if (req.method === 'OPTIONS' && !hasValidWebviewCapability(req, basePath)) {
      // A rendered HTML page (`/html-view/<cap>/...`) is opaque-origin for the same
      // reason, so a fetch() of its own `data.json` with a non-safelisted header
      // preflights with `Origin: null`. Answer it here, read-only: the route serves
      // GET and HEAD only, and no credentials are involved (`*` is valid for both).
      if (hasValidHtmlViewCapability(req)) {
        reply.header('Access-Control-Allow-Origin', '*');
        reply.header('Access-Control-Allow-Methods', 'GET, HEAD');
        reply.header('Access-Control-Allow-Headers', '*');
        reply.header('Access-Control-Max-Age', '600');
      }
      reply.code(204).send();
      done();
      return;
    }

    done();
  });
}
