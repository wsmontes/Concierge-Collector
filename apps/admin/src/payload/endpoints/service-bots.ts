import type { Endpoint, PayloadRequest } from 'payload'
import { createServiceBotHandlers, type ServiceBotDependencies } from '../../service/bot-curations'

type Handlers = ReturnType<typeof createServiceBotHandlers>
const adapt = (handler: Handlers[keyof Handlers]) => (request: PayloadRequest) => handler(request as unknown as Parameters<Handlers['addCuration']>[0])

/**
 * Machine-only routes for chatbots (public path: `/api/admin/v1/service/bots/...`).
 * They deliberately bypass `withAdmin`: a human session is never read and there
 * is no browser origin, so CSRF does not apply. Authorization is the bot's
 * `X-API-Key`, introspected by FastAPI on every request.
 */
export function serviceBotEndpoints(dependencies: Partial<ServiceBotDependencies> = {}): Endpoint[] {
  const handlers = createServiceBotHandlers(dependencies)
  return [
    { method: 'post', path: '/admin/v1/service/bots/:bot/collections/:slug/curations', handler: adapt(handlers.addCuration) },
    { method: 'post', path: '/admin/v1/service/bots/:bot/collections/:slug/curations/:curationId/remove', handler: adapt(handlers.removeCuration) },
    { method: 'post', path: '/admin/v1/service/bots/:bot/collections/:slug/publish', handler: adapt(handlers.publishCollection) },
    { method: 'get', path: '/admin/v1/service/bots/:bot/collections/:slug/state', handler: adapt(handlers.getState) },
    { method: 'get', path: '/admin/v1/service/bots/:bot/publish-jobs/:jobId', handler: adapt(handlers.getPublishJob) },
  ]
}
