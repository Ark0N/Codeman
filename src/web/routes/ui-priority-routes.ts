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
