/**
 * @fileoverview UI priority routes (opt-in Device priority, src/web/ui-priority.ts).
 *
 * GET  /api/ui-priority       — the caller's `{ bootId, rev, holder, enabled }` state.
 * POST /api/ui-priority/claim — strict `{ tabId, label, viewport, ifFree? }`; answers `{ claimed, state }`.
 *
 * Both are scoped to the authenticated username and have `/api/v1` aliases. While the setting is
 * off a claim answers `claimed: false` without changing anything. There is no release endpoint:
 * the lease frees after its grace period once the holder's last connection closes.
 */
import type { FastifyInstance } from 'fastify';
import type { SessionPort } from '../ports/session-port.js';
import { getAuthUser, parseBody } from '../route-helpers.js';
import { UiPriorityClaimSchema } from '../schemas.js';

export function registerUiPriorityRoutes(app: FastifyInstance, ctx: Pick<SessionPort, 'uiPriority'>): void {
  app.get('/api/ui-priority', async (req) => ({
    success: true,
    data: ctx.uiPriority.state(getAuthUser(req).username),
  }));
  app.post('/api/ui-priority/claim', async (req) => ({
    success: true,
    data: ctx.uiPriority.claim(getAuthUser(req).username, parseBody(UiPriorityClaimSchema, req.body)),
  }));
}
